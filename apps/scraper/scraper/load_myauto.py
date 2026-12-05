"""Loads a myauto.ge listings snapshot into resale_listing.

The snapshot is a JSON array collected in the browser, with personal data already removed.
REAL DATA: public asking prices of cars listed on myauto.ge.

Usage: python -m scraper.load_myauto [path-to-json]   (default: newest data/raw/myauto snapshot)
"""
import json
import math
import sys
import urllib.request
from collections import Counter
from pathlib import Path

from .db import connect, latest_snapshot, model_id, source_id
from .targets import TARGETS, YEAR_FROM, YEAR_TO

# myauto.ge fuel_type_id -> our fuel vocabulary.
# Plug-in hybrids count as hybrid; gas conversions as petrol. Id 11 is not documented; in the data it
# appears only on models sold as hybrids (RAV4, Camry, Fusion, Prius), so it is treated as hybrid.
FUEL = {2: "petrol", 3: "diesel", 6: "hybrid", 7: "electric", 8: "petrol", 9: "petrol", 10: "hybrid", 11: "hybrid"}

NBG_URL = "https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/?currencies=USD"


def official_usd_rate() -> float:
    """Today's official USD to GEL rate from the National Bank of Georgia."""
    with urllib.request.urlopen(NBG_URL, timeout=30) as resp:
        return json.load(resp)[0]["currencies"][0]["rate"]


def main() -> None:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else latest_snapshot("myauto", "listings.json")
    rows = json.loads(path.read_text(encoding="utf-8"))

    with connect() as conn:
        run_id = conn.execute("insert into scrape_run (job) values ('myauto-resale') returning id").fetchone()[0]
        src = source_id(conn, "myauto.ge resale listings", "https://www.myauto.ge", "scraped")

        # Used only when a listing has no GEL price.
        usd_gel = official_usd_rate()
        conn.execute(
            "insert into fx_rate (day, usd_gel) values (current_date, %s) "
            "on conflict (day) do update set usd_gel = excluded.usd_gel",
            (usd_gel,),
        )

        model_ids = {
            (t.make, t.model): model_id(conn, t.make, t.model, t.body_type, list(t.aliases)) for t in TARGETS
        }

        saved = 0
        skipped: Counter[str] = Counter()
        # Send the upserts in batches; one round trip per row is too slow against a remote database.
        with conn.pipeline():
            for r in rows:
                mid = model_ids.get((r.get("target_make"), r.get("target_model")))
                if not mid:
                    skipped["unknown model"] += 1
                    continue
                if r.get("for_rent") or r.get("auction") or r.get("is_auction"):
                    skipped["rent or auction"] += 1
                    continue
                year = r.get("prod_year")
                if not (isinstance(year, int) and YEAR_FROM <= year <= YEAR_TO):
                    skipped["year out of range"] += 1
                    continue
                fuel = FUEL.get(r.get("fuel_type_id"))
                if not fuel and r.get("target_make") == "Tesla":
                    fuel = "electric"  # sellers often leave fuel empty; every Tesla is electric
                if not fuel:
                    skipped["unknown fuel"] += 1
                    continue
                price_value = r.get("price_value") or 0
                price_usd = r.get("price_usd") or 0
                gel = price_value if price_value > 0 else price_usd * usd_gel if price_usd > 0 else 0
                if gel < 1500:
                    skipped["no price"] += 1
                    continue
                km = r.get("car_run_km") or 0
                conn.execute(
                    """insert into resale_listing
                         (model_id, year, engine_cc, fuel, odometer_km, price_tetri, customs_cleared,
                          observed_at, source_id, external_id)
                       values (%s, %s, %s, %s, %s, %s, %s, current_date, %s, %s)
                       on conflict (source_id, external_id) where external_id is not null
                       do update set price_tetri = excluded.price_tetri, odometer_km = excluded.odometer_km,
                                     customs_cleared = excluded.customs_cleared, observed_at = excluded.observed_at,
                                 is_active = true""",
                    (
                        mid,
                        year,
                        r.get("engine_volume") or None,
                        fuel,
                        km if 0 < km < 1_500_000 else None,
                        math.floor(gel * 100 + 0.5),  # whole tetri
                        bool(r.get("customs_passed")),
                        src,
                        str(r["car_id"]),
                    ),
                )
                saved += 1

        # Rows this source hasn't seen for 3 days: the listing is gone, don't price against it.
        retired = conn.execute(
            "update resale_listing set is_active = false where source_id = %s and observed_at < current_date - interval '3 days' and is_active returning 1",
            (src,),
        ).rowcount

        conn.execute(
            "update scrape_run set finished_at = now(), rows_fetched = %s, rows_saved = %s where id = %s",
            (len(rows), saved, run_id),
        )
    print(f"fetched {len(rows)}, saved {saved}, retired {retired}, skipped {dict(skipped)}, usd_gel {usd_gel}")


if __name__ == "__main__":
    main()
