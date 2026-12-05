"""End-to-end behaviour on the mock auction, mock chain and mock KB, with no LLM."""
import asyncio
import time

from autobroker.auction.mock import MockAuction
from autobroker.audit import AuditLog
from autobroker.chain import MockChain
from autobroker.engine import Engine
from autobroker.kb import KnowledgeBase, MockRows
from autobroker.llm import LLM
from autobroker.personalities import PersonalityStore


class Clock:
    def __init__(self):
        self.t = time.time()

    def __call__(self):
        return self.t


def make_engine(tmp_path):
    clock = Clock()
    chain = MockChain()
    llm = LLM()
    llm.mode = "mock"  # never spend in tests
    engine = Engine(session_id="t", user_id="u", kb=KnowledgeBase(MockRows()), chain=chain,
                    auction=MockAuction(chain, now=clock), llm=llm,
                    store=PersonalityStore(tmp_path / "p.json"), audit=AuditLog())
    return engine, clock


async def mandate(engine, per_lot_usd=1_500_000):
    await engine.create_mandate(total_cap_usd=3_000_000, max_per_lot_usd=per_lot_usd, max_lots=1,
                                expires_in_minutes=600, landed_limit_tetri=7_000_000, rail="solana",
                                allowed_fuel=[], min_year=0)


def test_buy_flow_wins_pays_and_keeps_a_valid_audit_chain(tmp_path):
    async def run():
        engine, clock = make_engine(tmp_path)
        await mandate(engine)
        result = (await engine.start_bidding(["LOT-0001"]))[0]
        assert result["verdict"] == "allow", result
        t = engine.tracked["LOT-0001"]
        for _ in range(3000):
            if t.status not in ("watching", "leading", "outbid"):
                break
            clock.t += 1
            await engine.tick()
        assert t.status == "won", (t.status, t.lastReason, t.currentBidUsd, t.maxBidUsd)
        assert t.ourBidUsd <= t.maxBidUsd <= engine.assessments["LOT-0001"].safeCeilingUsd
        order = next(iter(engine.orders.values()))
        assert order.paymentStatus == "succeeded" and order.settleTxSig
        m = engine.mandate()
        assert m.spent == order.totalUsd * 10_000 and m.reserved == 0 and m.lotsWon == 1
        assert engine.audit.verify() == (True, None)
    asyncio.run(run())


def test_poisoned_lot_is_blocked_and_over_limit_bid_needs_the_user(tmp_path):
    async def run():
        engine, _ = make_engine(tmp_path)
        await mandate(engine, per_lot_usd=500_000)

        blocked = (await engine.start_bidding(["LOT-0007"]))[0]
        assert blocked["verdict"] == "deny" and engine.tracked["LOT-0007"].status == "blocked"
        assert "sellerDescription" not in engine.lot_view(engine.assessments["LOT-0007"])["lot"]
        assert engine.mandate().reserved == 0

        asked = await engine.propose_bid("LOT-0009", 660_000)  # invoice is above the $5,000 per-lot limit
        assert asked["verdict"] == "ask_user" and "OVER_PER_LOT" in asked["reasons"]
        assert engine.mandate().reserved == 0 and engine.pending.needsCosign
        done = await engine.answer(engine.pending.askId, "approve")
        assert done["result"]["verdict"] == "allow" and engine.tracked["LOT-0009"].status == "leading"
    asyncio.run(run())


def test_declined_card_is_paid_with_a_new_solana_mandate_and_a_repair_plan_follows(tmp_path):
    async def run():
        engine, clock = make_engine(tmp_path)
        await engine.create_mandate(total_cap_usd=3_000_000, max_per_lot_usd=1_500_000, max_lots=1,
                                    expires_in_minutes=600, landed_limit_tetri=7_000_000, rail="tbc",
                                    allowed_fuel=[], min_year=0)
        card = engine.mandate_address
        engine.auction.decline_next_payment = True
        assert (await engine.start_bidding(["LOT-0001"]))[0]["verdict"] == "allow"
        for _ in range(3000):
            clock.t += 1
            await engine.tick()
            if engine.orders and next(iter(engine.orders.values())).paymentStatus == "failed":
                break
        order = next(iter(engine.orders.values()))
        assert order.paymentStatus == "failed" and order.status == "awaiting_payment"
        assert engine.chain.get_mandate(card).spent == 0  # the decline was undone on chain

        assert (await engine.retry_payment(order.orderId))["reason"] == "NEEDS_NEW_MANDATE"
        await mandate(engine)  # the user signs a Solana mandate; the payment is repeated under it
        order = engine.orders[order.orderId]
        assert order.status == "paid" and engine.mandate().spent == order.totalUsd * 10_000

        plan = engine.repair_plan("LOT-0001")
        assert [s["stage"] for s in plan["steps"]][-1] == "paint" and plan["totalRangeGel"]["mid"] > 0
    asyncio.run(run())
