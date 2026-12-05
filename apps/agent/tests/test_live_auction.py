"""The real-auction layer with a stand-in for the MCP client (the real server is not up yet)."""
import asyncio

from autobroker.auction.base import Bid, BidLot, Invoice, Order
from autobroker.auction.live import LiveAuction

NOW = "2026-12-05T14:00:00.000Z"


class FakeServer:
    """Holds one bid whose status the test changes, like the auction would."""

    def __init__(self):
        self.status, self.opened, self.tasks = "leading", [], set()

    def bid(self) -> Bid:
        return Bid(bidId="BID-1", lotId="LOT-1", mandate="M1", amountUsd=500000, requiredAuthBaseUnits="1",
                   status=self.status, orderId="ORD-1" if self.status == "won" else None,
                   lot=BidLot(currentBidUsd=510000, minNextBidUsd=512500, endsAt=NOW, status="open"),
                   placedAt=NOW, updatedAt=NOW)

    def client(self, mandate):
        server = self

        class Client:
            async def __aenter__(self):
                server.opened.append(mandate)
                self.task = asyncio.current_task()
                return self

            async def __aexit__(self, *exc):
                assert asyncio.current_task() is self.task  # the SDK's rule: same task opens and closes

            async def place_bid(self, *a, **kw):
                server.tasks.add(asyncio.current_task() is self.task)
                return server.bid()

            async def get_bid_status(self, bid_id):
                server.tasks.add(asyncio.current_task() is self.task)
                return server.bid()

            async def get_order(self, order_id):
                return Order(orderId=order_id, lotId="LOT-1", bidId="BID-1", mandate="M1", rail="solana",
                             status="awaiting_payment", createdAt=NOW, updatedAt=NOW,
                             invoice=Invoice(hammerUsd=510000, auctionFeeUsd=95000, brokerFeeUsd=30000,
                                             totalUsd=635000, totalBaseUnits="6350000000", paymentRef="ab" * 32,
                                             lotIdHash="cd" * 32, merchant="MERCHANT", merchantTokenAccount="ATA",
                                             mint="MINT", dueAt=NOW))
        return Client()


def test_changes_on_the_server_become_events_once_and_sessions_stay_in_their_own_task():
    async def run():
        server = FakeServer()
        auction = LiveAuction(server.client)
        auction.mandate = "M1"
        # called from two different tasks, as HTTP handlers and the ticker do
        await asyncio.gather(asyncio.create_task(auction.place_bid("LOT-1", 500000)), auction.poll_once())
        assert auction.poll_events() == []  # nothing changed yet

        server.status = "outbid"
        await auction.poll_once()
        await auction.poll_once()  # a second look must not repeat the event
        outbid = auction.poll_events()
        assert [e.type for e in outbid] == ["bid.outbid"] and outbid[0].data["currentBidUsd"] == 510000

        server.status = "won"
        await auction.poll_once()
        won = auction.poll_events()
        assert [e.type for e in won] == ["lot.won"] and won[0].data["invoice"]["totalUsd"] == 635000
        assert won[0].mandate == "M1" and server.opened == ["M1"] and server.tasks == {True}
        await auction.close()
    asyncio.run(run())
