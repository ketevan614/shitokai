// Loads the hand-made starter data from data/seed/*.csv.
// WARNING: this empties every knowledge-base table first, then reloads the seed.
// MOCK DATA: seed rows are manual estimates (see data/SOURCES.md), not scraped prices.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";
import { connect } from "./db.js";

const seedDir = fileURLToPath(new URL("../../../data/seed/", import.meta.url));

// Load order follows foreign keys: source and vehicle_model first.
const TABLES = [
  "source",
  "vehicle_model",
  "part_price",
  "labor_price",
  "customs_rule",
  "shipping_rate",
  "auction_fee_rule",
  "resale_listing",
  "fx_rate",
] as const;

// Tables whose id column is filled from the CSV, so the sequence must be moved past it.
const EXPLICIT_ID = new Set(["source", "vehicle_model"]);

const client = connect();
await client.connect();
try {
  await client.query("begin");
  await client.query(`truncate ${[...TABLES, "kb_doc"].join(", ")} restart identity cascade`);

  for (const table of TABLES) {
    const rows: Record<string, string>[] = parse(readFileSync(`${seedDir}${table}.csv`, "utf8"), {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
    if (rows.length === 0) continue;
    const columns = Object.keys(rows[0]);
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
    const sql = `insert into ${table} (${columns.join(", ")}) values (${placeholders})`;
    for (const row of rows) {
      await client.query(sql, columns.map((c) => (row[c] === "" ? null : row[c])));
    }
    if (EXPLICIT_ID.has(table)) {
      await client.query(
        `select setval(pg_get_serial_sequence('${table}', 'id'), (select max(id) from ${table}))`,
      );
    }
    console.log(`  ${table}: ${rows.length} rows`);
  }

  await client.query("commit");
  console.log("kb:seed ok");
} catch (err) {
  await client.query("rollback");
  throw err;
} finally {
  await client.end();
}
