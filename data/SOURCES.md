# Knowledge base sources

Every source of data in the knowledge base: where it came from, when, how, how many rows, and known gaps.
Methods: `scraped` (collected from a public page), `manual` (copied by hand from a source), `estimate` (our own guess, not from a source).

The live list is the `source` table; job history is the `scrape_run` table. This file is the human summary and is updated as sources are added.

| Data | Source | Method | Fetched | Rows | Known gaps |
|---|---|---|---|---|---|
| Resale listings (cars for sale in Georgia) | myauto.ge | scraped, from the team member's own browser | 2026-12-05 | 9,908 in `resale_listing` (11,995 fetched) | Fetched per model and model year, first 5 result pages (150 listings) of each. 23 model-years have more than 150 listings and are cut off there (mostly 2020-2022 Camry, Corolla, RAV4, X5, Model 3). Listings without a price, with no usable fuel type, or for rent/auction are dropped. Fuel is as entered by the seller. |
| Part prices | myparts.ge | scraped, from the team member's own browser | 2026-12-05 | 13,261 in `part_price` from 7,878 ads (10,565 ads read) | Fetched per part category and model, first 5 pages (100 ads) of each; 14 category-model pairs are cut off there. 14 categories: bumpers, hood, headlights, taillights, fender, door, trunk lid, windshield, condenser, shock absorber, radiator, radiator support, airbags. Ads do not say left/right or front/rear, so one ad is recorded under each matching part code. Ads marked damaged are dropped. Only 9 passenger airbag prices. No quarter panel, hybrid battery or wheel prices: the site has no matching category per model. |
| USD to GEL rate | National Bank of Georgia official API | scraped | 2026-12-05 | 1 in `fx_rate` | |
| Labour prices | to be chosen | | | 0 | not started |
| Customs rules | rs.ge | manual | | 0 | not started |
| Shipping US to Poti | import companies' price tables | manual | | 0 | not started |
| Auction buyer fees | public US auction fee tables | manual | | 0 | not started |

## Personal data

No seller names, phone numbers, emails, VINs, licence plates, addresses or free-text descriptions are stored. They are dropped before anything is written to disk or the database. Raw snapshots in `data/raw/` are not committed.
