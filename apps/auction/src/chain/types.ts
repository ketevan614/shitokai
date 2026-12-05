// What the auction needs from the Mandate Vault program. Two implementations: DevnetChain (the
// real program) and MockChain (API.md §9 chain mock mode, and the tests).
import type { Rail } from "@autobroker/shared";

/** The on-chain Mandate account. Amounts are test-USDC base units. */
export interface MandateInfo {
  address: string;
  user: string;
  agent: string;
  merchant: string;
  mint: string;
  rail: Rail;
  totalCap: bigint;
  maxPerLot: bigint;
  spent: bigint;
  reserved: bigint;
  maxLots: number;
  lotsWon: number;
  expiresAt: number; // unix seconds
  revoked: boolean;
}

export type BidAuthStatus = "active" | "released" | "settled";

export interface BidAuthInfo {
  amount: bigint;
  status: BidAuthStatus;
}

/** What a settle_lot transaction must show for pay_order (API.md §4). Hashes in hex. */
export interface ExpectedSettlement {
  mandate: string;
  lotIdHash: string;
  paymentRef: string;
  finalAmount: bigint;
  merchant: string;
}

export type PaymentTxInvalidReason =
  | "TX_FAILED" | "WRONG_PROGRAM" | "NO_SETTLE_EVENT" | "WRONG_MANDATE" | "WRONG_LOT"
  | "WRONG_PAYMENT_REF" | "AMOUNT_MISMATCH" | "WRONG_MERCHANT";

export type SettlementCheck =
  | { ok: true }
  | { ok: false; notFound: true }
  | { ok: false; notFound?: false; reason: PaymentTxInvalidReason };

export interface Chain {
  readonly mode: "devnet" | "mock";
  /** The auction's merchant public key. */
  readonly merchant: string;
  /** The merchant's test-USDC token account, where settle_lot pays. */
  readonly merchantTokenAccount: string;
  readonly mint: string;
  /** null when the address is not a Mandate account of the program. Throws CHAIN_UNAVAILABLE. */
  getMandate(address: string): Promise<MandateInfo | null>;
  /** The BidAuth for (mandate, lotId), or null if there is none. */
  getBidAuth(mandate: string, lotId: string): Promise<BidAuthInfo | null>;
  /** Merchant-signed release_bid. Returns the signature, or null when nothing was released. */
  releaseBid(mandate: string, lotId: string): Promise<string | null>;
  /**
   * Merchant-signed record_refund: lowers the mandate's `spent` (Solana rail: also sends the test
   * USDC back to the vault). Used after a declined card capture and for refunds. Returns the signature.
   */
  recordRefund(mandate: string, amount: bigint): Promise<string>;
  /** Checks the agent's settle_lot transaction against the invoice. */
  checkSettlement(txSig: string, expected: ExpectedSettlement): Promise<SettlementCheck>;
}

/** Same rule as the program: expired when now >= expires_at. */
export function isMandateActive(m: MandateInfo, nowMs: number): boolean {
  return !m.revoked && Math.floor(nowMs / 1000) < m.expiresAt;
}

/** (total_cap − spent − reserved) in whole US cents, floored. */
export function buyingPowerUsd(m: MandateInfo): number {
  const free = m.totalCap - m.spent - m.reserved;
  return free > 0n ? Number(free / 10_000n) : 0;
}

export interface SettledEvent {
  mandate: string;
  lotIdHash: string;
  paymentRef: string;
  finalAmount: bigint;
  merchant: string;
}

/**
 * The pay_order verdict for a fetched transaction. Reasons are checked in the order API.md lists
 * them. With several LotSettled events, one that matches is enough.
 */
export function judgeSettlement(
  tx: { failed: boolean; programInvoked: boolean; events: SettledEvent[] },
  expected: ExpectedSettlement,
): SettlementCheck {
  if (tx.failed) return { ok: false, reason: "TX_FAILED" };
  if (!tx.programInvoked) return { ok: false, reason: "WRONG_PROGRAM" };
  if (tx.events.length === 0) return { ok: false, reason: "NO_SETTLE_EVENT" };
  let first: PaymentTxInvalidReason | undefined;
  for (const e of tx.events) {
    const reason: PaymentTxInvalidReason | undefined =
      e.mandate !== expected.mandate ? "WRONG_MANDATE"
      : e.lotIdHash !== expected.lotIdHash ? "WRONG_LOT"
      : e.paymentRef !== expected.paymentRef ? "WRONG_PAYMENT_REF"
      : e.finalAmount !== expected.finalAmount ? "AMOUNT_MISMATCH"
      : e.merchant !== expected.merchant ? "WRONG_MERCHANT"
      : undefined;
    if (!reason) return { ok: true };
    first ??= reason;
  }
  return { ok: false, reason: first! };
}
