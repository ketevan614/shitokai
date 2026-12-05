// Error codes and HTTP statuses of API.md §8. The body is always
// { "error": { "code", "message", "details"? } }.
import type { AuctionErrorCode } from "@autobroker/shared";

export const HTTP_STATUS: Record<AuctionErrorCode, number> = {
  SIGNATURE_MISSING: 401,
  REQUEST_EXPIRED: 401,
  SIGNATURE_INVALID: 401,
  NONCE_REUSED: 401,
  AGENT_NOT_IN_MANDATE: 403,
  WRONG_MERCHANT: 403,
  MANDATE_INACTIVE: 403,
  MANDATE_MISMATCH: 403,
  NOT_YOUR_RESOURCE: 403,
  VALIDATION_FAILED: 400,
  LOT_NOT_FOUND: 404,
  BID_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  MANDATE_NOT_FOUND: 404,
  MANDATE_NOT_REGISTERED: 409,
  MANDATE_NOT_READY: 409,
  RAIL_MISMATCH: 409,
  LOT_CLOSED: 409,
  BID_TOO_LOW: 422,
  BID_AUTH_MISSING: 403,
  BID_AUTH_TOO_LOW: 403,
  PAYMENT_REQUIRED: 402,
  PAYMENT_TX_NOT_FOUND: 409,
  PAYMENT_TX_INVALID: 422,
  PAYMENT_TX_REUSED: 409,
  ORDER_NOT_PAYABLE: 409,
  ORDER_NOT_PAID: 409,
  REFUND_ALREADY_OPEN: 409,
  CHAIN_UNAVAILABLE: 503,
  TBC_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export class AuctionError extends Error {
  constructor(
    readonly code: AuctionErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AuctionError";
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toBody(): { error: { code: AuctionErrorCode; message: string; details?: Record<string, unknown> } } {
    return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
  }
}

/** VALIDATION_FAILED with `details.fields`. */
export function invalid(fields: string[], message = `invalid: ${fields.join(", ")}`): AuctionError {
  return new AuctionError("VALIDATION_FAILED", message, { fields });
}
