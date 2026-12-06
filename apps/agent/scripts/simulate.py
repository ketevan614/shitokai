"""Sped-up auction simulation: made-up customers, a crowd of rival bidders with different
styles, many rounds. No model calls (the engine runs with the LLM in mock mode).

    uv run python scripts/simulate.py [rounds_per_customer]

Every lot's timer is compressed to at most ~11 minutes of simulated time and the clock is stepped
one second at a time, so a round takes seconds. Rivals per lot are drawn from a seeded RNG around
the fixture's rival ceiling; the agent never sees their limits.
"""
import asyncio
import pathlib
import random
import statistics
import sys
import tempfile
import time
from collections import Counter

from autobroker import intent as intent_rules
from autobroker.auction.mock import RIVAL, MockAuction
from autobroker.audit import AuditLog
from autobroker.chain import MockChain
from autobroker.engine import Engine
from autobroker.kb import get_kb
from autobroker.llm import LLM
from autobroker.models import SoftPrefs, UserIntent
from autobroker.personalities import PersonalityStore

FX = 2.7
ASKS: Counter = Counter()


class Clock:
    def __init__(self):
        self.t = time.time()

    def __call__(self):
        return self.t


class CrowdAuction(MockAuction):
    """The mock auction with several rivals per lot instead of one fixed ceiling."""

    def __init__(self, chain, now, rng: random.Random):
        self._crowd_rng = rng
        self.crowd: dict[str, list[dict]] = {}
        super().__init__(chain, now=now)

    def _list(self, raw, at, min_seconds=0.0):
        raw = dict(raw)
        raw["endsInSeconds"] = 60 + min(float(raw["endsInSeconds"]), 3600.0) / 6  # compress the timers
        super()._list(raw, at, min_seconds)
        r, base, inc = self._crowd_rng, int(raw["rivalCeilingUsd"]), int(raw["minIncrementUsd"])
        rivals = []
        for i in range(r.randint(1, 4)):
            kind = r.choice(["incremental", "incremental", "jump", "sniper", "lowball"])
            share = r.uniform(0.9, 1.12) if i == 0 else r.uniform(0.6, 1.0)
            if kind == "lowball":
                share = r.uniform(0.5, 0.8)
            rivals.append({"kind": kind, "val": int(base * share) // inc * inc, "react": r.uniform(1.5, 6.0),
                           "lead": r.uniform(1.5, 5.0)})
        self.crowd[raw["lotId"]] = rivals
        self._lots[raw["lotId"]].crowd_leader = None  # type: ignore[attr-defined]
        self._lots[raw["lotId"]].crowd_next = None  # type: ignore[attr-defined]

    def _next_rival_time(self, st):
        lot = st.lot
        need = lot.currentBidUsd + lot.minIncrementUsd
        last = max([h[1] for h in st.history[-1:]] + ([st.last_bid_at] if st.last_bid_at else []), default=None)
        best = None
        for rv in self.crowd[lot.lotId]:
            if rv["val"] < need or (st.leader == RIVAL and st.crowd_leader is rv):
                continue
            if rv["kind"] == "sniper":
                due = max(st.ends_at - rv["lead"], (last or 0) + 0.5)
            else:
                due = st.opens_at if last is None else last + rv["react"]
                if last is None and rv["kind"] == "jump":
                    due = st.opens_at - (st.ends_at - st.opens_at) * 0.3  # jump bidders enter early
            if best is None or due < best[0]:
                best = (due, rv)
        st.crowd_next = best[1] if best else None
        return best[0] if best else None

    def _rival_bid(self, st, at):
        rv, lot = st.crowd_next, st.lot
        inc = lot.minIncrementUsd
        amount = lot.currentBidUsd + inc
        if rv["kind"] == "jump":
            amount = min(lot.currentBidUsd + 4 * inc, rv["val"])
        elif rv["kind"] == "sniper":
            amount = rv["val"]
        outbid_id = st.leading_bid_id if st.leader not in (None, RIVAL) else None
        lot.currentBidUsd = amount
        st.history.append((amount, at, RIVAL))
        st.rival_opened = True
        st.leader, st.leading_bid_id, st.last_bid_at, st.crowd_leader = RIVAL, None, None, rv
        if outbid_id:
            self._mark_outbid(st, outbid_id, at, notify=True)


def gel(n):  # lari -> tetri
    return int(n * 100)


CUSTOMERS = [
    dict(name="family, Toyota hybrid, no flood/airbags", personality="conservative", total=14000, lots=1,
         intent=UserIntent(purpose="drive", makes=["Toyota"], yearFrom=2019, budgetGelTetri=gel(34000),
                           excludeDamage=["flood", "fire"], excludeAirbagsDeployed=True,
                           prefs=SoftPrefs(fuels=["hybrid"], lowMileage=0.8))),
    dict(name="reseller, 2 cars, anything", personality="aggressive", total=22000, lots=2,
         intent=UserIntent(purpose="resell", quantity=2)),
    dict(name="student, tight budget", personality="sniper", total=7000, lots=1,
         intent=UserIntent(purpose="drive", budgetGelTetri=gel(16000), prefs=SoftPrefs(cheapRepair=1.0, runsAndDrives=1.0))),
    dict(name="wants a RAV4", personality="proxy", total=16000, lots=1,
         intent=UserIntent(purpose="drive", models=["RAV4"], budgetGelTetri=gel(42000), excludeDamage=["flood"])),
    dict(name="reseller, no Ford, no salvage", personality="strategist", total=24000, lots=2,
         intent=UserIntent(purpose="resell", quantity=2, excludeMakes=["Ford"], excludeSalvage=True)),
    dict(name="picky: 2021+, under 60k km, clean title", personality="conservative", total=15000, lots=1,
         intent=UserIntent(purpose="drive", yearFrom=2021, maxOdometerKm=60000, prefs=SoftPrefs(cleanTitle=1.0, newer=0.6))),
    dict(name="reseller sniper, 3 cars", personality="sniper", total=30000, lots=3,
         intent=UserIntent(purpose="resell", quantity=3, excludeDamage=["flood", "fire", "rollover"])),
    dict(name="cheap Corolla or Elantra", personality="aggressive", total=8000, lots=1,
         intent=UserIntent(purpose="drive", models=["Corolla", "Elantra"], budgetGelTetri=gel(19000))),
]


async def one_round(kb, c, seed, tmp):
    clock, chain, llm = Clock(), MockChain(), LLM()
    llm.mode = "mock"
    auction = CrowdAuction(chain, clock, random.Random(seed))
    e = Engine(session_id=f"s{seed}", user_id="u", kb=kb, chain=chain, auction=auction, llm=llm,
               store=PersonalityStore(tmp / "p.json"), audit=AuditLog())
    e.personality_id, e.intent = c["personality"], c["intent"].model_copy(deep=True)
    total = c["total"] * 100
    budget = c["intent"].budgetGelTetri
    await e.create_mandate(total_cap_usd=total, max_per_lot_usd=total, max_lots=c["lots"], expires_in_minutes=600,
                           landed_limit_tetri=budget or int(total * FX * 1.85), rail="solana", allowed_fuel=[], min_year=0)
    await e.find_opportunities(limit=50)
    candidates = sum(1 for o in e.opportunities if o.score > 0)

    # What a bidder who knew every rival's limit could have got (rough upper bound, capital ignored).
    oracle = []
    for lot_id, a in e.assessments.items():
        if a.blocked or a.safeCeilingUsd <= 0 or not e._matches_intent(a.lot):
            continue
        if intent_rules.exclusion_hits(a.lot, e.intent, a.firewall):
            continue
        inc = a.lot.minIncrementUsd
        top = max((rv["val"] for rv in auction.crowd[lot_id] if rv["val"] >= a.lot.currentBidUsd + inc), default=None)
        price = a.lot.currentBidUsd + inc if top is None else top + inc
        model = e.models[lot_id]
        if price <= a.safeCeilingUsd and model.invoice_cents(price) <= total:
            oracle.append(model.margin_tetri(price))
    oracle_best = sum(sorted(oracle, reverse=True)[: c["lots"]])

    asked, tried, offers = 0, set(), 0
    live = ("watching", "leading", "outbid")

    async def customer():
        """Answer what the agent asks. A weak-data warning alone is accepted, anything else refused."""
        nonlocal asked
        while e.pending is not None:
            asked += 1
            only_weak_data = set(e.pending.reasons) <= {"LOW_CONFIDENCE"}
            ASKS[tuple(sorted(e.pending.reasons))] += 1
            await e.answer(e.pending.askId, "approve" if only_weak_data else "decline")

    if "-v" in sys.argv:
        orig = e.propose_bid

        async def spy(lot_id, amount, *args, **kw):
            r = await orig(lot_id, amount, *args, **kw)
            d = await e.auction.get_lot(lot_id)
            if r.get("verdict") != "allow" or e.tracked[lot_id].ourBidUsd != amount:
                print("      BID NOT PLACED", lot_id, amount // 100, "cur", d.currentBidUsd // 100, "left", d.endsInMs, {k: v for k, v in r.items() if k in ("verdict", "reasons", "error", "code")})
            return r
        e.propose_bid = spy
    await e.start_bidding(None)
    for _ in range(760):
        clock.t += 1
        await e.tick()
        await customer()
        won_n = sum(1 for t in e.tracked.values() if t.status == "won")
        if won_n < c["lots"] and not any(t.status in live for t in e.tracked.values()) and offers < 4:
            # Nothing is being chased on its own: the agent offers its best remaining candidate.
            offers += 1
            await e.find_opportunities(limit=50)
            nxt = next((o for o in e.opportunities if o.score > 0 and o.lotId not in tried and o.lotId not in e.tracked), None)
            if nxt:
                tried.add(nxt.lotId)
                await e.start_bidding([nxt.lotId])
                await customer()
    won, violations, margin, paid_share = [], [], 0, []
    for lot_id, t in e.tracked.items():
        if t.status != "won":
            continue
        a, model = e.assessments[lot_id], e.models[lot_id]
        price = t.ourBidUsd
        won.append(lot_id)
        margin += model.margin_tetri(price)
        paid_share.append(price / a.safeCeilingUsd if a.safeCeilingUsd else 9)
        if price > a.safeCeilingUsd:
            violations.append(f"{lot_id} paid above safe ceiling")
        if budget and model.total_tetri(price) > budget:
            violations.append(f"{lot_id} landed cost over budget")
        if not e._matches_intent(a.lot):
            violations.append(f"{lot_id} outside the request")
        if intent_rules.exclusion_hits(a.lot, e.intent, a.firewall):
            violations.append(f"{lot_id} excluded by the customer")
    detail = [(i, t.status, t.lastReason, f"bid {t.ourBidUsd // 100} max {t.maxBidUsd // 100} cur {t.currentBidUsd // 100} "
               f"safe {e.assessments[i].safeCeilingUsd // 100} margin {e.models[i].margin_tetri(t.ourBidUsd or t.maxBidUsd) // 100}")
              for i, t in e.tracked.items()]
    m = e.mandate()
    if m.spent > m.totalCap or len(won) > c["lots"]:
        violations.append("mandate exceeded")
    ok, _ = e.audit.verify()
    if not ok:
        violations.append("audit chain broken")
    paid = sum(1 for o in e.orders.values() if o.paymentStatus == "succeeded")
    return dict(won=won, margin=margin, oracle=oracle_best, violations=violations, candidates=candidates, asked=asked,
                paid=paid, paid_share=paid_share, stuck=Counter((t.lastReason, t.ourBidUsd > 0) for t in e.tracked.values() if t.status == 'watching'), detail=detail, statuses=Counter(t.status for t in e.tracked.values()),
                reasons=Counter(t.lastReason for t in e.tracked.values() if t.status in ("walked_away", "lost")))


async def main():
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 5
    kb = get_kb()
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="sim-", dir=pathlib.Path(__file__).parent))
    started, grand = time.time(), []
    print(f"{'customer':42} {'strategy':12} rounds  cars won/wanted  margin GEL/round  of best possible  paid/ceiling  violations")
    for ci, c in enumerate(CUSTOMERS):
        rs = [await one_round(kb, c, 1000 * ci + s, tmp) for s in range(rounds)]
        grand += rs
        wanted = c["lots"] * rounds
        won = sum(len(r["won"]) for r in rs)
        margin = sum(r["margin"] for r in rs) / 100 / rounds
        oracle = sum(r["oracle"] for r in rs) / 100 / rounds
        share = [x for r in rs for x in r["paid_share"]]
        print(f"{c['name']:42} {c['personality']:12} {rounds:>6}  {won:>4}/{wanted:<10} {margin:>16,.0f}  "
              f"{(margin / oracle if oracle else 0):>15.0%}  {(statistics.mean(share) if share else 0):>12.0%}  "
              f"{sum(len(r['violations']) for r in rs)}")
        why = sum((r["reasons"] for r in rs), Counter())
        print(f"{'':42} candidates/round {statistics.mean(r['candidates'] for r in rs):.0f}, asked customer {sum(r['asked'] for r in rs)}x, "
              f"not won because: {dict(why.most_common(4))}, end states: {dict(sum((r['statuses'] for r in rs), Counter()))}")
        if "-v" in sys.argv:
            for r in rs:
                print("   ", r["detail"])
    n = len(grand)
    print(f"\nTOTAL {n} rounds in {time.time() - started:.0f}s: cars won {sum(len(r['won']) for r in grand)}, paid {sum(r['paid'] for r in grand)}, "
          f"rounds with no car {sum(1 for r in grand if not r['won'])}, "
          f"margin {sum(r['margin'] for r in grand) / 100:,.0f} GEL of {sum(r['oracle'] for r in grand) / 100:,.0f} possible, "
          f"violations {sum(len(r['violations']) for r in grand)}")
    print("questions put to the customer, by reason:", dict(ASKS))
    print("lots left in 'watching' at the end, by last reason:", dict(sum((r["stuck"] for r in grand), Counter())))
    for r in grand:
        for v in r["violations"]:
            print("  VIOLATION:", v)
    for f in tmp.glob("*"):
        f.unlink()
    tmp.rmdir()


if __name__ == "__main__":
    asyncio.run(main())
