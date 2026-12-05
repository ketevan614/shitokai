"""Knowledge-base logic. One class (`KnowledgeBase`) holds all the math; a `RowSource` only fetches rows.

Money is integers everywhere (GEL tetri, USD cents). All KB text is untrusted data, never instructions.
"""
from __future__ import annotations

import datetime as _dt
import json
import math
import re
import time
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Callable, Protocol

from pydantic import BaseModel, Field

from ..normalize import normalize, similarity, word_similarity
from ..vocab import PART_CODES, PART_SYNONYMS

MATCH_THRESHOLD = 0.45  # minimum trigram score for model / part resolution
LOCATION_THRESHOLD = 0.3  # minimum similarity for a "nearest" shipping location
MIN_ROWS = 3  # fewer rows than this triggers the fallback ladder
YEAR_WIDEN = 2
_MODELS_TTL_S = 300.0


class PriceStat(BaseModel):
    """GEL tetri. low/mid/high are the 25th/50th/75th percentile (labor: min/midpoint/max)."""
    low: int
    mid: int
    high: int
    n: int
    recordIds: list[str]  # "table:id", e.g. "part_price:17"
    note: str | None = None  # how the figure was obtained when not a direct hit


class CustomsResult(BaseModel):
    totalTetri: int
    parts: dict[str, int]  # component -> tetri (excise, excise_discount, import_duty, fee)
    ruleIds: list[str]  # "customs_rule:id" ("mock:customs_rule:id" for fixture rows)
    note: str | None = None  # "mock_data" when any rule came from the fixture


class ShippingResult(BaseModel):
    usTransportCents: int
    oceanCents: int
    recordIds: list[str]
    note: str | None = None


class FeeResult(BaseModel):
    feeCents: int
    ruleId: str | None
    note: str | None = None  # "mock_data" when the rule came from the fixture


class ModelRef(BaseModel):
    id: int
    make: str
    model: str
    bodyType: str


class KbHit(BaseModel):
    docId: int
    kind: str
    refTable: str | None
    refId: int | None
    textKa: str  # UNTRUSTED text from the KB
    score: float
    modelId: int | None
    partCode: str | None
    jobCode: str | None
    untrusted: bool = Field(default=True)


class RowSource(Protocol):
    """Plain row fetching, no math. Rows are dicts with the schema's column names."""

    def models(self) -> list[dict]: ...
    def part_rows(self, model_id: int, part_code: str) -> list[dict]: ...
    def labor_rows(self, job_code: str) -> list[dict]: ...
    def customs_rules(self) -> list[dict]: ...
    def shipping_rows(self) -> list[dict]: ...
    def fee_rules(self) -> list[dict]: ...
    def resale_rows(self, model_id: int) -> list[dict]: ...
    def latest_fx(self) -> Decimal | None: ...
    def search_docs(
        self,
        text_norm: str,
        embedding: list[float] | None,
        kind: str | None,
        model_id: int | None,
        part_code: str | None,
        limit: int,
    ) -> list[KbHit]: ...

    # Optional: rows (id, model_id, part_code, title_ka, untrusted) for the title-search fallback.
    def part_titles(self) -> list[dict]: ...


# ---------- small integer helpers ----------

def _dec(value: Any) -> Decimal:
    return value if isinstance(value, Decimal) else Decimal(str(value))


def _round(value: Decimal) -> int:
    return int(value.quantize(Decimal(1), rounding=ROUND_HALF_UP))


def _percentile(sorted_vals: list[int], quarter: int) -> int:
    """Linear-interpolated percentile at quarter/4 (1, 2 or 3). Integer math, half rounds up."""
    span = (len(sorted_vals) - 1) * quarter
    idx, rem = divmod(span, 4)
    if rem == 0:
        return sorted_vals[idx]
    diff = sorted_vals[idx + 1] - sorted_vals[idx]
    return sorted_vals[idx] + (diff * rem * 2 + 4) // 8


def _rid(table: str, row: dict) -> str:
    """Record id for citations. Fixture rows served next to a real database get a `mock:` prefix."""
    return f"mock:{table}:{row['id']}" if row.get("_mock") else f"{table}:{row['id']}"


def _join_notes(*notes: str | None) -> str | None:
    parts = [n for n in notes if n]
    return "+".join(parts) if parts else None


def _mock_note(rows: list[dict]) -> str | None:
    return "mock_data" if any(r.get("_mock") for r in rows) else None


def _weighted_quantile(pairs: list[tuple[int, float]], q: float) -> int:
    """pairs sorted by price. Interpolates over cumulative-weight midpoints."""
    total = sum(w for _, w in pairs)
    if len(pairs) == 1 or total <= 0:
        return pairs[0][0]
    acc = 0.0
    prev_c = prev_p = None
    for price, w in pairs:
        c = (acc + w / 2) / total
        acc += w
        if c >= q:
            if prev_c is None or c == prev_c:
                return price
            t = (q - prev_c) / (c - prev_c)
            return int(round(prev_p + (price - prev_p) * t))
        prev_c, prev_p = c, price
    return pairs[-1][0]


def _stat(rows: list[dict], table: str, note: str | None) -> PriceStat:
    prices = sorted(int(r["price_tetri"]) for r in rows)
    return PriceStat(
        low=_percentile(prices, 1),
        mid=_percentile(prices, 2),
        high=_percentile(prices, 3),
        n=len(prices),
        recordIds=[_rid(table, r) for r in rows],
        note=_join_notes(note, _mock_note(rows)),
    )


def _pick_stage(stages: list[tuple[str | None, list[dict]]]) -> tuple[str | None, list[dict]] | None:
    """First stage with enough rows; otherwise the stage with the most rows (earliest on ties)."""
    for note, rows in stages:
        if len(rows) >= MIN_ROWS:
            return note, rows
    best: tuple[str | None, list[dict]] | None = None
    for note, rows in stages:
        if rows and (best is None or len(rows) > len(best[1])):
            best = (note, rows)
    return best


def _in_range(value: int, lo: Any, hi: Any) -> bool:
    return (lo is None or value >= int(lo)) and (hi is None or value <= int(hi))


def _formula(rule: dict) -> dict:
    f = rule.get("formula") or {}
    return json.loads(f) if isinstance(f, str) else f


SUV_BODY_TYPES = {"suv", "crossover", "pickup", "minivan", "van"}


def _place_key(location: str) -> frozenset[str]:
    """"CA - Los Angeles" and "Los Angeles, CA" are the same place."""
    return frozenset(normalize(location).split())


def _state(location: str) -> str:
    return location.split(" - ")[0].strip().lower()


_YEAR = re.compile(r"\b(19[89]\d|20[0-3]\d)\b")
_YEAR_RANGE = re.compile(r"\b(19\d\d|20\d\d)-(19\d\d|20\d\d)\b")
_FUEL_WORDS = {"hybrid": "hybrid", "hibridi": "hybrid", "petrol": "petrol", "gasoline": "petrol", "benzini": "petrol",
               "diesel": "diesel", "dizeli": "diesel", "electric": "electric", "elektro": "electric", "ev": "electric"}
_CONDITION_WORDS = {"used": "used", "second": "used", "secondhand": "used", "meoradi": "used",
                    "new": "new", "akhali": "new", "brand": "new"}


TOPIC_KINDS = ("labor", "customs_note", "guide")
_TOPIC_WORDS = {
    "customs_note": {"customs", "excise", "duty", "clearance", "tax", "ganbazheba", "ganbazhebis", "aktsizi"},
    "guide": {"shipping", "ship", "freight", "ocean", "container", "transport", "delivery", "port", "fee", "fees",
              "commission", "transportireba", "sakomisio"},
    "labor": {"labor", "labour", "painting", "paint", "straightening", "alignment", "diagnostics", "workshop",
              "khelosani", "sheghebva"},
}


def _topic_kind(text_norm: str) -> str | None:
    words = set(text_norm.split())
    return next((kind for kind, keys in _TOPIC_WORDS.items() if words & keys), None)


def _query_facts(text_norm: str) -> dict:
    """Year, fuel and part condition named in a normalized question."""
    words = text_norm.split()
    year = _YEAR.search(text_norm)
    return {"year": int(year.group(1)) if year else None,
            "fuel": next((_FUEL_WORDS[w] for w in words if w in _FUEL_WORDS), None),
            "condition": next((_CONDITION_WORDS[w] for w in words if w in _CONDITION_WORDS), None)}


def _fact_matches(wants: dict, doc_text: str) -> int:
    """How many of the question's facts a kb_doc text (scripts/build_kb_docs.py format) agrees with."""
    n = 0
    if wants["year"]:
        span = _YEAR_RANGE.search(doc_text)
        if span:
            n += int(span.group(1)) <= wants["year"] <= int(span.group(2))
        else:
            n += 2 * (f" {wants['year']} " in doc_text)  # a car document names one exact year
    if wants["fuel"]:
        n += f" {wants['fuel']}," in doc_text
    if wants["condition"]:
        n += f", {wants['condition']} part" in doc_text
    return n


class KnowledgeBase:
    def __init__(self, rows: RowSource, embedder: Callable[[str], list[float]] | None = None):
        self.rows = rows
        self.embedder = embedder
        self.backend: str = getattr(rows, "backend", "mock")
        self._models: list[dict] | None = None
        self._models_at = 0.0
        self._titles: list[dict] | None = None
        self._titles_at = 0.0

    # ---------- resolution ----------

    def _model_rows(self) -> list[dict]:
        now = time.monotonic()
        if self._models is None or now - self._models_at > _MODELS_TTL_S:
            self._models = self.rows.models()
            self._models_at = now
        return self._models

    @staticmethod
    def _ref(row: dict) -> ModelRef:
        return ModelRef(id=int(row["id"]), make=row["make"], model=row["model"],
                        bodyType=row.get("body_type") or "")

    @staticmethod
    def _names(row: dict) -> list[str]:
        """Normalized model name + aliases, without duplicates or empties."""
        out: list[str] = []
        for raw in [row["model"], *(row.get("aliases") or [])]:
            n = normalize(raw)
            if n and n not in out:
                out.append(n)
        return out

    def resolve_model(self, make: str | None, model: str) -> ModelRef | None:
        rows = self._model_rows()
        mk = (make or "").strip().lower()
        md = (model or "").strip().lower()
        if not md:
            return None
        for r in rows:
            if r["model"].lower() == md and (not mk or r["make"].lower() == mk):
                return self._ref(r)
        # Fuzzy. A make that matches some rows narrows the candidates; an unknown make is ignored.
        mk_norm = normalize(mk)
        same_make = [r for r in rows if mk_norm and normalize(r["make"]) == mk_norm]
        query = normalize(md)
        if not query:
            return None
        best: tuple[float, dict] | None = None
        for r in same_make or rows:
            for name in self._names(r):
                score = max(similarity(query, name), word_similarity(name, query))
                if best is None or score > best[0]:
                    best = (score, r)
        return self._ref(best[1]) if best and best[0] >= MATCH_THRESHOLD else None

    def resolve_model_text(self, text: str) -> ModelRef | None:
        query = normalize(text or "")
        if not query:
            return None
        best: tuple[float, int, dict] | None = None
        for r in self._model_rows():
            for name in self._names(r):
                key = (word_similarity(name, query), len(name))
                if best is None or key > best[:2]:
                    best = (*key, r)
        return self._ref(best[2]) if best and best[0] >= MATCH_THRESHOLD else None

    def resolve_part(self, text: str) -> str | None:
        query = normalize(text or "")
        if not query:
            return None
        best: tuple[float, int, str] | None = None
        for code in PART_CODES:
            for name in [code.replace("_", " "), *PART_SYNONYMS.get(code, [])]:
                # Longer synonym wins a tie, so "ukana martskhena pari" beats "martskhena pari".
                key = (word_similarity(name, query), len(name))
                if best is None or key > best[:2]:
                    best = (*key, code)
        return best[2] if best and best[0] >= MATCH_THRESHOLD else None

    # ---------- prices ----------

    def part_price(self, make: str | None, model: str, year: int, part_code: str,
                   condition: str | None = None) -> PriceStat | None:
        ref = self.resolve_model(make, model)
        if ref is None:
            return None
        own = self.rows.part_rows(ref.id, part_code)

        def in_years(rows: list[dict], pad: int) -> list[dict]:
            return [r for r in rows
                    if _in_range(year, None if r.get("year_from") is None else int(r["year_from"]) - pad,
                                 None if r.get("year_to") is None else int(r["year_to"]) + pad)]

        exact_years = in_years(own, 0)
        wide_years = in_years(own, YEAR_WIDEN)
        stages: list[tuple[str | None, list[dict]]] = []
        if condition:
            stages.append((None, [r for r in exact_years if r.get("condition") == condition]))
            stages.append(("any_condition", exact_years))
        else:
            stages.append((None, exact_years))
        stages.append(("widened_year", wide_years))
        picked = _pick_stage(stages)
        if picked and len(picked[1]) >= MIN_ROWS:
            return _stat(picked[1], "part_price", picked[0])
        # Last step: the same part on other models with the same body type (widened years).
        others: list[dict] = []
        for r in self._model_rows():
            if int(r["id"]) != ref.id and (r.get("body_type") or "") == ref.bodyType:
                others.extend(in_years(self.rows.part_rows(int(r["id"]), part_code), YEAR_WIDEN))
        if others:
            stages.append(("body_type_fallback", wide_years + others))
        picked = _pick_stage(stages)
        return _stat(picked[1], "part_price", picked[0]) if picked else None

    def labor_price(self, job_code: str, body_type: str | None = None) -> PriceStat | None:
        rows = self.rows.labor_rows(job_code)
        if not rows:
            return None
        note: str | None = None
        chosen = [r for r in rows if body_type and r.get("body_type") == body_type]
        if not chosen:
            # No row for this body type: generic rows (body_type null or "any") first, then anything.
            chosen = [r for r in rows if r.get("body_type") in (None, "any")] or rows
            if body_type and any(r.get("body_type") not in (None, "any") for r in chosen):
                note = "any_body_type"
        low = min(int(r["price_low_tetri"]) for r in chosen)
        high = max(int(r["price_high_tetri"]) for r in chosen)
        return PriceStat(low=low, mid=(low + high) // 2, high=high, n=len(chosen),
                         recordIds=[_rid("labor_price", r) for r in chosen],
                         note=_join_notes(note, _mock_note(chosen)))

    def _cleared(self, model_id: int) -> list[dict]:
        return [r for r in self.rows.resale_rows(model_id)
                if r.get("customs_cleared") is True and r.get("price_tetri") is not None
                and r.get("year") is not None]

    def resale_sample_size(self, make: str | None, model: str) -> int:
        """How many cleared listings the model has in total (0 for an unknown model)."""
        ref = self.resolve_model(make, model)
        return len(self._cleared(ref.id)) if ref else 0

    def resale_value(self, make: str | None, model: str, year_from: int, year_to: int,
                     fuel: str | None = None, *, year: int | None = None,
                     odometer_km: int | None = None) -> PriceStat | None:
        ref = self.resolve_model(make, model)
        if ref is None:
            return None
        cleared = self._cleared(ref.id)
        if year is not None or odometer_km is not None:
            return self._kernel_resale(cleared, year_from, year_to, fuel, year, odometer_km)

        def pick(pad: int, with_fuel: bool) -> list[dict]:
            return [r for r in cleared
                    if year_from - pad <= int(r["year"]) <= year_to + pad
                    and (not with_fuel or not fuel or r.get("fuel") == fuel)]

        stages: list[tuple[str | None, list[dict]]] = [(None, pick(0, True)),
                                                       ("widened_year", pick(YEAR_WIDEN, True))]
        if fuel:
            stages.append(("any_fuel", pick(YEAR_WIDEN, False)))
        picked = _pick_stage(stages)
        return _stat(picked[1], "resale_listing", picked[0]) if picked else None

    @staticmethod
    def _weights(rows: list[dict], year: int | None, km: int | None,
                 year_bw: float, km_bw: float) -> list[float]:
        out: list[float] = []
        for r in rows:
            w = 1.0
            if year is not None:
                w *= math.exp(-0.5 * ((int(r["year"]) - year) / year_bw) ** 2)
            if km is not None:
                rk = r.get("odometer_km")
                if rk is None or int(rk) <= 0:
                    w *= 0.5
                else:
                    w *= math.exp(-0.5 * ((math.log(int(rk)) - math.log(km)) / km_bw) ** 2)
            out.append(w)
        return out

    def _kernel_resale(self, cleared: list[dict], year_from: int, year_to: int, fuel: str | None,
                       year: int | None, odometer_km: int | None) -> PriceStat | None:
        km = odometer_km if odometer_km is not None and odometer_km > 0 else None
        if year is not None:
            lo, hi = year - 3, year + 3
        else:
            lo, hi = year_from, year_to

        def attempt(with_fuel: bool, wide: bool) -> tuple[list[dict], list[float], float]:
            rows = [r for r in cleared if lo <= int(r["year"]) <= hi
                    and (not with_fuel or not fuel or r.get("fuel") == fuel)]
            ws = self._weights(rows, year, km, 2.0 if wide else 1.0, 0.6 if wide else 0.35)
            sq = sum(w * w for w in ws)
            eff = (sum(ws) ** 2 / sq) if sq > 0 else 0.0
            return rows, ws, eff

        plan: list[tuple[str | None, bool, bool]] = [
            (None, True, False), ("widened", True, True)]
        if fuel:
            plan.append(("any_fuel", False, True))
        best: tuple[float, str | None, bool, list[dict], list[float]] | None = None
        for tag, with_fuel, wide in plan:
            rows, ws, eff = attempt(with_fuel, wide)
            if best is None or eff > best[0] + 1e-9:
                best = (eff, tag, wide, rows, ws)
            if int(eff) >= MIN_ROWS:
                break
        assert best is not None
        eff, tag, wide, rows, ws = best
        # Re-find the tag for the chosen attempt: any_fuel implies widened bandwidths.
        fuel_note = "any_fuel" if tag == "any_fuel" else None
        wide_note = "widened" if wide else None
        live = [(r, w) for r, w in zip(rows, ws) if w > 0]
        if not live:
            return None
        pairs = sorted(((int(r["price_tetri"]), w) for r, w in live), key=lambda t: t[0])
        heavy = sorted((t for t in live if t[1] >= 0.05), key=lambda t: -t[1])[:25]
        chosen = [r for r, _ in heavy]
        return PriceStat(
            low=_weighted_quantile(pairs, 0.25), mid=_weighted_quantile(pairs, 0.5),
            high=_weighted_quantile(pairs, 0.75), n=max(1, int(eff)),
            recordIds=[_rid("resale_listing", r) for r in chosen],
            note=_join_notes(fuel_note, "kernel_weighted", wide_note, _mock_note(chosen or [r for r, _ in live])),
        )

    # ---------- rules ----------

    def customs_cost(self, year: int, engine_cc: int, fuel: str,
                     now_year: int | None = None) -> CustomsResult:
        if now_year is None:
            now_year = _dt.date.today().year
        age = max(0, now_year - year)
        chosen: dict[str, dict] = {}
        for rule in self.rows.customs_rules():
            if rule.get("fuel") not in ("any", fuel):
                continue
            if not _in_range(age, rule.get("age_from"), rule.get("age_to")):
                continue
            if not _in_range(engine_cc, rule.get("cc_from"), rule.get("cc_to")):
                continue
            cur = chosen.get(rule["component"])
            if cur is None or self._rule_rank(rule) > self._rule_rank(cur):
                chosen[rule["component"]] = rule

        parts = {"excise": 0, "excise_discount": 0, "import_duty": 0, "fee": 0}
        if "excise" in chosen:
            parts["excise"] = _round(_dec(_formula(chosen["excise"]).get("per_cc_tetri", 0)) * engine_cc)
        if "excise_discount" in chosen:
            pct = _dec(_formula(chosen["excise_discount"]).get("pct_of_excise", 0))
            parts["excise_discount"] = _round(Decimal(parts["excise"]) * pct / 100)
        if "import_duty" in chosen:
            f = _formula(chosen["import_duty"])
            base = _dec(f.get("per_cc_tetri", 0)) * engine_cc
            surcharge = _dec(f.get("age_surcharge_pct_per_year", 0)) * age
            parts["import_duty"] = _round(base * (100 + surcharge) / 100)
        if "fee" in chosen:
            parts["fee"] = _round(_dec(_formula(chosen["fee"]).get("flat_tetri", 0)))
        return CustomsResult(
            totalTetri=sum(parts.values()),
            parts=parts,
            ruleIds=[_rid("customs_rule", chosen[c]) for c in parts if c in chosen],
            note=_mock_note(list(chosen.values())),
        )

    @staticmethod
    def _rule_rank(rule: dict) -> tuple:
        """Fuel-specific beats 'any'; then the newest valid_from; then the highest id."""
        return (rule.get("fuel") != "any", str(rule.get("valid_from") or ""), int(rule["id"]))

    def shipping_cost(self, us_location: str, body_type: str | None = None) -> ShippingResult | None:
        every = self.rows.shipping_rows()
        if not every:
            return None
        # Rates are per vehicle class. An SUV uses SUV rows where the table has them; where it has
        # none for the route, the sedan rate plus the largest SUV premium seen on any route.
        suv = (body_type or "").lower() in SUV_BODY_TYPES
        classed = [r for r in every if (r.get("vehicle_class") or "sedan") == ("suv" if suv else "sedan")]
        base = [r for r in every if (r.get("vehicle_class") or "sedan") == "sedan"] or every
        want = (us_location or "").strip().lower()
        want_key = _place_key(want)

        def exact(pool: list[dict]) -> dict | None:
            return next((r for r in pool if _place_key(r.get("us_location") or "") == want_key), None)

        row = exact(classed)
        premium = 0
        class_note: str | None = None
        if row is None and suv and exact(base) is not None:
            row = exact(base)
            sedan_ocean = {_place_key(r.get("us_location") or ""): int(r["ocean_usd_cents"]) for r in base}
            premium = max((int(r["ocean_usd_cents"]) - sedan_ocean[k] for r in classed
                           if (k := _place_key(r.get("us_location") or "")) in sedan_ocean), default=0)
            class_note = "suv_premium_estimated"
        if row is not None:
            return ShippingResult(usTransportCents=int(row["us_transport_usd_cents"]),
                                  oceanCents=int(row["ocean_usd_cents"]) + max(0, premium),
                                  recordIds=[_rid("shipping_rate", row)],
                                  note=_join_notes(class_note, _mock_note([row])))
        rows = classed or base
        note: str | None = None
        if row is None:
            note = "nearest_location"
            scored = max(rows, key=lambda r: similarity(want, r.get("us_location") or ""))
            if want and similarity(want, scored.get("us_location") or "") >= LOCATION_THRESHOLD:
                row = scored
        if row is None and want:
            row = next((r for r in rows if _state(r.get("us_location") or "") == _state(want)), None)
        if row is None:
            # Nothing resembles the location: take the most expensive route so cost is not understated.
            note = "default_location"
            row = max(rows, key=lambda r: int(r["us_transport_usd_cents"]) + int(r["ocean_usd_cents"]))
        return ShippingResult(usTransportCents=int(row["us_transport_usd_cents"]),
                              oceanCents=int(row["ocean_usd_cents"]),
                              recordIds=[_rid("shipping_rate", row)],
                              note=_join_notes(note, _mock_note([row])))

    def auction_fee(self, bid_cents: int) -> FeeResult:
        for rule in self.rows.fee_rules():
            if _in_range(bid_cents, rule.get("bid_from_cents"), rule.get("bid_to_cents")):
                pct = _dec(rule.get("fee_pct") or 0)
                fee = int(rule.get("fee_flat_cents") or 0) + _round(Decimal(bid_cents) * pct / 100)
                return FeeResult(feeCents=fee, ruleId=_rid("auction_fee_rule", rule),
                                 note=_mock_note([rule]))
        return FeeResult(feeCents=0, ruleId=None)

    def fx_rate(self) -> Decimal | None:
        return self.rows.latest_fx()

    # ---------- search ----------

    def semantic_search(self, text: str, kind: str | None = None, model_id: int | None = None,
                        part_code: str | None = None, limit: int = 10) -> list[KbHit]:
        text_norm = normalize(text or "")
        embedding: list[float] | None = None
        if self.embedder is not None and text:
            try:
                embedding = list(self.embedder(text))
            except Exception:  # embedding is optional; the trigram arm still works
                embedding = None
        if not text_norm and embedding is None:
            return []
        # Query understanding: a model or part named in the question becomes an exact filter, so
        # "used rear bumper for a Prius" cannot return a Camry bumper however close its vector is.
        # Looser tiers follow only to fill the list.
        want_model = model_id if model_id is not None else getattr(self.resolve_model_text(text), "id", None)
        want_part = part_code or (None if kind == "car" else self._part_in_text(text_norm))
        # A question about customs, shipping, fees or labour is about a rule, not a model: those
        # documents carry no model, so they are searched first and unfiltered.
        topic = kind if kind in TOPIC_KINDS else (_topic_kind(text_norm) if kind is None else None)
        tiers: list[tuple[str | None, int | None, str | None]] = []
        if topic:
            tiers.append((topic, None, None))
        if kind not in TOPIC_KINDS:
            tiers.append((kind, want_model, want_part))
            if model_id is None and part_code is None:
                tiers += [(kind, want_model, None), (kind, None, want_part), (kind, None, None)]
        wants = _query_facts(text_norm)
        hits: list[KbHit] = []
        seen: set[int] = set()
        for n, tier in enumerate(dict.fromkeys(tiers)):
            if len(hits) >= limit:
                break
            room = limit - len(hits)
            if topic and n == 0 and kind is None:
                room = max(1, limit // 2)  # leave space for model-specific documents too
            found = [h for h in self.rows.search_docs(text_norm, embedding, tier[0], tier[1], tier[2],
                                                      max(20, limit * 4)) if h.docId not in seen]
            # Years, fuel and new/used are exact facts that vectors and trigrams rank poorly:
            # inside a tier, documents that agree with them come first, then by fused score.
            found.sort(key=lambda h: (-_fact_matches(wants, h.textKa), -h.score, h.docId))
            for h in found[:room]:
                seen.add(h.docId)
                hits.append(h)
        if hits or kind not in (None, "part") or not text_norm:
            return hits
        return self._title_search(text_norm, model_id, part_code, limit)

    @staticmethod
    def _part_in_text(query: str) -> str | None:
        """A part named in a sentence. Stricter than resolve_part: a wrong filter hides good hits."""
        best: tuple[float, int, str] | None = None
        for code in PART_CODES:
            for name in [code.replace("_", " "), *PART_SYNONYMS.get(code, [])]:
                key = (word_similarity(name, query), len(name))
                if best is None or key > best[:2]:
                    best = (*key, code)
        return best[2] if best and best[0] >= 0.75 else None

    def _part_titles(self) -> list[dict]:
        getter = getattr(self.rows, "part_titles", None)
        if getter is None:
            return []
        now = time.monotonic()
        if self._titles is None or now - self._titles_at > _MODELS_TTL_S:
            self._titles = list(getter())
            self._titles_at = now
        return self._titles

    def _title_search(self, text_norm: str, model_id: int | None, part_code: str | None,
                      limit: int) -> list[KbHit]:
        """Fallback while kb_doc is empty: score part ad titles in Python."""
        scored: list[tuple[float, dict]] = []
        for r in self._part_titles():
            if model_id is not None and r.get("model_id") != model_id:
                continue
            if part_code is not None and r.get("part_code") != part_code:
                continue
            score = word_similarity(text_norm, r.get("title_ka") or "")
            if score > 0.2:
                scored.append((score, r))
        scored.sort(key=lambda t: (-t[0], int(t[1]["id"])))
        return [
            KbHit(docId=-1, kind="part", refTable="part_price", refId=int(r["id"]),
                  textKa=r.get("title_ka") or "", score=score, modelId=r.get("model_id"),
                  partCode=r.get("part_code"), jobCode=None,
                  untrusted=True if r.get("untrusted") is None else bool(r["untrusted"]))
            for score, r in scored[: max(0, limit)]
        ]
