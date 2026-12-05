"""MOCK of Akaki's sandbox auction (contract: apps/auction/API.md v1). In-process, no network.

This is NOT the real auction: it imitates the contract (lots, fees, registration, bids, orders,
invoices, payment, refunds, events, error codes) closely enough to build and demo the agent
before the real MCP server is reachable. The real client is `mcp_client.McpAuction`.

Time only moves inside `tick()`, which every public method calls first. Tests inject a fake
clock and call `tick()` directly. There are no threads and no sleeps.

Known gaps against the real server: no request signing, no cursor paging, an unpaid lot is not
relisted, the "next valid bid wins" rule after a close-time rejection is not modelled (the lot
just closes), and read calls do not check that the mandate is still active.
"""
from __future__ import annotations

import hashlib
import inspect
import json
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..models import Lot
from ..money import cents_to_usdc_units
from .base import (
    READ_TOOLS,
    AuctionError,
    AuctionEvent,
    Bid,
    BidHistoryEntry,
    BidLot,
    ConditionReport,
    DeliveryEvent,
    Dispute,
    Evidence,
    FeeQuote,
    Invoice,
    LotDetail,
    LotPublic,
    Order,
    Refund,
    Registration,
    RegistrationHold,
    as_evidence,
    sanitize_lot,
)

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "lots.json"
MOCK_ONLY_FIELDS = ("endsInSeconds", "rivalCeilingUsd", "rivalReactionSeconds", "finalPricesUsd")
RELIST_MIN_SECONDS = 300.0  # a re-listed lot runs at least this long
RIVAL = "__rival__"  # leader marker for the rival bots; never a valid mandate address
RIVAL_OPEN_FRACTION = 0.2  # the first rival bid lands at ~20% of the lot's duration
DELIVERY_STEPS = ["not_started", "at_yard", "shipped", "in_poti", "delivered"]
CLAIM_REASONS = ("WORSE_THAN_DESCRIBED", "NOT_DELIVERED", "OTHER")

INVOICE_DUE_SECONDS = 180  # INVOICE_DUE_SECONDS default in API.md section 9
BROKER_FEE_USD = 30000  # flat broker fee, cents (BROKER_FEE_USD_CENTS default)
MOCK_FX_USD_GEL = 2.70  # AUCTION_FX_USD_GEL default; used only for card-rail tetri amounts
# MOCK auction fee bands: (bid below this many cents, fee in cents). Invented round numbers, not
# the real fee schedule. The real server answers quote_fees from its own table: always ask.
MOCK_AUCTION_FEE_BANDS: list[tuple[int, int]] = [
    (100_000, 20_000),
    (200_000, 35_000),
    (400_000, 50_000),
    (600_000, 65_000),
    (1_000_000, 80_000),
]
MOCK_AUCTION_FEE_TOP = 100_000
MOCK_MERCHANT = "MockMerchant11111111111111111111111111111111"
MOCK_MERCHANT_TOKEN_ACCOUNT = "MockMerchantAta1111111111111111111111111111"
MOCK_MINT = "MockTestUsdcMint111111111111111111111111111"


@dataclass
class _LotState:
    lot: Lot  # sellerDescription is kept here and only leaves through get_seller_description
    opens_at: float
    ends_at: float
    rival_ceiling: int
    rival_reaction: float
    final_prices: list[int]
    leader: str | None = None  # mandate address, RIVAL, or None when nobody has bid
    leading_bid_id: str | None = None
    last_bid_at: float | None = None  # time of the leading (non-rival) bid
    rival_opened: bool = False
    rival_gave_up: bool = False
    finished: bool = False
    bid_ids: list[str] = field(default_factory=list)  # our bids, oldest first
    history: list[tuple[int, float, str]] = field(default_factory=list)  # (amount, at, who)


def _iso(ts: float) -> str:
    """ISO 8601 UTC with milliseconds and a trailing Z."""
    stamp = datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="milliseconds")
    return stamp.replace("+00:00", "Z")


def _sha_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# When set (the API process sets it to the knowledge base's auction-fee table), the mock charges
# that schedule, so the invoice and the agent's cost estimate use the same fee.
FEE_SCHEDULE: Callable[[int], int] | None = None


def mock_fee_quote(bid_usd: int) -> FeeQuote:
    """MOCK fees: FEE_SCHEDULE if set, else a band table; plus the flat broker fee."""
    if FEE_SCHEDULE is not None:
        fee = FEE_SCHEDULE(bid_usd)
    else:
        fee = next((f for limit, f in MOCK_AUCTION_FEE_BANDS if bid_usd < limit), MOCK_AUCTION_FEE_TOP)
    total = bid_usd + fee + BROKER_FEE_USD
    return FeeQuote(bidUsd=bid_usd, auctionFeeUsd=fee, brokerFeeUsd=BROKER_FEE_USD, totalUsd=total,
                    totalBaseUnits=str(cents_to_usdc_units(total)))


class MockAuction:
    """MOCK auction with rival bots. Implements `AuctionClient` plus mock-only helpers.

    `mandate` is the mandate this client acts for (the X-Mandate header of the real client). It
    can be set at any time, e.g. to pay with a second mandate after switching rails.

    `chain` is duck-typed and SYNCHRONOUS (tick() is sync and must be able to call it):
      get_mandate(address) -> None or an object with .revoked, .expiresAt (unix seconds), .rail
                              and optionally .totalCap / .spent / .reserved (USDC base units)
      bid_auth(mandate, lot_id) -> None or an object with .amount (USDC base units) and .status
      release_bid(mandate, lot_id) -> optional; called after a loss or an overdue invoice. A
                              returned string is reported as releaseTxSig. Errors are ignored.
    """

    def __init__(
        self,
        chain: Any,
        *,
        mandate: str | None = None,
        now: Callable[[], float] = time.time,
        lots_path: str | Path | None = None,
        seed: int = 7,
    ) -> None:
        self._chain = chain
        self.mandate = mandate
        self._now = now
        self._lots_path = Path(lots_path) if lots_path else FIXTURE_PATH
        self._seed = seed
        self.decline_next_payment = False
        # Demo servers set this: a lot that closes with no bid from any of our mandates is listed
        # again with a fresh timer. Off by default so tests see a lot stay closed.
        self.relist = False
        self.reset()

    # ------------------------------------------------------------------ state

    def reset(self) -> None:
        """Reload the fixtures; every lot's timer restarts from the current clock."""
        self._rng = random.Random(self._seed)  # only used for opaque id suffixes
        self._lots: dict[str, _LotState] = {}
        self._bids: dict[str, Bid] = {}
        self._client_bids: dict[tuple[str, str], str] = {}  # (mandate, clientBidId) -> bidId
        self._orders: dict[str, Order] = {}
        self._due: dict[str, float] = {}  # orderId -> invoice due time as a clock value
        self._registrations: dict[str, Registration] = {}
        self._captures: list[tuple[str, bool]] = []  # (orderId, declined) card captures in flight
        self._used_tx: dict[str, str] = {}  # txSig -> orderId
        self._events: list[AuctionEvent] = []
        self._seq = 0
        self.decline_next_payment = False
        loaded_at = self._now()
        self._fixtures = {raw["lotId"]: raw for raw in json.loads(self._lots_path.read_text(encoding="utf-8"))}
        for raw in self._fixtures.values():
            self._list(raw, loaded_at)

    def _list(self, raw: dict, at: float, min_seconds: float = 0.0) -> None:
        """Put one fixture lot up for sale with its timer starting at `at`."""
        raw = dict(raw)
        extra = {k: raw.pop(k, None) for k in MOCK_ONLY_FIELDS}
        duration = max(float(extra["endsInSeconds"]), min_seconds)
        ends_at = at + duration
        lot = Lot(**raw, endsAt=_iso(ends_at), status="open")
        self._lots[lot.lotId] = _LotState(
            lot=lot,
            opens_at=at + duration * RIVAL_OPEN_FRACTION,
            ends_at=ends_at,
            rival_ceiling=int(extra["rivalCeilingUsd"]),
            rival_reaction=float(extra["rivalReactionSeconds"]),
            final_prices=[int(p) for p in (extra["finalPricesUsd"] or [])],
        )

    def _id(self, prefix: str, sep: str = "-") -> str:
        self._seq += 1
        return f"{prefix}{sep}{self._seq:04d}{self._rng.getrandbits(16):04x}"

    def _emit(self, type_: str, mandate: str, at: float, /, **data: Any) -> None:
        clean = {k: v for k, v in data.items() if v is not None}
        self._events.append(AuctionEvent(
            id=self._id("evt", "_"), type=type_, createdAt=_iso(at), mandate=mandate, data=clean))

    def tick(self) -> None:
        """Advance to the current clock: card captures, rival bids (in time order), lot closes,
        overdue invoices."""
        now = self._now()
        self._resolve_captures(now)
        again: list[str] = []
        for st in self._lots.values():
            if st.finished:
                continue
            while True:
                due = self._next_rival_time(st)
                # Rivals never bid at or after the close.
                if due is None or due > now or due >= st.ends_at:
                    break
                self._rival_bid(st, due)
            if now >= st.ends_at:
                self._close(st, now)
                if self.relist and not st.bid_ids:
                    again.append(st.lot.lotId)
        for lot_id in again:  # nobody of ours bid: the same car comes up again, so the catalogue never runs dry
            self._list(self._fixtures[lot_id], now, RELIST_MIN_SECONDS)
        self._cancel_overdue(now)

    # ----------------------------------------------------------------- rivals

    def _next_rival_time(self, st: _LotState) -> float | None:
        if st.rival_gave_up:
            return None
        if st.leader is None:
            return None if st.rival_opened else st.opens_at
        if st.leader != RIVAL and st.last_bid_at is not None:
            return st.last_bid_at + st.rival_reaction
        return None

    def _rival_bid(self, st: _LotState, at: float) -> None:
        st.rival_opened = True
        lot = st.lot
        amount = lot.currentBidUsd + lot.minIncrementUsd
        if amount > st.rival_ceiling:
            st.rival_gave_up = True  # above the rivals' hidden maximum: they stop
            return
        outbid_id = st.leading_bid_id if st.leader not in (None, RIVAL) else None
        lot.currentBidUsd = amount
        st.history.append((amount, at, RIVAL))
        st.leader, st.leading_bid_id, st.last_bid_at = RIVAL, None, None
        if outbid_id:
            self._mark_outbid(st, outbid_id, at, notify=True)

    def _mark_outbid(self, st: _LotState, bid_id: str, at: float, notify: bool) -> None:
        bid = self._bids[bid_id]
        bid.status, bid.updatedAt = "outbid", _iso(at)
        if notify:
            lot = st.lot
            self._emit("bid.outbid", bid.mandate, at, bidId=bid_id, lotId=lot.lotId,
                       yourAmountUsd=bid.amountUsd, currentBidUsd=lot.currentBidUsd,
                       minNextBidUsd=lot.currentBidUsd + lot.minIncrementUsd, endsAt=lot.endsAt)

    # ------------------------------------------------------------------ close

    def _close(self, st: _LotState, now: float) -> None:
        # HARD CLOSE: the lot ends exactly at endsAt. Real auctions often extend the timer when a
        # late bid arrives; this one (mock and real contract) does not.
        st.finished = True
        lot = st.lot
        winner_id = st.leading_bid_id if st.leader not in (None, RIVAL) else None
        settled: set[str] = set()  # mandates whose result on this lot is decided
        if winner_id:
            # The leading bid's mandate and BidAuth are checked again at close.
            bid = self._bids[winner_id]
            reject = None
            if not self._is_active(self._mandate_view(bid.mandate)):
                reject = "MANDATE_INACTIVE_AT_CLOSE"
            elif getattr(self._chain.bid_auth(bid.mandate, lot.lotId), "status", None) != "active":
                reject = "BID_AUTH_INACTIVE_AT_CLOSE"
            if reject:
                bid.status, bid.rejectReason, bid.updatedAt = "rejected", reject, _iso(now)  # type: ignore[assignment]
                settled.add(bid.mandate)
                self._emit("lot.lost", bid.mandate, now, bidId=winner_id, lotId=lot.lotId,
                           finalPriceUsd=lot.currentBidUsd, reason="BID_REJECTED_AT_CLOSE",
                           releaseTxSig=self._release(bid.mandate, lot.lotId))
                winner_id = None
        if winner_id:
            lot.status = "sold"
            bid = self._bids[winner_id]
            order = self._create_order(bid, now)
            bid.status, bid.orderId, bid.updatedAt = "won", order.orderId, _iso(now)
            settled.add(bid.mandate)
            self._emit("lot.won", bid.mandate, now, bidId=winner_id, lotId=lot.lotId,
                       orderId=order.orderId, invoice=order.invoice.model_dump(mode="json"))
        else:
            # As in API.md: "sold" when a rival won it, "closed" only when nobody bid.
            lot.status = "sold" if st.leader == RIVAL else "closed"
        # The latest bid of every other mandate is lost; the auction releases its BidAuth itself.
        for bid_id in reversed(st.bid_ids):
            bid = self._bids[bid_id]
            if bid.mandate in settled:
                continue
            settled.add(bid.mandate)
            bid.status, bid.updatedAt = "lost", _iso(now)
            self._emit("lot.lost", bid.mandate, now, bidId=bid_id, lotId=lot.lotId,
                       finalPriceUsd=lot.currentBidUsd, reason="OUTBID",
                       releaseTxSig=self._release(bid.mandate, lot.lotId))

    def _create_order(self, bid: Bid, now: float) -> Order:
        reg = self._registrations.get(bid.mandate)
        rail = reg.rail if reg else "solana"
        quote = mock_fee_quote(bid.amountUsd)
        order_id = self._id("ORD")
        invoice = Invoice(
            hammerUsd=bid.amountUsd, auctionFeeUsd=quote.auctionFeeUsd,
            brokerFeeUsd=quote.brokerFeeUsd, totalUsd=quote.totalUsd,
            totalBaseUnits=quote.totalBaseUnits,
            totalTetri=round(quote.totalUsd * MOCK_FX_USD_GEL) if rail == "tbc" else None,
            fxUsdGel=MOCK_FX_USD_GEL if rail == "tbc" else None,
            paymentRef=_sha_hex(order_id), lotIdHash=_sha_hex(bid.lotId),
            merchant=MOCK_MERCHANT, merchantTokenAccount=MOCK_MERCHANT_TOKEN_ACCOUNT,
            mint=MOCK_MINT, dueAt=_iso(now + INVOICE_DUE_SECONDS),
        )
        order = Order(orderId=order_id, lotId=bid.lotId, bidId=bid.bidId, mandate=bid.mandate,
                      rail=rail, status="awaiting_payment", invoice=invoice,
                      createdAt=_iso(now), updatedAt=_iso(now))
        self._orders[order_id] = order
        self._due[order_id] = now + INVOICE_DUE_SECONDS
        return order

    def _release(self, mandate: str, lot_id: str) -> str | None:
        release = getattr(self._chain, "release_bid", None)
        if release is None:
            return None
        try:
            result = release(mandate, lot_id)
        except Exception:
            return None
        if inspect.iscoroutine(result):
            result.close()  # the mock chain must be synchronous; never leave a coroutine dangling
            return None
        return result if isinstance(result, str) else None

    # ---------------------------------------------------------------- payment

    def _resolve_captures(self, now: float) -> None:
        captures, self._captures = self._captures, []
        for order_id, declined in captures:
            order = self._orders[order_id]
            pay = order.payment
            if declined:
                # The order stays awaiting_payment and payable until dueAt.
                pay.status, pay.failureCode = "failed", "CARD_DECLINED"
                pay.reversalTxSig = self._chain_refund(order.mandate, int(order.invoice.totalBaseUnits))                     or "mock_reversal_" + order_id
                self._used_tx.pop(pay.settleTxSig or "", None)
                self._emit("payment.failed", order.mandate, now, orderId=order_id, rail=order.rail,
                           reason="CARD_DECLINED", reversalTxSig=pay.reversalTxSig,
                           payableUntil=order.invoice.dueAt)
            else:
                self._mark_paid(order, now)
            order.updatedAt = _iso(now)

    def _mark_paid(self, order: Order, now: float) -> None:
        pay = order.payment
        pay.status, pay.failureCode, pay.paidAt = "succeeded", None, _iso(now)
        order.status, order.updatedAt = "paid", _iso(now)
        self._emit("payment.succeeded", order.mandate, now, orderId=order.orderId, rail=order.rail,
                   settleTxSig=pay.settleTxSig, tbcPayId=pay.tbcPayId)

    def _cancel_overdue(self, now: float) -> None:
        for order_id, due in self._due.items():
            order = self._orders[order_id]
            if order.status != "awaiting_payment" or now < due:
                continue
            order.status, order.updatedAt = "cancelled_unpaid", _iso(now)
            order.payment.status, order.payment.failureCode = "failed", "INVOICE_OVERDUE"
            self._emit("payment.failed", order.mandate, now, orderId=order_id, rail=order.rail,
                       reason="INVOICE_OVERDUE", releaseTxSig=self._release(order.mandate, order.lotId))

    # ---------------------------------------------------------------- lookups

    def _state(self, lot_id: str) -> _LotState:
        st = self._lots.get(lot_id)
        if st is None:
            raise AuctionError("LOT_NOT_FOUND", f"no lot {lot_id}", 404)
        return st

    def _order(self, order_id: str) -> Order:
        order = self._orders.get(order_id)
        if order is None:
            raise AuctionError("ORDER_NOT_FOUND", f"no order {order_id}", 404)
        return order

    def _mandate_view(self, mandate: str) -> Any:
        view = self._chain.get_mandate(mandate)
        if inspect.iscoroutine(view):
            view.close()
            raise TypeError("MockAuction needs a synchronous chain object (get_mandate returned a coroutine)")
        return view

    def _is_active(self, view: Any) -> bool:
        return (view is not None and not getattr(view, "revoked", False)
                and self._now() < getattr(view, "expiresAt", 0))

    def _acting_mandate(self) -> str:
        """The client's mandate, checked like the signing layer does (API.md section 2, rows 1 and 7)."""
        if not self.mandate:
            raise AuctionError("SIGNATURE_MISSING", "this call needs a mandate (X-Mandate)", 401)
        view = self._mandate_view(self.mandate)
        if view is None:
            raise AuctionError("MANDATE_NOT_FOUND", "the address is not a mandate", 404)
        if not self._is_active(view):
            raise AuctionError("MANDATE_INACTIVE", "mandate is revoked or expired", 403)
        return self.mandate

    def _buying_power(self, view: Any) -> int:
        free = (int(getattr(view, "totalCap", 0)) - int(getattr(view, "spent", 0))
                - int(getattr(view, "reserved", 0)))
        return max(free, 0) // 10_000

    def _lot_public(self, st: _LotState) -> dict[str, Any]:
        data = sanitize_lot(st.lot)
        data.update(minNextBidUsd=st.lot.currentBidUsd + st.lot.minIncrementUsd,
                    bidCount=len(st.history), hasSellerDescription=bool(st.lot.sellerDescription))
        return data

    def _bid_view(self, bid: Bid) -> Bid:
        lot = self._lots[bid.lotId].lot
        bid.lot = BidLot(currentBidUsd=lot.currentBidUsd,
                         minNextBidUsd=lot.currentBidUsd + lot.minIncrementUsd,
                         endsAt=lot.endsAt, status=lot.status)
        return bid.model_copy(deep=True)

    # ---------------------------------------------------------------- catalog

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
    ) -> list[LotPublic]:
        self.tick()
        out = []
        for st in sorted(self._lots.values(), key=lambda s: s.ends_at):  # soonest-ending first
            lot = st.lot
            if make and lot.make.lower() != make.strip().lower():
                continue
            if model and lot.model.lower() != model.strip().lower():
                continue
            if year_from is not None and lot.year < year_from:
                continue
            if year_to is not None and lot.year > year_to:
                continue
            if fuel and lot.fuel != fuel:
                continue
            if max_bid_usd is not None and lot.currentBidUsd > max_bid_usd:
                continue
            if lot.status != (status or "open"):
                continue
            out.append(LotPublic(**self._lot_public(st)))
        return out[: min(max(limit or 20, 1), 50)]

    async def get_lot(self, lot_id: str) -> LotDetail:
        self.tick()
        st = self._state(lot_id)
        now = self._now()
        history = [BidHistoryEntry(amountUsd=a, at=_iso(at), mine=bool(self.mandate) and who == self.mandate)
                   for a, at, who in reversed(st.history[-20:])]
        return LotDetail(**self._lot_public(st), serverTime=_iso(now),
                         endsInMs=max(int(round((st.ends_at - now) * 1000)), 0), bidHistory=history)

    async def get_seller_description(self, lot_id: str) -> str:
        """UNTRUSTED seller text. For the firewall only."""
        self.tick()
        return self._state(lot_id).lot.sellerDescription

    async def quote_fees(self, bid_usd: int) -> FeeQuote:
        self.tick()
        if not isinstance(bid_usd, int) or bid_usd <= 0:
            raise AuctionError("VALIDATION_FAILED", "bidUsd must be a positive integer (US cents)",
                               400, {"fields": ["bidUsd"]})
        return mock_fee_quote(bid_usd)

    # ----------------------------------------------------------- registration

    async def register_mandate(
        self, mandate: str, webhook_url: str, rail: str | None = None
    ) -> Registration:
        self.tick()
        if self.mandate and mandate != self.mandate:
            raise AuctionError("MANDATE_MISMATCH", "body mandate differs from the client's mandate", 403)
        view = self._mandate_view(mandate)
        if view is None:
            raise AuctionError("MANDATE_NOT_FOUND", "the address is not a mandate", 404)
        if not self._is_active(view):
            raise AuctionError("MANDATE_INACTIVE", "mandate is revoked or expired", 403)
        chain_rail = getattr(view, "rail", "solana")
        if rail is not None and rail != chain_rail:
            raise AuctionError("RAIL_MISMATCH", f"the mandate's rail is {chain_rail}", 409)
        power = self._buying_power(view)
        reg = self._registrations.get(mandate)
        if reg is not None:  # idempotent: only the webhook URL changes
            reg.webhookUrl, reg.buyingPowerUsd = webhook_url, power
            return reg.model_copy(deep=True)
        now = self._now()
        hold = None
        if chain_rail == "tbc":
            pay_id = self._id("mock_tbc", "_")
            hold = RegistrationHold(tbcPayId=pay_id, approvalUrl=f"https://mock-tbc.invalid/approve/{pay_id}",
                                    amountTetri=round(power * MOCK_FX_USD_GEL), fxUsdGel=MOCK_FX_USD_GEL)
        reg = Registration(mandate=mandate, rail=chain_rail,
                           status="pending_hold" if hold else "active", webhookUrl=webhook_url,
                           buyingPowerUsd=power, hold=hold, registeredAt=_iso(now))
        self._registrations[mandate] = reg
        return reg.model_copy(deep=True)

    async def get_mandate_registration(self, mandate: str) -> Registration:
        self.tick()
        reg = self._registrations.get(mandate)
        if reg is None:
            raise AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first", 409)
        view = self._mandate_view(mandate)
        if view is not None:
            reg.buyingPowerUsd = self._buying_power(view)
        return reg.model_copy(deep=True)

    def approve_hold(self, mandate: str) -> Registration:
        """Admin (mock TBC): the user approved the card hold. Queues `mandate.ready`."""
        reg = self._registrations.get(mandate)
        if reg is None:
            raise AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first", 409)
        if reg.status == "pending_hold":
            reg.status = "active"
            self._emit("mandate.ready", mandate, self._now(), mandate=mandate, rail=reg.rail,
                       buyingPowerUsd=reg.buyingPowerUsd)
        return reg.model_copy(deep=True)

    # ------------------------------------------------------------------- bids

    async def place_bid(
        self, lot_id: str, amount_usd: int, client_bid_id: str | None = None
    ) -> Bid:
        self.tick()
        mandate = self._acting_mandate()
        if client_bid_id and (mandate, client_bid_id) in self._client_bids:
            # A repeated clientBidId returns the existing bid and places nothing.
            return self._bid_view(self._bids[self._client_bids[(mandate, client_bid_id)]])
        # Checks in the order of the POST /bids table in API.md.
        st = self._state(lot_id)
        lot = st.lot
        now = self._now()
        if st.finished or lot.status != "open" or now >= st.ends_at:
            raise AuctionError("LOT_CLOSED", f"lot {lot_id} is closed", 409)
        reg = self._registrations.get(mandate)
        if reg is None:
            raise AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first", 409)
        if reg.status != "active":
            raise AuctionError("MANDATE_NOT_READY", f"registration is {reg.status}", 409)
        minimum = lot.currentBidUsd + lot.minIncrementUsd
        if not isinstance(amount_usd, int) or amount_usd < minimum:
            raise AuctionError("BID_TOO_LOW", f"minimum bid is {minimum} cents", 422,
                               {"minNextBidUsd": minimum})
        auth = self._chain.bid_auth(mandate, lot_id)
        if auth is None or getattr(auth, "status", None) != "active":
            raise AuctionError("BID_AUTH_MISSING", f"no active BidAuth for lot {lot_id}", 403)
        # The BidAuth must cover the INVOICE TOTAL (bid + auction fee + broker fee), not the bid.
        required = mock_fee_quote(amount_usd).totalBaseUnits
        if int(auth.amount) < int(required):
            raise AuctionError("BID_AUTH_TOO_LOW", "BidAuth does not cover the invoice total", 403,
                               {"requiredAuthBaseUnits": required,
                                "authorizedBaseUnits": str(int(auth.amount))})

        previous = st.leading_bid_id if st.leader not in (None, RIVAL) else None
        lot.currentBidUsd = amount_usd
        if previous:  # raising your own leading bid is allowed and is not an outbid event
            self._mark_outbid(st, previous, now, notify=self._bids[previous].mandate != mandate)
        stamp = _iso(now)
        bid = Bid(bidId=self._id("BID"), clientBidId=client_bid_id, lotId=lot_id, mandate=mandate,
                  amountUsd=amount_usd, requiredAuthBaseUnits=required, status="leading",
                  lot=BidLot(currentBidUsd=amount_usd, minNextBidUsd=amount_usd + lot.minIncrementUsd,
                             endsAt=lot.endsAt, status=lot.status),
                  placedAt=stamp, updatedAt=stamp)
        self._bids[bid.bidId] = bid
        if client_bid_id:
            self._client_bids[(mandate, client_bid_id)] = bid.bidId
        st.bid_ids.append(bid.bidId)
        st.history.append((amount_usd, now, mandate))
        st.leader, st.leading_bid_id, st.last_bid_at = mandate, bid.bidId, now
        st.rival_opened = True
        st.rival_gave_up = False
        return self._bid_view(bid)

    async def get_bid_status(self, bid_id: str) -> Bid:
        self.tick()
        bid = self._bids.get(bid_id)
        if bid is None:
            raise AuctionError("BID_NOT_FOUND", f"no bid {bid_id}", 404)
        if self.mandate and bid.mandate != self.mandate:
            raise AuctionError("NOT_YOUR_RESOURCE", "the bid belongs to another mandate", 403)
        return self._bid_view(bid)

    # ----------------------------------------------------------------- orders

    async def get_order(self, order_id: str) -> Order:
        self.tick()
        return self._order(order_id).model_copy(deep=True)

    async def pay_order(self, order_id: str, tx_sig: str | None = None) -> Order:
        self.tick()
        order = self._order(order_id)
        if tx_sig and self._used_tx.get(tx_sig) == order_id and order.status != "awaiting_payment":
            return order.model_copy(deep=True)  # same txSig again: nothing new happens
        if order.status != "awaiting_payment":
            raise AuctionError("ORDER_NOT_PAYABLE", f"order is {order.status}", 409)
        if not tx_sig:
            raise AuctionError("PAYMENT_REQUIRED", "send settle_lot, then call pay_order with its signature",
                               402, {"invoice": order.invoice.model_dump(mode="json")})
        mandate = self._acting_mandate()
        reg = self._registrations.get(mandate)
        if reg is None:
            raise AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first", 409)
        if getattr(self._chain, "rpc_url", None):
            # Real chain behind the mock auction: accept a payment only when the program's own
            # BidAuth account says this lot was settled. (The real server reads the LotSettled event.)
            if getattr(self._chain.bid_auth(mandate, order.lotId), "status", None) != "settled":
                raise AuctionError("PAYMENT_TX_INVALID", "the lot is not settled on chain", 422, {"reason": "TX_FAILED"})
        elif not tx_sig.startswith("mock_"):  # MOCK rule: any signature starting with mock_ is valid
            raise AuctionError("PAYMENT_TX_INVALID", "the mock accepts only txSig starting with mock_",
                               422, {"reason": "TX_FAILED"})
        if self._used_tx.get(tx_sig, order_id) != order_id:
            raise AuctionError("PAYMENT_TX_REUSED", "this txSig already paid another order", 409)
        now = self._now()
        self._used_tx[tx_sig] = order_id
        # The paying mandate may differ from the winning one (rail switch after a card decline).
        order.mandate, order.rail = mandate, reg.rail
        pay = order.payment
        pay.settleTxSig, pay.failureCode, pay.reversalTxSig = tx_sig, None, None
        if reg.rail == "tbc":
            # Card rail: the capture is decided on the next tick() (stands in for TBC's callback).
            pay.status, pay.tbcPayId = "capturing", self._id("mock_tbc", "_")
            self._captures.append((order_id, self.decline_next_payment))
            self.decline_next_payment = False
            order.updatedAt = _iso(now)
        else:
            pay.tbcPayId = None
            self._mark_paid(order, now)
        return order.model_copy(deep=True)

    async def request_refund(
        self,
        order_id: str,
        reason: str,
        evidence: list[Evidence],
        amount_usd: int | None = None,
        note: str | None = None,
    ) -> Refund:
        self.tick()
        order = self._order(order_id)
        self._check_claim(reason, evidence)
        if order.status not in ("paid", "partially_refunded"):
            raise AuctionError("ORDER_NOT_PAID", f"order is {order.status}", 409)
        if any(r.status in ("under_review", "approved") for r in order.refunds):
            raise AuctionError("REFUND_ALREADY_OPEN", "a refund is already open on this order", 409)
        now = self._now()
        refund = Refund(refundId=self._id("RFD"), amountUsd=amount_usd or order.invoice.totalUsd,
                        reason=reason, status="under_review", createdAt=_iso(now))  # type: ignore[arg-type]
        order.refunds.append(refund)
        order.updatedAt = _iso(now)
        has_report = any(e.conditionReport is not None for e in order.delivery.history)
        if reason == "WORSE_THAN_DESCRIBED" and has_report:  # sandbox rule: approved at once
            self._complete_refund(order, refund, now)
        return refund.model_copy()

    def _complete_refund(self, order: Order, refund: Refund, now: float) -> None:
        refund.status, refund.completedAt = "completed", _iso(now)
        refund.txSig = self._chain_refund(order.mandate, cents_to_usdc_units(refund.amountUsd)) \
            or "mock_refund_" + refund.refundId
        refund.tbcPayId = order.payment.tbcPayId if order.rail == "tbc" else None
        done = sum(r.amountUsd for r in order.refunds if r.status == "completed")
        order.status = "refunded" if done >= order.invoice.totalUsd else "partially_refunded"
        order.updatedAt = _iso(now)
        self._emit("refund.completed", order.mandate, now, orderId=order.orderId,
                   refundId=refund.refundId, amountUsd=refund.amountUsd, txSig=refund.txSig,
                   tbcPayId=refund.tbcPayId)

    async def open_dispute(
        self, order_id: str, reason: str, evidence: list[Evidence], note: str | None = None
    ) -> Dispute:
        self.tick()
        order = self._order(order_id)
        self._check_claim(reason, evidence)
        now = self._now()
        dispute = Dispute(disputeId=self._id("DSP"), reason=reason, status="open",  # type: ignore[arg-type]
                          createdAt=_iso(now))
        order.disputes.append(dispute)
        order.updatedAt = _iso(now)
        return dispute.model_copy()

    @staticmethod
    def _check_claim(reason: str, evidence: list[Evidence]) -> None:
        if reason not in CLAIM_REASONS:
            raise AuctionError("VALIDATION_FAILED", f"reason must be one of {', '.join(CLAIM_REASONS)}",
                               400, {"fields": ["reason"]})
        as_evidence(evidence)

    # ----------------------------------------------------------- mock extras

    def poll_events(self) -> list[AuctionEvent]:
        """Return and clear queued events. Stands in for webhooks in mock mode."""
        self.tick()
        events, self._events = self._events, []
        return events

    def final_price_history(self, make: str, model: str) -> list[int]:
        """Past hammer prices (cents) of similar cars, for estimating what rivals pay."""
        out: list[int] = []
        for st in self._lots.values():
            if st.lot.make.lower() == make.lower() and st.lot.model.lower() == model.lower():
                out.extend(st.final_prices)
        return out

    def advance_delivery(self, order_id: str) -> Order:
        """Admin: move the order to the next delivery stage (emits `delivery.updated`)."""
        order = self._order(order_id)
        i = DELIVERY_STEPS.index(order.delivery.stage)
        if i < len(DELIVERY_STEPS) - 1:
            self._delivery_event(order, DELIVERY_STEPS[i + 1], None)
        return order.model_copy(deep=True)

    def mark_arrived_worse(self, order_id: str, new_damage: list[str]) -> Order:
        """Admin: the car arrived worse than described. Adds a delivery event with a
        conditionReport (starts the refund demo) and emits `delivery.updated`."""
        order = self._order(order_id)
        stage = order.delivery.stage if order.delivery.stage != "not_started" else "at_yard"
        self._delivery_event(order, stage, ConditionReport(newDamage=list(new_damage)))
        return order.model_copy(deep=True)

    def _chain_refund(self, mandate: str, units: int) -> str | None:
        """What the real auction does with its merchant key: record_refund lowers `spent`."""
        record = getattr(self._chain, "record_refund", None)
        if record is None:
            return None
        try:
            return record(mandate, units)
        except Exception:  # the mock never fails a refund because of the chain mock
            return None

    def approve_refund(self, refund_id: str) -> Refund:
        """Admin: approve a refund that is under review (emits `refund.completed`)."""
        for order in self._orders.values():
            for refund in order.refunds:
                if refund.refundId == refund_id:
                    if refund.status == "under_review":
                        self._complete_refund(order, refund, self._now())
                    return refund.model_copy()
        raise AuctionError("VALIDATION_FAILED", f"no refund {refund_id}", 400)

    def _delivery_event(self, order: Order, stage: str, report: ConditionReport | None) -> None:
        now = self._now()
        event = DeliveryEvent(stage=stage, at=_iso(now), photos=[], conditionReport=report)  # type: ignore[arg-type]
        order.delivery.stage = stage  # type: ignore[assignment]
        order.delivery.history.append(event)
        order.updatedAt = _iso(now)
        self._emit("delivery.updated", order.mandate, now, orderId=order.orderId, stage=stage,
                   at=event.at, photos=[],
                   conditionReport=report.model_dump() if report else None)

    # ---------------------------------------------------------- LLM tooling

    async def read_tool_definitions(self) -> list[dict]:
        return json.loads(json.dumps(MOCK_READ_TOOL_DEFINITIONS))

    async def call_read_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        if name not in READ_TOOLS:
            raise AuctionError("TOOL_NOT_ALLOWED", f"{name} is not a read tool")
        args = arguments or {}
        if name == "search_lots":
            lots = await self.search_lots(
                make=args.get("make"), model=args.get("model"), year_from=args.get("yearFrom"),
                year_to=args.get("yearTo"), fuel=args.get("fuel"), max_bid_usd=args.get("maxBidUsd"),
                status=args.get("status"), limit=args.get("limit"),
            )
            return {"lots": [sanitize_lot(lot) for lot in lots], "nextCursor": None}
        if name == "get_lot":
            return sanitize_lot(await self.get_lot(args["lotId"]))
        if name == "get_bid_status":
            return (await self.get_bid_status(args["bidId"])).model_dump(mode="json")
        if name == "quote_fees":
            return (await self.quote_fees(args["bidUsd"])).model_dump(mode="json")
        return (await self.get_order(args["orderId"])).model_dump(mode="json")


def _tool(name: str, description: str, properties: dict[str, dict]) -> dict:
    return {
        "name": name,
        "description": description,
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": properties,
            "required": list(properties),
            "additionalProperties": False,
        },
    }


# Descriptions are the exact texts the real server sends (API.md section 5). Argument names are
# the published ones, so the planning model sees the same shop in mock and real mode. Optional
# filters are nullable because strict mode needs every property listed in `required`.
MOCK_READ_TOOL_DEFINITIONS: list[dict] = [
    _tool(
        "search_lots",
        "Search car lots at the auction, soonest-ending first. All money is integer US cents. "
        "Results never include the seller's free-text description.",
        {
            "make": {"type": ["string", "null"], "description": "Exact make, e.g. Toyota. null = any."},
            "model": {"type": ["string", "null"], "description": "Exact model, e.g. Prius. null = any."},
            "yearFrom": {"type": ["integer", "null"], "description": "Oldest model year. null = any."},
            "yearTo": {"type": ["integer", "null"], "description": "Newest model year. null = any."},
            "fuel": {"type": ["string", "null"], "enum": ["petrol", "diesel", "hybrid", "electric", None],
                     "description": "null = any."},
            "maxBidUsd": {"type": ["integer", "null"],
                          "description": "Only lots whose current bid is at most this many US cents. null = any."},
            "status": {"type": ["string", "null"], "enum": ["open", "closed", "sold", "cancelled", None],
                       "description": "open = accepting bids; sold = closed with a winner; closed = ended "
                                      "without a sale; cancelled = withdrawn. null = open."},
            "limit": {"type": ["integer", "null"], "description": "1-50. null = 20."},
        },
    ),
    _tool(
        "get_lot",
        "Get one lot with its last 20 bids, the server time and milliseconds until it ends. Use "
        "`serverTime`/`endsInMs` for timing, not your own clock. Does not include the seller's description.",
        {"lotId": {"type": "string", "description": "Lot id, e.g. LOT-0003."}},
    ),
    _tool(
        "quote_fees",
        "Returns the auction fee, broker fee and invoice total if you win at this bid. `totalBaseUnits` "
        "is the minimum on-chain BidAuth amount needed to place this bid.",
        {"bidUsd": {"type": "integer", "description": "The bid in integer US cents."}},
    ),
    _tool(
        "get_bid_status",
        "Returns a bid's status: `leading`, `outbid`, `won` (with `orderId`), `lost` or `rejected`.",
        {"bidId": {"type": "string", "description": "Bid id returned when the bid was placed."}},
    ),
    _tool(
        "get_order",
        "Returns an order: invoice, payment status, delivery stage and photos, refunds and disputes.",
        {"orderId": {"type": "string", "description": "Order id from the lot.won event or the won bid."}},
    ),
]
