"""Collects fresh listings through an open Chrome, saves a snapshot and loads it into the database.

No AI is involved: this is a plain script meant to be run by cron once a day.

Usage:
  python -m scraper.collect all            # myauto, then myparts
  python -m scraper.collect myauto
  python -m scraper.collect myparts
Options:
  --max-requests N   stop collecting after N requests (for a quick test)
  --out DIR          write the snapshot under DIR instead of data/raw/
  --no-load          only write the snapshot, do not load it into the database

Requires a Chrome started with apps/scraper/bin/start-chrome.sh (control port 9222, localhost only).
Exit codes: 0 ok, 2 Chrome not running, 3 blocked by a site, 1 other error.
"""
import argparse
import datetime
import json
import subprocess
import sys
import time
from pathlib import Path

from . import chrome
from .db import REPO_ROOT, connect
from .site_ids import MYAUTO_IDS, MYAUTO_KEEP, MYPARTS_CATEGORIES, MYPARTS_SLUGS
from .targets import TARGETS, YEAR_FROM, YEAR_TO

DELAY_SECONDS = 2.0   # pause between requests
MAX_PAGES = 5         # both sites serve at most 5 result pages per search without more access
RETRIES = 3

MYAUTO_START = "https://www.myauto.ge/ka/s/iyideba-manqanebi"
MYAUTO_API = (
    "https://api2.myauto.ge/ka/products?TypeID=0&ForRent=0&Mans={man}.{models}"
    "&ProdYearFrom={year}&ProdYearTo={year}&CurrencyID=3&MileageType=1&Page={page}"
)
MYPARTS_START = "https://www.myparts.ge/ka/nawilebi/manqana/"
MYPARTS_BASE = "/ka/nawilebi/manqana/"


class Budget:
    """Counts requests and enforces --max-requests."""

    def __init__(self, limit: int | None):
        self.limit = limit
        self.used = 0

    def spent(self) -> bool:
        return self.limit is not None and self.used >= self.limit


def request(tab: chrome.Tab, js_file: str, arg, budget: Budget, *extra) -> dict:
    """One polite request with retries. Raises Blocked if the site keeps refusing."""
    last = {}
    for attempt in range(1, RETRIES + 1):
        budget.used += 1
        last = tab.call_file(js_file, arg, *extra) or {}
        time.sleep(DELAY_SECONDS)
        if last.get("status") in (200, 401, 404):
            return last
        time.sleep(5 * attempt)
    raise chrome.Blocked(f"site keeps answering {last.get('status')} ({last.get('error', '')}) for {arg}")


def collect_myauto(budget: Budget) -> tuple[list[dict], list[str]]:
    rows: list[dict] = []
    notes: list[str] = []
    seen: set[int] = set()
    with chrome.Tab(MYAUTO_START) as tab:
        tab.wait_ready()
        for t in TARGETS:
            man, model_ids = MYAUTO_IDS[(t.make, t.model)]
            before = len(rows)
            # One search per model year keeps each search within the pages the site serves.
            for year in range(YEAR_FROM, YEAR_TO + 1):
                for page in range(1, MAX_PAGES + 1):
                    if budget.spent():
                        notes.append("stopped early: request limit reached")
                        return rows, notes
                    url = MYAUTO_API.format(man=man, models=".".join(map(str, model_ids)), year=year, page=page)
                    res = request(tab, "myauto_page.js", url, budget, MYAUTO_KEEP)
                    if res["status"] != 200:
                        notes.append(f"{t.model} {year} page {page}: HTTP {res['status']}")
                        break
                    for item in res["items"]:
                        if item["car_id"] in seen:
                            continue
                        seen.add(item["car_id"])
                        rows.append({"target_make": t.make, "target_model": t.model, **item})
                    if page == MAX_PAGES and res["lastPage"] > MAX_PAGES:
                        notes.append(f"{t.model} {year}: only {MAX_PAGES * 30} of {res['total']} listings reachable")
                    if page >= res["lastPage"] or not res["items"]:
                        break
            print(f"  myauto {t.make} {t.model}: {len(rows) - before}", flush=True)
    return rows, notes


def collect_myparts(budget: Budget) -> tuple[list[dict], list[str]]:
    ads: list[dict] = []
    notes: list[str] = []
    seen: set[str] = set()
    with chrome.Tab(MYPARTS_START) as tab:
        tab.wait_ready()

        # (label, path after the category, extra query)
        slices = [(f"{make} {model}", slug + "/", "") for (make, model), slug in MYPARTS_SLUGS.items()]
        first_cat = next(iter(MYPARTS_CATEGORIES.values()))
        merc = request(tab, "myparts_mercedes_models.js", f"{MYPARTS_BASE}{first_cat}/mercedes-benz/", budget)
        for letter in ("c", "e"):
            variants = [s for s in merc.get("slugs", []) if s.startswith(letter + "-")]
            if variants:
                slices.append((f"Mercedes {letter.upper()}-Class", "mercedes-benz/", "model_ids=" + ",".join(variants)))
            else:
                notes.append(f"no Mercedes {letter.upper()}-Class variants found")

        for part, cat in MYPARTS_CATEGORIES.items():
            before = len(ads)
            for label, path, query in slices:
                for page in range(1, MAX_PAGES + 1):
                    if budget.spent():
                        notes.append("stopped early: request limit reached")
                        return ads, notes
                    url = f"{MYPARTS_BASE}{cat}/{path}?{query + '&' if query else ''}page={page}"
                    res = request(tab, "myparts_page.js", url, budget)
                    if res["status"] != 200:
                        if res["status"] != 404:
                            notes.append(f"{part} / {label} page {page}: HTTP {res['status']}")
                        break
                    for ad in res["ads"]:
                        key = f"{ad['id']}:{part}"
                        if key not in seen:
                            seen.add(key)
                            ads.append({"id": ad["id"], "part": part, "pieces": ad["pieces"]})
                    if len(res["ads"]) < 20:  # a full page has 20 ads
                        break
                    if page == MAX_PAGES:
                        notes.append(f"{part} / {label}: more than {MAX_PAGES} pages on the site")
            print(f"  myparts {part}: {len(ads) - before}", flush=True)
    return ads, notes


SOURCES = {
    # name: (collector, snapshot file name, loader module)
    "myauto": (collect_myauto, "listings.json", "scraper.load_myauto"),
    "myparts": (collect_myparts, "ads.json", "scraper.load_myparts"),
}


def log_failure(source: str, error: str) -> None:
    """Records a failed collection in scrape_run so it shows up next to the successful loads."""
    try:
        with connect() as conn:
            conn.execute(
                "insert into scrape_run (job, finished_at, rows_fetched, rows_saved, error) "
                "values (%s, now(), 0, 0, %s)",
                (f"collect-{source}", error[:500]),
            )
    except Exception as err:  # the database being down must not hide the original problem
        print(f"  (could not write scrape_run: {err})", flush=True)


def run_source(source: str, args: argparse.Namespace) -> None:
    collector, filename, loader = SOURCES[source]
    started = time.monotonic()
    budget = Budget(args.max_requests)
    rows, notes = collector(budget)
    minutes = (time.monotonic() - started) / 60
    print(f"{source}: {len(rows)} rows in {budget.used} requests, {minutes:.1f} min", flush=True)
    for note in notes[:40]:
        print(f"  note: {note}", flush=True)
    if not rows:
        raise RuntimeError(f"{source}: nothing collected")

    out_root = Path(args.out) if args.out else REPO_ROOT / "data" / "raw"
    path = out_root / source / datetime.date.today().isoformat() / filename
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    print(f"{source}: snapshot {path}", flush=True)

    if not args.no_load:
        subprocess.run([sys.executable, "-m", loader, str(path)], check=True, cwd=Path(__file__).parent.parent)


def main() -> int:
    parser = argparse.ArgumentParser(description="Collect listings through an open Chrome and load them.")
    parser.add_argument("source", choices=["all", *SOURCES])
    parser.add_argument("--max-requests", type=int, default=None)
    parser.add_argument("--out", default=None)
    parser.add_argument("--no-load", action="store_true")
    args = parser.parse_args()

    try:
        print(f"chrome: {chrome.check_running()}", flush=True)
    except chrome.ChromeNotRunning as err:
        print(f"ERROR: {err}", flush=True)
        log_failure("all", str(err))
        return 2

    code = 0
    for source in SOURCES if args.source == "all" else [args.source]:
        try:
            run_source(source, args)
        except chrome.Blocked as err:
            print(f"BLOCKED {source}: {err}", flush=True)
            log_failure(source, f"blocked: {err}")
            code = 3
        except Exception as err:  # keep going with the next source
            print(f"ERROR {source}: {type(err).__name__}: {err}", flush=True)
            log_failure(source, f"{type(err).__name__}: {err}")
            code = code or 1
    return code


if __name__ == "__main__":
    sys.exit(main())
