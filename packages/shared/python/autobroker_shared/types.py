"""Shared types, mirror of packages/shared/src/types.ts (brief §6.5 and apps/auction/API.md).

Python attributes are snake_case; JSON is camelCase, exactly as the TS side sends it.
Parse with `Model.model_validate(data)` (or `model_validate_json`), and serialize with
`to_json(model)`.

Units: ...Usd = integer US cents, ...Gel / ...Tetri = integer tetri, ...BaseUnits =
test-USDC base units (int here, decimal string in JSON). Times are ISO 8601 UTC strings.
"""
from __future__ import annotations

from typing import Annotated, Any, Literal, Union, get_args

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, PlainSerializer, TypeAdapter
from pydantic.alias_generators import to_camel

from .vocab import DamageCode, Fuel, JobCode, PartCode


def _to_int(v: Any) -> int:
    if isinstance(v, bool):
        raise ValueError("expected an integer")
    if isinstance(v, int):
        return v
    if isinstance(v, str) and v.isascii() and v.isdigit():
        return int(v)
    raise ValueError("expected a decimal string or an integer")


# bigint in TS, a decimal string in JSON, int in Python.
BigIntStr = Annotated[int, BeforeValidator(_to_int), PlainSerializer(str, return_type=str)]


class Model(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


def to_json(model: BaseModel) -> dict[str, Any]:
    """camelCase JSON-ready dict. Leaves out optional fields that were never set."""
    return model.model_dump(by_alias=True, exclude_unset=True, mode="json")


Rail = Literal["solana", "tbc"]
TitleType = Literal["clean", "salvage"]
LotStatus = Literal["open", "closed", "sold", "cancelled"]
Confidence = Literal["high", "medium", "low"]

# ------------------------------------------------------------------------------ brief §6.5


class LotBase(Model):
    lot_id: str
    make: str
    model: str
    year: int
    engine_cc: int
    fuel: Fuel
    odometer_km: int
    damage_primary: DamageCode
    damage_secondary: DamageCode | None = None
    title_type: TitleType
    photos: list[str]
    location: str
    current_bid_usd: int
    min_increment_usd: int
    ends_at: str
    status: LotStatus


class Lot(LotBase):
    seller_description: str  # UNTRUSTED free text


class MandateView(Model):
    address: str
    user: str
    agent: str
    merchant: str
    rail: Rail
    total_cap: BigIntStr
    max_per_lot: BigIntStr
    spent: BigIntStr
    reserved: BigIntStr
    max_lots: int
    lots_won: int
    expires_at: int  # unix seconds
    revoked: bool
    landed_cost_limit_tetri: BigIntStr
    fx_usd_gel: float  # snapshot; use money.fx_rate() for arithmetic
    allowed_fuel: list[Fuel]
    min_year: int


class GelRange(Model):
    low: int
    mid: int
    high: int


class CostSource(Model):
    field: str
    kb_record_ids: list[str]


class CostBreakdown(Model):
    bid_usd: int
    auction_fee_usd: int
    us_transport_usd: int
    ocean_freight_usd: int
    customs_gel: int
    repair_gel: int
    service_fee_gel: int
    total_gel: int
    resale_estimate_gel: GelRange
    margin_gel: int
    confidence: Confidence
    sources: list[CostSource]


class PersonalityParams(Model):
    max_bid_fraction_of_ceiling: float = Field(ge=0, le=1)
    entry_timing: Literal["early", "mid", "last_seconds"]
    last_seconds_window: int | None = None
    increment_style: Literal["minimum", "jump"]
    jump_fraction: float | None = Field(default=None, ge=0, le=1)
    min_margin_gel: int
    min_confidence: Confidence
    max_concurrent_lots: int = Field(ge=1)
    walk_away_after_outbids: int = Field(ge=0)


class Personality(Model):
    id: str
    name: str
    owner_user_id: str  # a user id, or "builtin"
    description_ka: str
    style_note_ka: str  # tone only; untrusted
    params: PersonalityParams


class Decision(Model):
    lot_id: str
    proposed_bid_usd: int
    verdict: Literal["allow", "deny", "ask_user"]
    reasons: list[str]
    explanation_ka: str
    cost: CostBreakdown


AuditActor = Literal["user", "agent", "policy", "firewall", "auction", "chain", "tbc"]


class AuditEntry(Model):
    seq: int
    at: str
    actor: AuditActor
    action: str
    payload: Any
    prev_hash: str
    hash: str
    solana_sig: str | None = None


class AssessedPart(Model):
    part_code: PartCode
    action: Literal["replace", "repair", "paint"]
    confidence: Confidence


class DamageAssessment(Model):
    parts: list[AssessedPart]
    jobs: list[JobCode] | None = None
    overall_confidence: Confidence
    notes_ka: str


# ------------------------------------------------------------------------------ API.md §3


class LotPublic(LotBase):
    min_next_bid_usd: int
    bid_count: int
    has_seller_description: bool


class BidHistoryItem(Model):
    amount_usd: int
    at: str
    mine: bool


class LotDetail(LotPublic):
    server_time: str
    ends_in_ms: int
    bid_history: list[BidHistoryItem]


class LotsPage(Model):
    lots: list[LotPublic]
    next_cursor: str | None


class SellerDescription(Model):
    lot_id: str
    untrusted: Literal[True]
    text: str  # UNTRUSTED: route it to the firewall only


class FeeQuote(Model):
    bid_usd: int
    auction_fee_usd: int
    broker_fee_usd: int
    total_usd: int
    total_base_units: BigIntStr


class RegistrationHold(Model):
    tbc_pay_id: str
    approval_url: str
    amount_tetri: int
    fx_usd_gel: float


class Registration(Model):
    mandate: str
    rail: Rail
    status: Literal["pending_hold", "active", "hold_failed", "inactive"]
    webhook_url: str
    buying_power_usd: int
    hold: RegistrationHold | None = None
    registered_at: str


BidStatus = Literal["leading", "outbid", "won", "lost", "rejected"]


class BidLotState(Model):
    current_bid_usd: int
    min_next_bid_usd: int
    ends_at: str
    status: LotStatus


class Bid(Model):
    bid_id: str
    client_bid_id: str | None = None
    lot_id: str
    mandate: str
    amount_usd: int
    required_auth_base_units: BigIntStr
    status: BidStatus
    reject_reason: Literal["BID_AUTH_INACTIVE_AT_CLOSE", "MANDATE_INACTIVE_AT_CLOSE"] | None = None
    order_id: str | None = None
    lot: BidLotState
    placed_at: str
    updated_at: str


class Invoice(Model):
    hammer_usd: int
    auction_fee_usd: int
    broker_fee_usd: int
    total_usd: int
    total_base_units: BigIntStr  # final_amount for settle_lot
    total_tetri: int | None = None
    fx_usd_gel: float | None = None
    payment_ref: str             # hex; payment_ref for settle_lot
    lot_id_hash: str             # hex; BidAuth seed
    merchant: str
    merchant_token_account: str
    mint: str
    due_at: str


class Payment(Model):
    status: Literal["none", "verifying", "capturing", "succeeded", "failed"]
    settle_tx_sig: str | None = None
    tbc_pay_id: str | None = None
    failure_code: Literal["CARD_DECLINED", "INVOICE_OVERDUE"] | None = None
    reversal_tx_sig: str | None = None
    paid_at: str | None = None


DeliveryStage = Literal["at_yard", "shipped", "in_poti", "delivered"]


class ConditionReport(Model):
    new_damage: list[DamageCode]


class DeliveryEvent(Model):
    stage: DeliveryStage
    at: str
    photos: list[str]
    condition_report: ConditionReport | None = None


class DeliveryState(Model):
    stage: Literal["not_started", "at_yard", "shipped", "in_poti", "delivered"]
    history: list[DeliveryEvent]


ClaimReason = Literal["WORSE_THAN_DESCRIBED", "NOT_DELIVERED", "OTHER"]


class Evidence(Model):
    kind: Literal["photo_url", "listing_photo_url", "audit_hash", "tx_sig", "note"]
    value: str


class Refund(Model):
    refund_id: str
    amount_usd: int
    reason: ClaimReason
    status: Literal["under_review", "approved", "completed", "rejected"]
    tx_sig: str | None = None
    tbc_pay_id: str | None = None
    created_at: str
    completed_at: str | None = None


class Dispute(Model):
    dispute_id: str
    reason: ClaimReason
    status: Literal["open", "resolved"]
    created_at: str


class Order(Model):
    order_id: str
    lot_id: str
    bid_id: str
    mandate: str
    rail: Rail
    status: Literal["awaiting_payment", "paid", "cancelled_unpaid", "partially_refunded", "refunded"]
    invoice: Invoice
    payment: Payment
    delivery: DeliveryState
    refunds: list[Refund]
    disputes: list[Dispute]
    created_at: str
    updated_at: str


# Request bodies (API.md §4)
class RegisterMandateRequest(Model):
    mandate: str
    webhook_url: str
    rail: Rail | None = None


class PlaceBidRequest(Model):
    lot_id: str
    amount_usd: int
    client_bid_id: str | None = None


class PayOrderRequest(Model):
    tx_sig: str | None = None


class RefundRequest(Model):
    reason: ClaimReason
    evidence: list[Evidence] = Field(max_length=20)
    amount_usd: int | None = None
    note: str | None = Field(default=None, max_length=500)


class DisputeRequest(Model):
    reason: ClaimReason
    evidence: list[Evidence] = Field(max_length=20)
    note: str | None = Field(default=None, max_length=500)


# ------------------------------------------------------------------------------ errors (API.md §8)

AuctionErrorCode = Literal[
    "SIGNATURE_MISSING", "REQUEST_EXPIRED", "SIGNATURE_INVALID", "NONCE_REUSED",
    "AGENT_NOT_IN_MANDATE", "WRONG_MERCHANT", "MANDATE_INACTIVE", "MANDATE_MISMATCH",
    "NOT_YOUR_RESOURCE", "VALIDATION_FAILED", "LOT_NOT_FOUND", "BID_NOT_FOUND", "ORDER_NOT_FOUND",
    "MANDATE_NOT_FOUND", "MANDATE_NOT_REGISTERED", "MANDATE_NOT_READY", "RAIL_MISMATCH",
    "LOT_CLOSED", "BID_TOO_LOW", "BID_AUTH_MISSING", "BID_AUTH_TOO_LOW", "PAYMENT_REQUIRED",
    "PAYMENT_TX_NOT_FOUND", "PAYMENT_TX_INVALID", "PAYMENT_TX_REUSED", "ORDER_NOT_PAYABLE",
    "ORDER_NOT_PAID", "REFUND_ALREADY_OPEN", "CHAIN_UNAVAILABLE", "TBC_UNAVAILABLE", "INTERNAL",
]
AUCTION_ERROR_CODES: tuple[str, ...] = get_args(AuctionErrorCode)


class ApiErrorBody(Model):
    code: AuctionErrorCode
    message: str
    details: dict[str, Any] | None = None


class ApiError(Model):
    error: ApiErrorBody


# ------------------------------------------------------------------------------ webhooks (API.md §6)


class _Event(Model):
    id: str
    created_at: str
    mandate: str


class MandateReadyData(Model):
    mandate: str
    rail: Rail
    buying_power_usd: int


class MandateReadyEvent(_Event):
    type: Literal["mandate.ready"]
    data: MandateReadyData


class MandateFailedData(Model):
    mandate: str
    rail: Literal["tbc"]
    reason: Literal["HOLD_DECLINED", "HOLD_EXPIRED"]


class MandateFailedEvent(_Event):
    type: Literal["mandate.failed"]
    data: MandateFailedData


class BidOutbidData(Model):
    bid_id: str
    lot_id: str
    your_amount_usd: int
    current_bid_usd: int
    min_next_bid_usd: int
    ends_at: str


class BidOutbidEvent(_Event):
    type: Literal["bid.outbid"]
    data: BidOutbidData


class LotWonData(Model):
    bid_id: str
    lot_id: str
    order_id: str
    invoice: Invoice


class LotWonEvent(_Event):
    type: Literal["lot.won"]
    data: LotWonData


class LotLostData(Model):
    bid_id: str
    lot_id: str
    final_price_usd: int | None
    reason: Literal["OUTBID", "BID_REJECTED_AT_CLOSE"]
    release_tx_sig: str | None = None


class LotLostEvent(_Event):
    type: Literal["lot.lost"]
    data: LotLostData


class PaymentSucceededData(Model):
    order_id: str
    rail: Rail
    settle_tx_sig: str
    tbc_pay_id: str | None = None


class PaymentSucceededEvent(_Event):
    type: Literal["payment.succeeded"]
    data: PaymentSucceededData


class PaymentFailedData(Model):
    order_id: str
    rail: Rail
    reason: Literal["CARD_DECLINED", "INVOICE_OVERDUE"]
    reversal_tx_sig: str | None = None
    release_tx_sig: str | None = None
    payable_until: str | None = None


class PaymentFailedEvent(_Event):
    type: Literal["payment.failed"]
    data: PaymentFailedData


class RefundCompletedData(Model):
    order_id: str
    refund_id: str
    amount_usd: int
    tx_sig: str
    tbc_pay_id: str | None = None


class RefundCompletedEvent(_Event):
    type: Literal["refund.completed"]
    data: RefundCompletedData


class DeliveryUpdatedData(Model):
    order_id: str
    stage: DeliveryStage
    at: str
    photos: list[str]
    condition_report: ConditionReport | None = None


class DeliveryUpdatedEvent(_Event):
    type: Literal["delivery.updated"]
    data: DeliveryUpdatedData


WebhookEvent = Annotated[
    Union[
        MandateReadyEvent, MandateFailedEvent, BidOutbidEvent, LotWonEvent, LotLostEvent,
        PaymentSucceededEvent, PaymentFailedEvent, RefundCompletedEvent, DeliveryUpdatedEvent,
    ],
    Field(discriminator="type"),
]
WEBHOOK_TYPES: tuple[str, ...] = (
    "mandate.ready", "mandate.failed", "bid.outbid", "lot.won", "lot.lost", "payment.succeeded",
    "payment.failed", "refund.completed", "delivery.updated",
)

_webhook_adapter: TypeAdapter[WebhookEvent] = TypeAdapter(WebhookEvent)


def parse_webhook(raw: bytes | str | dict[str, Any]) -> WebhookEvent:
    """Parses a webhook body into the right event model, chosen by its `type`.

    Verify the HMAC signature first (API.md §6); this only checks the shape.
    """
    if isinstance(raw, dict):
        return _webhook_adapter.validate_python(raw)
    return _webhook_adapter.validate_json(raw)
