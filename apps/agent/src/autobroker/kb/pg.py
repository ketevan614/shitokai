"""PostgreSQL row source (packages/kb/schema.sql). Plain SELECTs; the math lives in base.KnowledgeBase."""
from __future__ import annotations

import threading
import time
from decimal import Decimal
from typing import Any, Callable

from .base import KbHit

CONNECT_TIMEOUT_S = 8  # a hosted database on another continent needs more than a local one
CACHE_TTL_S = 3600  # reference data changes when the scraper runs, not between two bids

_FILTERS = """
      and (%(kind)s::text is null or kind = %(kind)s::text)
      and (%(model_id)s::int is null or model_id = %(model_id)s::int)
      and (%(part_code)s::text is null or part_code = %(part_code)s::text)
"""

_TRIGRAM_ARM = f"""
  trg as (
    select id, row_number() over (order by word_similarity(%(q)s::text, text_norm) desc, id) as rnk
    from kb_doc
    where %(q)s::text <> '' and word_similarity(%(q)s::text, text_norm) > 0.2
    {_FILTERS}
    order by word_similarity(%(q)s::text, text_norm) desc, id
    limit 50
  )
"""

_SELECT_HITS = """
select d.id, d.kind, d.ref_table, d.ref_id, d.text_ka, d.model_id, d.part_code, d.job_code,
       d.untrusted, f.score::float8 as score
from fused f join kb_doc d on d.id = f.id
order by f.score desc, d.id
limit %(limit)s
"""

# Hybrid search in one statement: vector arm + trigram arm, merged by reciprocal rank fusion.
SEARCH_HYBRID_SQL = f"""
with vec as (
    select id, row_number() over (order by embedding <=> %(emb)s::vector) as rnk
    from kb_doc
    where embedding is not null
    {_FILTERS}
    order by embedding <=> %(emb)s::vector
    limit 50
  ),
  {_TRIGRAM_ARM},
  fused as (
    select coalesce(v.id, t.id) as id,
           coalesce(1.0 / (60 + v.rnk), 0) + coalesce(1.0 / (60 + t.rnk), 0) as score
    from vec v full outer join trg t on v.id = t.id
  )
{_SELECT_HITS}
"""

# Same scoring with the trigram arm alone (no embedding given).
SEARCH_TRIGRAM_SQL = f"""
with {_TRIGRAM_ARM},
  fused as (select id, 1.0 / (60 + rnk) as score from trg)
{_SELECT_HITS}
"""


class PgRows:
    backend = "pg"

    def __init__(self, database_url: str):
        self._url = database_url
        self._conn: Any = None
        self._cache: dict[Any, tuple[float, Any]] = {}
        self._lock = threading.RLock()

    def _cached(self, key: Any, load: Callable[[], Any]) -> Any:
        """Reference tables are read over the network once and then served from memory: assessing
        a dozen lots would otherwise cost a round trip per part, per lot."""
        with self._lock:
            hit = self._cache.get(key)
            if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
                return hit[1]
            value = load()
            self._cache[key] = (time.monotonic(), value)
            return value

    def _connect(self) -> Any:
        import psycopg
        from psycopg.rows import dict_row

        if self._conn is None or self._conn.closed:
            self._conn = psycopg.connect(self._url, connect_timeout=CONNECT_TIMEOUT_S,
                                         autocommit=True, row_factory=dict_row)
        return self._conn

    def _query(self, sql: str, params: Any = None) -> list[dict]:
        import psycopg

        with self._lock:  # one connection, used from worker threads
            try:
                return self._connect().execute(sql, params).fetchall()
            except psycopg.OperationalError:
                # The connection may have gone stale; retry once on a fresh one.
                self.close()
                return self._connect().execute(sql, params).fetchall()

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def probe(self) -> int:
        """Cheap liveness check: number of vehicle models. Raises when the DB is unreachable."""
        return int(self._query("select count(*) as n from vehicle_model")[0]["n"])

    def models(self) -> list[dict]:
        return self._cached("models", lambda: self._query(
            "select id, make, model, body_type, aliases from vehicle_model order by id"))

    def part_rows(self, model_id: int, part_code: str) -> list[dict]:
        # All parts of a model in one round trip, then filtered in memory.
        rows = self._cached(("parts", model_id), lambda: self._query(
            "select id, model_id, year_from, year_to, part_code, condition, price_tetri, title_ka,"
            " source_id, observed_at, untrusted from part_price"
            " where model_id = %s and price_tetri is not null and is_active order by id",
            (model_id,),
        ))
        return [r for r in rows if r["part_code"] == part_code]

    def labor_rows(self, job_code: str) -> list[dict]:
        return self._cached(("labor", job_code), lambda: self._query(
            "select id, job_code, body_type, price_low_tetri, price_high_tetri, note_ka, source_id"
            " from labor_price where job_code = %s and price_low_tetri is not null"
            " and price_high_tetri is not null order by id",
            (job_code,),
        ))

    def customs_rules(self) -> list[dict]:
        return self._cached("customs", lambda: self._query(
            "select id, component, fuel, age_from, age_to, cc_from, cc_to, formula, valid_from, source_id"
            " from customs_rule order by id"
        ))

    def shipping_rows(self) -> list[dict]:
        return self._cached("shipping", lambda: self._query(
            "select id, us_location, us_port, us_transport_usd_cents, ocean_usd_cents, vehicle_class,"
            " source_id from shipping_rate where us_transport_usd_cents is not null"
            " and ocean_usd_cents is not null order by id"
        ))

    def fee_rules(self) -> list[dict]:
        return self._cached("fees", lambda: self._query(
            "select id, bid_from_cents, bid_to_cents, fee_flat_cents, fee_pct, source_id"
            " from auction_fee_rule order by bid_from_cents nulls first, id"
        ))

    def resale_rows(self, model_id: int) -> list[dict]:
        return self._cached(("resale", model_id), lambda: self._query(
            "select id, model_id, year, engine_cc, fuel, odometer_km, price_tetri, customs_cleared,"
            " observed_at, source_id from resale_listing where model_id = %s and is_active order by id",
            (model_id,),
        ))

    def part_titles(self) -> list[dict]:
        return self._cached("titles", lambda: self._query(
            "select id, model_id, part_code, title_ka, untrusted from part_price"
            " where title_ka is not null and is_active order by id"
        ))

    def latest_fx(self) -> Decimal | None:
        rows = self._cached("fx", lambda: self._query(
            "select usd_gel from fx_rate where usd_gel is not null order by day desc limit 1"))
        return Decimal(str(rows[0]["usd_gel"])) if rows else None

    def search_docs(self, text_norm: str, embedding: list[float] | None, kind: str | None,
                    model_id: int | None, part_code: str | None, limit: int) -> list[KbHit]:
        params: dict[str, Any] = {"q": text_norm or "", "kind": kind, "model_id": model_id,
                                  "part_code": part_code, "limit": max(0, int(limit))}
        if embedding:
            params["emb"] = "[" + ",".join(repr(float(x)) for x in embedding) + "]"
            sql = SEARCH_HYBRID_SQL
        else:
            sql = SEARCH_TRIGRAM_SQL
        return [
            KbHit(docId=r["id"], kind=r["kind"] or "", refTable=r["ref_table"], refId=r["ref_id"],
                  textKa=r["text_ka"] or "", score=float(r["score"]), modelId=r["model_id"],
                  partCode=r["part_code"], jobCode=r["job_code"],
                  untrusted=True if r["untrusted"] is None else bool(r["untrusted"]))
            for r in self._query(sql, params)
        ]
