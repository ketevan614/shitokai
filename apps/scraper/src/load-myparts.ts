// Loads a myparts.ge snapshot (JSON array of ad cards collected in the browser) into part_price.
// Usage: tsx src/load-myparts.ts <path-to-json>
// REAL DATA: public asking prices of part ads on myparts.ge. Card text is seller-written, so untrusted = true.
import { readFileSync } from "node:fs";
import { pool, sourceId, modelId } from "./db.js";
import { TARGETS, YEAR_FROM, YEAR_TO } from "./targets.js";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Category collected in the browser -> our PART_CODES. Where the ad does not say which side or axle,
// the price is recorded for each matching code (a left and a right headlight cost the same).
const CODES: Record<string, string[]> = {
  front_bumper: ["front_bumper"],
  rear_bumper: ["rear_bumper"],
  hood: ["hood"],
  headlight: ["headlight_l", "headlight_r"],
  taillight: ["taillight_l", "taillight_r"],
  fender: ["fender_l", "fender_r"],
  door: ["door_fl", "door_fr", "door_rl", "door_rr"],
  trunk_lid: ["trunk_lid"],
  windshield: ["windshield"],
  condenser: ["condenser"],
  suspension: ["suspension_front", "suspension_rear"],
};

function narrow(codes: string[], title: string): string[] {
  let out = codes;
  const left = /მარცხენა/.test(title), right = /მარჯვენა/.test(title);
  if (left !== right) out = out.filter((c) => !/_(l|r|fl|fr|rl|rr)$/.test(c) || (left ? /l$/.test(c) : /r$/.test(c) && !/_rear$/.test(c)));
  const front = /წინა/.test(title), rear = /უკანა/.test(title);
  if (front !== rear) out = out.filter((c) => !/^(door|suspension)_/.test(c) || (front ? /_(fl|fr|front)$/.test(c) : /_(rl|rr|rear)$/.test(c)));
  return out.length ? out : codes;
}

function matchTarget(vehicle: string) {
  const v = vehicle.trim();
  for (const t of TARGETS) {
    const make = t.make.toUpperCase();
    if (!v.toUpperCase().startsWith(make + " ")) continue;
    const model = v.slice(make.length + 1).trim();
    if (norm(model) === norm(t.model)) return t;
    if (t.model === "C-Class" && /^C[\s-]?\d{2,3}\b/i.test(model)) return t;
    if (t.model === "E-Class" && /^E[\s-]?\d{2,3}\b/i.test(model)) return t;
  }
  return null;
}

const file = process.argv[2];
if (!file) throw new Error("usage: tsx src/load-myparts.ts <path-to-json>");
const rows: { id: string; part: string; pieces: string[] }[] = JSON.parse(readFileSync(file, "utf8"));

const run = await pool.query("insert into scrape_run (job) values ('myparts-parts') returning id");
const src = await sourceId("myparts.ge part ads", "https://www.myparts.ge", "scraped");
const fx = await pool.query("select usd_gel from fx_rate order by day desc limit 1");
const usdGel: number = fx.rows[0] ? Number(fx.rows[0].usd_gel) : 0;

const modelIds = new Map<string, number>();
for (const t of TARGETS) modelIds.set(t.model, await modelId(t.make, t.model, t.bodyType, t.aliases));

let saved = 0;
const skipped: Record<string, number> = {};
const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };

for (const r of rows) {
  const vi = r.pieces.findIndex((p) => /\s\d{4}-\d{4}$/.test(p));
  if (vi < 0) { skip("no vehicle line"); continue; }
  const m = r.pieces[vi].match(/^(.*)\s(\d{4})-(\d{4})$/)!;
  const target = matchTarget(m[1]);
  if (!target) { skip("other model"); continue; }
  const yearFrom = Number(m[2]), yearTo = Number(m[3]);
  if (yearTo < YEAR_FROM || yearFrom > YEAR_TO) { skip("years out of range"); continue; }

  const pricePiece = r.pieces.find((p) => /[₾$]/.test(p) && /\d/.test(p));
  if (!pricePiece) { skip("no price"); continue; }
  const amount = Number(pricePiece.replace(/[^\d.]/g, ""));
  const gel = pricePiece.includes("$") ? amount * usdGel : amount;
  if (!(gel >= 10)) { skip("no price"); continue; }

  const condition = r.pieces.some((p) => p === "ახალი") ? "new" : "used";
  // Seller-written title; remove anything that looks like a phone number.
  const title = (r.pieces[vi + 1] ?? "").replace(/(\+?995[\s-]?)?5\d{2}[\s-]?\d{2,3}[\s-]?\d{2,3}[\s-]?\d{0,2}/g, "").trim();

  for (const code of narrow(CODES[r.part] ?? [], title)) {
    await pool.query(
      `insert into part_price (model_id, year_from, year_to, part_code, condition, price_tetri, title_ka, source_id, observed_at, untrusted, external_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, current_date, true, $9)
       on conflict (source_id, external_id) where external_id is not null
       do update set price_tetri = excluded.price_tetri, observed_at = excluded.observed_at`,
      [modelIds.get(target.model), yearFrom, yearTo, code, condition, Math.round(gel * 100), title, src, `${r.id}:${code}`],
    );
    saved++;
  }
}

await pool.query("update scrape_run set finished_at = now(), rows_fetched = $1, rows_saved = $2 where id = $3", [rows.length, saved, run.rows[0].id]);
console.log(`ads ${rows.length}, rows saved ${saved}, skipped ${JSON.stringify(skipped)}`);
await pool.end();
