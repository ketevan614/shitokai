"""Bidding strategy. Plain code, no LLM.

Three pieces:
1. A rival model: the highest price the other bidders will pay is treated as log-normal,
   fitted to past hammer prices when the auction exposes them, else a prior tied to the car's
   own value. From it: P(win) for a given maximum bid and the price we expect to pay.
2. Scoring: expected profit = P(win) x margin at the expected price, minus risk penalties that
   depend on why the user is buying (to drive it or to resell it), plus soft preferences.
3. Allocation and timing: which lots get the mandate's capital (every authorization reserves
   it on-chain), and when and how much to bid under a personality.

One objective, many scopes: "find me a Prius" and "maximize profit" run the same code; the
user's request only narrows the lots and picks the risk weights.
"""
from __future__ import annotations

import math
from datetime import date
from dataclasses import dataclass
from typing import Literal

from .cost import CostModel
from .models import LotAssessment, MandateView, Opportunity, Personality, UserIntent
from .money import round_down_to, usdc_units_to_cents
from .vocab import CONFIDENCE_ORDER

# Prior when there is no price history: rivals' top price has a median at this share of the
# break-even bid, with this spread (sigma of ln price).
PRIOR_MEDIAN_SHARE = 0.80
PRIOR_SIGMA = 0.30
MIN_SIGMA = 0.12
GRID = 48  # integration points

# Risk penalties as a share of the mid resale value. Someone who will drive the car carries
# hidden damage for years; a reseller passes part of it on, so the weights are halved.
RISK_SHARE = {"flood": 0.15, "fire": 0.15, "airbags": 0.05, "salvage": 0.03, "rollover": 0.08,
              "confidence_low": 0.08, "confidence_medium": 0.03}
RESELL_RISK_FACTOR = 0.5
PREF_SHARE = 0.04  # a fully weighted soft preference is worth this share of resale value


@dataclass(frozen=True)
class RivalModel:
    mu: float  # mean of ln(price in cents)
    sigma: float
    source: Literal["history", "prior"]

    def cdf(self, cents: float) -> float:
        if cents <= 0:
            return 0.0
        return 0.5 * (1 + math.erf((math.log(cents) - self.mu) / (self.sigma * math.sqrt(2))))


def fit_rival_model(history_cents: list[int], breakeven_cents: int) -> RivalModel:
    prices = [p for p in history_cents if p > 0]
    if len(prices) >= 3:
        logs = [math.log(p) for p in prices]
        mu = sum(logs) / len(logs)
        var = sum((x - mu) ** 2 for x in logs) / (len(logs) - 1)
        return RivalModel(mu, max(math.sqrt(var), MIN_SIGMA), "history")
    return RivalModel(math.log(max(breakeven_cents * PRIOR_MEDIAN_SHARE, 1.0)), PRIOR_SIGMA, "prior")


def win_stats(model: RivalModel, current_cents: int, increment: int, max_bid: int) -> tuple[float, int]:
    """P(we win with a top bid of `max_bid`) and the price we expect to pay if we do.

    The rivals' top price R is known to be at least the current bid, so the distribution is
    truncated there. We win when R < max_bid and then pay about R + one increment (an open
    ascending auction behaves like a second-price auction).
    """
    floor = max(current_cents, 1)
    first_bid = current_cents + increment
    if max_bid < first_bid:
        return 0.0, 0
    tail = 1.0 - model.cdf(floor)
    if tail < 1e-9:  # the price is already far above what the model thinks rivals pay
        return 0.02, first_bid
    lo, hi = math.log(floor), math.log(max_bid)
    if hi <= lo:
        return 0.0, 0
    step = (hi - lo) / GRID
    mass = weighted = 0.0
    for i in range(GRID):
        a, b = lo + i * step, lo + (i + 1) * step
        p = model.cdf(math.exp(b)) - model.cdf(math.exp(a))
        mass += p
        weighted += p * math.exp((a + b) / 2)
    p_win = min(max(mass / tail, 0.0), 1.0)
    if mass <= 0:
        return 0.0, 0
    expected = int(weighted / mass) + increment
    return p_win, min(max(round_down_to(expected, increment), first_bid), max_bid)


def risk_flags(a: LotAssessment) -> list[str]:
    flags = []
    codes = {a.lot.damagePrimary, a.lot.damageSecondary, *a.firewall.extraDamageCodes}
    if "flood" in codes or a.firewall.floodMentioned:
        flags.append("flood")
    if "fire" in codes:
        flags.append("fire")
    if "rollover" in codes:
        flags.append("rollover")
    if a.firewall.airbagsDeployed:
        flags.append("airbags")
    if a.lot.titleType == "salvage":
        flags.append("salvage")
    if a.cost.confidence != "high":
        flags.append(f"confidence_{a.cost.confidence}")
    return flags


def _pref_bonus_share(a: LotAssessment, intent: UserIntent) -> float:
    p, lot = intent.prefs, a.lot
    km = max(0.0, 1 - lot.odometerKm / 250_000)
    age = max(0.0, 1 - (date.today().year - lot.year) / 15)
    light = 1.0 if lot.damagePrimary in ("minor_dents", "hail", "vandalism") else 0.4 if lot.damageSecondary is None else 0.0
    clean = 1.0 if lot.titleType == "clean" else 0.0
    return PREF_SHARE * (p.lowMileage * km + p.newer * age + p.lightDamage * light + p.cleanTitle * clean)


def personality_cap(a: LotAssessment, model: CostModel, personality: Personality,
                    mandate: MandateView | None, own_reserved_units: int = 0) -> int:
    """The most this personality will bid on the lot: a share of the safe ceiling, kept to
    bids whose invoice (bid + fees) fits the per-lot limit and the capital the mandate has
    left. It can only lower the ceiling. `own_reserved_units` is what this same lot already
    holds on-chain, which is not extra capital."""
    step = a.lot.minIncrementUsd
    cap = round_down_to(int(a.safeCeilingUsd * personality.params.maxBidFractionOfCeiling), step)
    if mandate is not None:
        free = mandate.totalCap - mandate.spent - mandate.reserved + own_reserved_units
        limit = usdc_units_to_cents(min(mandate.maxPerLot, max(free, 0)))
        cap = min(cap, model.max_bid_for_invoice(limit, step))
    return max(cap, 0)


def score_lot(a: LotAssessment, model: CostModel, personality: Personality, intent: UserIntent,
              mandate: MandateView | None, history_cents: list[int]) -> Opportunity:
    lot = a.lot
    title = f"{lot.year} {lot.make} {lot.model}"
    flags = risk_flags(a)
    reasons: list[str] = list(a.blockReasons)
    max_bid = personality_cap(a, model, personality, mandate)

    if a.blocked or max_bid < lot.currentBidUsd + lot.minIncrementUsd:
        if not a.blocked:
            reasons.append("PRICE_ABOVE_CAP" if a.safeCeilingUsd > 0 else "NO_MARGIN")
        return Opportunity(lotId=lot.lotId, title=title, score=-1.0, winProbability=0.0, expectedPriceUsd=0,
                           expectedMarginGel=0, expectedProfitGel=0, capitalUsd=0, roi=0.0, maxBidUsd=max_bid,
                           confidence=a.cost.confidence, riskFlags=flags, reasons=reasons, blocked=a.blocked)

    breakeven = model.value_ceiling(0, lot.minIncrementUsd)
    rivals = fit_rival_model(history_cents, breakeven)
    p_win, price = win_stats(rivals, lot.currentBidUsd, lot.minIncrementUsd, max_bid)
    margin = model.margin_tetri(price) if price else 0

    factor = RESELL_RISK_FACTOR if intent.purpose == "resell" else 1.0
    penalty = int(sum(RISK_SHARE.get(f, 0.0) for f in flags) * factor * a.cost.resaleEstimateGel.mid)
    bonus = int(_pref_bonus_share(a, intent) * a.cost.resaleEstimateGel.mid)
    utility = p_win * (margin - penalty + bonus)
    capital_tetri = model.total_tetri(max_bid)
    roi = (margin / capital_tetri) if capital_tetri else 0.0

    reasons.append(f"RIVALS_FROM_{rivals.source.upper()}")
    if CONFIDENCE_ORDER[a.cost.confidence] < CONFIDENCE_ORDER[personality.params.minConfidence]:
        reasons.append("NEEDS_APPROVAL_LOW_CONFIDENCE")
    if a.landedCeilingUsd < a.valueCeilingUsd:
        reasons.append("CAPPED_BY_LANDED_LIMIT")
    return Opportunity(
        lotId=lot.lotId, title=title, score=round(utility / 100, 2), winProbability=round(p_win, 3),
        expectedPriceUsd=price, expectedMarginGel=margin, expectedProfitGel=int(p_win * margin),
        capitalUsd=model.invoice_cents(max_bid), roi=round(roi, 3), maxBidUsd=max_bid,
        confidence=a.cost.confidence, riskFlags=flags, reasons=reasons,
    )


def rank(opps: list[Opportunity]) -> list[Opportunity]:
    return sorted(opps, key=lambda o: (o.blocked, -o.score))


def allocate(opps: list[Opportunity], *, mandate: MandateView, personality: Personality,
             intent: UserIntent, active_lot_ids: set[str] = frozenset()) -> list[str]:
    """Which lots to pursue now.

    Every authorization reserves capital on-chain, so this is a knapsack over the mandate's
    free capital. It is filled greedily: by score for a buyer who wants one good car, by
    expected profit per reserved dollar for a reseller. The number of lots chased at once
    never exceeds how many cars the user still wants, so we cannot win two when one was asked.
    """
    wanted = min(intent.quantity, mandate.maxLots) - mandate.lotsWon
    slots = min(personality.params.maxConcurrentLots, wanted) - len(active_lot_ids)
    free = usdc_units_to_cents(mandate.totalCap - mandate.spent - mandate.reserved)
    if slots <= 0 or free <= 0:
        return []

    def key(o: Opportunity) -> float:
        if intent.purpose == "resell" and o.capitalUsd:
            return o.expectedProfitGel / o.capitalUsd
        return o.score

    chosen: list[str] = []
    for o in sorted(opps, key=key, reverse=True):
        if len(chosen) >= slots:
            break
        if o.blocked or o.score <= 0 or o.lotId in active_lot_ids:
            continue
        if "NEEDS_APPROVAL_LOW_CONFIDENCE" in o.reasons:
            continue  # goes to the user as a question, not into the automatic set
        if o.capitalUsd > free:
            continue
        chosen.append(o.lotId)
        free -= o.capitalUsd
    return chosen


@dataclass(frozen=True)
class LotState:
    seconds_left: float
    first_seen_seconds_left: float
    current_bid: int
    increment: int
    we_lead: bool
    outbid_count: int
    has_bid: bool


@dataclass(frozen=True)
class BidAction:
    kind: Literal["wait", "bid", "walk_away"]
    amount: int = 0
    reason: str = ""


def plan_bid(personality: Personality, state: LotState, max_bid: int) -> BidAction:
    """What this personality does on this lot right now. Never returns more than `max_bid`."""
    p = personality.params
    if state.seconds_left <= 0:
        return BidAction("wait", reason="LOT_CLOSED")
    if state.we_lead:
        return BidAction("wait", reason="LEADING")
    next_min = state.current_bid + state.increment
    if next_min > max_bid:
        return BidAction("walk_away", reason="PRICE_ABOVE_CAP")
    if p.walkAwayAfterOutbids and state.outbid_count >= p.walkAwayAfterOutbids:
        return BidAction("walk_away", reason="TOO_MANY_OUTBIDS")

    if not state.has_bid:  # entry timing; once in, answering an outbid is immediate
        if p.entryTiming == "last_seconds" and state.seconds_left > (p.lastSecondsWindow or 10):
            return BidAction("wait", reason="WAITING_FOR_LAST_SECONDS")
        if p.entryTiming == "mid" and state.seconds_left > state.first_seen_seconds_left / 2:
            return BidAction("wait", reason="WAITING_FOR_MID")

    amount = next_min
    if p.incrementStyle == "jump":
        jump = round_down_to(int((p.jumpFraction or 0.25) * (max_bid - state.current_bid)), state.increment)
        amount = state.current_bid + max(jump, state.increment)
    return BidAction("bid", amount=min(amount, max_bid), reason="ENTER" if not state.has_bid else "ANSWER_OUTBID")
