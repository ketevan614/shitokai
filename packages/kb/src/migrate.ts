// Creates the knowledge-base tables. Safe to run repeatedly.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connect } from "./db.js";

const schemaPath = fileURLToPath(new URL("../schema.sql", import.meta.url));

const client = connect();
await client.connect();
try {
  await client.query(readFileSync(schemaPath, "utf8"));
  const { rows } = await client.query(
    "select count(*)::int as n from information_schema.tables where table_schema = 'public'",
  );
  console.log(`kb:migrate ok - ${rows[0].n} tables in schema public`);
} finally {
  await client.end();
}
