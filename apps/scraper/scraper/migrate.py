"""Creates the knowledge-base tables from packages/kb/schema.sql. Safe to run repeatedly.

Usage: python -m scraper.migrate
"""
from .db import REPO_ROOT, connect


def main() -> None:
    schema = (REPO_ROOT / "packages" / "kb" / "schema.sql").read_text(encoding="utf-8")
    with connect() as conn:
        conn.execute(schema)
        n = conn.execute(
            "select count(*) from information_schema.tables where table_schema = 'public'"
        ).fetchone()[0]
    print(f"kb:migrate ok - {n} tables in schema public")


if __name__ == "__main__":
    main()
