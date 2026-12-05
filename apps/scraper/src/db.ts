import pg from "pg";

// Matches docker-compose.yml. Local development credentials only.
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://autobroker:autobroker@localhost:5432/autobroker";

export const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

export async function sourceId(name: string, url: string, method: "scraped" | "manual" | "estimate"): Promise<number> {
  const found = await pool.query("select id from source where name = $1", [name]);
  if (found.rows[0]) {
    await pool.query("update source set fetched_at = now() where id = $1", [found.rows[0].id]);
    return found.rows[0].id;
  }
  const ins = await pool.query(
    "insert into source (name, url, method, fetched_at) values ($1, $2, $3, now()) returning id",
    [name, url, method],
  );
  return ins.rows[0].id;
}

export async function modelId(make: string, model: string, bodyType: string, aliases: string[]): Promise<number> {
  const found = await pool.query("select id from vehicle_model where make = $1 and model = $2", [make, model]);
  if (found.rows[0]) return found.rows[0].id;
  const ins = await pool.query(
    "insert into vehicle_model (make, model, body_type, aliases) values ($1, $2, $3, $4) returning id",
    [make, model, bodyType, aliases],
  );
  return ins.rows[0].id;
}
