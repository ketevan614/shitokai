-- AutoBroker knowledge base schema (brief section 9.4).
-- Safe to run more than once: every statement uses "if not exists".
-- All money is integer tetri (GEL) or integer cents (USD). Never floats.

create extension if not exists vector;
create extension if not exists pg_trgm;

create table if not exists source (
  id serial primary key,
  name text, url text,
  method text,                         -- scraped | manual | estimate
  fetched_at timestamptz
);

create table if not exists vehicle_model (
  id serial primary key,
  make text, model text, body_type text,
  aliases text[]                       -- Georgian and Latin spellings
);

create table if not exists part_price (
  id bigserial primary key,
  model_id int references vehicle_model,
  year_from int, year_to int,
  part_code text,                      -- PART_CODES in packages/shared/vocab.ts
  condition text,                      -- new | used | aftermarket
  price_tetri bigint,
  title_ka text,
  source_id int references source,
  observed_at date,
  untrusted boolean default true
);

create table if not exists labor_price (
  id bigserial primary key,
  job_code text,                       -- JOB_CODES
  body_type text,
  price_low_tetri bigint, price_high_tetri bigint,
  note_ka text,
  source_id int references source
);

create table if not exists customs_rule (   -- rules, so the cost is computed, not looked up
  id serial primary key,
  component text,                      -- excise | import_duty | fee | excise_discount
  fuel text,                           -- 'any' or a specific fuel
  age_from int, age_to int,            -- car age in years, inclusive
  cc_from int, cc_to int,
  formula jsonb,                       -- e.g. {"per_cc_tetri": 150} or {"flat_tetri": 15000}
  valid_from date,
  source_id int references source
);

create table if not exists shipping_rate (
  id serial primary key,
  us_location text, us_port text,
  us_transport_usd_cents int, ocean_usd_cents int,
  vehicle_class text,
  source_id int references source
);

create table if not exists auction_fee_rule (
  id serial primary key,
  bid_from_cents int, bid_to_cents int,
  fee_flat_cents int, fee_pct numeric,
  source_id int references source
);

create table if not exists resale_listing (
  id bigserial primary key,
  model_id int references vehicle_model,
  year int, engine_cc int, fuel text, odometer_km int,
  price_tetri bigint,
  customs_cleared boolean,
  observed_at date,
  source_id int references source
);

create table if not exists fx_rate (day date primary key, usd_gel numeric);

create table if not exists kb_doc (         -- text for semantic search
  id bigserial primary key,
  kind text,                           -- part | labor | customs_note | guide
  ref_table text, ref_id bigint,
  text_ka text,
  text_norm text,                      -- normalized, transliterated copy
  embedding vector(1024),
  model_id int, part_code text, job_code text,   -- filters for hybrid search
  untrusted boolean default true
);

create index if not exists part_price_lookup_idx on part_price (model_id, part_code, year_from, year_to);
create index if not exists resale_listing_lookup_idx on resale_listing (model_id, year);
create index if not exists kb_doc_embedding_idx on kb_doc using hnsw (embedding vector_cosine_ops);
create index if not exists kb_doc_text_norm_trgm_idx on kb_doc using gin (text_norm gin_trgm_ops);

-- Additions for the ongoing scraper (not in the brief's schema; additive only).
-- external_id = the listing's id on the source site, so a repeat run updates a row instead of duplicating it.
alter table resale_listing add column if not exists external_id text;
alter table part_price add column if not exists external_id text;
create unique index if not exists resale_listing_external_idx on resale_listing (source_id, external_id) where external_id is not null;
create unique index if not exists part_price_external_idx on part_price (source_id, external_id) where external_id is not null;

create table if not exists scrape_run (     -- heartbeat / log of every scraper job run
  id bigserial primary key,
  job text,
  started_at timestamptz default now(),
  finished_at timestamptz,
  rows_fetched int, rows_saved int,
  error text
);

-- Mark listings that have disappeared from the source site, so resale estimates
-- stop resting on sold or removed cars. The daily load flips rows whose observed_at
-- is older than 3 days back to false; a listing that reappears is set to true again.
alter table resale_listing add column if not exists is_active boolean not null default true;
alter table part_price     add column if not exists is_active boolean not null default true;
create index if not exists resale_listing_active_idx on resale_listing (model_id) where is_active;
create index if not exists part_price_active_idx     on part_price (model_id) where is_active;
