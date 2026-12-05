// A local EMULATOR of TBC Checkout (TBC E-Commerce), for the AutoBroker sandbox. TBC publishes no
// sandbox for Checkout, so this server answers TBC's documented API (developers.tbcbank.ge,
// /v1/tpay) at the same paths, with the same fields, statuses and problem+json errors, and calls
// callbackUrl like TBC does. The card client (client.ts) talks to it over HTTP exactly as it would
// talk to TBC. It is NOT TBC: its payment page asks for no card details, and no money moves.
//
// Where TBC's docs are silent, the emulator picks one behaviour and says so here:
//   - Only GEL and the card method (methods [5]) are enabled. No 100 GEL test limit.
//   - An unpaid payment expires after expirationMinutes (default 15). Holds do not expire.
//   - A pre-authorized hold is released only whole (/cancel with the full amount): TBC's docs say a
//     partial amount cannot be cancelled before completion. /completion with less than the hold
//     captures that much and releases the rest.
//   - A refund (/cancel after completion) may be partial, any number of times. Real TBC allows one
//     partial cancel on the day of the payment; later ones go through the bank.
//   - A declined completion answers 400 with a resultCode, and the payment becomes Failed (the hold
//     is released).
//   - Callbacks: POST {"PaymentId"} on Succeeded, Failed, Expired and WaitingConfirm, retried twice.
import { randomBytes, randomInt } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CALLBACK_STATUSES, METHOD_CARD, TPAY, gelOf, isGel, tetriOf, type CompletionResponse, type CreatePaymentResponse,
  type PaymentDetails, type Problem, type ResultCode, type TpayLink, type TpayMessages, type TpayStatus,
} from "./checkout.js";
import type { DeclineKind } from "./types.js";

/** Test credentials the emulator accepts by default. Not secrets: they open nothing but the emulator. */
export const EMULATOR_CREDENTIALS = {
  apiKey: "emulator-api-key",
  clientId: "emulator-client-id",
  clientSecret: "emulator-client-secret",
} as const;

export const EMULATOR_PORT = 4010;

/** The emulator's two test cards. Masks only: there are no card numbers anywhere. */
const TEST_CARDS = {
  approve: "000000******0001",
  decline: "000000******0002",
} as const;

export interface TbcEmulatorOptions {
  apiKey?: string;
  clientId?: string;
  clientSecret?: string;
  /** Base of the links it returns (approval_url, self). Default http://127.0.0.1:{port} once listening. */
  publicUrl?: string;
  /** Every new payment is paid at once with the test card that works (agent tests). */
  autoApprove?: boolean;
  /** Above 0, completion and cancel answer *Processing first and finish after this many ms. Default 0. */
  processingMs?: number;
  /** Access-token lifetime. Default 86400 (TBC: one day). */
  tokenSeconds?: number;
  clock?: () => number;
  /** Replaces the callback POST (tests). */
  notify?: (callbackUrl: string, payId: string) => void | Promise<void>;
  log?: (msg: string) => void;
}

interface EmuPayment {
  payId: string;
  status: TpayStatus;
  currency: "GEL";
  amount: number;    // tetri
  confirmed: number; // tetri
  returned: number;  // tetri
  preAuth: boolean;
  returnurl: string;
  callbackUrl?: string;
  merchantPaymentId?: string;
  description?: string;
  extra?: string;
  extra2?: string;
  language: "KA" | "EN";
  expirationMinutes: number;
  createdAtMs: number;
  expiresAtMs: number;
  resultCode: ResultCode | null;
  transactionId: string | null;
  rnn: string | null;
  card: string | null;
  initiator: "client" | "Merchant" | "None";
  history: { status: TpayStatus; at: string; note: string }[];
}

class HttpProblem extends Error {
  constructor(readonly status: number, readonly title: string, detail: string, readonly systemCode: string, readonly resultCode?: ResultCode) {
    super(detail);
  }
}

const MAX_BODY = 16 * 1024;

export class TbcEmulator {
  private readonly payments = new Map<string, EmuPayment>();
  private readonly tokens = new Map<string, number>(); // access token -> expiry (ms)
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly clock: () => number;
  private readonly log: (msg: string) => void;
  private readonly creds: { apiKey: string; clientId: string; clientSecret: string };
  private nextDecline: DeclineKind | null = null;
  private server?: Server;
  private base: string;

  constructor(private readonly opts: TbcEmulatorOptions = {}) {
    this.clock = opts.clock ?? Date.now;
    this.log = opts.log ?? ((msg) => console.warn(`[tbc-emulator] ${msg}`));
    this.creds = {
      apiKey: opts.apiKey ?? EMULATOR_CREDENTIALS.apiKey,
      clientId: opts.clientId ?? EMULATOR_CREDENTIALS.clientId,
      clientSecret: opts.clientSecret ?? EMULATOR_CREDENTIALS.clientSecret,
    };
    this.base = (opts.publicUrl ?? `http://127.0.0.1:${EMULATOR_PORT}`).replace(/\/$/, "");
  }

  /** A node:http request listener, for mounting in another server. */
  readonly handler = (req: IncomingMessage, res: ServerResponse): void => {
    this.handle(req, res).catch((e) => {
      if (e instanceof HttpProblem) return sendProblem(res, e);
      this.log(`${req.method} ${req.url}: ${(e as Error).stack ?? e}`);
      sendProblem(res, new HttpProblem(500, "Internal Server Error", "the emulator failed", "tpay.500.000"));
    });
  };

  /** Listens on host:port (default 127.0.0.1:4010; 0 picks a free port). Resolves the base URL. */
  listen(port = EMULATOR_PORT, host = "127.0.0.1"): Promise<string> {
    const server = createServer(this.handler);
    this.server = server;
    const sweeper = setInterval(() => this.sweep(), 1000);
    sweeper.unref();
    this.timers.add(sweeper);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        const actual = (server.address() as AddressInfo).port;
        if (!this.opts.publicUrl) this.base = `http://${host.includes(":") ? `[${host}]` : host}:${actual}`;
        resolve(this.base);
      });
    });
  }

  async close(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }

  get url(): string {
    return this.base;
  }

  /** The next card approval or completion (or the next of one kind) is declined. One shot. */
  declineNext(kind: DeclineKind = "any"): void {
    this.nextDecline = kind;
  }

  /** Every access token stops working (tests: the client must fetch a new one). */
  revokeTokens(): void {
    this.tokens.clear();
  }

  /** The customer pays on the payment page with the test card that works, or the one that is declined. */
  pay(payId: string, card: "approve" | "decline" = "approve"): TpayStatus {
    const p = this.find(payId);
    if (p.status !== "Created" && p.status !== "Processing") return p.status;
    p.card = TEST_CARDS[card];
    if (card === "decline" || this.takeDecline("hold")) {
      p.resultCode = card === "decline" ? "decline_not_sufficient_funds" : "decline_general";
      this.move(p, "Failed", `declined (${p.resultCode})`);
      return p.status;
    }
    p.resultCode = "approved";
    p.transactionId = digits(10);
    p.rnn = digits(12);
    if (p.preAuth) {
      this.move(p, "WaitingConfirm", `${gelOf(p.amount)} GEL blocked on the card`);
    } else {
      p.confirmed = p.amount;
      this.move(p, "Succeeded", `${gelOf(p.amount)} GEL paid`);
    }
    return p.status;
  }

  /** Everything the emulator holds, newest first (GET /emulator/payments). */
  list(): ReturnType<TbcEmulator["details"]>[] {
    this.sweep();
    return [...this.payments.values()].reverse().map((p) => this.details(p));
  }

  // ------------------------------------------------------------------ routing

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://emulator");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    this.sweep();

    if (path === `${TPAY}/access-token`) {
      if (method !== "POST") throw notFound(method, path);
      return this.accessToken(req, res);
    }
    if (path.startsWith(`${TPAY}/`)) {
      this.authorize(req);
      if (path === `${TPAY}/payments` && method === "POST") return sendJson(res, 200, this.create(await readJson(req)));
      const m = /^\/v1\/tpay\/payments\/([^/]+)(?:\/(completion|cancel))?$/.exec(path);
      if (m) {
        const payId = decodeURIComponent(m[1]);
        if (!m[2] && method === "GET") return sendJson(res, 200, this.details(this.find(payId)));
        if (m[2] === "completion" && method === "POST") return sendJson(res, 200, this.complete(payId, await readJson(req)));
        if (m[2] === "cancel" && method === "POST") return sendJson(res, 200, this.cancel(payId, await readJson(req)));
      }
      throw notFound(method, path);
    }
    const page = /^\/checkout\/([^/]+)$/.exec(path);
    if (page) {
      const payId = decodeURIComponent(page[1]);
      if (method === "GET") return this.showPage(res, payId);
      if (method === "POST") return this.submitPage(req, res, payId);
      throw notFound(method, path);
    }
    if (path === "/emulator/decline-next" && method === "POST") {
      this.checkApiKey(req);
      const kind = ((await readJson(req)) as { kind?: unknown } | undefined)?.kind ?? "any";
      if (kind !== "hold" && kind !== "capture" && kind !== "any") {
        throw new HttpProblem(400, "Bad Request", "kind must be hold, capture or any", "emulator.400.001");
      }
      this.declineNext(kind);
      return sendJson(res, 200, { ok: true, next: kind });
    }
    if (path === "/emulator/payments" && method === "GET") {
      this.checkApiKey(req);
      return sendJson(res, 200, { payments: this.list() });
    }
    if (path === "/" && method === "GET") {
      return sendJson(res, 200, { ok: true, service: "TBC Checkout emulator (not TBC)", api: TPAY });
    }
    throw notFound(method, path);
  }

  // ------------------------------------------------------------------ TBC Checkout API

  private async accessToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.checkApiKey(req);
    const form = new URLSearchParams(await readBody(req));
    if (form.get("client_id") !== this.creds.clientId || form.get("client_secret") !== this.creds.clientSecret) {
      throw new HttpProblem(400, "Bad Request", "invalid client_id or client_secret", "tpay-access-token.400.001");
    }
    const seconds = this.opts.tokenSeconds ?? 86_400;
    const token = randomBytes(24).toString("base64url");
    this.tokens.set(token, this.clock() + seconds * 1000);
    sendJson(res, 200, { access_token: token, token_type: "Bearer", expires_in: seconds });
  }

  private checkApiKey(req: IncomingMessage): void {
    if (req.headers.apikey !== this.creds.apiKey) {
      throw new HttpProblem(401, "Invalid Api Key", "the apikey header is missing or wrong", "tpay.401.001");
    }
  }

  private authorize(req: IncomingMessage): void {
    this.checkApiKey(req);
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const expiry = token ? this.tokens.get(token) : undefined;
    if (expiry === undefined || expiry <= this.clock()) {
      if (token) this.tokens.delete(token);
      throw new HttpProblem(401, "Unauthorized", "the access token is missing, invalid or expired", "tpay.401.002");
    }
  }

  private create(input: unknown): CreatePaymentResponse {
    const b = record(input);
    const bad: string[] = [];
    const amount = b.amount === null || typeof b.amount !== "object" ? undefined : (b.amount as Record<string, unknown>);
    if (!amount) bad.push("amount");
    else {
      if (typeof amount.currency !== "string") bad.push("amount.currency");
      if (!isGel(amount.total)) bad.push("amount.total");
      for (const k of ["subtotal", "subTotal", "tax", "shipping"]) if (amount[k] !== undefined && !isGel(amount[k], true)) bad.push(`amount.${k}`);
    }
    if (!isHttpUrl(b.returnurl)) bad.push("returnurl");
    if (b.callbackUrl !== undefined && !isHttpUrl(b.callbackUrl)) bad.push("callbackUrl");
    const preAuth = b.preAuth === undefined ? false : b.preAuth === true || b.preAuth === "true" ? true : b.preAuth === false || b.preAuth === "false" ? false : null;
    if (preAuth === null) bad.push("preAuth");
    const language = b.language === undefined ? "KA" : String(b.language).toUpperCase();
    if (language !== "KA" && language !== "EN") bad.push("language");
    if (b.merchantPaymentId !== undefined && !isText(b.merchantPaymentId, 128)) bad.push("merchantPaymentId");
    const minutes = b.expirationMinutes ?? 15;
    if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 1440) bad.push("expirationMinutes");
    if (b.methods !== undefined && (!Array.isArray(b.methods) || !b.methods.every(Number.isInteger) || new Set(b.methods).size !== b.methods.length)) bad.push("methods");
    if (b.description !== undefined && !isText(b.description, 30)) bad.push("description");
    if (b.extra !== undefined && !isText(b.extra, 25)) bad.push("extra");
    if (b.extra2 !== undefined && !isText(b.extra2, 52)) bad.push("extra2");
    if (bad.length) throw new HttpProblem(400, "Bad Request", `invalid: ${bad.join(", ")}`, "tpay-payments.400.001");
    if (amount!.currency !== "GEL") {
      throw new HttpProblem(400, "Bad Request", `currency ${String(amount!.currency)} is not enabled for this merchant (GEL only)`, "tpay-payments.400.002");
    }
    const other = (b.methods as number[] | undefined)?.find((m) => m !== METHOD_CARD);
    if (other !== undefined) {
      throw new HttpProblem(400, "Bad Request", `payment method ${other} is not enabled for this merchant (card, 5, only)`, "tpay-payments.400.003");
    }

    const now = this.clock();
    const p: EmuPayment = {
      payId: `tpay-emu-${randomBytes(6).toString("hex")}`,
      status: "Created",
      currency: "GEL",
      amount: tetriOf(amount!.total as number),
      confirmed: 0,
      returned: 0,
      preAuth: preAuth!,
      returnurl: b.returnurl as string,
      callbackUrl: b.callbackUrl as string | undefined,
      merchantPaymentId: b.merchantPaymentId as string | undefined,
      description: b.description as string | undefined,
      extra: b.extra as string | undefined,
      extra2: b.extra2 as string | undefined,
      language: language as "KA" | "EN",
      expirationMinutes: minutes as number,
      createdAtMs: now,
      expiresAtMs: now + (minutes as number) * 60_000,
      resultCode: null,
      transactionId: null,
      rnn: null,
      card: null,
      initiator: "None",
      history: [{ status: "Created", at: new Date(now).toISOString(), note: `${gelOf(tetriOf(amount!.total as number))} GEL${preAuth ? ", pre-authorization" : ""}` }],
    };
    this.payments.set(p.payId, p);
    if (this.opts.autoApprove) this.pay(p.payId);
    return {
      payId: p.payId, status: p.status, currency: p.currency, amount: gelOf(p.amount), links: this.links(p),
      transactionId: p.transactionId, preAuth: p.preAuth, recId: null, expirationMinutes: p.expirationMinutes,
      httpStatusCode: 200, developerMessage: null, userMessage: null,
    };
  }

  private details(p: EmuPayment): PaymentDetails & { merchantPaymentId: string | null; history: EmuPayment["history"] } {
    return {
      payId: p.payId, status: p.status, currency: p.currency, amount: gelOf(p.amount), confirmedAmount: gelOf(p.confirmed),
      returnedAmount: gelOf(p.returned), links: this.links(p), transactionId: p.transactionId, recurringCard: null,
      paymentMethod: p.card ? METHOD_CARD : null, RNN: p.rnn, extra: p.extra ?? null, extra2: p.extra2 ?? null,
      preAuth: p.preAuth, initiator: p.initiator, httpStatusCode: 200, developerMessage: null, userMessage: null,
      resultCode: p.resultCode, PaymentCardNumber: p.card, isBnpl: false,
      // Not in TBC's response; the emulator adds them for the admin view.
      merchantPaymentId: p.merchantPaymentId ?? null, history: p.history.map((h) => ({ ...h })),
    };
  }

  /** /completion: captures `amount` of a WaitingConfirm hold; the rest goes back to the card. */
  private complete(payId: string, input: unknown): CompletionResponse {
    const p = this.find(payId);
    const amount = record(input).amount;
    if (!isGel(amount)) throw new HttpProblem(400, "Bad Request", "invalid: amount", "tpay-payment-completion.400.001");
    if (!p.preAuth) throw new HttpProblem(400, "Bad Request", "the payment is not a pre-authorization", "tpay-payment-completion.400.003");
    if (p.status !== "WaitingConfirm") {
      throw new HttpProblem(400, "Bad Request", `a payment in status ${p.status} cannot be completed`, "tpay-payment-completion.400.004");
    }
    const t = tetriOf(amount);
    if (t > p.amount) {
      throw new HttpProblem(400, "Bad Request", `amount ${amount} is more than the pre-authorized ${gelOf(p.amount)}`, "tpay-payment-completion.400.005");
    }
    p.initiator = "Merchant";
    if (this.takeDecline("capture")) {
      p.resultCode = "decline_general";
      this.move(p, "Failed", "completion declined by the issuer; the hold is released");
      throw new HttpProblem(400, "Payment completion declined", "the issuer declined the completion", "tpay-payment-completion.400.002", "decline_general");
    }
    const finish = () => {
      p.confirmed = t;
      const rest = p.amount - t;
      this.move(p, "Succeeded", rest > 0 ? `completed ${gelOf(t)} GEL; ${gelOf(rest)} GEL released to the card` : `completed ${gelOf(t)} GEL`);
    };
    this.later(p, "PaymentCompletionProcessing", finish);
    return {
      status: p.status, amount: gelOf(p.amount), confirmedAmount: gelOf(p.confirmed),
      httpStatusCode: 200, developerMessage: null, userMessage: null,
    };
  }

  /** /cancel: releases a whole hold, or returns part or all of a completed payment. */
  private cancel(payId: string, input: unknown): TpayMessages & { status: TpayStatus } {
    const p = this.find(payId);
    const amount = record(input).amount;
    if (!isGel(amount)) throw new HttpProblem(400, "Bad Request", "invalid: amount", "tpay-payment-cancel.400.001");
    const t = tetriOf(amount);
    p.initiator = "Merchant";
    switch (p.status) {
      case "Created":
      case "Processing":
      case "WaitingConfirm": {
        if (t !== p.amount) {
          throw new HttpProblem(400, "Bad Request",
            `a pre-authorized amount is released whole (${gelOf(p.amount)}); to keep part of it, complete the payment with that part`,
            "tpay-payment-cancel.400.002");
        }
        const held = p.status === "WaitingConfirm";
        this.later(p, "CancelPaymentProcessing", () => {
          p.returned = p.amount;
          this.move(p, "Returned", held ? "hold released" : "payment withdrawn before it was paid");
        });
        break;
      }
      case "Succeeded":
      case "PartialReturned": {
        const left = p.confirmed - p.returned;
        if (t > left) {
          throw new HttpProblem(400, "Bad Request", `amount ${amount} is more than the ${gelOf(left)} that can still be returned`, "tpay-payment-cancel.400.003");
        }
        this.later(p, "CancelPaymentProcessing", () => {
          p.returned += t;
          this.move(p, p.returned === p.confirmed ? "Returned" : "PartialReturned", `returned ${gelOf(t)} GEL`);
        });
        break;
      }
      default:
        throw new HttpProblem(400, "Bad Request", `a payment in status ${p.status} cannot be cancelled`, "tpay-payment-cancel.400.004");
    }
    return { status: p.status, httpStatusCode: 200, developerMessage: "accepted", userMessage: null };
  }

  // ------------------------------------------------------------------ the payment page

  private showPage(res: ServerResponse, payId: string): void {
    const p = this.find(payId);
    if (p.status === "Created") this.move(p, "Processing", "the customer opened the payment page");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(paymentPage(p));
  }

  private async submitPage(req: IncomingMessage, res: ServerResponse, payId: string): Promise<void> {
    const action = new URLSearchParams(await readBody(req)).get("action");
    if (action !== "approve" && action !== "decline") {
      throw new HttpProblem(400, "Bad Request", "action must be approve or decline", "emulator.400.002");
    }
    const p = this.find(payId);
    this.pay(payId, action);
    res.writeHead(303, { Location: p.returnurl });
    res.end();
  }

  // ------------------------------------------------------------------ helpers

  private find(payId: string): EmuPayment {
    const p = this.payments.get(payId);
    if (!p) throw new HttpProblem(404, "Not Found", `payment ${payId} not found`, "tpay-payments.404.001");
    this.expire(p);
    return p;
  }

  private links(p: EmuPayment): TpayLink[] {
    return [
      { uri: `${this.base}${TPAY}/payments/${p.payId}`, method: "GET", rel: "self" },
      { uri: `${this.base}/checkout/${p.payId}`, method: "REDIRECT", rel: "approval_url" },
    ];
  }

  private sweep(): void {
    for (const p of this.payments.values()) this.expire(p);
  }

  private expire(p: EmuPayment): void {
    if ((p.status === "Created" || p.status === "Processing") && this.clock() >= p.expiresAtMs) {
      this.move(p, "Expired", "not paid in time");
    }
  }

  private takeDecline(kind: "hold" | "capture"): boolean {
    if (this.nextDecline === kind || this.nextDecline === "any") {
      this.nextDecline = null;
      return true;
    }
    return false;
  }

  /** Runs `finish` now, or (processingMs > 0) shows `processing` first and finishes later. */
  private later(p: EmuPayment, processing: TpayStatus, finish: () => void): void {
    const ms = this.opts.processingMs ?? 0;
    if (ms <= 0) return finish();
    this.move(p, processing, "processing");
    const t = setTimeout(() => {
      this.timers.delete(t);
      finish();
    }, ms);
    this.timers.add(t);
  }

  private move(p: EmuPayment, status: TpayStatus, note: string): void {
    p.status = status;
    p.history.push({ status, at: new Date(this.clock()).toISOString(), note });
    if (!p.callbackUrl || !CALLBACK_STATUSES.includes(status)) return;
    const { callbackUrl, payId } = p;
    if (this.opts.notify) {
      Promise.resolve()
        .then(() => this.opts.notify!(callbackUrl, payId))
        .catch((e) => this.log(`callback to ${callbackUrl} failed: ${(e as Error)?.message ?? e}`));
      return;
    }
    this.callback(callbackUrl, payId, 0);
  }

  /** POST {"PaymentId"} to callbackUrl; on failure, again after 1 s and 3 s. */
  private callback(url: string, payId: string, attempt: number): void {
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ PaymentId: payId }),
      signal: AbortSignal.timeout(5000),
    }).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    }).catch((e) => {
      if (attempt >= 2) return this.log(`callback to ${url} for ${payId} failed 3 times: ${(e as Error)?.message ?? e}`);
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.callback(url, payId, attempt + 1);
      }, attempt === 0 ? 1000 : 3000);
      t.unref();
      this.timers.add(t);
    });
  }
}

// -------------------------------------------------------------------- HTTP helpers

function notFound(method: string, path: string): HttpProblem {
  return new HttpProblem(404, "Not Found", `no route ${method} ${path}`, "tpay.404.000");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendProblem(res: ServerResponse, e: HttpProblem): void {
  if (res.headersSent) return void res.end();
  const body: Problem = {
    type: "about:blank", title: e.title, status: e.status, detail: e.message, systemCode: e.systemCode,
    ...(e.resultCode ? { resultCode: e.resultCode } : {}),
  };
  res.writeHead(e.status, { "Content-Type": "application/problem+json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpProblem(413, "Payload Too Large", `the body is over ${MAX_BODY} bytes`, "tpay.413.001");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = await readBody(req);
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpProblem(400, "Bad Request", "the body is not valid JSON", "tpay.400.000");
  }
}

function record(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function isText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

function isHttpUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 2048) return false;
  try {
    return ["http:", "https:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
}

function digits(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += randomInt(10);
  return s;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The stand-in for TBC's payment page. No bank branding, no card fields. */
function paymentPage(p: EmuPayment): string {
  const open = p.status === "Processing" || p.status === "Created";
  const rows: [string, string][] = [
    ["Amount", `${gelOf(p.amount).toFixed(2)} GEL`],
    ["Type", p.preAuth ? "Hold (pre-authorization): blocked on the card until the merchant completes or releases it" : "Payment"],
    ["Reference", p.merchantPaymentId ?? "-"],
    ["Payment id", p.payId],
    ["Status", p.status],
    ...(open ? [["Pay by", new Date(p.expiresAtMs).toISOString()] as [string, string]] : []),
  ];
  const form = open
    ? `<form method="post">
  <button name="action" value="approve">Pay with test card ${esc(TEST_CARDS.approve)} (approved)</button>
  <button name="action" value="decline" class="no">Pay with test card ${esc(TEST_CARDS.decline)} (declined: insufficient funds)</button>
</form>`
    : `<p>This payment is ${esc(p.status)}. <a href="${esc(p.returnurl)}">Back to the merchant</a></p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Card payment (emulator)</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f4f4f5;color:#18181b}
main{max-width:34rem;margin:3rem auto;background:#fff;border:1px solid #d4d4d8;border-radius:8px;padding:1.5rem 2rem}
.tag{font-size:.8rem;font-weight:600;letter-spacing:.04em;color:#9a3412;background:#ffedd5;padding:.3rem .6rem;border-radius:4px;display:inline-block}
dl{display:grid;grid-template-columns:8rem 1fr;gap:.4rem 1rem}dt{color:#52525b}dd{margin:0;word-break:break-all}
button{display:block;width:100%;margin:.6rem 0;padding:.7rem;font:inherit;border:0;border-radius:6px;background:#15803d;color:#fff;cursor:pointer}
button.no{background:#b91c1c}
</style></head><body><main>
<p class="tag">LOCAL EMULATOR · NOT TBC · NO REAL CARD OR MONEY</p>
<h1>Card payment</h1>
<p>This page stands in for TBC Checkout's payment page in the AutoBroker sandbox. It asks for no card details.</p>
<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
${form}
</main></body></html>`;
}
