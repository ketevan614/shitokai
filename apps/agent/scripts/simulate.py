"""Sped-up auction benchmark: made-up customers, a crowd of rival bidders, many rounds.
No model calls, no chain, no money (KB_MODE/CHAIN_MODE/LLM_MODE are pinned before autobroker loads).

    uv run python scripts/simulate.py [rounds] [-v] [--kb mock|live] [--offers|--no-offers]
                                      [--deterrence 0|0.25] [--matrix]

Options
  rounds         rounds per customer (default 5). Everything is seeded: same arguments, same tables.
  --kb           knowledge base: mock (default, fixture data) or live (Postgres; exits if it does not answer).
                 The resolved backend is printed in the header.
  --offers       harness stand-in: when nothing is chased, offer the best remaining candidate (max 4 times).
                 Default ON until the engine does this itself; then the default will be switched off.
  --deterrence   ASSUMPTION, not measured: that share of incremental rivals quits when the agent raises by
                 5+ increments in one bid while the price is above 80% of that rival's limit. Default 0.
  --matrix       every customer under all five strategies (customer x strategy table) instead of its own.
  -v             print every tracked lot of every round.

World (what makes it hard)
  - Each round uses a seeded random 30 of the 43 lots, start prices jittered +/-10%.
  - 10% of lots have no rival. Otherwise 1-4 rivals (incremental, jump, sniper, lowball); the strongest one's
    limit is fixture ceiling x lognormal(0, 0.15).
  - The customer answers an agent question after 20-90 simulated seconds; 20% are never answered
    (the agent then waits for good). A question whose only reason is LOW_CONFIDENCE is approved, others declined.
  - Timers are compressed to at most ~11 simulated minutes on a fake clock stepped one second at a time.

Figures
  est margin   the agent's own margin estimate at the price paid.
  true margin  est margin minus a seeded repair surprise (sd 8/15/35% of the repair cost for high/medium/low
               confidence) plus seeded resale noise (sd 5% of resale). The agent never sees these.
  reference    best capital-feasible set (mandate total and number of cars, price = best rival limit + one
               increment, est margins) a bidder who knew every rival limit could have bought. Not an upper
               bound for true margin. It is a yardstick, not a promise.
  no feasible lot  the customer had no candidate and the reference is empty: such rounds are reported
               apart and left out of every total and percentage.
  calibration  winProbability and expectedPriceUsd at chase start vs. what happened (reliability bins, Brier
               score vs. always predicting the base rate, price error = expected minus actual).
  decomposition per round, GEL: reference - selection - overpay - lost cars = realized est margin.
"""
import argparse
import os
import sys

SPEC = argparse.ArgumentParser(description="AutoBroker auction benchmark (see the module docstring).")
SPEC.add_argument("rounds", nargs="?", type=int, default=5, help="rounds per customer (default 5)")
SPEC.add_argument("-v", dest="verbose", action="store_true", help="print every tracked lot")
SPEC.add_argument("--kb", choices=["mock", "live"], default="mock", help="knowledge base (default mock)")
SPEC.add_argument("--offers", action=argparse.BooleanOptionalAction, default=False,
                  help="harness offers the best remaining candidate when nothing is chased. Off by default: "
                       "the engine now offers approval-needed lots itself.")
SPEC.add_argument("--deterrence", type=float, choices=[0.0, 0.25], default=0.0,
                  help="ASSUMPTION: share of incremental rivals that quit after a 5+ increment raise "
                       "above 80%% of their limit (default 0)")
SPEC.add_argument("--matrix", action="store_true", help="run every customer under all five strategies")
ARGS = SPEC.parse_args()

# Settings read the environment when autobroker.config is imported, so pin it first.
os.environ["KB_MODE"] = "mock" if ARGS.kb == "mock" else "auto"
os.environ["CHAIN_MODE"] = "mock"
os.environ["LLM_MODE"] = "mock"

import asyncio  # noqa: E402
import itertools  # noqa: E402
import json  # noqa: E402
import pathlib  # noqa: E402
import random  # noqa: E402
import shutil  # noqa: E402
import statistics  # noqa: E402
import tempfile  # noqa: E402
import time  # noqa: E402
import types  # noqa: E402
from collections import Counter  # noqa: E402

from autobroker import engine as engine_mod  # noqa: E402
from autobroker import intent as intent_rules  # noqa: E402
from autobroker.auction.mock import FIXTURE_PATH, RIVAL, MockAuction  # noqa: E402
from autobroker.audit import AuditLog  # noqa: E402
from autobroker.chain import MockChain  # noqa: E402
from autobroker.engine import Engine  # noqa: E402
from autobroker.kb import get_kb  # noqa: E402
from autobroker.llm import LLM  # noqa: E402
from autobroker.models import SoftPrefs, UserIntent  # noqa: E402
from autobroker.personalities import PersonalityStore  # noqa: E402

FX = 2.7
STRATEGIES = ["sniper", "proxy", "aggressive", "conservative", "strategist"]
LOTS_PER_ROUND = 30
REPAIR_SD = {"high": 0.08, "medium": 0.15, "low": 0.35}
RESALE_SD = 0.05
STEPS = 760  # simulated seconds per round (the longest compressed timer is 660)


class Clock:
    def __init__(self):
        self.t = time.time()  # real start only because the policy check compares with the real date

    def __call__(self):
        return self.t


class CrowdAuction(MockAuction):
    """The mock auction with a seeded catalogue (30 of the lots, jittered start prices) and several
    rivals per lot instead of one fixed ceiling."""

    def __init__(self, chain, now, rng: random.Random, deterrence: float = 0.0):
        self._crowd_rng, self.deterrence = rng, deterrence
        ids = sorted(raw["lotId"] for raw in json.loads(FIXTURE_PATH.read_text(encoding="utf-8")))
        self.selected = set(rng.sample(ids, min(LOTS_PER_ROUND, len(ids))))
        self.crowd: dict[str, list[dict]] = {}
        self.start: dict[str, int] = {}
        super().__init__(chain, now=now)

    def _list(self, raw, at, min_seconds=0.0):
        if raw["lotId"] not in self.selected:
            return
        raw = dict(raw)
        r, base, inc = self._crowd_rng, int(raw["rivalCeilingUsd"]), int(raw["minIncrementUsd"])
        start = max(inc, round(int(raw["currentBidUsd"]) * r.uniform(0.9, 1.1) / inc) * inc)
        raw["currentBidUsd"] = start
        raw["endsInSeconds"] = 60 + min(float(raw["endsInSeconds"]), 3600.0) / 6  # compress the timers
        super()._list(raw, at, min_seconds)
        none = r.random() < 0.10  # no rival at all
        rivals = []
        for i in range(r.randint(1, 4)):
            kind = r.choice(["incremental", "incremental", "jump", "sniper", "lowball"])
            share = r.lognormvariate(0, 0.15) if i == 0 else r.uniform(0.6, 1.0)
            if kind == "lowball" and i > 0:
                share = r.uniform(0.5, 0.8)
            if i == 0 and kind == "lowball":
                kind = "incremental"  # rival 0 is the strongest one: never a lowballer
            val = int(base * share) // inc * inc
            if i == 0:
                val = max(val, start + 2 * inc)
            rivals.append({"kind": kind, "val": val, "react": r.uniform(1.5, 6.0), "lead": r.uniform(1.5, 5.0),
                           "deter": r.random() < self.deterrence and kind == "incremental"})
        self.crowd[raw["lotId"]] = [] if none else rivals
        self.start[raw["lotId"]] = start
        self._lots[raw["lotId"]].crowd_leader = None  # type: ignore[attr-defined]
        self._lots[raw["lotId"]].crowd_next = None  # type: ignore[attr-defined]

    async def place_bid(self, lot_id, amount_usd, client_bid_id=None):
        st = self._lots.get(lot_id)
        before = st.lot.currentBidUsd if st else 0
        bid = await super().place_bid(lot_id, amount_usd, client_bid_id)
        if st and self.deterrence and amount_usd - before >= 5 * st.lot.minIncrementUsd:
            for rv in self.crowd[lot_id]:  # ASSUMPTION (--deterrence): a big raise near the limit scares them off
                if rv["deter"] and amount_usd > 0.8 * rv["val"]:
                    rv["val"] = 0
        return bid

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


def informed_price(auction, lot_id):
    """What a bidder who knew every rival limit pays: one increment above the best rival that can bid."""
    inc, start = auction._lots[lot_id].lot.minIncrementUsd, auction.start[lot_id]
    top = max((rv["val"] for rv in auction.crowd[lot_id] if rv["val"] >= start + inc), default=None)
    return start + inc if top is None else top + inc


def pick_reference(cands, total, n):
    """Best capital-feasible set: at most n cars, invoices within the mandate total (exact, tiny search)."""
    best, best_v = (), 0
    for k in range(1, n + 1):
        for combo in itertools.combinations(cands, k):
            if sum(c[3] for c in combo) <= total and sum(c[2] for c in combo) > best_v:
                best, best_v = combo, sum(c[2] for c in combo)
    return best


async def one_round(kb, c, seed, tmp):
    clock, chain, llm = Clock(), MockChain(), LLM()
    llm.mode = "mock"
    engine_mod.time = types.SimpleNamespace(time=clock, monotonic=clock)  # no wall clock inside the engine
    auction = CrowdAuction(chain, clock, random.Random(seed), ARGS.deterrence)
    e = Engine(session_id=f"s{seed}", user_id="u", kb=kb, chain=chain, auction=auction, llm=llm, clock=clock,
               store=PersonalityStore(tmp / "p.json"), audit=AuditLog())
    e.personality_id, e.intent = c["personality"], c["intent"].model_copy(deep=True)
    total = c["total"] * 100
    budget = c["intent"].budgetGelTetri
    await e.create_mandate(total_cap_usd=total, max_per_lot_usd=total, max_lots=c["lots"], expires_in_minutes=600,
                           landed_limit_tetri=budget or int(total * FX * 1.85), rail="solana", allowed_fuel=[], min_year=0)
    await e.find_opportunities(limit=50)
    candidates = sum(1 for o in e.opportunities if o.score > 0)

    # Reference: best feasible set bought at informed prices, with the agent's own (estimated) margins.
    cands = []
    for lot_id, a in e.assessments.items():
        if a.blocked or a.safeCeilingUsd <= 0 or not e._matches_intent(a.lot):
            continue
        if intent_rules.exclusion_hits(a.lot, e.intent, a.firewall):
            continue
        price, model = informed_price(auction, lot_id), e.models[lot_id]
        margin, invoice = model.margin_tetri(price), model.invoice_cents(price)
        if price <= a.safeCeilingUsd and margin > 0 and invoice <= total:
            cands.append((lot_id, price, margin, invoice))
    ref = pick_reference(cands, total, c["lots"])
    ref_total, ref_ids = sum(x[2] for x in ref), {x[0] for x in ref}
    no_lot = candidates == 0 and not ref

    q = dict(asked=0, answered=0)
    cust_rng = random.Random(seed * 7919 + 13)
    cur = {"id": None, "at": 0.0, "never": False}
    frozen, qlots = set(), set()  # lots live while a question was open; lots that were asked about
    preds: dict[str, tuple[float, int]] = {}
    ASKS: Counter = Counter()
    live = ("watching", "leading", "outbid")

    orig_start = e.start_bidding

    async def start(lot_ids=None, approved=frozenset()):
        res = await orig_start(lot_ids, approved)
        for r in res:
            if r.get("verdict") == "allow" and "maxBidUsd" in r and r["lotId"] not in preds:
                opp = next((o for o in e.opportunities if o.lotId == r["lotId"]), None) or e._score(r["lotId"])
                preds[r["lotId"]] = (opp.winProbability, opp.expectedPriceUsd)  # as predicted when the chase started
        return res
    e.start_bidding = start

    async def customer():
        """Answer what the agent asks, late, and sometimes never. A weak-data warning alone is approved."""
        p = e.pending
        if p is None:
            return
        if p.askId != cur["id"]:
            cur.update(id=p.askId, at=clock.t + cust_rng.uniform(20, 90), never=cust_rng.random() < 0.20)
            q["asked"] += 1
            ASKS[tuple(sorted(p.reasons))] += 1
            if p.lotId:
                qlots.add(p.lotId)
        frozen.update(i for i, t in e.tracked.items() if t.status in live)  # the agent does nothing while it waits
        if not cur["never"] and clock.t >= cur["at"]:
            only_weak_data = set(p.reasons) <= {"LOW_CONFIDENCE"}
            q["answered"] += 1
            await e.answer(p.askId, "approve" if only_weak_data else "decline")

    if ARGS.verbose:
        orig = e.propose_bid

        async def spy(lot_id, amount, *args, **kw):
            r = await orig(lot_id, amount, *args, **kw)
            d = await e.auction.get_lot(lot_id)
            if r.get("verdict") != "allow" or e.tracked[lot_id].ourBidUsd != amount:
                print("      BID NOT PLACED", lot_id, amount // 100, "cur", d.currentBidUsd // 100, "left", d.endsInMs, {k: v for k, v in r.items() if k in ("verdict", "reasons", "error", "code")})
            return r
        e.propose_bid = spy

    tried, offers = set(), 0
    await e.start_bidding(None)
    await customer()
    for _ in range(STEPS):
        clock.t += 1
        await e.tick()
        await customer()
        won_n = sum(1 for t in e.tracked.values() if t.status == "won")
        busy = any(t.status in live for t in e.tracked.values())
        if ARGS.offers and e.pending is None and won_n < c["lots"] and not busy and offers < 4:
            # Harness stand-in (--offers): nothing is chased, so offer the best remaining candidate.
            offers += 1
            await e.find_opportunities(limit=50)
            nxt = next((o for o in e.opportunities if o.score > 0 and o.lotId not in tried and o.lotId not in e.tracked), None)
            if nxt:
                tried.add(nxt.lotId)
                await e.start_bidding([nxt.lotId])
                await customer()
                busy = True
        # Stop early once nothing can change: no live lot, no answer on its way, every chased lot closed.
        waiting = e.pending is not None and not cur["never"]
        offer_left = ARGS.offers and e.pending is None and won_n < c["lots"] and offers < 4
        if not busy and not waiting and not offer_left and all(auction._lots[i].finished for i in preds):
            break

    won, violations, paid_share, rows = [], [], [], []
    for lot_id, t in e.tracked.items():
        if t.status != "won":
            continue
        a, model = e.assessments[lot_id], e.models[lot_id]
        price = t.ourBidUsd
        est = model.margin_tetri(price)
        rng = random.Random(f"{seed}:{lot_id}")  # the hidden truth: fixed per lot and seed
        repair_noise = rng.gauss(0, REPAIR_SD[a.cost.confidence] * a.cost.repairGel)
        resale_noise = rng.gauss(0, RESALE_SD * a.cost.resaleUsedGel)
        true = est - repair_noise + resale_noise
        won.append(lot_id)
        rows.append(dict(lot=lot_id, price=price, est=est, true=true,
                         informed=model.margin_tetri(informed_price(auction, lot_id))))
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

    # Decomposition (tetri): reference - selection - overpay - lost = realized est margin, where
    #   overpay   = sum over won cars of (margin at the informed price - margin at the price paid)
    #   lost      = reference-set cars the agent chased and did not win, valued at informed prices
    #   selection = the rest: the reference's cars the agent never got to, and its won cars outside the reference
    realized_est = sum(r["est"] for r in rows)
    overpay = sum(r["informed"] - r["est"] for r in rows)
    lost = sum(x[2] for x in ref if x[0] in preds and e.tracked[x[0]].status != "won")
    selection = ref_total - realized_est - overpay - lost

    lost_open = {i for i in frozen if e.tracked[i].status in ("lost", "outbid")}
    lost_open |= {i for i in qlots if i in e.tracked and e.tracked[i].status in ("lost", "needs_approval")}
    calib = []
    for lot_id, (pw, ep) in preds.items():
        lot = auction._lots[lot_id].lot
        calib.append(dict(p=pw, expected=ep, won=e.tracked[lot_id].status == "won",
                          sold=lot.status == "sold", final=lot.currentBidUsd))
    return dict(won=won, rows=rows, est=realized_est, true=sum(r["true"] for r in rows), ref=ref_total, no_lot=no_lot,
                violations=violations, candidates=candidates, asked=q["asked"], answered=q["answered"],
                lost_open=len(lost_open), paid_share=paid_share, calib=calib, asks=ASKS,
                dec=dict(selection=selection, overpay=overpay, lost=lost), detail=detail,
                statuses=Counter(t.status for t in e.tracked.values()),
                reasons=Counter(t.lastReason for t in e.tracked.values() if t.status in ("walked_away", "lost")))


def per_round(x, n):
    return x / 100 / n if n else 0.0


def customer_table(results):
    print(f"{'customer':42} {'strategy':12} rounds  cars won/wanted  est margin/rd  true margin/rd  losing cars  "
          f"reference/rd  est/ref  paid/ceiling  violations")
    for c, rs in results:
        ok = [r for r in rs if not r["no_lot"]]
        n, wanted = len(ok), c["lots"] * len(ok)
        if not n:
            print(f"{c['name']:42} {c['personality']:12} {0:>2}/{len(rs):<3} no feasible lot in any round")
            continue
        won = sum(len(r["won"]) for r in ok)
        est, true, ref = (sum(r[k] for r in ok) for k in ("est", "true", "ref"))
        rows = [x for r in ok for x in r["rows"]]
        share = [x for r in ok for x in r["paid_share"]]
        losing = f"{sum(1 for x in rows if x['true'] < 0)}/{len(rows)}" if rows else "-"
        print(f"{c['name']:42} {c['personality']:12} {n:>2}/{len(rs):<3} {won:>4}/{wanted:<10} {per_round(est, n):>13,.0f}  "
              f"{per_round(true, n):>14,.0f}  {losing:>11}  {per_round(ref, n):>12,.0f}  {(est / ref if ref else 0):>7.0%}  "
              f"{(statistics.mean(share) if share else 0):>12.0%}  {sum(len(r['violations']) for r in rs)}")
        why = sum((r["reasons"] for r in ok), Counter())
        asked, ans = sum(r["asked"] for r in ok), sum(r["answered"] for r in ok)
        print(f"{'':42} candidates/round {statistics.mean(r['candidates'] for r in ok):.0f}, questions asked {asked} "
              f"answered {ans} unanswered {asked - ans}, cars lost while a question was open {sum(r['lost_open'] for r in ok)}, "
              f"not won because: {dict(why.most_common(4))}, end states: {dict(sum((r['statuses'] for r in ok), Counter()))}"
              + (f", no feasible lot in {len(rs) - n} round(s)" if n < len(rs) else ""))
        if ARGS.verbose:
            for r in rs:
                print("   ", r["detail"])
    flat = [r for _, rs in results for r in rs]
    ok = [r for r in flat if not r["no_lot"]]
    n = len(ok)
    rows = [x for r in ok for x in r["rows"]]
    est, true, ref = (sum(r[k] for r in ok) for k in ("est", "true", "ref"))
    print(f"\nTOTAL {len(flat)} rounds ({len(flat) - n} with no feasible lot, left out): cars won {sum(len(r['won']) for r in ok)}, "
          f"rounds with no car {sum(1 for r in ok if not r['won'])}, est margin {est / 100:,.0f} GEL, true margin {true / 100:,.0f} GEL, "
          f"reference {ref / 100:,.0f} GEL, cars losing money on true value {sum(1 for x in rows if x['true'] < 0)}/{len(rows)}"
          f" ({(sum(1 for x in rows if x['true'] < 0) / len(rows) if rows else 0):.0%}), violations {sum(len(r['violations']) for r in flat)}")
    asks = sum((r["asks"] for r in flat), Counter())
    print("questions put to the customer, by reason:", {"+".join(k): v for k, v in asks.items()})
    return flat


def decomposition(results):
    print("\nLoss decomposition, GEL per round: reference - selection - overpay - lost cars = realized est margin")
    print("  (overpay: paid above the informed price on won cars; lost cars: reference cars chased and lost; "
          "selection: the remainder, i.e. other lots chosen or not reached)")
    print(f"{'customer':42} {'reference':>10} {'selection':>10} {'overpay':>10} {'lost cars':>10} {'= est':>10}")
    for c, rs in results:
        ok = [r for r in rs if not r["no_lot"]]
        n = len(ok)
        if not n:
            continue
        v = [per_round(sum(r["dec"][k] for r in ok), n) for k in ("selection", "overpay", "lost")]
        ref, est = per_round(sum(r["ref"] for r in ok), n), per_round(sum(r["est"] for r in ok), n)
        print(f"{c['name']:42} {ref:>10,.0f} {v[0]:>10,.0f} {v[1]:>10,.0f} {v[2]:>10,.0f} {est:>10,.0f}")


def calibration(flat):
    cal = [x for r in flat if not r["no_lot"] for x in r["calib"]]
    print(f"\nCalibration of the agent's predictions at chase start ({len(cal)} chased lots)")
    if not cal:
        print("  nothing was chased")
        return
    print(f"  {'predicted win prob':20} {'lots':>5} {'mean predicted':>15} {'actual win rate':>16}")
    for lo in (0.0, 0.2, 0.4, 0.6, 0.8):
        b = [x for x in cal if lo <= x["p"] < lo + 0.2 or (lo == 0.8 and x["p"] >= 1.0)]
        if b:
            print(f"  {lo:.1f} - {lo + 0.2:.1f}{'':12} {len(b):>5} {statistics.mean(x['p'] for x in b):>15.2f} "
                  f"{statistics.mean(x['won'] for x in b):>16.2f}")
    rate = statistics.mean(x["won"] for x in cal)
    brier = statistics.mean((x["p"] - x["won"]) ** 2 for x in cal)
    base = statistics.mean((rate - x["won"]) ** 2 for x in cal)
    print(f"  win rate {rate:.2f}; Brier score {brier:.3f} vs {base:.3f} for always predicting {rate:.2f} "
          f"({'better' if brier < base else 'WORSE'} than the base rate)")
    err = [(x["expected"] - x["final"]) / 100 for x in cal if x["sold"]]
    if err:
        print(f"  expected price minus final price, {len(err)} sold lots, USD: mean {statistics.mean(err):+,.0f}, "
              f"median {statistics.median(err):+,.0f}, mean absolute {statistics.mean(abs(x) for x in err):,.0f}")


def matrix_table(grid):
    """grid[customer name][strategy] = list of rounds. Cell: true margin GEL per round / cars won."""
    print(f"\nTrue margin GEL per round / cars won (rounds with no feasible lot left out)")
    print(f"{'customer':42} " + " ".join(f"{s:>16}" for s in STRATEGIES))
    totals = {s: [0.0, 0, 0] for s in STRATEGIES}
    for c in CUSTOMERS:
        cells = []
        for s in STRATEGIES:
            ok = [r for r in grid[c["name"]][s] if not r["no_lot"]]
            if not ok:
                cells.append(f"{'no lot':>16}")
                continue
            true, cars = sum(r["true"] for r in ok), sum(len(r["won"]) for r in ok)
            totals[s][0] += true
            totals[s][1] += cars
            totals[s][2] += len(ok)
            cells.append(f"{per_round(true, len(ok)):>10,.0f} /{cars:>3}  ")
        print(f"{c['name']:42} " + " ".join(cells))
    print(f"{'ALL (per customer-round)':42} " + " ".join(
        f"{per_round(totals[s][0], totals[s][2]):>10,.0f} /{totals[s][1]:>3}  " for s in STRATEGIES))


async def main():
    kb = get_kb()
    if ARGS.kb == "live" and kb.backend == "mock":
        sys.exit("ERROR: --kb live was asked for, but Postgres did not answer (or has no data) and the knowledge "
                 "base fell back to the mock. Start the database or run with --kb mock.")
    print(f"knowledge base: {kb.backend} | rounds {ARGS.rounds} | offers {'on' if ARGS.offers else 'off'} | "
          f"deterrence {ARGS.deterrence:g}{' (ASSUMPTION)' if ARGS.deterrence else ''} | "
          f"{'matrix: every customer under all strategies' if ARGS.matrix else 'each customer with its own strategy'} | "
          f"llm/chain mock | seeded, repeatable")
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="sim-", dir=pathlib.Path(__file__).parent))
    started = time.time()
    try:
        if ARGS.matrix:
            grid = {}
            for ci, c in enumerate(CUSTOMERS):
                grid[c["name"]] = {}
                for s in STRATEGIES:
                    grid[c["name"]][s] = [await one_round(kb, {**c, "personality": s}, 1000 * ci + k, tmp)
                                          for k in range(ARGS.rounds)]
            matrix_table(grid)
            flat = [r for per in grid.values() for rs in per.values() for r in rs]
        else:
            results = []
            for ci, c in enumerate(CUSTOMERS):
                results.append((c, [await one_round(kb, c, 1000 * ci + k, tmp) for k in range(ARGS.rounds)]))
            flat = customer_table(results)
            decomposition(results)
        calibration(flat)
        for r in flat:
            for v in r["violations"]:
                print("  VIOLATION:", v)
        print(f"\n{len(flat)} rounds simulated")
        print(f"elapsed {time.time() - started:.0f}s", file=sys.stderr)  # stderr: stdout stays identical between runs
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
