"""Values shared by the Solana program, the auction and the agent. Mirror of src/chain.ts."""
import hashlib

USDC_DECIMALS = 6
MANDATE_SEED = "mandate"  # Mandate PDA: ["mandate", user, mandate_id]
BID_SEED = "bid"          # BidAuth PDA: ["bid", mandate, lotIdHash]


def lot_id_hash(lot_id: str) -> bytes:
    """sha256(utf8(lotId)): the BidAuth seed and LotSettled.lot_id_hash."""
    return hashlib.sha256(lot_id.encode("utf-8")).digest()


def lot_id_hash_hex(lot_id: str) -> str:
    return lot_id_hash(lot_id).hex()


def payment_ref(order_id: str) -> bytes:
    """sha256(utf8(orderId)): settle_lot's payment_ref on both rails."""
    return hashlib.sha256(order_id.encode("utf-8")).digest()


def payment_ref_hex(order_id: str) -> str:
    return payment_ref(order_id).hex()
