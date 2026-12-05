"""Auction client interface shared by the MOCK auction (mock.py) and the REAL MCP client (mcp_client.py).

The contract is apps/auction/API.md (v1); the models below mirror its section 3.

Units: `...Usd` = integer USD cents. `...BaseUnits` = test-USDC base units as a decimal string
(1 cent = 10,000 base units). `...Tetri` = integer tetri. Times: ISO 8601 UTC with milliseconds
and a trailing Z.
"""
from __future__ import annotations

from typing import Any, Literal, Protocol, runtime_checkable

from pydantic import BaseModel, Field

from ..models import Lot

# Tools the planning model may call. place_bid stays behind the policy check and
# get_seller_description goes only to the firewall: neither is ever listed here.
READ_TOOLS = {"search_lots", "get_lot", "get_bid_status", "get_order", "quote_fees"}

# Lot fields that are untrusted free text. Never forwarded to the planning model.
UNTRUSTED_LOT_FIELDS = ("sellerDescription",)

RailName = Literal["solana", "tbc"]
LotStatus = Literal["open", "closed", "sold", "cancelled"]
DeliveryStage = Literal["at_yard", "shipped", "in_poti", "delivered"]
ClaimReason = Literal["WORSE_THAN_DESCRIBED", "NOT_DELIVERED", "OTHER"]


class AuctionError(Exception):
    """An error answered by the auction.

    Server body: {"error": {"code": "...", "message": "...", "details": {...}}} (details optional).
    """

    def __init__(
        self, code: str, message: str = "", http: int | None = None, details: dict | None = None
    ) -> None:
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code
        self.message = message
        self.http = http
        self.details: dict[str, Any] = dict(details or {})

    @classmethod
    def from_body(cls, body: Any, http: int | None = None) -> "AuctionError":
        err = body.get("error") if isinstance(body, dict) else None
        if isinstance(err, dict):
            details = err.get("details")
            return cls(str(err.get("code", "UNKNOWN")), str(err.get("message", "")), http,
                       details if isinstance(details, dict) else None)
        return cls("UNKNOWN", str(body)[:300], http)


class LotPublic(Lot):
    """A lot as search_lots returns it. `sellerDescription` is never sent and stays ""."""

    minNextBidUsd: int  # lowest amount place_bid accepts right now
    bidCount: int = 0
    hasSellerDescription: bool = False


class BidHistoryEntry(BaseModel):
    amountUsd: int
    at: str
    mine: bool = False  # placed by the client's mandate


class LotDetail(LotPublic):
    serverTime: str
    endsInMs: int  # 0 once ended
    bidHistory: list[BidHistoryEntry] = Field(default_factory=list)  # newest first, at most 20


class FeeQuote(BaseModel):
    bidUsd: int
    auctionFeeUsd: int
    brokerFeeUsd: int
    totalUsd: int  # the invoice total if you win at bidUsd
    totalBaseUnits: str  # the minimum BidAuth amount for this bid


class RegistrationHold(BaseModel):
    tbcPayId: str
    approvalUrl: str
    amountTetri: int
    fxUsdGel: float


class Registration(BaseModel):
    mandate: str
    rail: RailName
    status: Literal["pending_hold", "active", "hold_failed", "inactive"]
    webhookUrl: str
    buyingPowerUsd: int
    hold: RegistrationHold | None = None  # card rail only
    registeredAt: str


class BidLot(BaseModel):
    currentBidUsd: int
    minNextBidUsd: int
    endsAt: str
    status: LotStatus


class Bid(BaseModel):
    bidId: str
    clientBidId: str | None = None
    lotId: str
    mandate: str
    amountUsd: int
    requiredAuthBaseUnits: str  # what the BidAuth had to cover for this bid
    status: Literal["leading", "outbid", "won", "lost", "rejected"]
    rejectReason: Literal["BID_AUTH_INACTIVE_AT_CLOSE", "MANDATE_INACTIVE_AT_CLOSE"] | None = None
    orderId: str | None = None  # set when status = "won"
    lot: BidLot
    placedAt: str
    updatedAt: str


class Invoice(BaseModel):
    hammerUsd: int  # the winning bid
    auctionFeeUsd: int
    brokerFeeUsd: int
    totalUsd: int
    totalBaseUnits: str  # final_amount for settle_lot
    totalTetri: int | None = None  # card rail
    fxUsdGel: float | None = None  # card rail
    paymentRef: str  # hex sha256(orderId); payment_ref for settle_lot
    lotIdHash: str  # hex sha256(lotId); the BidAuth seed
    merchant: str
    merchantTokenAccount: str
    mint: str
    dueAt: str  # pay before this, or the order is cancelled


class Payment(BaseModel):
    status: Literal["none", "verifying", "capturing", "succeeded", "failed"] = "none"
    settleTxSig: str | None = None
    tbcPayId: str | None = None
    failureCode: Literal["CARD_DECLINED", "INVOICE_OVERDUE"] | None = None
    reversalTxSig: str | None = None
    paidAt: str | None = None


class ConditionReport(BaseModel):
    newDamage: list[str] = Field(default_factory=list)  # DAMAGE_CODES found on delivery


class DeliveryEvent(BaseModel):
    stage: DeliveryStage
    at: str
    photos: list[str] = Field(default_factory=list)
    conditionReport: ConditionReport | None = None


class Delivery(BaseModel):
    stage: Literal["not_started", "at_yard", "shipped", "in_poti", "delivered"] = "not_started"
    history: list[DeliveryEvent] = Field(default_factory=list)


class Evidence(BaseModel):
    kind: Literal["photo_url", "listing_photo_url", "audit_hash", "tx_sig", "note"]
    value: str = Field(max_length=500)


class Refund(BaseModel):
    refundId: str
    amountUsd: int
    reason: ClaimReason
    status: Literal["under_review", "approved", "completed", "rejected"]
    txSig: str | None = None
    tbcPayId: str | None = None
    createdAt: str
    completedAt: str | None = None


class Dispute(BaseModel):
    disputeId: str
    reason: ClaimReason
    status: Literal["open", "resolved"]
    createdAt: str


class Order(BaseModel):
    orderId: str
    lotId: str
    bidId: str
    mandate: str  # the mandate that paid (or won, until paid)
    rail: RailName
    status: Literal["awaiting_payment", "paid", "cancelled_unpaid", "partially_refunded", "refunded"]
    invoice: Invoice
    payment: Payment = Field(default_factory=Payment)
    delivery: Delivery = Field(default_factory=Delivery)
    refunds: list[Refund] = Field(default_factory=list)
    disputes: list[Dispute] = Field(default_factory=list)
    createdAt: str
    updatedAt: str


class AuctionEvent(BaseModel):
    """Webhook envelope (API.md section 6). An event is a hint: re-fetch state before acting.

    Types: mandate.ready, mandate.failed, bid.outbid, lot.won, lot.lost, payment.succeeded,
    payment.failed, refund.completed, delivery.updated.
    """

    id: str
    type: str
    createdAt: str
    mandate: str
    data: dict[str, Any] = Field(default_factory=dict)


@runtime_checkable
class AuctionClient(Protocol):
    """What the agent needs from an auction. All methods are async.

    A client is bound to ONE mandate (attribute `mandate`, may be None for catalog-only use):
    place_bid, get_bid_status, orders, payment, refunds and registration act for that mandate.

    Not part of the protocol (mock only): `poll_events()`, `tick()`, `reset()`, admin helpers and
    `final_price_history(make, model) -> list[int]`. Callers that want price history from any
    client should use `getattr(client, "final_price_history", lambda make, model: [])(make, model)`:
    the safe default is an empty list (no history known).
    """

    mandate: str | None

    async def search_lots(
        self,
        make: str | None = None,
        model: str | None = None,
        year_from: int | None = None,
        year_to: int | None = None,
        fuel: str | None = None,
        max_bid_usd: int | None = None,
        status: str | None = "open",
        limit: int | None = None,
    ) -> list[LotPublic]: ...

    async def get_lot(self, lot_id: str) -> LotDetail: ...

    async def get_seller_description(self, lot_id: str) -> str:
        """UNTRUSTED seller text. Only the firewall calls this; never pass it to the planning model."""
        ...

    async def quote_fees(self, bid_usd: int) -> FeeQuote: ...

    async def register_mandate(
        self, mandate: str, webhook_url: str, rail: str | None = None
    ) -> Registration: ...

    async def get_mandate_registration(self, mandate: str) -> Registration: ...

    async def place_bid(
        self, lot_id: str, amount_usd: int, client_bid_id: str | None = None
    ) -> Bid: ...

    async def get_bid_status(self, bid_id: str) -> Bid: ...

    async def get_order(self, order_id: str) -> Order: ...

    async def pay_order(self, order_id: str, tx_sig: str | None = None) -> Order:
        """Without tx_sig: raises AuctionError PAYMENT_REQUIRED with details["invoice"]."""
        ...

    async def request_refund(
        self,
        order_id: str,
        reason: str,
        evidence: list[Evidence],
        amount_usd: int | None = None,
        note: str | None = None,
    ) -> Refund: ...

    async def open_dispute(
        self, order_id: str, reason: str, evidence: list[Evidence], note: str | None = None
    ) -> Dispute: ...

    async def read_tool_definitions(self) -> list[dict]:
        """Anthropic tool definitions for READ_TOOLS only."""
        ...

    async def call_read_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        """Run one READ tool with the arguments the model produced (API.md names: lotId, bidUsd, ...).

        Returns the REST-shaped JSON body with untrusted lot text stripped. Raises
        AuctionError("TOOL_NOT_ALLOWED") for any name outside READ_TOOLS.
        """
        ...


def sanitize_lot(lot: Lot | dict) -> dict:
    """The lot as a JSON-safe dict WITHOUT `sellerDescription`.

    Seller free text is untrusted (it can carry injected instructions) and must never reach the
    planning model. No time math is added here.
    """
    data = lot.model_dump(mode="json") if isinstance(lot, Lot) else dict(lot)
    for field in UNTRUSTED_LOT_FIELDS:
        data.pop(field, None)
    return data


def sanitize_payload(value: Any) -> Any:
    """Drop untrusted lot fields anywhere inside a JSON-like value (used on raw tool results)."""
    if isinstance(value, dict):
        return {k: sanitize_payload(v) for k, v in value.items() if k not in UNTRUSTED_LOT_FIELDS}
    if isinstance(value, list):
        return [sanitize_payload(v) for v in value]
    return value


def as_evidence(items: list[Evidence] | list[dict] | None) -> list[Evidence]:
    """Validate evidence (at most 20 items, notes at most 500 characters)."""
    try:
        out = [e if isinstance(e, Evidence) else Evidence.model_validate(e) for e in items or []]
    except Exception as exc:
        raise AuctionError("VALIDATION_FAILED", "bad evidence item", 400,
                           {"fields": ["evidence"]}) from exc
    if len(out) > 20:
        raise AuctionError("VALIDATION_FAILED", "at most 20 evidence items", 400,
                           {"fields": ["evidence"]})
    return out
