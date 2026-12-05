"""Cost engine (brief 10.4). Plain code, no LLM. Every figure carries its KB record ids.

landed cost = bid + auction fee + US transport + ocean freight   (USD, converted at the mandate's FX)
            + customs + repair + service fee                       (GEL)
margin      = resale value in Georgia - landed cost

Uncertainty is priced in, not ignored: the lower the confidence, the more pessimistic the
repair and resale figures the engine uses (a guard against the winner's curse: if we win, it
is because every other bidder valued the car lower than we did).
"""
from __future__ import annotations

import os
from decimal import Decimal

from .kb.base import KnowledgeBase, PriceStat
from .models import (
    Confidence, CostBreakdown, DamageAssessment, FirewallReport, Lot, Range3, RepairLine, SourceRef,
)
from .money import cents_to_tetri, round_down_to, tetri_to_cents
from .vocab import CONFIDENCE_ORDER, PAINTED_PARTS, UNPRICEABLE_DAMAGE, WELDED_PARTS

# The auction's flat broker fee (apps/auction/API.md: BROKER_FEE_USD_CENTS). Used for estimates;
# the amount actually authorized on-chain always comes from the auction's own quote_fees.
BROKER_FEE_USD_CENTS = int(os.getenv("BROKER_FEE_USD_CENTS", "30000"))
# Share of the asking price a car actually sells for in Georgia. ASSUMPTION (no sale data).
ASKING_TO_SALE_PCT = 95
# Extra repair budget for what photos and codes cannot show.
CONTINGENCY_PCT = {"high": 0, "medium": 10, "low": 25}
MIN_RECORDS_FOR_HIGH = 3


def _weaker(a: Confidence, b: Confidence) -> Confidence:
    return a if CONFIDENCE_ORDER[a] <= CONFIDENCE_ORDER[b] else b


class CostModel:
    """Everything about one lot that does not depend on the bid, computed once.

    `at(bid)` is then cheap, so the ceiling search can call it many times.
    """

    def __init__(self, kb: KnowledgeBase, lot: Lot, damage: DamageAssessment,
                 firewall: FirewallReport, fx_usd_gel: Decimal, now_year: int | None = None):
        self.kb, self.lot, self.fx = kb, lot, fx_usd_gel
        self.notes: list[str] = []
        self.sources: list[SourceRef] = []
        confidence: Confidence = damage.overallConfidence

        # --- repair: parts and labour -------------------------------------------------
        self.lines: list[RepairLine] = []
        body_type = getattr(kb.resolve_model(lot.make, lot.model), "bodyType", None)
        self.body_type: str = body_type or ""
        parts = [(p.partCode, p.action) for p in damage.parts]
        jobs = list(damage.jobs)
        if firewall.airbagsDeployed:
            for code in ("airbag_driver", "airbag_passenger"):
                if code not in [p for p, _ in parts]:
                    parts.append((code, "replace"))
            if "airbag_reset" not in jobs:
                jobs.append("airbag_reset")

        for code, action in parts:
            if action == "replace" and code not in WELDED_PARTS:
                stat = kb.part_price(lot.make, lot.model, lot.year, code, "used")
                if stat is None:  # no price for this model: price of the same part on other models
                    self._add_line(code, "part", action, self._other_models_price(code), estimated=True)
                else:
                    self._add_line(code, "part", action, stat)
                if code in PAINTED_PARTS:
                    jobs.append("paint_panel")
            elif action == "replace":  # welded panel: heavy body work, no bolt-on part
                jobs += ["body_straighten_heavy", "paint_panel"]
            elif action == "repair":
                jobs.append("body_straighten_light")
                if code in PAINTED_PARTS:
                    jobs.append("paint_panel")
            else:  # paint
                jobs.append("paint_panel")

        for job in jobs:  # repeated jobs are intended: one paint job per panel
            self._add_line(job, "labor", None, kb.labor_price(job, body_type))

        for line in self.lines:
            if line.estimated:  # a class average is a real figure but a weak one; nothing at all is worse
                confidence = _weaker(confidence, "medium") if line.n else "low"
            elif line.n < MIN_RECORDS_FOR_HIGH:
                confidence = _weaker(confidence, "medium")
        # A part priced from other models of the same body type is a class average too, however
        # many rows it has: the KB says so in the note, and the estimate must not read as "high".
        borrowed = sorted({s.field.split(".", 1)[1] for s in self.sources
                           if s.field.startswith("repair.") and "body_type_fallback" in (s.note or "")})
        for code in borrowed:
            self.notes.append(f"PART_PRICE_FROM_OTHER_MODELS:{code}")
            confidence = _weaker(confidence, "medium")

        damage_codes = {lot.damagePrimary, lot.damageSecondary, *firewall.extraDamageCodes} - {None}
        if firewall.floodMentioned:
            damage_codes.add("flood")
        for code in sorted(damage_codes & UNPRICEABLE_DAMAGE):
            self.notes.append(f"UNPRICEABLE_DAMAGE:{code}")
            confidence = "low"

        self.repair = Range3(
            low=sum(l.lowTetri for l in self.lines),
            mid=sum(l.midTetri for l in self.lines),
            high=sum(l.highTetri for l in self.lines),
        )

        # --- fixed costs ---------------------------------------------------------------
        customs = kb.customs_cost(lot.year, lot.engineCc, lot.fuel, now_year)
        self.customs_tetri = customs.totalTetri
        self.sources.append(SourceRef(field="customsGel", kbRecordIds=[str(r) for r in customs.ruleIds]))
        if not customs.ruleIds:
            self.notes.append("CUSTOMS_RULES_MISSING")
            confidence = "low"

        # The fee is looked up per bid. If the table has no band for this lot's price, every total
        # would silently carry a zero fee: say so and stop trusting the figure.
        if kb.auction_fee(lot.currentBidUsd + (lot.minIncrementUsd or 0)).ruleId is None:
            self.notes.append("AUCTION_FEE_RULE_MISSING")
            confidence = "low"

        ship = kb.shipping_cost(lot.location, body_type)
        if ship is None:
            self.us_transport_cents = self.ocean_cents = 0
            self.notes.append("SHIPPING_RATE_MISSING")
            confidence = "low"
        else:
            self.us_transport_cents, self.ocean_cents = ship.usTransportCents, ship.oceanCents
            self.sources.append(SourceRef(field="shipping", kbRecordIds=ship.recordIds, note=ship.note))
            if ship.note:
                confidence = _weaker(confidence, "medium")

        # --- resale --------------------------------------------------------------------
        # Kernel-weighted by year and mileage: the value of cars like this one, not the model average.
        resale = kb.resale_value(lot.make, lot.model, lot.year - 1, lot.year + 1, lot.fuel,
                                 year=lot.year, odometer_km=lot.odometerKm)
        if resale is not None:
            # Listings are asking prices; cars sell for less. ASSUMPTION, not measured.
            resale = resale.model_copy(update={k: getattr(resale, k) * ASKING_TO_SALE_PCT // 100
                                               for k in ("low", "mid", "high")})
        if resale is None:
            self.resale = Range3(low=0, mid=0, high=0)
            self.notes.append("RESALE_DATA_MISSING")
            confidence = "low"
        else:
            self.resale = Range3(low=resale.low, mid=resale.mid, high=resale.high)
            self.sources.append(SourceRef(field="resaleEstimateGel", kbRecordIds=resale.recordIds, note=resale.note))
            if resale.n < MIN_RECORDS_FOR_HIGH:
                confidence = "low"
            elif resale.note:
                confidence = _weaker(confidence, "medium")

        # Figures served from the hand-made mock seed (tables the real KB has not filled yet)
        # are named, and cap the confidence: an estimate built on placeholders is not "high".
        mock_fields = sorted({s.field for s in self.sources
                              if (s.note and "mock_data" in s.note) or any(r.startswith("mock:") for r in s.kbRecordIds)})
        for field in mock_fields:
            self.notes.append(f"MOCK_DATA:{field}")
        if mock_fields:
            confidence = _weaker(confidence, "medium")

        self.confidence: Confidence = confidence

        # --- risk-adjusted figures -----------------------------------------------------
        if confidence == "high":
            repair_used, resale_used = self.repair.mid, self.resale.mid
        elif confidence == "medium":
            repair_used = (self.repair.mid + self.repair.high) // 2
            resale_used = (self.resale.low + self.resale.mid) // 2
        else:
            repair_used, resale_used = self.repair.high, self.resale.low
        pct = CONTINGENCY_PCT[confidence]
        if pct:
            repair_used += repair_used * pct // 100
            self.notes.append(f"CONTINGENCY:{pct}")
        self.repair_used, self.resale_used = repair_used, resale_used
        self._fee_rule_seen: set[str] = set()

    def _other_models_price(self, code: str) -> PriceStat | None:
        """Fallback for a part the KB does not price for this model: the same part on the other
        models (used condition, same years). Median of their mid prices, widest low-high range."""
        stats = [s for s in (self.kb.part_price(m["make"], m["model"], self.lot.year, code, "used")
                             for m in self.kb.rows.models()) if s is not None]
        if not stats:
            return None
        mids = sorted(s.mid for s in stats)
        self.notes.append(f"PART_PRICE_FROM_OTHER_MODELS:{code}")
        return PriceStat(low=min(s.low for s in stats), mid=mids[len(mids) // 2], high=max(s.high for s in stats),
                         n=len(stats), recordIds=[i for s in stats for i in s.recordIds][:12], note="other_models")

    def _add_line(self, code: str, kind: str, action: str | None, stat: PriceStat | None,
                  estimated: bool = False) -> None:
        if stat is None:  # never invent a price: zero, flagged, and confidence drops to low
            self.notes.append(f"{'PART' if kind == 'part' else 'LABOR'}_PRICE_MISSING:{code}")
            self.lines.append(RepairLine(code=code, kind=kind, action=action, lowTetri=0, midTetri=0,
                                         highTetri=0, n=0, estimated=True))
            return
        self.lines.append(RepairLine(code=code, kind=kind, action=action, lowTetri=stat.low,
                                     midTetri=stat.mid, highTetri=stat.high, n=stat.n, estimated=estimated))
        self.sources.append(SourceRef(field=f"repair.{code}", kbRecordIds=stat.recordIds, note=stat.note))

    # -----------------------------------------------------------------------------------
    def invoice_cents(self, bid_cents: int) -> int:
        """What the auction invoices for a win at this bid: bid + auction fee + broker fee.
        This, not the bid, is what the mandate's per-lot and total caps apply to."""
        return bid_cents + self.kb.auction_fee(bid_cents).feeCents + BROKER_FEE_USD_CENTS

    def total_tetri(self, bid_cents: int) -> int:
        usd = self.invoice_cents(bid_cents) + self.us_transport_cents + self.ocean_cents
        return cents_to_tetri(usd, self.fx) + self.customs_tetri + self.repair_used

    def max_bid_for_invoice(self, invoice_limit_cents: int, step: int = 2500) -> int:
        """Highest bid whose invoice total stays inside `invoice_limit_cents`."""
        return self._max_bid_where(lambda b: self.invoice_cents(b) <= invoice_limit_cents, step)

    def margin_tetri(self, bid_cents: int) -> int:
        return self.resale_used - self.total_tetri(bid_cents)

    def at(self, bid_cents: int) -> CostBreakdown:
        fee = self.kb.auction_fee(bid_cents)
        sources = list(self.sources)
        if fee.ruleId is not None:
            sources.append(SourceRef(field="auctionFeeUsd", kbRecordIds=[str(fee.ruleId)]))
        total = self.total_tetri(bid_cents)
        return CostBreakdown(
            bidUsd=bid_cents, auctionFeeUsd=fee.feeCents, usTransportUsd=self.us_transport_cents,
            oceanFreightUsd=self.ocean_cents, customsGel=self.customs_tetri, repairGel=self.repair_used,
            serviceFeeGel=cents_to_tetri(BROKER_FEE_USD_CENTS, self.fx), totalGel=total, resaleEstimateGel=self.resale,
            resaleUsedGel=self.resale_used, marginGel=self.resale_used - total,
            confidence=self.confidence, sources=sources, repairRangeGel=self.repair,
            repairLines=self.lines, notes=list(self.notes),
        )

    def _max_bid_where(self, ok, step: int) -> int:
        """Largest multiple of `step` for which ok(bid) holds. total(bid) rises with the bid,
        so the condition is monotone and binary search is exact (the fee is a step function,
        which rules out solving the equation in closed form)."""
        hi = round_down_to(max(tetri_to_cents(self.resale.high, self.fx), 0), step) // step
        if hi <= 0 or not ok(step):
            return 0
        lo = 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if ok(mid * step):
                lo = mid
            else:
                hi = mid - 1
        return lo * step

    def value_ceiling(self, min_margin_tetri: int, step: int = 2500) -> int:
        """Highest bid that still leaves at least `min_margin_tetri`."""
        return self._max_bid_where(lambda b: self.margin_tetri(b) >= min_margin_tetri, step)

    def landed_ceiling(self, landed_limit_tetri: int | None, step: int = 2500) -> int:
        """Highest bid that keeps the landed cost inside the user's limit."""
        if landed_limit_tetri is None:
            return self._max_bid_where(lambda b: True, step)
        return self._max_bid_where(lambda b: self.total_tetri(b) <= landed_limit_tetri, step)
