// The card rail over HTTP, in TBC Checkout's API (developers.tbcbank.ge, /v1/tpay): an access token
// from client_id/client_secret, a pre-authorized payment as the hold, /completion as the capture,
// /cancel as the release or refund, GET for the status. TBC_MODE=emulator points it at the local
// emulator (emulator.ts); TBC_MODE=sandbox at a TBC test host, if one is ever given. It refuses
// TBC's production hosts: test funds only.
import {
  METHOD_CARD, TPAY, gelOf, tetriOf, type CreatePaymentRequest, type CreatePaymentResponse, type PaymentDetails,
  type Problem, type TpayStatus,
} from "./checkout.js";
import { CardRailError, type CardPayment, type CardRail, type CardRailErrorCode, type CardStatus, type DeclineKind, type Hold } from "./types.js";

export interface TbcCheckoutOptions {
  /** emulator: the local TBC emulator (adds declineNext). sandbox: a TBC test host. */
  mode: "emulator" | "sandbox";
  baseUrl: string;
  apiKey: string;
  clientId: string;
  clientSecret: string;
  /** expirationMinutes of a hold the user has not approved. Default 900 s (15 minutes). */
  approvalTimeoutSeconds?: number;
  language?: "KA" | "EN";
  /** Per request. Default 10 s. */
  timeoutMs?: number;
  /** How long capture and cancel wait out TBC's *Processing statuses. Default 15 s. */
  settleTimeoutMs?: number;
  fetch?: typeof fetch;
}

/** A TBC error answer (application/problem+json), kept whole. */
export class TbcApiError extends CardRailError {
  constructor(code: CardRailErrorCode, message: string, readonly httpStatus: number, readonly problem?: Partial<Problem>) {
    super(code, message);
    this.name = "TbcApiError";
  }
}

/** Throws unless baseUrl is an http(s) URL away from TBC's production service. Returns it parsed. */
export function checkTestHost(baseUrl: string): URL {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new CardRailError("INVALID_REQUEST", `TBC_BASE_URL is not a URL: ${baseUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new CardRailError("INVALID_REQUEST", "TBC_BASE_URL must be http(s)");
  const host = u.hostname.toLowerCase();
  const production =
    host === "tbcbank.ge" || (host.endsWith(".tbcbank.ge") && !/^test[.-]/.test(host)) ||
    host === "tbcpayments.ge" || host.endsWith(".tbcpayments.ge");
  if (production) {
    throw new CardRailError("INVALID_REQUEST", `${host} is TBC's production service (real cards and money); this project uses test funds only`);
  }
  return u;
}

interface Meta {
  orderRef: string;
  approvalUrl: string;
  returnUrl: string;
  callbackUrl: string;
  createdAt: string;
  captureAttempted: boolean;
  history: CardPayment["history"];
}

const PROCESSING: readonly TpayStatus[] = ["PaymentCompletionProcessing", "CancelPaymentProcessing"];
const isAmount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isHttpUrl(v: unknown): boolean {
  if (typeof v !== "string" || v.length > 2048) return false;
  try {
    return ["http:", "https:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
}

/** TBC's status, in the card rail's words. */
export function cardStatusOf(d: Pick<PaymentDetails, "status" | "confirmedAmount">): CardStatus {
  switch (d.status) {
    case "Created":
    case "Processing":
      return "created";
    case "WaitingConfirm":
    case "PaymentCompletionProcessing":
      return "waiting_confirm";
    case "Succeeded":
    case "PartialReturned":
      return "succeeded";
    case "CancelPaymentProcessing":
      return num(d.confirmedAmount) > 0 ? "succeeded" : "waiting_confirm";
    case "Returned":
      return "returned";
    case "Failed":
      return "failed";
    case "Expired":
      return "expired";
    default:
      throw new CardRailError("UNAVAILABLE", `TBC sent an unknown payment status: ${String(d.status)}`);
  }
}

export class TbcCheckout implements CardRail {
  readonly mode: "emulator" | "sandbox";
  private readonly base: string;
  private readonly http: typeof fetch;
  private readonly meta = new Map<string, Meta>();
  private token: { value: string; expiresAt: number } | null = null;
  private tokenRequest: Promise<string> | null = null;

  constructor(private readonly opts: TbcCheckoutOptions) {
    this.mode = opts.mode;
    this.base = checkTestHost(opts.baseUrl).toString().replace(/\/$/, "");
    for (const k of ["apiKey", "clientId", "clientSecret"] as const) {
      if (!opts[k]) throw new CardRailError("UNAVAILABLE", `the TBC ${k} is missing`);
    }
    this.http = opts.fetch ?? fetch;
  }

  async createHold(amountTetri: number, orderRef: string, returnUrl: string, callbackUrl: string): Promise<Hold> {
    const bad = [
      !isAmount(amountTetri) && "amountTetri",
      (typeof orderRef !== "string" || !orderRef || orderRef.length > 128) && "orderRef",
      !isHttpUrl(returnUrl) && "returnUrl",
      !isHttpUrl(callbackUrl) && "callbackUrl",
    ].filter(Boolean);
    if (bad.length) throw new CardRailError("INVALID_REQUEST", `invalid: ${bad.join(", ")}`);
    const total = gelOf(amountTetri);
    const body: CreatePaymentRequest = {
      amount: { currency: "GEL", total, subtotal: total, tax: 0, shipping: 0 },
      returnurl: returnUrl,
      callbackUrl,
      preAuth: true,
      language: this.opts.language ?? "EN",
      merchantPaymentId: orderRef,
      expirationMinutes: Math.max(1, Math.ceil((this.opts.approvalTimeoutSeconds ?? 900) / 60)),
      methods: [METHOD_CARD],
      description: "AutoBroker card hold",
    };
    // Not retried: a lost answer could leave a second hold. The auction reports TBC_UNAVAILABLE.
    const r = await this.call<CreatePaymentResponse>("POST", `${TPAY}/payments`, body);
    const approvalUrl = r?.links?.find((l) => l.rel === "approval_url")?.uri;
    if (typeof r?.payId !== "string" || !r.payId || !approvalUrl) {
      throw new CardRailError("UNAVAILABLE", "TBC answered without a payId or an approval_url link");
    }
    const at = new Date().toISOString();
    this.meta.set(r.payId, {
      orderRef, approvalUrl, returnUrl, callbackUrl, createdAt: at, captureAttempted: false,
      history: [{ status: "created", at, note: `TBC: ${r.status}` }],
    });
    return { payId: r.payId, approvalUrl };
  }

  async getStatus(payId: string): Promise<CardStatus> {
    return (await this.getPayment(payId)).status;
  }

  async getPayment(payId: string): Promise<CardPayment> {
    return this.toPayment(payId, await this.details(payId));
  }

  async capture(payId: string, amountTetri: number): Promise<CardStatus> {
    if (!isAmount(amountTetri)) throw new CardRailError("INVALID_REQUEST", "amountTetri must be a positive integer");
    const before = await this.getPayment(payId);
    if (before.status === "succeeded" && before.capturedTetri === amountTetri) return before.status; // a retry
    if (before.status !== "waiting_confirm") throw new CardRailError("INVALID_STATE", `cannot capture a ${before.status} payment`);
    if (amountTetri > before.amountTetri) {
      throw new CardRailError("INVALID_REQUEST", `capture ${amountTetri} is more than the hold ${before.amountTetri}`);
    }
    this.metaFor(payId).captureAttempted = true;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.call("POST", `${TPAY}/payments/${encodeURIComponent(payId)}/completion`, { amount: gelOf(amountTetri) });
        break;
      } catch (e) {
        if (e instanceof TbcApiError && e.problem?.resultCode && e.problem.resultCode !== "approved") break; // declined
        if (!(e instanceof CardRailError && e.code === "UNAVAILABLE") || attempt > 0) throw e;
        // The answer was lost. Completing twice is refused by TBC, so look before asking again.
        if ((await this.getPayment(payId)).status !== "waiting_confirm") break;
      }
    }
    return this.settled(payId);
  }

  async cancel(payId: string, amountTetri?: number): Promise<CardStatus> {
    if (amountTetri !== undefined && !isAmount(amountTetri)) {
      throw new CardRailError("INVALID_REQUEST", "amountTetri must be a positive integer");
    }
    const p = await this.getPayment(payId);
    let amount: number;
    switch (p.status) {
      case "created":
      case "waiting_confirm":
        if (amountTetri !== undefined && amountTetri !== p.amountTetri) {
          throw new CardRailError("INVALID_REQUEST", "a hold is released whole; omit amountTetri");
        }
        amount = p.amountTetri;
        break;
      case "succeeded": {
        const left = p.capturedTetri - p.refundedTetri;
        amount = amountTetri ?? left;
        if (amount > left) throw new CardRailError("INVALID_REQUEST", `refund ${amount} is more than the ${left} left`);
        break;
      }
      case "returned":
        if (amountTetri === undefined) return p.status; // a retry
        throw new CardRailError("INVALID_STATE", "the payment is already fully returned");
      default:
        throw new CardRailError("INVALID_STATE", `cannot cancel a ${p.status} payment`);
    }
    try {
      await this.call("POST", `${TPAY}/payments/${encodeURIComponent(payId)}/cancel`, { amount: gelOf(amount) });
    } catch (e) {
      if (!(e instanceof CardRailError && e.code === "UNAVAILABLE")) throw e;
      // The answer was lost. Never send a refund twice: only a refund TBC shows counts.
      const after = await this.getPayment(payId);
      const landed = p.status === "succeeded" ? after.refundedTetri >= p.refundedTetri + amount : after.status === "returned";
      if (!landed) throw e;
    }
    return this.settled(payId);
  }

  /** Emulator control (not part of TBC's API): the next approval or completion is declined. */
  async declineNext(kind: DeclineKind = "any"): Promise<void> {
    if (this.mode !== "emulator") {
      throw new CardRailError("UNAVAILABLE", "decline-next is an emulator control; a TBC host has no such call");
    }
    let res: Response;
    try {
      res = await this.http(`${this.base}/emulator/decline-next`, {
        method: "POST",
        headers: { apikey: this.opts.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new CardRailError("UNAVAILABLE", `TBC emulator at ${this.base}: ${(e as Error).message}`);
    }
    if (!res.ok) throw new CardRailError("UNAVAILABLE", `TBC emulator decline-next: HTTP ${res.status}`);
  }

  // ------------------------------------------------------------------ helpers

  private async details(payId: string): Promise<PaymentDetails> {
    if (typeof payId !== "string" || !/^[\w.-]{1,128}$/.test(payId)) throw new CardRailError("NOT_FOUND", `no payment ${payId}`);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.call<PaymentDetails>("GET", `${TPAY}/payments/${encodeURIComponent(payId)}`);
      } catch (e) {
        if (!(e instanceof CardRailError && e.code === "UNAVAILABLE") || attempt >= 2) throw e;
        await sleep(250 * (attempt + 1)); // a GET is safe to repeat
      }
    }
  }

  /** Waits out TBC's *Processing statuses, then gives the card rail's status. */
  private async settled(payId: string): Promise<CardStatus> {
    const until = Date.now() + (this.opts.settleTimeoutMs ?? 15_000);
    for (;;) {
      const d = await this.details(payId);
      if (!PROCESSING.includes(d.status) || Date.now() >= until) return this.toPayment(payId, d).status;
      await sleep(200);
    }
  }

  private metaFor(payId: string, d?: PaymentDetails): Meta {
    let m = this.meta.get(payId);
    if (!m) {
      // A payment this process did not create (e.g. after a restart): what TBC tells is all there is.
      const at = new Date().toISOString();
      m = {
        orderRef: "", approvalUrl: d?.links?.find((l) => l.rel === "approval_url")?.uri ?? "", returnUrl: "", callbackUrl: "",
        createdAt: at, captureAttempted: num(d?.confirmedAmount) > 0, history: [],
      };
      this.meta.set(payId, m);
    }
    return m;
  }

  private toPayment(payId: string, d: PaymentDetails): CardPayment {
    const status = cardStatusOf(d);
    const m = this.metaFor(payId, d);
    const at = new Date().toISOString();
    if (m.history.at(-1)?.status !== status) {
      const code = d.resultCode && d.resultCode !== "approved" ? ` (${d.resultCode})` : "";
      m.history.push({ status, at, note: `TBC: ${d.status}${code}` });
    }
    const amountTetri = tetriOf(num(d.amount));
    const preAuth = d.preAuth === true || (d.preAuth as unknown) === "true";
    const capturedTetri = tetriOf(num(d.confirmedAmount)) || (status === "succeeded" && !preAuth ? amountTetri : 0);
    return {
      payId,
      orderRef: m.orderRef,
      status,
      amountTetri,
      capturedTetri,
      refundedTetri: Math.min(tetriOf(num(d.returnedAmount)), capturedTetri), // a released hold is not a refund
      approvalUrl: m.approvalUrl,
      returnUrl: m.returnUrl,
      callbackUrl: m.callbackUrl,
      ...(status === "failed" ? { failureReason: m.captureAttempted ? "CAPTURE_DECLINED" as const : "HOLD_DECLINED" as const } : {}),
      createdAt: m.createdAt,
      updatedAt: m.history.at(-1)?.at ?? at,
      history: m.history.map((h) => ({ ...h })),
    };
  }

  /** One TBC call with the access token; a 401 fetches a new token and tries once more. */
  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, renewed = false): Promise<T> {
    const token = await this.accessToken();
    let res: Response;
    try {
      res = await this.http(this.base + path, {
        method,
        headers: {
          apikey: this.opts.apiKey,
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new CardRailError("UNAVAILABLE", `TBC ${method} ${path}: ${(e as Error).message}`);
    }
    if (res.status === 401 && !renewed) {
      this.token = null;
      return this.call<T>(method, path, body, true);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (res.ok) return json as T;
    const problem = (json ?? {}) as Partial<Problem>;
    const code: CardRailErrorCode = res.status === 404 ? "NOT_FOUND"
      : res.status === 400 || res.status === 409 || res.status === 422 ? "INVALID_REQUEST" : "UNAVAILABLE";
    const why = [problem.title, problem.detail, problem.resultCode].filter(Boolean).join(": ") || `HTTP ${res.status}`;
    throw new TbcApiError(code, `TBC ${method} ${path}: ${why}`, res.status, problem);
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return this.token.value;
    this.tokenRequest ??= this.fetchToken().finally(() => (this.tokenRequest = null));
    return this.tokenRequest;
  }

  private async fetchToken(): Promise<string> {
    let res: Response;
    try {
      res = await this.http(`${this.base}${TPAY}/access-token`, {
        method: "POST",
        headers: { apikey: this.opts.apiKey, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({ client_id: this.opts.clientId, client_secret: this.opts.clientSecret }).toString(),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new CardRailError("UNAVAILABLE", `TBC at ${this.base}: ${(e as Error).message}`);
    }
    const json = (await res.json().catch(() => undefined)) as { access_token?: unknown; expires_in?: unknown } | undefined;
    if (!res.ok) {
      const why = res.status === 401 ? "TBC refused the API key (TBC_API_KEY)"
        : res.status === 400 ? "TBC refused client_id/client_secret (TBC_CLIENT_ID, TBC_CLIENT_SECRET)" : `HTTP ${res.status}`;
      throw new CardRailError("UNAVAILABLE", `TBC access token: ${why}`);
    }
    if (typeof json?.access_token !== "string" || !json.access_token) throw new CardRailError("UNAVAILABLE", "TBC sent no access_token");
    this.token = { value: json.access_token, expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000 };
    return this.token.value;
  }
}
