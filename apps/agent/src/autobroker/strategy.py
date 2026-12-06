"""Bidding strategy. Plain code, no LLM.

Three pieces:
1. A rival model: the highest price the other bidders will pay is treated as log-normal,
   fitted to past hammer prices when the auction exposes them, else a prior tied to the car's
   own value. From it: P(win) for a given maximum bid and the price we expect to pay.
2. Scoring: expected value = P(win) x (margin at the expected price - risk penalties that
   depend on why the user is buying). Soft preferences add a bounded bonus, but only to a lot
   that is already worth buying without it: they reorder candidates, they never create one.
3. Allocation and timing: which lots get the mandate's capital (every authorization reserves
   it on-chain), and when and how much to bid under a personality. The set of lots is chosen
   as a whole (best total expected value inside the free capital and the number of cars
   wanted), and with one car left to buy the order in which lots close is taken into account.

One objective, many scopes: "find me a Prius" and "maximize profit" run the same code; the
user's request only narrows the lots and picks the risk weights.
"""
from __future__ import annotations

import math
from datetime import date
from dataclasses import dataclass
from typing import Literal

from .cost import CostModel
from .intent import key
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
# The cost engine already prices weak data into the margin (pessimistic repair and resale plus a
# contingency). For a reseller the margin is the whole outcome, so charging confidence again
# would count the same doubt twice; someone who keeps the car lives with what was not seen.
CONFIDENCE_FLAGS = ("confidence_low", "confidence_medium")
PREF_SHARE = 0.04  # a fully weighted soft preference is worth this share of resale value
PREF_SHARE_CAP = 0.10  # all preferences together: they order candidates, they do not outvote the money
MIN_SECONDS_TO_ACT = 10.0  # a lot closing sooner cannot be authorized and bid on in time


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


def pref_matches(a: LotAssessment, intent: UserIntent, body_type: str = "") -> dict[str, float]:
    """Each soft preference the user set -> how well this lot meets it, weight x fit, 0..1.
    Every input is a fixed field of the lot or of its assessment; nothing here reads text."""
    p, lot = intent.prefs, a.lot
    resale = a.cost.resaleEstimateGel.mid
    fit = {
        "lowMileage": p.lowMileage * max(0.0, 1 - lot.odometerKm / 250_000),
        "newer": p.newer * max(0.0, 1 - (date.today().year - lot.year) / 15),
        "lightDamage": p.lightDamage * (1.0 if lot.damagePrimary in ("minor_dents", "hail", "vandalism")
                                        else 0.4 if lot.damageSecondary is None else 0.0),
        "cleanTitle": p.cleanTitle * (lot.titleType == "clean"),
        "cheapRepair": p.cheapRepair * (max(0.0, 1 - a.cost.repairGel / (0.3 * resale)) if resale else 0.0),
        "runsAndDrives": p.runsAndDrives * (a.firewall.runsAndDrives is True),
        "make": 1.0 * (key(lot.make) in {key(x) for x in p.makes}),
        "model": 1.0 * (key(lot.model) in {key(x) for x in p.models}),
        "fuel": 1.0 * (lot.fuel in p.fuels),
        "bodyType": 1.0 * (bool(body_type) and body_type.lower() in p.bodyTypes),
    }
    return {k: round(v, 3) for k, v in fit.items() if v > 0}


def _pref_bonus_share(a: LotAssessment, intent: UserIntent, body_type: str = "") -> float:
    return min(PREF_SHARE * sum(pref_matches(a, intent, body_type).values()), PREF_SHARE_CAP)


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


RESERVE_Z90 = 1.2816  # z-score of the 90th percentile of a normal distribution


def reserve_bid(a: LotAssessment, model: RivalModel, history_cents: list[int], cap: int) -> int:
    """The bid worth reserving capital for at the start: the rivals' 90th-percentile top price
    (log-normal, same model as score_lot) or four steps above the first bid, whichever is higher,
    never above `cap` and never below the first bid. The knapsack counts this, not the full cap,
    because a lot normally sells far below its cap. `history_cents` is accepted for symmetry
    with score_lot; the fitted `model` already contains it."""
    step = a.lot.minIncrementUsd
    first_bid = a.lot.currentBidUsd + step
    if cap < first_bid:
        return cap
    p90 = round_down_to(int(math.exp(model.mu + RESERVE_Z90 * model.sigma)), step) + step
    return min(cap, max(first_bid + 4 * step, p90))


def score_lot(a: LotAssessment, model: CostModel, personality: Personality, intent: UserIntent,
              mandate: MandateView | None, history_cents: list[int]) -> Opportunity:
    """`intent` reaches exactly two things here: the risk weights (purpose) and the preference
    bonus. The bid cap is computed before either and from neither."""
    lot = a.lot
    title = f"{lot.year} {lot.make} {lot.model}"
    flags = risk_flags(a)
    reasons: list[str] = list(a.blockReasons)
    max_bid = personality_cap(a, model, personality, mandate)

    if a.blocked or max_bid < lot.currentBidUsd + lot.minIncrementUsd:
        if not a.blocked:
            first = lot.currentBidUsd + lot.minIncrementUsd
            reasons.append("NO_MARGIN" if a.valueCeilingUsd <= 0
                           # the next bid would already put the landed cost over the user's limit
                           else "OVER_BUDGET" if a.landedCeilingUsd < min(first, a.valueCeilingUsd)
                           else "PRICE_ABOVE_CAP")
        return Opportunity(lotId=lot.lotId, title=title, score=-1.0, winProbability=0.0, expectedPriceUsd=0,
                           expectedMarginGel=0, expectedProfitGel=0, capitalUsd=0, roi=0.0, maxBidUsd=max_bid,
                           confidence=a.cost.confidence, riskFlags=flags, reasons=reasons, blocked=a.blocked)

    breakeven = model.value_ceiling(0, lot.minIncrementUsd)
    rivals = fit_rival_model(history_cents, breakeven)
    p_win, price = win_stats(rivals, lot.currentBidUsd, lot.minIncrementUsd, max_bid)
    margin = model.margin_tetri(price) if price else 0

    factor = RESELL_RISK_FACTOR if intent.purpose == "resell" else 1.0
    counted = [f for f in flags if not (intent.purpose == "resell" and f in CONFIDENCE_FLAGS)]
    penalty = int(sum(RISK_SHARE.get(f, 0.0) for f in counted) * factor * a.cost.resaleEstimateGel.mid)
    body_type = getattr(model, "body_type", "") or ""
    matches = pref_matches(a, intent, body_type)
    bonus = int(_pref_bonus_share(a, intent, body_type) * a.cost.resaleEstimateGel.mid)
    worth = margin - penalty  # what the lot is worth to this user if won, before any preference
    # A preference may lift a lot that is worth buying above another such lot. It may not turn a
    # lot that is not worth buying into a candidate: at or below zero the bonus is not applied.
    utility = p_win * (worth + bonus if worth > 0 else worth)
    reasons += [f"PREFERRED:{k}" for k, v in matches.items() if v >= 0.5]
    capital_tetri = model.total_tetri(max_bid)
    reserve = reserve_bid(a, rivals, history_cents, max_bid)
    roi = (margin / capital_tetri) if capital_tetri else 0.0

    reasons.append(f"RIVALS_FROM_{rivals.source.upper()}")
    if CONFIDENCE_ORDER[a.cost.confidence] < CONFIDENCE_ORDER[personality.params.minConfidence]:
        reasons.append("NEEDS_APPROVAL_LOW_CONFIDENCE")
    if a.landedCeilingUsd < a.valueCeilingUsd:
        reasons.append("CAPPED_BY_LANDED_LIMIT")
    return Opportunity(
        lotId=lot.lotId, title=title, score=round(utility / 100, 2), winProbability=round(p_win, 3),
        expectedPriceUsd=price, expectedMarginGel=margin, expectedProfitGel=int(p_win * margin),
        capitalUsd=model.invoice_cents(reserve), roi=round(roi, 3), maxBidUsd=max_bid,
        confidence=a.cost.confidence, riskFlags=flags, reasons=reasons,
    )


def best_needing_approval(opps: list[Opportunity], chosen: list[str], skip: set[str],
                          ends_in: dict[str, float]) -> str | None:
    """The best lot to ask the user about: unblocked, positive score, flagged low confidence,
    not skipped or already chosen, closing in at least 60 s (unknown time counts as enough).
    Offered only when nothing is chosen or it beats the weakest chosen lot's score."""
    cands = [o for o in opps
             if not o.blocked and o.score > 0 and "NEEDS_APPROVAL_LOW_CONFIDENCE" in o.reasons
             and o.lotId not in skip and o.lotId not in chosen and ends_in.get(o.lotId, 60.0) >= 60.0]
    if not cands:
        return None
    best = max(cands, key=lambda o: o.score)
    picked = [o.score for o in opps if o.lotId in chosen]
    if chosen and picked and best.score <= min(picked):
        return None
    return best.lotId


def rank(opps: list[Opportunity]) -> list[Opportunity]:
    return sorted(opps, key=lambda o: (o.blocked, -o.score))


def allocate(opps: list[Opportunity], *, mandate: MandateView, personality: Personality,
             intent: UserIntent, active_lot_ids: set[str] = frozenset(),
             ends_in: dict[str, float] | None = None, skip: set[str] = frozenset()) -> list[str]:
    """Which lots to pursue now, best first.

    `score` is the expected value of chasing a lot (P(win) x what it is worth to this user),
    the same measure for a car to drive and a car to resell. Every authorization reserves
    capital on-chain until the lot closes, and the number of lots chased at once never exceeds
    how many cars the user still wants (we cannot win two when one was asked). So:

    - several cars wanted: the set with the highest total score that fits the free capital and
      the free slots (exact knapsack, not one top score at a time: two mid-priced lots can be
      worth more than the single best one that eats the whole mandate).
    - one car left to buy: lots close one after another, and losing one frees the slot for the
      next. Chasing the lot with the top score can mean sitting on a long shot while a surer,
      nearly as good lot closes. The lot to chase now is the earliest-closing one that is worth
      more if won than what waiting for the later lots is expected to bring. `ends_in` gives the
      seconds each lot has left; without it this falls back to the top score.

    `skip` holds lots given up on in this listing (walked away, declined by the user)."""
    wanted = min(intent.quantity, mandate.maxLots) - mandate.lotsWon
    slots = min(personality.params.maxConcurrentLots, wanted) - len(active_lot_ids)
    free = usdc_units_to_cents(mandate.totalCap - mandate.spent - mandate.reserved)
    if slots <= 0 or free <= 0:
        return []
    ok = [o for o in opps
          if not o.blocked and o.score > 0 and o.winProbability > 0 and o.lotId not in active_lot_ids
          and o.lotId not in skip and 0 < o.capitalUsd <= free
          # low confidence goes to the user as a question, not into the automatic set
          and "NEEDS_APPROVAL_LOW_CONFIDENCE" not in o.reasons]
    if not ok:
        return []
    if slots == 1:
        return [_next_in_time(ok, ends_in or {}).lotId]
    return [o.lotId for o in sorted(_best_set(ok, slots, free), key=lambda o: -o.score)]


def _next_in_time(ok: list[Opportunity], ends_in: dict[str, float]) -> Opportunity:
    """One slot: walk the lots from the last to close to the first, carrying the expected value
    of everything that closes later. A lot is worth chasing when winning it beats that."""
    if any(o.lotId not in ends_in for o in ok):
        return max(ok, key=lambda o: o.score)
    later = 0.0  # expected value of the lots that close after this one
    pick = ok[0]
    for o in sorted(ok, key=lambda o: -ends_in[o.lotId]):
        if_won = o.score / o.winProbability
        if if_won >= later:
            later = o.winProbability * if_won + (1 - o.winProbability) * later
            pick = o
    return pick


def _best_set(ok: list[Opportunity], slots: int, free: int) -> list[Opportunity]:
    """0/1 knapsack with two limits (capital, number of lots). Capital is counted in coarse
    units rounded up, so a chosen set always fits the real free capital."""
    unit = max(5_000, -(-free // 2_000))  # $50, coarser for a very large mandate
    room = free // unit
    best: dict[tuple[int, int], tuple[float, tuple[int, ...]]] = {(0, 0): (0.0, ())}  # (lots, units) -> (score, picks)
    for i, o in enumerate(ok):
        need = -(-o.capitalUsd // unit)
        for (n, used), (total, picks) in list(best.items()):
            state = (n + 1, used + need)
            if n < slots and state[1] <= room and total + o.score > best.get(state, (0.0, ()))[0]:
                best[state] = (total + o.score, (*picks, i))
    return [ok[i] for i in max(best.values(), key=lambda t: t[0])[1]]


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


OUTBID_COUNT_FROM_SHARE = 0.7  # walkAwayAfterOutbids counts only above this share of the max bid


def plan_bid(personality: Personality, state: LotState, max_bid: int, jump_ceiling: int = 0) -> BidAction:
    """What this personality does on this lot right now. Never returns more than `max_bid`.

    A jump-style personality jumps only while `outbid_count < maxJumps` (maxJumps 0 = always),
    then bids the minimum increment. `jump_ceiling > 0` caps a jump (never the minimum bid)."""
    p = personality.params
    if state.seconds_left <= 0:
        return BidAction("wait", reason="LOT_CLOSED")
    if state.we_lead:
        return BidAction("wait", reason="LEADING")
    next_min = state.current_bid + state.increment
    if next_min > max_bid:
        return BidAction("walk_away", reason="PRICE_ABOVE_CAP")
    # Giving up on the count of outbids applies to a bidding war near our limit. Far below it a
    # rival raising by the minimum step is normal, and leaving there throws away a good car.
    if (p.walkAwayAfterOutbids and state.outbid_count >= p.walkAwayAfterOutbids
            and next_min > OUTBID_COUNT_FROM_SHARE * max_bid):
        return BidAction("walk_away", reason="TOO_MANY_OUTBIDS")

    if not state.has_bid:  # entry timing; once in, answering an outbid is immediate
        if p.entryTiming == "last_seconds" and state.seconds_left > (p.lastSecondsWindow or 10):
            return BidAction("wait", reason="WAITING_FOR_LAST_SECONDS")
        if p.entryTiming == "mid" and state.seconds_left > state.first_seen_seconds_left / 2:
            return BidAction("wait", reason="WAITING_FOR_MID")

    amount = next_min
    if p.incrementStyle == "jump" and (not p.maxJumps or state.outbid_count < p.maxJumps):
        jump = round_down_to(int((p.jumpFraction or 0.25) * (max_bid - state.current_bid)), state.increment)
        amount = state.current_bid + max(jump, state.increment)
        if jump_ceiling > 0:
            amount = max(min(amount, jump_ceiling), next_min)
    return BidAction("bid", amount=min(amount, max_bid), reason="ENTER" if not state.has_bid else "ANSWER_OUTBID")
