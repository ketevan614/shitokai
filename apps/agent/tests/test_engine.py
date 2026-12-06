"""End-to-end behaviour on the mock auction, mock chain and mock KB, with no LLM."""
import asyncio
import time

from autobroker.agent import Agent
from autobroker.auction.mock import MockAuction
from autobroker.audit import AuditLog
from autobroker.chain import MockChain
from autobroker.engine import Engine
from autobroker.kb import KnowledgeBase, MockRows
from autobroker.llm import LLM
from autobroker.models import UserIntent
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
                    store=PersonalityStore(tmp_path / "p.json"), audit=AuditLog(), clock=clock)
    return engine, clock


def own_style(engine, id_, **params):
    """A copy of the built-in 'proxy' style with other parameters."""
    base = engine.store.get("proxy")
    engine.store.save(base.model_copy(update={"id": id_, "ownerUserId": "u",
                                              "params": base.params.model_copy(update=params)}))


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


def test_exclusions_survive_a_follow_up_and_block_the_bid_while_preferences_leave_caps_alone(tmp_path):
    async def run():
        engine, _ = make_engine(tmp_path)
        await mandate(engine)
        agent = Agent(engine)
        caps = {o.lotId: o.maxBidUsd for o in await engine.find_opportunities()}

        await agent.run_tool("set_intent", {"purpose": "resell", "excludeMakes": ["ford"], "excludeDamage": ["flood"],
                                            "budgetGel": 90_000})
        # The follow-up names one new refusal; the model also sends the defaults it likes to fill in.
        r = await agent.run_tool("set_intent", {
            "excludeDamage": ["hail"], "excludeMakes": [], "excludeSalvage": False, "budgetGel": None, "makes": [],
            "preferFuels": ["hybrid", "steam"], "preferLowMileage": 1, "unsupported": ["red colour"]})
        i = engine.intent
        assert (i.excludeMakes, i.excludeDamage, i.budgetGelTetri, i.purpose) == (["ford"], ["flood", "hail"], 9_000_000, "resell")
        assert r["notApplied"] == ["red colour"] and r["ignoredValues"] == ["preferFuels:steam"]

        opps = await engine.find_opportunities()
        shown = {o.lotId for o in opps}
        assert shown and not shown & {"LOT-0008", "LOT-0010", "LOT-0011"}  # the two Fords and the hail car
        both = [o for o in opps if o.lotId in caps]  # each list is the top of a growing catalogue
        assert both and all(o.maxBidUsd == caps[o.lotId] for o in both)  # preferences reorder; no cap moved

        denied = await engine.propose_bid("LOT-0008", 270_000)  # naming the lot directly does not get around it
        assert denied["verdict"] == "deny" and "USER_EXCLUDED" in denied["reasons"] and engine.mandate().reserved == 0

        await agent.run_tool("set_intent", {"clear": ["excludeMakes"]})  # only an explicit clear lifts a refusal
        assert engine.intent.excludeMakes == [] and engine.intent.excludeDamage == ["flood", "hail"]
    asyncio.run(run())


def test_a_relisted_lot_is_assessed_and_tracked_afresh(tmp_path):
    async def run():
        engine, clock = make_engine(tmp_path)
        engine.auction.relist = True
        await mandate(engine)
        old = (await engine.assess("LOT-0001")).lot.endsAt
        clock.t += 100_000  # every listing closes unsold and comes up again
        result = (await engine.start_bidding(["LOT-0001"]))[0]
        now = await engine.auction.get_lot("LOT-0001")
        assert now.status == "open" and now.endsAt != old
        assert result["verdict"] == "allow", result
        assert engine.assessments["LOT-0001"].lot.endsAt == now.endsAt == engine.tracked["LOT-0001"].endsAt
    asyncio.run(run())


def test_a_won_car_frees_the_slot_for_the_next_lot_without_any_loss(tmp_path):
    async def run():
        engine, clock = make_engine(tmp_path)
        await engine.create_mandate(total_cap_usd=3_000_000, max_per_lot_usd=1_500_000, max_lots=2,
                                    expires_in_minutes=600, landed_limit_tetri=7_000_000, rail="solana",
                                    allowed_fuel=[], min_year=0)
        own_style(engine, "solo", maxConcurrentLots=1)
        engine.personality_id = "solo"
        engine.intent = UserIntent(quantity=2)
        await engine.start_bidding(None)
        for _ in range(3000):
            clock.t += 1
            await engine.tick()
            if any(t.status == "won" for t in engine.tracked.values()):
                break
        won = [i for i, t in engine.tracked.items() if t.status == "won"]
        assert won and len(engine.tracked) == 2, {i: t.status for i, t in engine.tracked.items()}
        assert all(t.status != "lost" for t in engine.tracked.values())
    asyncio.run(run())


def test_an_open_question_freezes_only_its_lot_and_lapses_into_no_answer(tmp_path):
    async def run():
        engine, clock = make_engine(tmp_path)
        await mandate(engine)
        own_style(engine, "strict", minConfidence="high")  # every medium-confidence lot needs a yes
        engine.lot_personality["LOT-0009"] = "strict"
        assert (await engine.start_bidding(["LOT-0001"]))[0]["verdict"] == "allow"
        asked = (await engine.start_bidding(["LOT-0009"]))[0]
        assert asked["verdict"] == "ask_user", asked
        ask_id = engine.pending.askId
        b = engine.tracked["LOT-0001"]
        for _ in range(3000):
            clock.t += 1
            await engine.tick()
            if b.outbidCount:
                break
        assert b.outbidCount and b.status == "leading"  # the outbid was answered while the question was open
        assert engine.pending and engine.pending.askId == ask_id
        clock.t = engine.pending.expiresAt + 1
        await engine.tick()
        a = engine.tracked["LOT-0009"]
        assert engine.pending is None and a.status == "walked_away" and a.lastReason == "NO_ANSWER"
        assert not [x for x in engine.auction._bids.values() if x.lotId == "LOT-0009"]
        assert any(e.action == "approval.decline" and e.payload.get("reason") == "NO_ANSWER" for e in engine.audit.entries())
    asyncio.run(run())


def test_only_the_reserve_is_held_so_two_lots_fit_and_the_cap_is_never_passed(tmp_path):
    async def run():
        engine, clock = make_engine(tmp_path)
        await engine.create_mandate(total_cap_usd=1_800_000, max_per_lot_usd=1_500_000, max_lots=2,
                                    expires_in_minutes=600, landed_limit_tetri=7_000_000, rail="solana",
                                    allowed_fuel=[], min_year=0)
        results = await engine.start_bidding(["LOT-0001", "LOT-0003"])
        assert [r["verdict"] for r in results] == ["allow", "allow"], results
        m = engine.mandate()
        assert 0 < m.reserved <= m.totalCap
        for _ in range(3000):
            clock.t += 1
            await engine.tick()
            m = engine.mandate()
            assert m.reserved + m.spent <= m.totalCap
            assert all(t.ourBidUsd <= t.maxBidUsd for t in engine.tracked.values())
            if all(t.status not in ("watching", "leading", "outbid") for t in engine.tracked.values()):
                break
    asyncio.run(run())
