# Knowledge base sources

Every source of data in the knowledge base: where it came from, when, how, how many rows, and known gaps.
Methods: `scraped` (collected from a public page), `manual` (copied by hand from a source), `estimate` (our own guess, not from a source).

## Current state: seed only (all MOCK / estimate)

The files in `data/seed/` are hand-made starter data so the rest of the team can work before real data arrives.
**None of these numbers come from a real source yet.** They are replaced as scraped data arrives.

| Table | File | Rows | Method | Notes |
|---|---|---|---|---|
| vehicle_model | `vehicle_model.csv` | 5 | manual | Prius, Camry, Corolla, RAV4, Elantra, with Georgian and Latin aliases |
| part_price | `part_price.csv` | 30 | estimate | Rough Tbilisi market guesses |
| labor_price | `labor_price.csv` | 8 | estimate | One row per job code |
| customs_rule | `customs_rule.csv` | 16 | estimate | Written from memory of the excise-by-age rules. **Not yet checked against rs.ge**; must be verified with three sample cars before the demo |
| shipping_rate | `shipping_rate.csv` | 4 | estimate | US yard to Poti |
| auction_fee_rule | `auction_fee_rule.csv` | 7 | estimate | Tiered buyer fee, shape of public US salvage auction tables |
| resale_listing | `resale_listing.csv` | 18 | estimate | Customs-cleared asking prices |
| fx_rate | `fx_rate.csv` | 1 | estimate | Placeholder; replace with the National Bank of Georgia official rate |

## How customs rules are read

Car age = current year minus model year. For a car, add up:

- `excise`: `per_cc_tetri` x engine cc, using the row whose age range contains the car's age.
- `excise_discount`: `pct_of_excise` applied to the excise (hybrids up to 6 years old, electric cars).
- `import_duty`: `per_cc_tetri` x engine cc, increased by `age_surcharge_pct_per_year` x age.
- `fee`: `flat_tetri`.

## Personal data

No seller names, phone numbers, emails, VINs, licence plates or addresses are stored. Raw snapshots in `data/raw/` are not committed.
