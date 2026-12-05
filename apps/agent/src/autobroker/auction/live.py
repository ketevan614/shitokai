"""REAL auction for the API process (AUCTION_MODE=mcp): Akaki's server through `McpAuction`.

Two things the plain client cannot do on its own:

1. Sessions. One MCP session serves one mandate, and the SDK requires a session to be opened,
   used and closed by the same asyncio task. HTTP handlers and the ticker are different tasks, so
   each session is owned by a small worker task that takes calls from a queue.

2. Events. The engine learns about "outbid", "won", "lost" and payment results from auction
   events. While the server does not deliver webhooks, `poll_once()` reads the state of our own
   bids and orders and turns every change into the same event the webhook would carry. When the
   webhooks arrive as well, the engine drops the duplicate (see Engine.handle_event).

NOT YET RUN AGAINST THE LIVE SERVER. The session and polling logic is tested with a stand-in
client (tests/test_live_auction.py).
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Any, Callable

from .base import AuctionError, AuctionEvent, Bid, Order, Registration

log = logging.getLogger(__name__)

# Calls that act for a mandate, and calls that only read the catalog.
MANDATE_CALLS = {"register_mandate", "get_mandate_registration", "place_bid", "get_bid_status", "get_order",
                 "pay_order", "request_refund", "open_dispute"}
CATALOG_CALLS = {"search_lots", "get_lot", "get_seller_description", "quote_fees", "read_tool_definitions",
                 "call_read_tool"}
OPEN_BID = ("leading", "outbid")
OPEN_PAYMENT = ("none", "verifying", "capturing")


def _snapshot(mandate: str, order: Order) -> tuple:
    """What we compare between polls. The delivery history length is included because a damage
    report on an order that is already delivered adds a history entry without changing the stage."""
    return (mandate, order.payment.status, order.delivery.stage, len(order.delivery.history),
            frozenset(r.refundId for r in order.refunds if r.status == "completed"),
            frozenset(r.refundId for r in order.refunds if r.status == "rejected"),
            frozenset(d.disputeId for d in order.disputes if d.status == "resolved"))


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class _Session:
    """One auction session, owned by one task."""

    def __init__(self, open_client: Callable[[], Any]):
        self._open = open_client
        self._queue: asyncio.Queue = asyncio.Queue()
        self._task: asyncio.Task | None = None

    async def call(self, method: str, *args: Any, **kwargs: Any) -> Any:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run())
        future: asyncio.Future = asyncio.get_running_loop().create_future()
        await self._queue.put((method, args, kwargs, future))
        return await future

    async def _run(self) -> None:
        try:
            async with self._open() as client:
                while True:
                    method, args, kwargs, future = await self._queue.get()
                    try:
                        result = await getattr(client, method)(*args, **kwargs)
                    except AuctionError as err:  # the server answered with an error: the session is fine
                        if not future.done():
                            future.set_exception(err)
                        continue
                    except Exception as err:  # transport broke: fail this call, reconnect on the next one
                        if not future.done():
                            future.set_exception(AuctionError("AUCTION_UNAVAILABLE", type(err).__name__, 503))
                        return
                    if not future.done():
                        future.set_result(result)
        except Exception as err:  # could not connect
            log.warning("auction session failed: %s", type(err).__name__)
        finally:
            while not self._queue.empty():  # nobody may wait forever on a dead session
                future = self._queue.get_nowait()[3]
                if not future.done():
                    future.set_exception(AuctionError("AUCTION_UNAVAILABLE", "the auction server is not reachable", 503))

    async def close(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass


class LiveAuction:
    """Same surface as the mock for the engine: set `mandate`, call the async methods, read
    `poll_events()`. The API ticker calls `poll_once()`."""

    def __init__(self, open_client: Callable[[str | None], Any]):
        """`open_client(mandate)` returns an async context manager yielding an `McpAuction`."""
        self._open = open_client
        self.mandate: str | None = None
        self._sessions: dict[str | None, _Session] = {}
        self._events: list[AuctionEvent] = []
        self._bids: dict[tuple[str, str], tuple[str, str]] = {}  # (mandate, lotId) -> (bidId, last status)
        self._orders: dict[str, tuple] = {}  # orderId -> _snapshot()
        self._holds: set[str] = set()  # card-rail mandates whose hold the user has not approved yet

    def _session(self, mandate: str | None) -> _Session:
        if mandate not in self._sessions:
            self._sessions[mandate] = _Session(lambda: self._open(mandate))
        return self._sessions[mandate]

    def __getattr__(self, name: str) -> Any:
        if name not in MANDATE_CALLS and name not in CATALOG_CALLS:
            raise AttributeError(name)  # mock-only helpers (approve_hold, reset, ...) do not exist here

        async def call(*args: Any, **kwargs: Any) -> Any:
            mandate = self.mandate  # read before the first await: another session may rebind it
            if name == "register_mandate":
                mandate = args[0] if args else kwargs["mandate"]
            if name in MANDATE_CALLS and not mandate:
                raise AuctionError("MANDATE_NOT_REGISTERED", "create a mandate first", 409)
            result = await self._session(mandate).call(name, *args, **kwargs)
            self._remember(mandate, result)
            return result
        return call

    def _remember(self, mandate: str | None, result: Any) -> None:
        """Start watching a bid we placed and an order we were shown."""
        if mandate and isinstance(result, Bid) and (mandate, result.lotId) not in self._bids:
            self._bids[(mandate, result.lotId)] = (result.bidId, result.status)
        elif mandate and isinstance(result, Bid) and self._bids[(mandate, result.lotId)][0] != result.bidId:
            self._bids[(mandate, result.lotId)] = (result.bidId, result.status)  # a raise is a new bid
        if isinstance(result, Registration) and result.status == "pending_hold":
            self._holds.add(result.mandate)  # the bank's answer comes later, through its callback
        if mandate and isinstance(result, Order) and result.orderId not in self._orders:
            self._orders[result.orderId] = _snapshot(mandate, result)

    # ------------------------------------------------------------------ events
    def poll_events(self) -> list[AuctionEvent]:
        events, self._events = self._events, []
        return events

    def _emit(self, type_: str, mandate: str, key: str, **data: Any) -> None:
        self._events.append(AuctionEvent(id=f"poll:{type_}:{key}", type=type_, createdAt=_now(), mandate=mandate, data=data))

    async def poll_once(self) -> None:
        """Compare our open bids and orders with the server and queue an event for every change."""
        for mandate in list(self._holds):
            try:
                reg: Registration = await self._session(mandate).call("get_mandate_registration", mandate)
            except AuctionError:
                continue
            if reg.status == "pending_hold":
                continue
            self._holds.discard(mandate)
            tbc = reg.hold.tbcPayId if reg.hold else mandate
            if reg.status == "active":
                self._emit("mandate.ready", mandate, tbc, buyingPowerUsd=reg.buyingPowerUsd)
            else:
                self._emit("mandate.failed", mandate, tbc, reason="HOLD_DECLINED")
        for (mandate, lot_id), (bid_id, last) in list(self._bids.items()):
            if last not in OPEN_BID:
                continue
            try:
                bid: Bid = await self._session(mandate).call("get_bid_status", bid_id)
            except AuctionError:
                continue
            if bid.status == last:
                continue
            self._bids[(mandate, lot_id)] = (bid_id, bid.status)
            if bid.status == "outbid":
                self._emit("bid.outbid", mandate, bid_id, bidId=bid_id, lotId=lot_id, yourAmountUsd=bid.amountUsd,
                           currentBidUsd=bid.lot.currentBidUsd, minNextBidUsd=bid.lot.minNextBidUsd, endsAt=bid.lot.endsAt)
            elif bid.status == "won" and bid.orderId:
                try:
                    order: Order = await self._session(mandate).call("get_order", bid.orderId)
                except AuctionError:
                    self._bids[(mandate, lot_id)] = (bid_id, last)  # try again on the next poll
                    continue
                self._remember(mandate, order)
                self._emit("lot.won", mandate, bid_id, bidId=bid_id, lotId=lot_id, orderId=order.orderId,
                           invoice=order.invoice.model_dump(mode="json"))
            elif bid.status in ("lost", "rejected"):
                self._emit("lot.lost", mandate, bid_id, bidId=bid_id, lotId=lot_id, finalPriceUsd=bid.lot.currentBidUsd,
                           reason="OUTBID" if bid.status == "lost" else "BID_REJECTED_AT_CLOSE")
        for order_id, before in list(self._orders.items()):
            mandate, pay, stage, steps, completed, rejected, resolved = before
            try:
                order = await self._session(mandate).call("get_order", order_id)
            except AuctionError:
                continue
            now = _snapshot(mandate, order)
            if now == before:
                continue
            self._orders[order_id] = now
            if order.payment.status != pay and pay in OPEN_PAYMENT:
                if order.payment.status == "succeeded":
                    self._emit("payment.succeeded", mandate, order_id, orderId=order_id)
                elif order.payment.status == "failed":
                    self._emit("payment.failed", mandate, f"{order_id}:{order.updatedAt}", orderId=order_id,
                               reason=order.payment.failureCode or "")
                # Card rail: one hold covers one capture, so the auction opens a new hold after each
                # payment attempt and the user has to approve it before the next bid.
                if order.rail == "tbc" and mandate not in self._holds:
                    try:
                        reg = await self._session(mandate).call("get_mandate_registration", mandate)
                    except AuctionError:
                        reg = None
                    if reg is not None and reg.status == "pending_hold" and reg.hold is not None:
                        self._holds.add(mandate)
                        self._emit("mandate.hold_required", mandate, reg.hold.tbcPayId, approvalUrl=reg.hold.approvalUrl,
                                   amountTetri=reg.hold.amountTetri)
            if order.delivery.stage != stage or len(order.delivery.history) != steps:
                last_step = order.delivery.history[-1].model_dump(mode="json") if order.delivery.history else {}
                self._emit("delivery.updated", mandate, f"{order_id}:{len(order.delivery.history)}", orderId=order_id,
                           stage=order.delivery.stage, conditionReport=last_step.get("conditionReport"),
                           photos=last_step.get("photos") or [])
            for r in order.refunds:
                if r.status == "completed" and r.refundId not in completed:
                    self._emit("refund.completed", mandate, r.refundId, orderId=order_id, refundId=r.refundId,
                               amountUsd=r.amountUsd)
                # The contract has no webhook for these two outcomes; only reading the order shows them.
                if r.status == "rejected" and r.refundId not in rejected:
                    self._emit("refund.rejected", mandate, r.refundId, orderId=order_id, refundId=r.refundId,
                               amountUsd=r.amountUsd)
            for d in order.disputes:
                if d.status == "resolved" and d.disputeId not in resolved:
                    self._emit("dispute.resolved", mandate, d.disputeId, orderId=order_id, disputeId=d.disputeId)

    async def close(self) -> None:
        for session in self._sessions.values():
            await session.close()
