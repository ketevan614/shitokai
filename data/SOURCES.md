# Knowledge base sources

Every source of data in the knowledge base: where it came from, when, how, how many rows, and known gaps.
Methods: `scraped` (collected from a public page), `manual` (copied by hand from a source), `estimate` (our own guess, not from a source).

The live list is the `source` table; job history is the `scrape_run` table. This file is the human summary and is updated as sources are added.

| Data | Source | Method | Fetched | Rows | Known gaps |
|---|---|---|---|---|---|
| Resale listings (cars for sale in Georgia) | myauto.ge | scraped, from the team member's own browser | 2026-12-05 | 2,587 in `resale_listing` (2,973 fetched) | Only the first 5 result pages (150 listings) per model: deeper pages need a logged-in account. Listings without a price, with an unrecognised fuel type, or for rent/auction are dropped. Fuel is as entered by the seller. |
| Part prices | myparts.ge | scraped, from the team member's own browser | 2026-12-05 | 447 in `part_price` (1,100 ads read) | First 5 pages (100 ads) of 11 part categories; only ads for the 20 target models are kept. Ads rarely say left/right or front/rear, so one ad is recorded under each matching part code. No radiator, radiator support, airbag, quarter panel, hybrid battery or wheel prices yet. |
| USD to GEL rate | National Bank of Georgia official API | scraped | 2026-12-05 | 1 in `fx_rate` | |
| Labour prices | to be chosen | | | 0 | not started |
| Customs rules | rs.ge | manual | | 0 | not started |
| Shipping US to Poti | import companies' price tables | manual | | 0 | not started |
| Auction buyer fees | public US auction fee tables | manual | | 0 | not started |

## Personal data

No seller names, phone numbers, emails, VINs, licence plates, addresses or free-text descriptions are stored. They are dropped before anything is written to disk or the database. Raw snapshots in `data/raw/` are not committed.
