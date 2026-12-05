# Knowledge base sources

Every source of data in the knowledge base: where it came from, when, how, how many rows, and known gaps.
Methods: `scraped` (collected from a public page), `manual` (copied by hand from a source), `estimate` (our own guess, not from a source).

The live list is the `source` table; job history is the `scrape_run` table. This file is the human summary and is updated as sources are added.

| Data | Source | Method | Status |
|---|---|---|---|
| Resale listings (cars for sale in Georgia) | myauto.ge | scraped | in progress |
| USD to GEL rate | National Bank of Georgia official API | scraped | in progress |
| Part prices | to be chosen (myparts.ge candidate) | scraped | not started |
| Labour prices | to be chosen | | not started |
| Customs rules | rs.ge | manual | not started |
| Shipping US to Poti | import companies' price tables | manual | not started |
| Auction buyer fees | public US auction fee tables | manual | not started |

## Personal data

No seller names, phone numbers, emails, VINs, licence plates, addresses or free-text descriptions are stored. They are dropped before anything is written to disk or the database. Raw snapshots in `data/raw/` are not committed.
