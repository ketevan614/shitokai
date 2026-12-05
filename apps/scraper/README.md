# Scraper and knowledge-base loaders (`apps/scraper`)

Python 3.12+. Collects public car and part listings through a real, open Chrome and loads them into the
knowledge base (`packages/kb/schema.sql`). No AI runs in this pipeline.

## How the daily refresh works

```
cron (10:00 daily)
  └─ bin/daily.sh
       ├─ starts the database container and the collector Chrome if they are not running
       └─ python -m scraper.collect all
            ├─ opens a tab in the collector Chrome (local control port 9222)
            ├─ runs the functions in scraper/js/ in that tab, one request every 2 seconds
            ├─ writes a snapshot to data/raw/<source>/<date>/
            └─ runs the loader (load_myauto / load_myparts), which upserts into Postgres
```

| File | Role |
|---|---|
| `scraper/js/myauto_page.js` | Fetches one page of myauto.ge results in the page and keeps only whitelisted fields |
| `scraper/js/myparts_page.js` | Fetches one myparts.ge category page and returns its ad cards |
| `scraper/js/myparts_mercedes_models.js` | Reads Mercedes C/E variant slugs from myparts.ge |
| `scraper/site_ids.py` | The sites' ids and URL slugs for our 20 models and part categories |
| `scraper/chrome.py` | Minimal client for Chrome's control port: open a tab, run JavaScript, close it |
| `scraper/collect.py` | The collector: loops over models, years and pages, saves the snapshot, calls the loader |
| `scraper/load_myauto.py`, `load_myparts.py` | Snapshot to database |
| `bin/start-chrome.sh` | Starts the collector Chrome (own profile folder `~/.autobroker-chrome`) |
| `bin/daily.sh` | What cron runs; logs to `data/logs/collect-<date>.log` |
| `bin/install-cron.sh` | Adds the cron line |

## Setup

```bash
pnpm scraper:setup          # Python environment
pnpm scraper:chrome         # opens the collector Chrome; pass any site check by hand, log in if you want
pnpm scraper:collect all    # full run now (about an hour)
pnpm scraper:install-cron   # run it every day at 10:00
```

Quick test without touching the database:

```bash
pnpm scraper:collect all --max-requests 4 --no-load --out /tmp/collect-test
```

## Rules this follows

- **A real browser, unmodified.** The collector Chrome is an ordinary visible Chrome that a person started.
  The script only opens a tab and runs JavaScript, like typing in the console. It does not hide automation,
  alter the browser fingerprint or answer a site's human check.
- **If a site refuses, stop.** After three refused attempts the run for that source ends, the failure is written
  to `scrape_run`, and a person has to look (exit code 3).
- **Slow.** One request every 2 seconds, at most 5 result pages per search.
- **No personal data.** Fields are whitelisted inside the browser; seller names, phones, VINs and descriptions
  never reach disk.
- **The control port is local.** Port 9222 listens on localhost only. Never expose or forward it.

## Limits

- The machine must be on with the collector Chrome able to open on its desktop. Cron does not catch up on a run
  missed while the machine was off.
- Both sites serve at most 5 pages per search. myauto.ge is searched one model year at a time to stay inside
  that; searches that still have more are listed as notes in the log.
- Listings that disappear from the sites are not yet marked inactive.

## Which database the scripts write to

Every script uses `DATABASE_URL`: from the environment if set, otherwise from the repo's `.env` file,
otherwise the local Docker database from `docker-compose.yml`. To share data with the team, put the hosted
database's connection string in `.env` (never commit it); the daily job then updates that database.
Remove the line to go back to the local one.
