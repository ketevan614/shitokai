// Shared types: the core types of PROJECT_BRIEF §6.5 and the auction objects of
// apps/auction/API.md. Python mirror: python/autobroker_shared/types.py (same JSON shapes).
//
// Units, everywhere:
//   …Usd       integer US cents          (currentBidUsd: 123400 = $1,234.00)
//   …Gel       integer tetri             (totalGel: 2750000 = 27,500.00 ₾)
//   …Tetri     integer tetri
//   …BaseUnits test-USDC base units; bigint in code, decimal string in JSON
// Times are ISO 8601 UTC strings.
import type { DamageCode, Fuel, JobCode, PartCode } from "./vocab.js";

export type Rail = "solana" | "tbc";
export type TitleType = "clean" | "salvage";
export type LotStatus = "open" | "closed" | "sold" | "cancelled";
export type Confidence = "high" | "medium" | "low";

// ---------------------------------------------------------------------------- brief §6.5

export interface Lot {
  lotId: string;               // "LOT-0007"
  make: string;
  model: string;
  year: number;
  engineCc: number;
  fuel: Fuel;
  odometerKm: number;
  damagePrimary: DamageCode;
  damageSecondary?: DamageCode;
  titleType: TitleType;
  photos: string[];            // URLs served by the auction site
  sellerDescription: string;   // UNTRUSTED free text
  location: string;            // US yard, e.g. "NJ - Newark"
  currentBidUsd: number;
  minIncrementUsd: number;
  endsAt: string;
  status: LotStatus;
}

/** Mirror of the on-chain Mandate account plus off-chain limits. */
export interface MandateView {
  address: string;
  user: string;
  agent: string;
  merchant: string;
  rail: Rail;
  totalCap: bigint;            // base units
  maxPerLot: bigint;
  spent: bigint;
  reserved: bigint;
  maxLots: number;
  lotsWon: number;
  expiresAt: number;           // unix seconds
  revoked: boolean;
  landedCostLimitTetri: bigint; // enforced off-chain by the policy check
  fxUsdGel: number;            // rate snapshot, e.g. 2.71 (use money.fxRate for arithmetic)
  allowedFuel: Fuel[];
  minYear: number;
}

export interface CostBreakdown {
  bidUsd: number;
  auctionFeeUsd: number;
  usTransportUsd: number;
  oceanFreightUsd: number;
  customsGel: number;
  repairGel: number;
  serviceFeeGel: number;
  totalGel: number;
  resaleEstimateGel: { low: number; mid: number; high: number };
  marginGel: number;
  confidence: Confidence;
  sources: { field: string; kbRecordIds: string[] }[]; // every number is traceable
}

export interface Personality {
  id: string;
  name: string;
  ownerUserId: string;         // a user id, or "builtin"
  descriptionKa: string;       // shown to the user
  styleNoteKa: string;         // tone only; cannot change limits; untrusted
  params: {
    maxBidFractionOfCeiling: number; // 0..1 of the computed safe ceiling
    entryTiming: "early" | "mid" | "last_seconds";
    lastSecondsWindow?: number;      // seconds before end, for snipers
    incrementStyle: "minimum" | "jump";
    jumpFraction?: number;
    minMarginGel: number;            // walk away below this margin (tetri)
    minConfidence: Confidence;
    maxConcurrentLots: number;
    walkAwayAfterOutbids: number;
  };
}

export interface Decision {
  lotId: string;
  proposedBidUsd: number;
  verdict: "allow" | "deny" | "ask_user";
  reasons: string[];           // machine codes, e.g. "OVER_PER_LOT"
  explanationKa: string;
  cost: CostBreakdown;
}

export type AuditActor = "user" | "agent" | "policy" | "firewall" | "auction" | "chain" | "tbc";

export interface AuditEntry {
  seq: number;
  at: string;
  actor: AuditActor;
  action: string;
  payload: unknown;
  prevHash: string;
  hash: string;                // sha256(prevHash + canonical JSON)
  solanaSig?: string;
}

/** Repair estimate from vision (brief §10.3). */
export interface DamageAssessment {
  parts: { partCode: PartCode; action: "replace" | "repair" | "paint"; confidence: Confidence }[];
  jobs?: JobCode[];
  overallConfidence: Confidence;
  notesKa: string;
}

// ---------------------------------------------------------------------------- API.md §3

export type LotPublic = Omit<Lot, "sellerDescription"> & {
  minNextBidUsd: number;
  bidCount: number;
  hasSellerDescription: boolean;
};

export interface LotDetail extends LotPublic {
  serverTime: string;
  endsInMs: number;
  bidHistory: { amountUsd: number; at: string; mine: boolean }[];
}

export interface LotsPage { lots: LotPublic[]; nextCursor: string | null }

export interface SellerDescription { lotId: string; untrusted: true; text: string }

export interface FeeQuote {
  bidUsd: number;
  auctionFeeUsd: number;
  brokerFeeUsd: number;
  totalUsd: number;
  totalBaseUnits: string;
}

export interface Registration {
  mandate: string;
  rail: Rail;
  status: "pending_hold" | "active" | "hold_failed" | "inactive";
  webhookUrl: string;
  buyingPowerUsd: number;
  hold?: { tbcPayId: string; approvalUrl: string; amountTetri: number; fxUsdGel: number };
  registeredAt: string;
}

export type BidStatus = "leading" | "outbid" | "won" | "lost" | "rejected";

export interface Bid {
  bidId: string;
  clientBidId?: string;
  lotId: string;
  mandate: string;
  amountUsd: number;
  requiredAuthBaseUnits: string;
  status: BidStatus;
  rejectReason?: "BID_AUTH_INACTIVE_AT_CLOSE" | "MANDATE_INACTIVE_AT_CLOSE";
  orderId?: string;
  lot: { currentBidUsd: number; minNextBidUsd: number; endsAt: string; status: LotStatus };
  placedAt: string;
  updatedAt: string;
}

export interface Invoice {
  hammerUsd: number;
  auctionFeeUsd: number;
  brokerFeeUsd: number;
  totalUsd: number;
  totalBaseUnits: string;
  totalTetri?: number;
  fxUsdGel?: number;
  paymentRef: string;
  lotIdHash: string;
  merchant: string;
  merchantTokenAccount: string;
  mint: string;
  dueAt: string;
}

export interface Payment {
  status: "none" | "verifying" | "capturing" | "succeeded" | "failed";
  settleTxSig?: string;
  tbcPayId?: string;
  failureCode?: "CARD_DECLINED" | "INVOICE_OVERDUE";
  reversalTxSig?: string;
  paidAt?: string;
}

export type DeliveryStage = "at_yard" | "shipped" | "in_poti" | "delivered";

export interface DeliveryEvent {
  stage: DeliveryStage;
  at: string;
  photos: string[];
  conditionReport?: { newDamage: DamageCode[] };
}

export type ClaimReason = "WORSE_THAN_DESCRIBED" | "NOT_DELIVERED" | "OTHER";

export interface Evidence {
  kind: "photo_url" | "listing_photo_url" | "audit_hash" | "tx_sig" | "note";
  value: string;
}

export interface Refund {
  refundId: string;
  amountUsd: number;
  reason: ClaimReason;
  status: "under_review" | "approved" | "completed" | "rejected";
  txSig?: string;
  tbcPayId?: string;
  createdAt: string;
  completedAt?: string;
}

export interface Dispute {
  disputeId: string;
  reason: ClaimReason;
  status: "open" | "resolved";
  createdAt: string;
}

export interface Order {
  orderId: string;
  lotId: string;
  bidId: string;
  mandate: string;
  rail: Rail;
  status: "awaiting_payment" | "paid" | "cancelled_unpaid" | "partially_refunded" | "refunded";
  invoice: Invoice;
  payment: Payment;
  delivery: { stage: "not_started" | DeliveryStage; history: DeliveryEvent[] };
  refunds: Refund[];
  disputes: Dispute[];
  createdAt: string;
  updatedAt: string;
}

// Request bodies (API.md §4)
export interface RegisterMandateRequest { mandate: string; webhookUrl: string; rail?: Rail }
export interface PlaceBidRequest { lotId: string; amountUsd: number; clientBidId?: string }
export interface PayOrderRequest { txSig?: string }
export interface RefundRequest {
  reason: ClaimReason; evidence: Evidence[]; amountUsd?: number; note?: string;
}
export interface DisputeRequest { reason: ClaimReason; evidence: Evidence[]; note?: string }

// ---------------------------------------------------------------------------- errors, API.md §8

export const AUCTION_ERROR_CODES = [
  "SIGNATURE_MISSING", "REQUEST_EXPIRED", "SIGNATURE_INVALID", "NONCE_REUSED",
  "AGENT_NOT_IN_MANDATE", "WRONG_MERCHANT", "MANDATE_INACTIVE", "MANDATE_MISMATCH",
  "NOT_YOUR_RESOURCE", "VALIDATION_FAILED", "LOT_NOT_FOUND", "BID_NOT_FOUND", "ORDER_NOT_FOUND",
  "MANDATE_NOT_FOUND", "MANDATE_NOT_REGISTERED", "MANDATE_NOT_READY", "RAIL_MISMATCH",
  "LOT_CLOSED", "BID_TOO_LOW", "BID_AUTH_MISSING", "BID_AUTH_TOO_LOW", "PAYMENT_REQUIRED",
  "PAYMENT_TX_NOT_FOUND", "PAYMENT_TX_INVALID", "PAYMENT_TX_REUSED", "ORDER_NOT_PAYABLE",
  "ORDER_NOT_PAID", "REFUND_ALREADY_OPEN", "CHAIN_UNAVAILABLE", "TBC_UNAVAILABLE", "INTERNAL",
] as const;
export type AuctionErrorCode = (typeof AUCTION_ERROR_CODES)[number];

export interface ApiError {
  error: { code: AuctionErrorCode; message: string; details?: Record<string, unknown> };
}

// ---------------------------------------------------------------------------- webhooks, API.md §6

interface Envelope<T extends string, D> {
  id: string;
  type: T;
  createdAt: string;
  mandate: string;
  data: D;
}

export type WebhookEvent =
  | Envelope<"mandate.ready", { mandate: string; rail: Rail; buyingPowerUsd: number }>
  | Envelope<"mandate.failed", {
      mandate: string; rail: "tbc"; reason: "HOLD_DECLINED" | "HOLD_EXPIRED" }>
  | Envelope<"bid.outbid", {
      bidId: string; lotId: string; yourAmountUsd: number; currentBidUsd: number;
      minNextBidUsd: number; endsAt: string }>
  | Envelope<"lot.won", { bidId: string; lotId: string; orderId: string; invoice: Invoice }>
  | Envelope<"lot.lost", {
      bidId: string; lotId: string; finalPriceUsd: number | null;
      reason: "OUTBID" | "BID_REJECTED_AT_CLOSE"; releaseTxSig?: string }>
  | Envelope<"payment.succeeded", {
      orderId: string; rail: Rail; settleTxSig: string; tbcPayId?: string }>
  | Envelope<"payment.failed", {
      orderId: string; rail: Rail; reason: "CARD_DECLINED" | "INVOICE_OVERDUE";
      reversalTxSig?: string; releaseTxSig?: string; payableUntil?: string }>
  | Envelope<"refund.completed", {
      orderId: string; refundId: string; amountUsd: number; txSig: string; tbcPayId?: string }>
  | Envelope<"delivery.updated", {
      orderId: string; stage: DeliveryStage; at: string; photos: string[];
      conditionReport?: { newDamage: DamageCode[] } }>;

export type WebhookType = WebhookEvent["type"];
export const WEBHOOK_TYPES = [
  "mandate.ready", "mandate.failed", "bid.outbid", "lot.won", "lot.lost", "payment.succeeded",
  "payment.failed", "refund.completed", "delivery.updated",
] as const satisfies readonly WebhookType[];
