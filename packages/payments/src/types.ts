// The card rail (PROJECT_BRIEF §8.2). On register_mandate the auction puts a hold on the user's
// card for the mandate's buying power; on a win it captures the invoice total; on a loss or expiry
// it releases the hold; on a refund it returns captured money. Amounts are integer tetri.
// Chosen by TBC_MODE: TbcCheckout, an HTTP client in TBC Checkout's API, against the local TBC
// emulator (emulator, the default) or a TBC test host (sandbox); or TbcMock, in process (mock).

/**
 * created          the hold was requested; the user has not approved it yet
 * waiting_confirm  the user approved: the money is held and waits for a capture
 * succeeded        captured (it may have been partly refunded since; see refundedTetri)
 * failed           the bank declined the hold or the capture
 * expired          the user did not approve the hold in time
 * returned         the hold was released, or the capture was refunded in full
 */
export type CardStatus = "created" | "waiting_confirm" | "succeeded" | "failed" | "expired" | "returned";

/** Which step a test decline hits: the user's approval of the hold, the capture, or the next of either. */
export type DeclineKind = "hold" | "capture" | "any";

export const FINAL_STATUSES: readonly CardStatus[] = ["failed", "expired", "returned"];

export interface Hold {
  payId: string;
  approvalUrl: string; // the user opens this to approve the hold
}

export interface CardPayment {
  payId: string;
  orderRef: string;
  status: CardStatus;
  amountTetri: number;   // the hold
  capturedTetri: number; // 0 until captured
  refundedTetri: number;
  approvalUrl: string;
  returnUrl: string;
  callbackUrl: string;
  failureReason?: "HOLD_DECLINED" | "CAPTURE_DECLINED";
  createdAt: string;
  updatedAt: string;
  history: { status: CardStatus; at: string; note?: string }[]; // every state change, oldest first
}

export interface CardRail {
  readonly mode: "mock" | "emulator" | "sandbox";
  /** Asks for a hold (pre-authorization). The bank calls callbackUrl with the payId on every change. */
  createHold(amountTetri: number, orderRef: string, returnUrl: string, callbackUrl: string): Promise<Hold>;
  getStatus(payId: string): Promise<CardStatus>;
  getPayment(payId: string): Promise<CardPayment>;
  /** Captures all or part of an approved hold; the rest of the hold is released. */
  capture(payId: string, amountTetri: number): Promise<CardStatus>;
  /**
   * Before a capture: releases the whole hold (amountTetri, if given, must equal the hold).
   * After a capture: refunds amountTetri (default: everything not yet refunded).
   */
  cancel(payId: string, amountTetri?: number): Promise<CardStatus>;
  /** Test control, mock and emulator only: the next hold approval or capture is declined. */
  declineNext?(kind?: DeclineKind): void | Promise<void>;
}

export type CardRailErrorCode = "NOT_FOUND" | "INVALID_STATE" | "INVALID_REQUEST" | "UNAVAILABLE";

/** The auction maps UNAVAILABLE to TBC_UNAVAILABLE (503); the others are its own bugs or races. */
export class CardRailError extends Error {
  constructor(readonly code: CardRailErrorCode, message: string) {
    super(message);
    this.name = "CardRailError";
  }
}
