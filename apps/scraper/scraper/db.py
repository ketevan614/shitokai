"""Database connection and small helpers shared by the loaders."""
import os
from pathlib import Path

import psycopg

REPO_ROOT = Path(__file__).resolve().parents[3]

# Matches docker-compose.yml. Local development credentials only.
DATABASE_URL = os.environ.get(
    "DATABASE_URL", "postgres://autobroker:autobroker@localhost:5432/autobroker"
)


def connect() -> psycopg.Connection:
    return psycopg.connect(DATABASE_URL, autocommit=True)


def source_id(conn: psycopg.Connection, name: str, url: str, method: str) -> int:
    """Find or create a source row. method is scraped, manual or estimate."""
    row = conn.execute("select id from source where name = %s", (name,)).fetchone()
    if row:
        conn.execute("update source set fetched_at = now() where id = %s", (row[0],))
        return row[0]
    return conn.execute(
        "insert into source (name, url, method, fetched_at) values (%s, %s, %s, now()) returning id",
        (name, url, method),
    ).fetchone()[0]


def model_id(conn: psycopg.Connection, make: str, model: str, body_type: str, aliases: list[str]) -> int:
    """Find or create a vehicle_model row."""
    row = conn.execute(
        "select id from vehicle_model where make = %s and model = %s", (make, model)
    ).fetchone()
    if row:
        return row[0]
    return conn.execute(
        "insert into vehicle_model (make, model, body_type, aliases) values (%s, %s, %s, %s) returning id",
        (make, model, body_type, aliases),
    ).fetchone()[0]


def latest_snapshot(source: str, filename: str) -> Path:
    """Newest data/raw/<source>/<date>/<filename>."""
    found = sorted((REPO_ROOT / "data" / "raw" / source).glob(f"*/{filename}"))
    if not found:
        raise SystemExit(f"no snapshot found under data/raw/{source}/")
    return found[-1]
