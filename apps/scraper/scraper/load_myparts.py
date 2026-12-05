"""Loads a myparts.ge snapshot into part_price.

The snapshot is a JSON array of ad cards collected in the browser: {id, part, pieces[]}.
REAL DATA: public asking prices of part ads on myparts.ge.
Card text is seller-written, so rows are stored with untrusted = true.

Usage: python -m scraper.load_myparts [path-to-json]   (default: newest data/raw/myparts snapshot)
"""
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path

from .db import connect, latest_snapshot, model_id, source_id
from .targets import TARGETS, YEAR_FROM, YEAR_TO, Target

# Category collected in the browser -> our PART_CODES. Where the ad does not say which side or
# axle, the price is recorded for each matching code (a left and a right headlight cost the same).
CODES: dict[str, list[str]] = {
    "front_bumper": ["front_bumper"],
    "rear_bumper": ["rear_bumper"],
    "hood": ["hood"],
    "headlight": ["headlight_l", "headlight_r"],
    "taillight": ["taillight_l", "taillight_r"],
    "fender": ["fender_l", "fender_r"],
    "door": ["door_fl", "door_fr", "door_rl", "door_rr"],
    "trunk_lid": ["trunk_lid"],
    "windshield": ["windshield"],
    "condenser": ["condenser"],
    "suspension": ["suspension_front", "suspension_rear"],
    "radiator": ["radiator"],
    "radiator_support": ["radiator_support"],
    "airbag": ["airbag_driver", "airbag_passenger"],
}

# Categories that mix several kinds of part: only ads whose (site-assigned) title is listed are kept.
TITLE_CODES: dict[str, dict[str, list[str]]] = {
    "airbag": {
        "საჭის უსაფრთხოების ბალიში": ["airbag_driver"],  # steering wheel airbag
        "წინა დაფის უსაფრთხოების ბალიში": ["airbag_passenger"],  # dashboard airbag
    },
    "radiator_support": {"რადიატორის პანელი (ეკრანი)": ["radiator_support"]},
}

# "TOYOTA Prius 2012-2015" or, for a single model year, "TESLA Model 3 2018"
VEHICLE_LINE = re.compile(r"^(.*)\s([0-9]{4})(?:-([0-9]{4}))?\Z")
SIDED = re.compile(r"_(l|r|fl|fr|rl|rr)\Z")
AXLED = re.compile(r"^(door|suspension)_")
PHONE = re.compile(r"(\+?995[\s-]?)?5[0-9]{2}[\s-]?[0-9]{2,3}[\s-]?[0-9]{2,3}[\s-]?[0-9]{0,2}")


def norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def narrow(codes: list[str], title: str) -> list[str]:
    """Keep only the codes the title's side (left/right) and axle (front/rear) words allow."""
    out = codes
    left, right = "მარცხენა" in title, "მარჯვენა" in title
    if left != right:
        def side_ok(c: str) -> bool:
            if not SIDED.search(c):
                return True
            return c.endswith("l") if left else c.endswith("r") and not c.endswith("_rear")
        out = [c for c in out if side_ok(c)]
    front, rear = "წინა" in title, "უკანა" in title
    if front != rear:
        def axle_ok(c: str) -> bool:
            if not AXLED.search(c):
                return True
            return bool(re.search(r"_(fl|fr|front)\Z" if front else r"_(rl|rr|rear)\Z", c))
        out = [c for c in out if axle_ok(c)]
    return out or codes


def match_target(vehicle: str) -> Target | None:
    v = vehicle.strip()
    for t in TARGETS:
        make = t.make.upper()
        if not v.upper().startswith(make + " "):
            continue
        model = v[len(make) + 1:].strip()
        if norm(model) == norm(t.model):
            return t
        # Mercedes ads name the variant ("C 200", "E-350") instead of the class.
        if t.model == "C-Class" and re.match(r"C[\s-]?[0-9]{2,3}\b", model, re.I | re.A):
            return t
        if t.model == "E-Class" and re.match(r"E[\s-]?[0-9]{2,3}\b", model, re.I | re.A):
            return t
    return None


def main() -> None:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else latest_snapshot("myparts", "ads.json")
    rows = json.loads(path.read_text(encoding="utf-8"))

    with connect() as conn:
        run_id = conn.execute("insert into scrape_run (job) values ('myparts-parts') returning id").fetchone()[0]
        src = source_id(conn, "myparts.ge part ads", "https://www.myparts.ge", "scraped")
        fx = conn.execute("select usd_gel from fx_rate order by day desc limit 1").fetchone()
        usd_gel = float(fx[0]) if fx else 0.0

        model_ids = {t.model: model_id(conn, t.make, t.model, t.body_type, list(t.aliases)) for t in TARGETS}

        saved = 0
        skipped: Counter[str] = Counter()
        ad_ids: set[str] = set()
        kept_ids: list[str] = []
        # Send the upserts in batches; one round trip per row is too slow against a remote database.
        with conn.pipeline():
            for r in rows:
                ad_ids.add(str(r["id"]))
                pieces: list[str] = r["pieces"]
                vi = next((i for i, p in enumerate(pieces) if VEHICLE_LINE.match(p)), -1)
                m = VEHICLE_LINE.match(pieces[vi]) if vi >= 0 else None
                if not m:
                    skipped["no vehicle line"] += 1
                    continue
                target = match_target(m.group(1))
                if not target:
                    skipped["other model"] += 1
                    continue
                year_from = int(m.group(2))
                year_to = int(m.group(3) or m.group(2))
                if year_to < YEAR_FROM or year_from > YEAR_TO:
                    skipped["years out of range"] += 1
                    continue

                price_piece = next((p for p in pieces if re.search(r"[₾$]", p) and re.search(r"[0-9]", p)), None)
                if not price_piece:
                    skipped["no price"] += 1
                    continue
                try:
                    amount = float(re.sub(r"[^0-9.]", "", price_piece))
                except ValueError:
                    amount = 0.0
                gel = amount * usd_gel if "$" in price_piece else amount
                if not gel >= 10:
                    skipped["no price"] += 1
                    continue

                if "დაზიანებული" in pieces:  # sold as damaged: not a usable price
                    skipped["damaged"] += 1
                    continue
                condition = "new" if "ახალი" in pieces else "used"
                # Seller-written title; remove anything that looks like a phone number.
                title = PHONE.sub("", pieces[vi + 1] if vi + 1 < len(pieces) else "").strip()

                codes = CODES.get(r["part"], [])
                if r["part"] in TITLE_CODES:
                    codes = TITLE_CODES[r["part"]].get(title, [])
                    if not codes:
                        skipped["other sub-part"] += 1
                        continue
                for code in narrow(codes, title):
                    conn.execute(
                        """insert into part_price
                             (model_id, year_from, year_to, part_code, condition, price_tetri, title_ka,
                              source_id, observed_at, untrusted, external_id)
                           values (%s, %s, %s, %s, %s, %s, %s, %s, current_date, true, %s)
                           on conflict (source_id, external_id) where external_id is not null
                           do update set price_tetri = excluded.price_tetri, observed_at = excluded.observed_at,
                                 is_active = true""",
                        (model_ids[target.model], year_from, year_to, code, condition,
                         math.floor(gel * 100 + 0.5), title, src, f"{r['id']}:{code}"),
                    )
                    kept_ids.append(f"{r['id']}:{code}")
                    saved += 1

        # Remove rows a previous run saved for these ads under a code this run no longer assigns.
        conn.execute(
            "delete from part_price where source_id = %s "
            "and split_part(external_id, ':', 1) = any(%s) and external_id <> all(%s)",
            (src, list(ad_ids), kept_ids),
        )

        # Rows this source hasn't seen for 3 days: the listing is gone, don't price against it.
        retired = conn.execute(
            "update part_price set is_active = false where source_id = %s and observed_at < current_date - interval '3 days' and is_active returning 1",
            (src,),
        ).rowcount

        conn.execute(
            "update scrape_run set finished_at = now(), rows_fetched = %s, rows_saved = %s where id = %s",
            (len(rows), saved, run_id),
        )
    print(f"ads {len(rows)}, rows saved {saved}, retired {retired}, skipped {dict(skipped)}")


if __name__ == "__main__":
    main()
