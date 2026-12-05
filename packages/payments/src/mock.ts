// MOCK of TBC card payments. Behaves like the card rail the auction needs, including declines
// (demo flow D: the capture is declined, the agent switches to the Solana rail). In process, no
// network except the callback POST, no TBC wire format: unit tests and TBC_MODE=mock. The TBC
// emulator (emulator.ts) with the HTTP client (client.ts) is the one that speaks TBC's API.
import { randomBytes } from "node:crypto";
import { CardRailError, type CardPayment, type CardRail, type CardStatus, type DeclineKind, type Hold } from "./types.js";

export interface TbcMockOptions {
  /** approvalUrl = `${approvalBaseUrl}/${payId}`. The auction serves the mock approval page. */
  approvalBaseUrl?: string;
  /** An unapproved hold expires after this long. Default 900 (15 minutes). */
  approvalTimeoutSeconds?: number;
  /** Approve every hold at once, without the approval page (agent tests). */
  autoApprove?: boolean;
  /** Decline every hold approval / every capture. */
  declineHolds?: boolean;
  declineCaptures?: boolean;
  clock?: () => number;
  /**
   * Called after every state change, like the bank calling callbackUrl. Default: POST
   * {"PaymentId": payId} as JSON. The receiver must re-fetch the status, never trust the body.
   */
  notify?: (callbackUrl: string, payId: string) => void | Promise<void>;
  log?: (msg: string) => void;
}

interface Entry {
  payment: CardPayment;
  expiresAtMs: number;
}

const isAmount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

function isHttpUrl(v: unknown): boolean {
  if (typeof v !== "string" || v.length > 2048) return false;
  try {
    return ["http:", "https:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
}

export class TbcMock implements CardRail {
  readonly mode = "mock" as const;
  private readonly payments = new Map<string, Entry>();
  private readonly clock: () => number;
  private readonly log: (msg: string) => void;
  private nextDecline: DeclineKind | null = null;

  constructor(private readonly opts: TbcMockOptions = {}) {
    this.clock = opts.clock ?? Date.now;
    this.log = opts.log ?? ((msg) => console.warn(`[tbc-mock] ${msg}`));
  }

  /** The next hold approval or capture (or the next of one kind) is declined. One shot. */
  declineNext(kind: DeclineKind = "any"): void {
    this.nextDecline = kind;
  }

  async createHold(amountTetri: number, orderRef: string, returnUrl: string, callbackUrl: string): Promise<Hold> {
    const bad = [
      !isAmount(amountTetri) && "amountTetri",
      (typeof orderRef !== "string" || !orderRef || orderRef.length > 128) && "orderRef",
      !isHttpUrl(returnUrl) && "returnUrl",
      !isHttpUrl(callbackUrl) && "callbackUrl",
    ].filter(Boolean);
    if (bad.length) throw new CardRailError("INVALID_REQUEST", `invalid: ${bad.join(", ")}`);
    const now = this.clock();
    const payId = `mock_tbc_${randomBytes(8).toString("hex")}`;
    const base = (this.opts.approvalBaseUrl ?? "http://localhost:4000/tbc-mock/approve").replace(/\/$/, "");
    const at = new Date(now).toISOString();
    const payment: CardPayment = {
      payId, orderRef, status: "created", amountTetri, capturedTetri: 0, refundedTetri: 0,
      approvalUrl: `${base}/${payId}`, returnUrl, callbackUrl, createdAt: at, updatedAt: at,
      history: [{ status: "created", at }],
    };
    this.payments.set(payId, { payment, expiresAtMs: now + (this.opts.approvalTimeoutSeconds ?? 900) * 1000 });
    if (this.opts.autoApprove) await this.approve(payId);
    return { payId, approvalUrl: payment.approvalUrl };
  }

  /** The user approves the hold on the approval page. Declined if a hold decline is set. */
  async approve(payId: string): Promise<CardStatus> {
    const { payment } = this.entry(payId);
    if (payment.status === "waiting_confirm") return payment.status;
    if (payment.status !== "created") throw new CardRailError("INVALID_STATE", `cannot approve a ${payment.status} payment`);
    if (this.takeDecline("hold", this.opts.declineHolds)) {
      payment.failureReason = "HOLD_DECLINED";
      this.move(payment, "failed", "hold declined by the bank (mock)");
    } else {
      this.move(payment, "waiting_confirm", "hold approved by the user");
    }
    return payment.status;
  }

  async getStatus(payId: string): Promise<CardStatus> {
    return this.entry(payId).payment.status;
  }

  async getPayment(payId: string): Promise<CardPayment> {
    return structuredClone(this.entry(payId).payment);
  }

  async capture(payId: string, amountTetri: number): Promise<CardStatus> {
    const { payment } = this.entry(payId);
    if (!isAmount(amountTetri)) throw new CardRailError("INVALID_REQUEST", "amountTetri must be a positive integer");
    if (payment.status === "succeeded" && payment.capturedTetri === amountTetri) return payment.status; // a retry
    if (payment.status !== "waiting_confirm") {
      throw new CardRailError("INVALID_STATE", `cannot capture a ${payment.status} payment`);
    }
    if (amountTetri > payment.amountTetri) {
      throw new CardRailError("INVALID_REQUEST", `capture ${amountTetri} is more than the hold ${payment.amountTetri}`);
    }
    if (this.takeDecline("capture", this.opts.declineCaptures)) {
      payment.failureReason = "CAPTURE_DECLINED";
      this.move(payment, "failed", "capture declined by the bank (mock); the hold is released");
    } else {
      payment.capturedTetri = amountTetri;
      const rest = payment.amountTetri - amountTetri;
      this.move(payment, "succeeded", rest > 0 ? `captured ${amountTetri}, released ${rest}` : `captured ${amountTetri}`);
    }
    return payment.status;
  }

  async cancel(payId: string, amountTetri?: number): Promise<CardStatus> {
    const { payment } = this.entry(payId);
    if (amountTetri !== undefined && !isAmount(amountTetri)) {
      throw new CardRailError("INVALID_REQUEST", "amountTetri must be a positive integer");
    }
    switch (payment.status) {
      case "created":
      case "waiting_confirm":
        if (amountTetri !== undefined && amountTetri !== payment.amountTetri) {
          throw new CardRailError("INVALID_REQUEST", "a hold is released whole; omit amountTetri");
        }
        this.move(payment, "returned", payment.status === "created" ? "hold request withdrawn" : "hold released");
        return payment.status;
      case "succeeded": {
        const left = payment.capturedTetri - payment.refundedTetri;
        const refund = amountTetri ?? left;
        if (refund > left) throw new CardRailError("INVALID_REQUEST", `refund ${refund} is more than the ${left} left`);
        payment.refundedTetri += refund;
        if (payment.refundedTetri === payment.capturedTetri) this.move(payment, "returned", `refunded ${refund}, nothing left`);
        else this.move(payment, "succeeded", `refunded ${refund}`);
        return payment.status;
      }
      case "returned":
        if (amountTetri === undefined) return payment.status; // a retry
        throw new CardRailError("INVALID_STATE", "the payment is already fully returned");
      default:
        throw new CardRailError("INVALID_STATE", `cannot cancel a ${payment.status} payment`);
    }
  }

  // ------------------------------------------------------------------ helpers

  /** Looks the payment up, first expiring it if it was never approved in time. */
  private entry(payId: string): Entry {
    const entry = typeof payId === "string" ? this.payments.get(payId) : undefined;
    if (!entry) throw new CardRailError("NOT_FOUND", `no payment ${payId}`);
    if (entry.payment.status === "created" && this.clock() >= entry.expiresAtMs) {
      this.move(entry.payment, "expired", "not approved in time");
    }
    return entry;
  }

  private takeDecline(kind: "hold" | "capture", always?: boolean): boolean {
    if (always) return true;
    if (this.nextDecline === kind || this.nextDecline === "any") {
      this.nextDecline = null;
      return true;
    }
    return false;
  }

  private move(payment: CardPayment, status: CardStatus, note: string): void {
    const at = new Date(this.clock()).toISOString();
    payment.status = status;
    payment.updatedAt = at;
    payment.history.push({ status, at, note });
    const notify = this.opts.notify ?? postCallback;
    Promise.resolve()
      .then(() => notify(payment.callbackUrl, payment.payId))
      .catch((e) => this.log(`callback to ${payment.callbackUrl} failed: ${(e as Error)?.message ?? e}`));
  }
}

/** The default callback: POST {"PaymentId": payId}, like a bank notification. */
async function postCallback(callbackUrl: string, payId: string): Promise<void> {
  const res = await fetch(callbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ PaymentId: payId }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}
