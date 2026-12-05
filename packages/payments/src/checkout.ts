// TBC Checkout (TBC E-Commerce) wire format, as developers.tbcbank.ge documents it under /v1/tpay.
// Shared by the HTTP client (client.ts) and the local emulator (emulator.ts). Amounts on the wire
// are decimal GEL (12.34); the card rail itself counts integer tetri.

export const TPAY = "/v1/tpay";

/** Payment statuses as TBC names them (GET /v1/tpay/payments/{payId}). */
export type TpayStatus =
  | "Created"
  | "Processing"
  | "Succeeded"
  | "Failed"
  | "Expired"
  | "WaitingConfirm"
  | "CancelPaymentProcessing"
  | "PaymentCompletionProcessing"
  | "Returned"
  | "PartialReturned";

/** The statuses after which TBC calls callbackUrl with {"PaymentId": payId} (TBC's e-commerce FAQ). */
export const CALLBACK_STATUSES: readonly TpayStatus[] = ["Succeeded", "Failed", "Expired", "WaitingConfirm"];

export type ResultCode =
  | "approved"
  | "decline_general"
  | "decline_expired_card"
  | "decline_suspected_fraud"
  | "decline_restricted_card"
  | "decline_invalid_card_number"
  | "decline_not_sufficient_funds"
  | "decline_card_not_effective"
  | "check_with_acquirer";

/** `methods` code for a card payment (PAN), on by default for every merchant. */
export const METHOD_CARD = 5;

export interface TpayAmount {
  currency: string;
  total: number;
  subtotal?: number;
  tax?: number;
  shipping?: number;
}

/** POST /v1/tpay/payments */
export interface CreatePaymentRequest {
  amount: TpayAmount;
  returnurl: string;
  callbackUrl?: string;
  preAuth?: boolean;
  language?: "KA" | "EN";
  merchantPaymentId?: string;
  expirationMinutes?: number;
  methods?: number[];
  description?: string;
  extra?: string;
  extra2?: string;
}

export interface TpayLink {
  uri: string;
  method: string;
  rel: string; // "self", or "approval_url": send the customer there (method REDIRECT)
}

export interface TpayMessages {
  httpStatusCode: number;
  developerMessage: string | null;
  userMessage: string | null;
}

export interface CreatePaymentResponse extends TpayMessages {
  payId: string;
  status: TpayStatus;
  currency: string;
  amount: number;
  links: TpayLink[];
  transactionId: string | null;
  preAuth: boolean;
  recId: string | null;
  expirationMinutes: number;
}

/** GET /v1/tpay/payments/{payId} */
export interface PaymentDetails extends TpayMessages {
  payId: string;
  status: TpayStatus;
  currency: string;
  amount: number;
  confirmedAmount: number; // pre-authorization: the amount completed (captured)
  returnedAmount: number;
  links: TpayLink[];
  transactionId: string | null;
  recurringCard: null;
  paymentMethod: number | null;
  RNN: string | null;
  extra: string | null;
  extra2: string | null;
  preAuth: boolean;
  initiator: "client" | "Merchant" | "None";
  resultCode: ResultCode | null;
  PaymentCardNumber: string | null;
  isBnpl: boolean;
}

/** POST /v1/tpay/payments/{payId}/completion */
export interface CompletionResponse extends TpayMessages {
  status: TpayStatus;
  amount: number;
  confirmedAmount: number;
}

/** Errors are application/problem+json. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  systemCode: string;
  resultCode?: ResultCode;
}

/** Integer tetri to decimal GEL, as TBC's amount fields take it. */
export const gelOf = (tetri: number): number => Math.round(tetri) / 100;

/** Decimal GEL from TBC to integer tetri. */
export const tetriOf = (gel: number): number => Math.round(gel * 100);

/** A positive (or, with zero, non-negative) GEL amount with at most two decimals. */
export function isGel(v: unknown, zero = false): v is number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || (!zero && v === 0) || v > 1e9) return false;
  return Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
}
