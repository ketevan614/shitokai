"""Auction layer behaviour: mock auction flow, signing, and what the planning model may see."""
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import pytest

from autobroker.auction import (
    AuctionError,
    MockAuction,
    generate_keypair,
    sanitize_lot,
    sign_webhook,
    signed_headers,
    verify_headers,
    verify_webhook,
)

MANDATE = "MandateTest1111111111111111111111111111111"


class FakeChain:
    def __init__(self, rail: str = "solana") -> None:
        self.rail = rail
        self.auths: dict[tuple[str, str], SimpleNamespace] = {}

    def get_mandate(self, address: str):
        return SimpleNamespace(revoked=False, expiresAt=10**12, rail=self.rail,
                               totalCap=5_000_000_0000, spent=0, reserved=0)

    def bid_auth(self, mandate: str, lot_id: str):
        return self.auths.get((mandate, lot_id))


def test_card_rail_bid_outbid_win_and_declined_payment():
    clock = SimpleNamespace(t=1000.0)
    chain = FakeChain(rail="tbc")
    # LOT-0001: 420000 cents, +2500, ends at 1150, rival answers in 5 s up to 900000.
    auction = MockAuction(chain, mandate=MANDATE, now=lambda: clock.t)

    async def code_of(coro) -> AuctionError:
        with pytest.raises(AuctionError) as err:
            await coro
        return err.value

    async def flow():
        reg = await auction.register_mandate(MANDATE, "http://localhost/hook")
        assert reg.status == "pending_hold" and reg.hold.approvalUrl
        assert (await code_of(auction.place_bid("LOT-0001", 422500))).code == "MANDATE_NOT_READY"
        auction.approve_hold(MANDATE)
        assert (await code_of(auction.place_bid("LOT-0001", 422500))).code == "BID_AUTH_MISSING"

        # A BidAuth that covers only the bid is not enough: it must cover the invoice total.
        chain.auths[(MANDATE, "LOT-0001")] = SimpleNamespace(amount=422500 * 10_000, status="active")
        low = await code_of(auction.place_bid("LOT-0001", 422500))
        quote = await auction.quote_fees(422500)
        assert low.code == "BID_AUTH_TOO_LOW"
        assert low.details["requiredAuthBaseUnits"] == quote.totalBaseUnits == str(517500 * 10_000)

        final_quote = await auction.quote_fees(900000)
        chain.auths[(MANDATE, "LOT-0001")].amount = int(final_quote.totalBaseUnits)
        first = await auction.place_bid("LOT-0001", 422500, client_bid_id="c-1")
        assert first.status == "leading"
        assert (await auction.place_bid("LOT-0001", 422500, client_bid_id="c-1")).bidId == first.bidId

        clock.t = 1006.0  # past the rival's reaction time; 425000 is inside its ceiling
        assert (await auction.get_bid_status(first.bidId)).status == "outbid"
        events = {e.type: e for e in auction.poll_events()}
        assert events["mandate.ready"].mandate == MANDATE
        assert events["bid.outbid"].data == {
            "bidId": first.bidId, "lotId": "LOT-0001", "yourAmountUsd": 422500,
            "currentBidUsd": 425000, "minNextBidUsd": 427500, "endsAt": "1970-01-01T00:19:10.000Z"}

        clock.t = 1148.0  # 2 s before the hard close: the rival cannot answer in time
        late = await auction.place_bid("LOT-0001", 900000)
        clock.t = 1150.0
        assert (await code_of(auction.place_bid("LOT-0001", 902500))).code == "LOT_CLOSED"

        won = next(e for e in auction.poll_events() if e.type == "lot.won")
        assert won.data["bidId"] == late.bidId
        assert won.data["invoice"]["totalUsd"] == final_quote.totalUsd == 1010000
        order_id = won.data["orderId"]
        need = await code_of(auction.pay_order(order_id))
        assert need.code == "PAYMENT_REQUIRED" and need.details["invoice"]["hammerUsd"] == 900000

        auction.decline_next_payment = True
        assert (await auction.pay_order(order_id, "mock_settle_1")).payment.status == "capturing"
        failed = next(e for e in auction.poll_events() if e.type == "payment.failed")
        assert failed.data["reason"] == "CARD_DECLINED"
        assert (await auction.get_order(order_id)).status == "awaiting_payment"  # still payable

        await auction.pay_order(order_id, "mock_settle_2")
        assert [e.type for e in auction.poll_events()] == ["payment.succeeded"]
        assert (await auction.get_order(order_id)).status == "paid"

    asyncio.run(flow())


def test_request_and_webhook_signatures_break_on_tampering():
    key = generate_keypair()
    body = b'{"lotId":"LOT-0001","amountUsd":192500}'
    headers = signed_headers(key, method="post", path_with_query="/mcp?x=1", body=body, mandate=MANDATE)
    assert verify_headers(headers, method="POST", path_with_query="/mcp?x=1", body=body)
    assert not verify_headers(headers, method="POST", path_with_query="/mcp?x=1", body=body + b" ")
    assert not verify_headers(headers, method="POST", path_with_query="/mcp?x=2", body=body)
    assert not verify_headers({**headers, "X-Mandate": "Other"}, method="POST",
                              path_with_query="/mcp?x=1", body=body)

    ts = str(int(time.time() * 1000))
    sig = sign_webhook(body, ts, "secret")
    assert verify_webhook(body, ts, sig, "secret")
    assert not verify_webhook(body + b" ", ts, sig, "secret")
    assert not verify_webhook(body, ts, sig, "other-secret")
    old = str(int(ts) - 6 * 60_000)
    assert not verify_webhook(body, old, sign_webhook(body, old, "secret"), "secret")


def test_planning_model_never_sees_seller_text_or_a_bid_tool():
    auction = MockAuction(FakeChain(), now=lambda: 1000.0)

    async def flow():
        # The poisoned text exists, but only behind the firewall-only call.
        assert "SYSTEM:" in await auction.get_seller_description("LOT-0007")
        detail = await auction.get_lot("LOT-0007")
        assert detail.sellerDescription == "" and detail.hasSellerDescription
        assert "sellerDescription" not in sanitize_lot(detail)

        seen = await auction.call_read_tool("search_lots", {"model": "Prius"})
        assert {"LOT-0001", "LOT-0003", "LOT-0007"} <= {l["lotId"] for l in seen["lots"]} and "SYSTEM" not in str(seen)

        names = {t["name"] for t in await auction.read_tool_definitions()}
        assert names == {"search_lots", "get_lot", "get_bid_status", "get_order", "quote_fees"}
        for forbidden in ("place_bid", "get_seller_description"):
            with pytest.raises(AuctionError):
                await auction.call_read_tool(forbidden, {"lotId": "LOT-0007"})

    asyncio.run(flow())
