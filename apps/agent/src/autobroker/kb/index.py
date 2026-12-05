"""Build kb_doc (the search index) from the fact tables. Safe to re-run: it touches its own rows only.

The agent API runs `refresh()` in the background at start-up, so the index follows the scraper
without a cron job. By hand: `uv run python scripts/build_kb_docs.py [--dry-run]`.

One document per fact a person would ask about, not per scraped ad: 13,000 part ads carry only 15
distinct titles, so embedding each ad would fill the index with duplicates. A document is
  part: model + part + condition, with the price range and number of ads behind it
  car:  model + year + fuel, with the customs-cleared asking-price range
Documents are English (the system works in English; Georgian is only spoken with the user). The
spelling-match column also carries the transliterated Georgian names of models and parts.
"""
from __future__ import annotations

import statistics
import sys
from collections import defaultdict

import psycopg

from autobroker.config import settings
from autobroker.kb import embed
from autobroker.normalize import normalize
from autobroker.vocab import PART_SYNONYMS

PART_EN = {
    "fender_l": "front left fender", "fender_r": "front right fender",
    "headlight_l": "left headlight", "headlight_r": "right headlight",
    "taillight_l": "left taillight (rear lamp)", "taillight_r": "right taillight (rear lamp)",
    "door_fl": "front left door", "door_fr": "front right door",
    "door_rl": "rear left door", "door_rr": "rear right door",
    "trunk_lid": "trunk lid (tailgate)", "radiator": "engine coolant radiator",
    "condenser": "air-conditioning condenser", "radiator_support": "radiator support panel",
    "airbag_driver": "driver airbag (steering wheel)", "airbag_passenger": "passenger airbag (dashboard)",
    "suspension_front": "front shock absorber (suspension)", "suspension_rear": "rear shock absorber (suspension)",
}
OWN_TABLES = ("part_price", "resale_listing", "labor_price", "customs_rule", "shipping_rate", "auction_fee_rule")


def lari(tetri: float) -> str:
    return f"{round(tetri / 100):,}".replace(",", " ")


def pct(values: list[int], q: float) -> float:
    s = sorted(values)
    return s[min(len(s) - 1, int(q * len(s)))]


def build(cur) -> list[dict]:
    cur.execute("select id, make, model, aliases from vehicle_model")
    models = {r[0]: r for r in cur.fetchall()}
    docs: list[dict] = []

    cur.execute("select id, model_id, part_code, condition, price_tetri, year_from, year_to from part_price"
                " where price_tetri is not null and model_id is not null and is_active")
    groups: dict[tuple, list] = defaultdict(list)
    for r in cur.fetchall():
        groups[(r[1], r[2], r[3])].append(r)
    for (mid, part, cond), rows in sorted(groups.items(), key=lambda kv: tuple(map(str, kv[0]))):
        _, make, model, aliases = models[mid]
        prices = [r[4] for r in rows]
        y0 = min((r[5] for r in rows if r[5]), default=None)
        y1 = max((r[6] for r in rows if r[6]), default=None)
        years = f"{y0}-{y1} " if y0 and y1 else ""
        name = PART_EN.get(part, part.replace("_", " "))
        text = (f"{make} {model} {years}{name}, {cond or 'any condition'} part, price in Georgia: "
                f"{lari(pct(prices, 0.25))}-{lari(pct(prices, 0.75))} GEL, median {lari(statistics.median(prices))} GEL, "
                f"{len(rows)} ads")
        norm = normalize(" ".join([make, model, *(aliases or []), name, cond or "", part.replace("_", " "),
                                   *PART_SYNONYMS.get(part, [])]))
        docs.append({"kind": "part", "ref_table": "part_price", "ref_id": min(r[0] for r in rows), "text_ka": text,
                     "text_norm": norm, "model_id": mid, "part_code": part})

    cur.execute("select id, model_id, year, fuel, price_tetri, odometer_km from resale_listing"
                " where customs_cleared is true and price_tetri is not null and model_id is not null and year is not null and is_active")
    cars: dict[tuple, list] = defaultdict(list)
    for r in cur.fetchall():
        cars[(r[1], r[2], r[3])].append(r)
    for (mid, year, fuel), rows in sorted(cars.items(), key=lambda kv: tuple(map(str, kv[0]))):
        _, make, model, aliases = models[mid]
        prices = [r[4] for r in rows]
        kms = [r[5] for r in rows if r[5]]
        km = f", median mileage {round(statistics.median(kms) / 1000)} thousand km" if kms else ""
        text = (f"{make} {model} {year} {fuel or ''}, customs-cleared, asking price on the Georgian market: "
                f"{lari(pct(prices, 0.25))}-{lari(pct(prices, 0.75))} GEL, median {lari(statistics.median(prices))} GEL, "
                f"{len(rows)} listings{km}")
        norm = normalize(" ".join([make, model, *(aliases or []), str(year), fuel or "", "customs cleared resale market price"]))
        docs.append({"kind": "car", "ref_table": "resale_listing", "ref_id": min(r[0] for r in rows), "text_ka": text,
                     "text_norm": norm, "model_id": mid, "part_code": None})
    docs += reference_docs(cur)
    return docs


JOB_EN = {"paint_panel": "painting one body panel", "body_straighten_light": "light body straightening (dent repair)",
          "body_straighten_heavy": "heavy body straightening (welded panel)", "alignment": "wheel alignment",
          "mechanical_diag": "computer and mechanical diagnostics", "frame_pull": "frame pulling on a bench",
          "airbag_reset": "airbag system reset", "hybrid_battery_swap": "hybrid battery replacement labour"}


def reference_docs(cur) -> list[dict]:
    """Labour, customs, shipping and auction-fee facts: one document per thing a person asks about."""
    def doc(kind, table, ref_id, text, extra_norm="", job=None):
        return {"kind": kind, "ref_table": table, "ref_id": ref_id, "text_ka": text,
                "text_norm": normalize(text + " " + extra_norm)[:900], "model_id": None, "part_code": None, "job_code": job}
    out: list[dict] = []

    cur.execute("select id, job_code, price_low_tetri, price_high_tetri from labor_price"
                " where price_low_tetri is not null and price_high_tetri is not null order by id")
    jobs: dict[str, list] = defaultdict(list)
    for r in cur.fetchall():
        jobs[r[1]].append(r)
    for job, rows in jobs.items():
        low, high = min(r[2] for r in rows), max(r[3] for r in rows)
        out.append(doc("labor", "labor_price", rows[0][0],
                       f"Repair labour in Georgia, {JOB_EN.get(job, job.replace('_', ' '))} ({job}): "
                       f"{lari(low)}-{lari(high)} GEL per job, from {len(rows)} price records",
                       "labor labour workshop work cost khelosani samushao", job))

    cur.execute("select id, component, fuel, age_from, age_to, formula from customs_rule order by id")
    for rid, comp, fuel, a0, a1, f in cur.fetchall():
        f = f or {}
        who = "all cars" if fuel in (None, "any") else f"{fuel} cars"
        age = f"aged {a0}-{a1} years" if a1 is not None and a1 < 99 else (f"aged {a0} years and older" if a0 else "of any age")
        if "pct_of_excise" in f:
            rule = f"{abs(f['pct_of_excise'])}% off the excise"
        elif "flat_tetri" in f:
            rule = f"flat {lari(f['flat_tetri'])} GEL"
        else:
            rule = f"{f.get('per_cc_tetri', 0) / 100:.2f} GEL per cm3 of engine volume"
            if f.get("age_surcharge_pct_per_year"):
                rule += f", plus {f['age_surcharge_pct_per_year']}% for each year of age"
        out.append(doc("customs_note", "customs_rule", rid,
                       f"Georgia customs clearance, {comp.replace('_', ' ')} for {who} {age}: {rule}",
                       "customs clearance import tax ganbazheba aktsizi"))

    cur.execute("select id, us_location, us_port, us_transport_usd_cents, ocean_usd_cents, vehicle_class from shipping_rate order by id")
    for rid, loc, port, land, ocean, cls in cur.fetchall():
        out.append(doc("guide", "shipping_rate", rid,
                       f"Shipping a {cls or 'sedan'} from {loc}, USA to Poti, Georgia: inland transport to port {port} "
                       f"${land // 100}, ocean freight ${ocean // 100}, total ${(land + ocean) // 100}",
                       "shipping transport freight container delivery cost transportireba"))

    cur.execute("select id, bid_from_cents, bid_to_cents, fee_flat_cents, fee_pct from auction_fee_rule order by bid_from_cents nulls first")
    rows = cur.fetchall()
    if rows:
        bands = "; ".join((f"${r[1] // 100}-{r[2] // 100}: ${r[3] // 100}" if r[3] is not None and r[2] is not None
                           else f"from ${r[1] // 100}: {r[4]}% of the bid") for r in rows)
        out.append(doc("guide", "auction_fee_rule", rows[0][0], f"Auction buyer fee by winning bid: {bands}",
                       "auction buyer fee commission schedule sakomisio"))
    return out


def refresh(*, dry_run: bool = False, log=print) -> dict:
    """Bring kb_doc in line with the fact tables. Only documents whose text changed are written and
    embedded, so a daily refresh after the scraper takes seconds; the first build takes minutes.
    Without the `embed` extra the new rows are stored without a vector (spelling match still works)."""
    with psycopg.connect(settings().database_url, connect_timeout=15) as conn:
        cur = conn.cursor()
        docs = {d["text_ka"]: d for d in build(cur)}
        cur.execute("select text_ka from kb_doc where ref_table = any(%s)", (list(OWN_TABLES),))
        have = {r[0] for r in cur.fetchall()}
        add = [d for text, d in docs.items() if text not in have]
        drop = [text for text in have if text not in docs]
        result = {"documents": len(docs), "added": len(add), "removed": len(drop), "embedded": 0}
        if dry_run or not (add or drop):
            return result
        vectors: list[list[float] | None] = [None] * len(add)
        try:
            vectors = []
            for i in range(0, len(add), 64):
                vectors += embed.embed_passages([d["text_ka"] for d in add[i:i + 64]])
                log(f"embedded {len(vectors)}/{len(add)}")
            assert not vectors or len(vectors[0]) == 1024, len(vectors[0])
            result["embedded"] = len(vectors)
        except ImportError:
            vectors = [None] * len(add)
            log("embed extra not installed: storing documents without vectors")
        # One transaction: readers see either the old set or the new one.
        if drop:
            cur.execute("delete from kb_doc where ref_table = any(%s) and text_ka = any(%s)", (list(OWN_TABLES), drop))
        cur.executemany(
            "insert into kb_doc (kind, ref_table, ref_id, text_ka, text_norm, embedding, model_id, part_code, job_code, untrusted)"
            " values (%s, %s, %s, %s, %s, %s::vector, %s, %s, %s, true)",
            [(d["kind"], d["ref_table"], d["ref_id"], d["text_ka"], d["text_norm"],
              None if v is None else "[" + ",".join(f"{x:.6f}" for x in v) + "]",
              d["model_id"], d["part_code"], d.get("job_code")) for d, v in zip(add, vectors)])
        conn.commit()
        return result
