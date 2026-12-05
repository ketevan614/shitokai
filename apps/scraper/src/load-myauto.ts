// Loads a myauto.ge listings snapshot (JSON array, personal data already removed in the browser)
// into resale_listing. Usage: tsx src/load-myauto.ts <path-to-json>
// REAL DATA: public asking prices of cars listed on myauto.ge.
import { readFileSync } from "node:fs";
import { pool, sourceId, modelId } from "./db.js";
import { TARGETS, YEAR_FROM, YEAR_TO } from "./targets.js";

// myauto.ge fuel_type_id -> our fuel vocabulary. Plug-in hybrids count as hybrid; gas conversions as petrol.
const FUEL: Record<number, string> = { 2: "petrol", 3: "diesel", 6: "hybrid", 7: "electric", 8: "petrol", 9: "petrol", 10: "hybrid" };

const file = process.argv[2];
if (!file) throw new Error("usage: tsx src/load-myauto.ts <path-to-json>");
const rows: any[] = JSON.parse(readFileSync(file, "utf8"));

const run = await pool.query("insert into scrape_run (job) values ('myauto-resale') returning id");
const src = await sourceId("myauto.ge resale listings", "https://www.myauto.ge", "scraped");

// Official USD rate for today, used only when a listing has no GEL price.
const nbg: any = await (await fetch("https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/?currencies=USD")).json();
const usdGel: number = nbg[0].currencies[0].rate;
await pool.query(
  "insert into fx_rate (day, usd_gel) values (current_date, $1) on conflict (day) do update set usd_gel = excluded.usd_gel",
  [usdGel],
);

const modelIds = new Map<string, number>();
for (const t of TARGETS) modelIds.set(`${t.make}|${t.model}`, await modelId(t.make, t.model, t.bodyType, t.aliases));

let saved = 0;
const skipped: Record<string, number> = {};
const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };

for (const r of rows) {
  const mid = modelIds.get(`${r.target_make}|${r.target_model}`);
  if (!mid) { skip("unknown model"); continue; }
  if (r.for_rent || r.auction || r.is_auction) { skip("rent or auction"); continue; }
  if (!(r.prod_year >= YEAR_FROM && r.prod_year <= YEAR_TO)) { skip("year out of range"); continue; }
  const fuel = FUEL[r.fuel_type_id];
  if (!fuel) { skip("unknown fuel"); continue; }
  const gel = r.price_value > 0 ? r.price_value : r.price_usd > 0 ? r.price_usd * usdGel : 0;
  if (gel < 1500) { skip("no price"); continue; }
  const km = r.car_run_km > 0 && r.car_run_km < 1_500_000 ? r.car_run_km : null;
  await pool.query(
    `insert into resale_listing (model_id, year, engine_cc, fuel, odometer_km, price_tetri, customs_cleared, observed_at, source_id, external_id)
     values ($1, $2, $3, $4, $5, $6, $7, current_date, $8, $9)
     on conflict (source_id, external_id) where external_id is not null
     do update set price_tetri = excluded.price_tetri, odometer_km = excluded.odometer_km,
                   customs_cleared = excluded.customs_cleared, observed_at = excluded.observed_at`,
    [mid, r.prod_year, r.engine_volume || null, fuel, km, Math.round(gel * 100), !!r.customs_passed, src, String(r.car_id)],
  );
  saved++;
}

await pool.query("update scrape_run set finished_at = now(), rows_fetched = $1, rows_saved = $2 where id = $3", [rows.length, saved, run.rows[0].id]);
console.log(`fetched ${rows.length}, saved ${saved}, skipped ${JSON.stringify(skipped)}, usd_gel ${usdGel}`);
await pool.end();
