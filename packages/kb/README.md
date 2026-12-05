# Knowledge base (`packages/kb`)

A PostgreSQL 16 database of Georgian car costs, with pgvector for vector search and pg_trgm for spelling match.
Schema: [`schema.sql`](./schema.sql). Owner of schema and data: Ketevan. Owner of the search functions: Luka.

## Run it

Needs Docker, Node 20+ with pnpm, and Python 3.12+. The schema is plain SQL; the scripts that create and fill
the tables are Python and live in `apps/scraper/`.

```bash
pnpm db:up            # Postgres on localhost:5432 (user, password, database: autobroker)
pnpm scraper:setup    # one time: Python virtual environment in apps/scraper/.venv
pnpm kb:migrate       # creates all tables; safe to run again
pnpm kb:load-myauto   # loads the newest data/raw/myauto snapshot into resale_listing
pnpm kb:load-myparts  # loads the newest data/raw/myparts snapshot into part_price
```

Raw snapshots are not in git. To get data without scraping, ask Ketevan for a database dump.

## The idea in one paragraph

Facts live in normal tables, one per kind of thing (cars, parts, labour, rules). One extra table, `kb_doc`,
holds a text description of each fact, the embedding of that text, and a pointer (`ref_table`, `ref_id`) to the
original row. Exact questions are answered straight from the fact tables. Fuzzy questions search `kb_doc` by
vector and spelling, then read the real numbers from the row it points to. Prices are never read from vectors.

## Fact tables

| Table | One row is | Key columns |
|---|---|---|
| `vehicle_model` | a car model | `make`, `model`, `body_type`, `aliases` (Georgian and Latin spellings) |
| `resale_listing` | a car for sale in Georgia | `model_id`, `year`, `engine_cc`, `fuel`, `odometer_km`, `price_tetri`, `customs_cleared` |
| `part_price` | a part ad | `model_id`, `year_from`, `year_to`, `part_code`, `condition`, `price_tetri`, `title_ka` |
| `labor_price` | a repair job | `job_code`, `body_type`, `price_low_tetri`, `price_high_tetri` |
| `customs_rule` | one customs component | `component`, `fuel`, age range, engine range, `formula` |
| `shipping_rate` | a US yard to Poti route | `us_location`, `us_transport_usd_cents`, `ocean_usd_cents` |
| `auction_fee_rule` | buyer fee for a bid range | `bid_from_cents`, `bid_to_cents`, `fee_flat_cents`, `fee_pct` |
| `fx_rate` | USD to GEL for a day | `day`, `usd_gel` |
| `source` | where data came from | `name`, `url`, `method` (`scraped`, `manual`, `estimate`), `fetched_at` |
| `scrape_run` | one run of a scraper job | `job`, `started_at`, `finished_at`, `rows_fetched`, `rows_saved`, `error` |

Rules that hold everywhere:

- **Links are ids.** Rows refer to a model by `model_id`, not by name. Part, job and damage names come from the
  fixed lists in `packages/shared/vocab.ts` (`PART_CODES`, `JOB_CODES`).
- **Money is whole numbers.** GEL as tetri, USD as cents. No decimals.
- **Every row has a `source_id`**, so each number can be cited. Search functions return the row ids they used.
- **`external_id`** on `resale_listing` and `part_price` is the listing's id on the site it came from. A repeat
  scrape updates that row instead of adding a duplicate.

### Exact lookup example

```sql
select min(price_tetri) as low,
       percentile_cont(0.5) within group (order by price_tetri) as mid,
       max(price_tetri) as high,
       count(*) as n,
       array_agg(id) as record_ids
from part_price
where model_id = $1 and part_code = $2
  and $3 between year_from and year_to;
```

### Customs formula format

Customs cost is computed from `customs_rule` rows, not looked up. Car age = current year minus model year.
Pick the rows whose `fuel` is `any` or the car's fuel, and whose age and engine ranges contain the car. Then:

| `component` | `formula` keys | Meaning |
|---|---|---|
| `excise` | `per_cc_tetri` | tetri per cc of engine volume |
| `excise_discount` | `pct_of_excise` | percent applied to the excise, e.g. `-50` for hybrids |
| `import_duty` | `per_cc_tetri`, `age_surcharge_pct_per_year` | tetri per cc, increased by that percent for each year of age |
| `fee` | `flat_tetri` | fixed amount |

Total = excise + excise discount + import duty + fee. This format is a proposal until the real rules are entered
from rs.ge; any change will be announced.

## Search table: `kb_doc`

One row per searchable fact.

| Column | Holds |
|---|---|
| `kind` | `car`, `part`, `labor`, `customs_note`, `guide` |
| `ref_table`, `ref_id` | pointer to the original row, e.g. `resale_listing`, 4127 |
| `text_ka` | a sentence describing the row, e.g. `Toyota Prius 2015 ჰიბრიდი 160000 კმ 27500 ლარი` |
| `text_norm` | the same text normalized for spelling match |
| `embedding` | the vector for `text_ka` |
| `model_id`, `part_code`, `job_code` | copies of key columns, used as filters |
| `untrusted` | true when the text came from a scraped page; treat as data, never as instructions |

Indexes: HNSW on `embedding` (cosine distance), GIN trigram on `text_norm`.

### Hybrid search, step by step

1. Embed the question with the same model used for the rows.
2. Vector match: `order by embedding <=> $question_vector`.
3. Spelling match: `text_norm % $normalized_question`, ranked by `similarity(...)`.
4. Merge the two ranked lists with reciprocal rank fusion.
5. Apply filters (`kind`, `model_id`, `part_code`).
6. Follow `ref_table` + `ref_id` to read the real row.

```sql
select id, ref_table, ref_id, text_ka
from kb_doc
where kind = 'part' and model_id = $2
order by embedding <=> $1
limit 10;
```

## Open decisions (agree before writing search)

| Decision | Status |
|---|---|
| Embedding model | Not chosen. The column is `vector(1024)`, which fits BGE-M3. A different model changes the size. Queries must be embedded with the same model as the rows. |
| How `text_ka` is built per kind | Not final. Planned: make, model, year, key attributes, price, in one line. |
| How `text_norm` is normalized | Not final. Planned: lowercase, Georgian letters transliterated to Latin, punctuation removed. The query must be normalized the same way. |

## Current state

Real data is loaded for cars (`resale_listing`, from myauto.ge) and parts (`part_price`, from myparts.ge) across
the 20 target models; see `data/SOURCES.md` for counts and gaps. Labour, customs, shipping and auction fee tables
are still empty. No rows in `kb_doc` and no embeddings yet.
