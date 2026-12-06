"""Cost engine and bidding strategy on a fake KB with round numbers (no network, no fixture file).

Fixed inputs: fx 2.5 GEL/USD, broker fee $300 (30_000 cents), ASKING_TO_SALE_PCT 95.
Money: bids in USD cents, repair/customs/resale in GEL tetri.
"""
import math
import types
from decimal import Decimal

import pytest

from autobroker import cost as cost_mod
from autobroker.cost import CostModel
from autobroker.kb.base import CustomsResult, FeeResult, ModelRef, PriceStat, ShippingResult
from autobroker.models import (DamageAssessment, DamagePart, FirewallReport, Lot, LotAssessment, MandateView,
                               Opportunity, SoftPrefs, UserIntent)
from autobroker.personalities import BUILTIN, PersonalityStore
from autobroker.strategy import LotState, RivalModel, allocate, plan_bid, reserve_bid, score_lot, win_stats

FX = Decimal("2.5")


class FakeKB:
    class rows:
        @staticmethod
        def models():
            return [{"make": "Honda", "model": "Fit"}]

    def resolve_model(self, make, model):
        return ModelRef(id=1, make=make, model=model, bodyType="hatchback")

    def part_price(self, make, model, year, code, cond):
        if code == "door_fl":  # no price on any model
            return None
        return PriceStat(low=40_000, mid=50_000, high=60_000, n=5, recordIds=["part_price:1"])

    def labor_price(self, job, body_type):
        return PriceStat(low=10_000, mid=12_000, high=14_000, n=4, recordIds=["labor_price:1"])

    def customs_cost(self, year, cc, fuel, now_year=None):
        return CustomsResult(totalTetri=300_000, parts={}, ruleIds=["customs_rule:1"])

    def shipping_cost(self, location, body_type=None):
        return ShippingResult(usTransportCents=80_000, oceanCents=120_000, recordIds=["shipping:1"])

    def auction_fee(self, bid_cents):  # step function: band edge at $5000
        return FeeResult(feeCents=40_000 if bid_cents < 500_000 else 60_000, ruleId="fee:1")

    def resale_value(self, make, model, y1, y2, fuel, year=None, odometer_km=None):
        return PriceStat(low=3_600_000, mid=4_000_000, high=4_400_000, n=6, recordIds=["resale:1"])


def lot(damage="front"):
    return Lot(lotId="L1", make="Toyota", model="Prius", year=2015, engineCc=1800, fuel="hybrid", odometerKm=120_000,
               damagePrimary=damage, titleType="clean", location="Dallas, TX", currentBidUsd=400_000,
               minIncrementUsd=2_500, endsAt="2026-12-31T00:00:00Z")


def car(confidence, extra_part=False, damage="front"):
    parts = [DamagePart(partCode="hood", action="replace")]
    if extra_part:
        parts.append(DamagePart(partCode="door_fl", action="replace"))
    return CostModel(FakeKB(), lot(damage), DamageAssessment(parts=parts, overallConfidence=confidence),
                     FirewallReport(), FX)


def test_landed_cost_and_ceilings(monkeypatch):
    monkeypatch.setattr(cost_mod, "BROKER_FEE_USD_CENTS", 30_000)
    m = car("high")
    b = m.at(400_000)
    # repair: hood part 50_000 + paint_panel job 12_000 = 62_000 (mid); high = 60_000 + 14_000 = 74_000
    # resale: 4_000_000 * 95 // 100 = 3_800_000 (confidence high uses mid, no contingency)
    # invoice: 400_000 bid + 40_000 fee (bid < 500_000) + 30_000 broker = 470_000 cents
    # + transport 80_000 + ocean 120_000 = 670_000 cents * 2.5 = 1_675_000 tetri
    # total = 1_675_000 + customs 300_000 + repair 62_000 = 2_037_000; margin = 3_800_000 - 2_037_000 = 1_763_000
    assert (b.confidence, b.auctionFeeUsd, b.usTransportUsd, b.oceanFreightUsd) == ("high", 40_000, 80_000, 120_000)
    assert (b.customsGel, b.repairGel, b.serviceFeeGel) == (300_000, 62_000, 75_000)  # 30_000 cents * 2.5
    assert (b.resaleUsedGel, b.totalGel, b.marginGel) == (3_800_000, 2_037_000, 1_763_000)
    assert b.notes == []

    # value ceiling, min margin 500_000: 2.5 * (bid + 60_000 + 230_000) <= 3_800_000 - 362_000 - 500_000
    # = 2_938_000 -> bid + 290_000 <= 1_175_200 -> bid <= 885_200 -> 885_000 (fee already in the $5000+ band)
    v = m.value_ceiling(500_000)
    assert v == 885_000 and v > 500_000 > 400_000  # search crossed the fee band edge
    assert m.margin_tetri(v) >= 500_000 > m.margin_tetri(v + 2_500)
    # landed ceiling, limit 2_500_000: 2.5 * (bid + 290_000) <= 2_500_000 - 362_000 -> bid <= 565_200 -> 565_000
    limit = 2_500_000
    lc = m.landed_ceiling(limit)
    assert lc == 565_000
    assert m.total_tetri(lc) <= limit < m.total_tetri(lc + 2_500)
    # invoice limit 700_000: bid + 60_000 + 30_000 <= 700_000 -> 610_000
    assert m.max_bid_for_invoice(700_000) == 610_000


def test_uncertainty_costs_money(monkeypatch):
    monkeypatch.setattr(cost_mod, "BROKER_FEE_USD_CENTS", 30_000)
    high, med, low = car("high"), car("medium"), car("high", extra_part=True)
    # medium: repair (62_000 + 74_000)//2 = 68_000, +10% = 74_800; resale (3_420_000 + 3_800_000)//2 = 3_610_000
    assert (med.confidence, med.repair_used, med.resale_used) == ("medium", 74_800, 3_610_000)
    assert "CONTINGENCY:10" in med.at(400_000).notes
    # missing door_fl price -> low: repair high = 74_000 + paint 14_000 = 88_000, +25% = 110_000; resale low 3_420_000
    assert (low.confidence, low.repair_used, low.resale_used) == ("low", 110_000, 3_420_000)
    n = low.at(400_000).notes
    assert "CONTINGENCY:25" in n and "PART_PRICE_MISSING:door_fl" in n
    # ceilings at min margin 500_000: medium X <= 1_094_080 -> bid <= 804_080 -> 802_500; low X <= 1_004_000 -> bid <= 714_000 -> 712_500
    ceilings = [m.value_ceiling(500_000) for m in (high, med, low)]
    assert ceilings == [885_000, 802_500, 712_500]
    assert high.repair_used < med.repair_used < low.repair_used and high.resale_used > med.resale_used > low.resale_used

    flood = car("high", damage="flood")
    assert flood.confidence == "low" and "UNPRICEABLE_DAMAGE:flood" in flood.at(400_000).notes
    assert flood.repair_used > high.repair_used and flood.resale_used < high.resale_used


def _opp(lot_id, score, capital, p_win=0.5):
    return Opportunity(lotId=lot_id, title=lot_id, score=score, winProbability=p_win, expectedPriceUsd=capital,
                       expectedMarginGel=100_000, expectedProfitGel=50_000, capitalUsd=capital, roi=0.1,
                       maxBidUsd=capital, confidence="high", riskFlags=[], reasons=[])


def _mandate(cap_usd, max_lots=2):
    return MandateView(address="a", user="u", agent="g", merchant="m", rail="solana", totalCap=cap_usd * 1_000_000,
                       maxPerLot=cap_usd * 1_000_000, maxLots=max_lots, expiresAt=2_000_000_000,
                       landedCostLimitTetri=10_000_000, fxUsdGel=FX)


def test_bidding_strategy(tmp_path):
    # (a) rivals' top price ~ $5000 (median), sigma 0.3; current bid $4000, increment $25
    rivals = RivalModel(mu=math.log(500_000), sigma=0.3, source="prior")
    stats = {cap: win_stats(rivals, 400_000, 2_500, cap) for cap in (450_000, 550_000, 700_000)}
    assert stats[450_000][0] < stats[550_000][0] < stats[700_000][0]
    assert all(0 < p <= 1 and 402_500 <= price <= cap for cap, (p, price) in stats.items())
    assert win_stats(rivals, 400_000, 2_500, 402_000) == (0.0, 0)  # cap below next bid ($4025)

    # (b) personalities
    store = PersonalityStore(tmp_path / "p.json")
    sniper, proxy = store.get("sniper"), store.get("proxy")  # sniper window = 8 s
    st = LotState(seconds_left=60, first_seen_seconds_left=120, current_bid=300_000, increment=2_500,
                  we_lead=False, outbid_count=0, has_bid=False)
    assert plan_bid(sniper, st, 400_000).kind == "wait"
    late = plan_bid(sniper, LotState(5, 120, 300_000, 2_500, False, 0, False), 400_000)
    assert (late.kind, late.amount) == ("bid", 302_500)
    outbid = plan_bid(proxy, LotState(60, 120, 300_000, 2_500, False, 1, True), 400_000)
    assert (outbid.kind, outbid.amount) == ("bid", 302_500)  # minimum increment
    for p in BUILTIN:  # next bid $4025 > cap $4010: everyone walks away
        assert plan_bid(p, LotState(5, 120, 400_000, 2_500, False, 0, True), 401_000).kind == "walk_away"
        for has_bid in (True, False):  # a jump bid is clamped to the cap
            a = plan_bid(p, LotState(5, 120, 390_000, 2_500, False, 0, has_bid), 395_000)
            assert a.kind in ("bid", "wait", "walk_away") and a.amount <= 395_000

    strat = store.get("strategist")  # one decisive jump, then minimum raises; jump_ceiling caps the jump
    s0 = LotState(60, 120, 300_000, 2_500, False, 0, True)
    jump = plan_bid(strat, s0, 400_000)
    assert jump.amount > 302_500
    assert plan_bid(strat, s0, 400_000, jump_ceiling=310_000).amount == 310_000
    assert plan_bid(strat, LotState(60, 120, 300_000, 2_500, False, 1, True), 400_000).amount == 302_500
    rm = RivalModel(mu=math.log(300_000), sigma=0.3, source="prior")
    la = types.SimpleNamespace(lot=types.SimpleNamespace(currentBidUsd=300_000, minIncrementUsd=2_500))
    r = reserve_bid(la, rm, [], 500_000)
    assert 302_500 <= r <= 500_000 and r % 2_500 == 0
    assert reserve_bid(la, rm, [], 301_000) == 301_000

    # (c) allocation: two good lots of $5000 invoice each; free capital $7000 covers only one
    opps = [_opp("A", 5.0, 500_000), _opp("B", 9.0, 500_000)]
    want2 = UserIntent(quantity=2)
    assert allocate(opps, mandate=_mandate(7_000), personality=proxy, intent=want2) == ["B"]
    assert allocate(opps, mandate=_mandate(20_000), personality=proxy, intent=want2) == ["B", "A"]
    assert allocate(opps, mandate=_mandate(20_000), personality=proxy, intent=UserIntent(quantity=1)) == ["B"]


def test_allocation_takes_the_best_set_and_a_preference_never_creates_a_candidate_or_moves_a_cap(tmp_path):
    proxy = PersonalityStore(tmp_path / "p.json").get("proxy")
    # Two cars wanted, $7000 free: the top lot ($6000) would leave no room; the two $3500 lots are worth more.
    opps = [_opp("A", 9.0, 600_000), _opp("B", 5.0, 350_000), _opp("C", 5.0, 350_000)]
    assert sorted(allocate(opps, mandate=_mandate(7_000), personality=proxy, intent=UserIntent(quantity=2))) == ["B", "C"]
    # One car wanted: X is a long shot that closes last (20% x 1000), Y a near-sure, slightly smaller win that
    # closes first (90% x 210). Chasing X alone lets Y close; Y first, X if Y is lost, is worth more.
    one = [_opp("X", 200.0, 500_000, p_win=0.2), _opp("Y", 189.0, 500_000, p_win=0.9)]
    args = dict(mandate=_mandate(20_000), personality=proxy, intent=UserIntent())
    assert allocate(one, **args, ends_in={"X": 300, "Y": 120}) == ["Y"]
    assert allocate(one, **args, ends_in={"X": 120, "Y": 300}) == ["X"]  # X closes first: take the shot, Y waits
    assert allocate(one, **args, ends_in={"X": 300, "Y": 120}, skip={"Y"}) == ["X"]

    def scored(model, ceiling, prefs):
        l = model.lot
        a = LotAssessment(lot=l, firewall=FirewallReport(), damage=DamageAssessment(parts=[], overallConfidence="high"),
                          cost=model.at(l.currentBidUsd + l.minIncrementUsd), valueCeilingUsd=ceiling,
                          landedCeilingUsd=ceiling, safeCeilingUsd=ceiling)
        return score_lot(a, model, proxy, UserIntent(prefs=prefs), None, [])

    keen = SoftPrefs(lowMileage=1, newer=1, cleanTitle=1, lightDamage=1, cheapRepair=1, makes=["toyota"],
                     models=["Prius"], fuels=["hybrid"], bodyTypes=["hatchback"])
    good = car("high")
    plain, liked = (scored(good, good.value_ceiling(500_000), p) for p in (SoftPrefs(), keen))
    assert liked.score > plain.score > 0 and liked.maxBidUsd == plain.maxBidUsd
    assert liked.expectedMarginGel == plain.expectedMarginGel and "PREFERRED:fuel" in liked.reasons
    # A flooded car already bid up to its break-even: the risk outweighs the thin margin. No preference rescues it.
    flood = car("high", damage="flood")
    edge = flood.value_ceiling(0)
    flood.lot = flood.lot.model_copy(update={"currentBidUsd": edge - 7_500})
    plain, liked = (scored(flood, edge, p) for p in (SoftPrefs(), keen))
    assert plain.score <= 0 and liked.score == plain.score and liked.maxBidUsd == plain.maxBidUsd
    assert allocate([liked], mandate=_mandate(50_000), personality=proxy, intent=UserIntent()) == []
