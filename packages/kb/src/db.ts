import pg from "pg";

// Matches docker-compose.yml. Local development credentials only.
export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://autobroker:autobroker@localhost:5432/autobroker";

export function connect(): pg.Client {
  return new pg.Client({ connectionString: DATABASE_URL });
}
