// Values shared by the Solana program, the auction and the agent (apps/auction/API.md §1).
// Python mirror: python/autobroker_shared/chain.py.
import { createHash } from "node:crypto";

export const USDC_DECIMALS = 6;
export const MANDATE_SEED = "mandate"; // Mandate PDA: ["mandate", user, mandate_id]
export const BID_SEED = "bid";         // BidAuth PDA: ["bid", mandate, lotIdHash]

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** sha256(utf8(lotId)): the BidAuth seed and LotSettled.lot_id_hash. */
export const lotIdHash = (lotId: string): Uint8Array => new Uint8Array(sha256(lotId));
export const lotIdHashHex = (lotId: string): string => sha256(lotId).toString("hex");

/** sha256(utf8(orderId)): settle_lot's payment_ref on both rails. */
export const paymentRef = (orderId: string): Uint8Array => new Uint8Array(sha256(orderId));
export const paymentRefHex = (orderId: string): string => sha256(orderId).toString("hex");
