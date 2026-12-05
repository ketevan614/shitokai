"""Per-table fallback: real Postgres rows first, the mock fixture for tables that are still empty.

Every row that comes from the fixture is copied and tagged `_mock: True`, so `KnowledgeBase` can say
`mock_data` in its notes and prefix record ids with `mock:`.
"""
from __future__ import annotations

from decimal import Decimal

from .base import KbHit, RowSource


def _tag(rows: list[dict]) -> list[dict]:
    return [{**r, "_mock": True} for r in rows]


class HybridRows:
    backend = "pg+mock"

    def __init__(self, primary: RowSource, fallback: RowSource):
        self.primary = primary
        self.fallback = fallback
        self._fallback_tables: set[str] = set()
        self._id_map: dict[int, int | None] = {}

    def fallback_tables(self) -> set[str]:
        return set(self._fallback_tables)

    def _used(self, table: str) -> None:
        self._fallback_tables.add(table)

    def _table(self, table: str, primary_rows: list[dict], fallback_rows) -> list[dict]:
        if primary_rows:
            return primary_rows
        rows = _tag(fallback_rows())
        if rows:
            self._used(table)
        return rows

    # ---------- models ----------

    def models(self) -> list[dict]:
        rows = self.primary.models()
        if rows:
            return rows
        self._used("vehicle_model")
        return _tag(self.fallback.models())

    def _mock_model_id(self, model_id: int) -> int | None:
        """Primary model id -> the mock's id for the same (make, model), by case-insensitive name."""
        if model_id in self._id_map:
            return self._id_map[model_id]
        primary_models = self.primary.models()
        if not primary_models:  # models themselves came from the mock: ids already match
            return int(model_id)
        mine = next((m for m in primary_models if int(m["id"]) == int(model_id)), None)
        found: int | None = None
        if mine is not None:
            key = (mine["make"].strip().lower(), mine["model"].strip().lower())
            for m in self.fallback.models():
                if (m["make"].strip().lower(), m["model"].strip().lower()) == key:
                    found = int(m["id"])
                    break
        self._id_map[model_id] = found
        return found

    # ---------- per-table rows ----------

    def part_rows(self, model_id: int, part_code: str) -> list[dict]:
        rows = self.primary.part_rows(model_id, part_code)
        if rows:
            return rows
        mock_id = self._mock_model_id(model_id)
        if mock_id is None:
            return []
        out = _tag(self.fallback.part_rows(mock_id, part_code))
        if out:
            self._used("part_price")
        return out

    def resale_rows(self, model_id: int) -> list[dict]:
        rows = self.primary.resale_rows(model_id)
        if rows:
            return rows
        mock_id = self._mock_model_id(model_id)
        if mock_id is None:
            return []
        return self._table("resale_listing", [], lambda: self.fallback.resale_rows(mock_id))

    def labor_rows(self, job_code: str) -> list[dict]:
        return self._table("labor_price", self.primary.labor_rows(job_code),
                           lambda: self.fallback.labor_rows(job_code))

    def customs_rules(self) -> list[dict]:
        return self._table("customs_rule", self.primary.customs_rules(), self.fallback.customs_rules)

    def shipping_rows(self) -> list[dict]:
        return self._table("shipping_rate", self.primary.shipping_rows(), self.fallback.shipping_rows)

    def fee_rules(self) -> list[dict]:
        return self._table("auction_fee_rule", self.primary.fee_rules(), self.fallback.fee_rules)

    def latest_fx(self) -> Decimal | None:
        fx = self.primary.latest_fx()
        if fx is not None:
            return fx
        fx = self.fallback.latest_fx()
        if fx is not None:
            self._used("fx_rate")
        return fx

    # ---------- search ----------

    def search_docs(self, text_norm: str, embedding: list[float] | None, kind: str | None,
                    model_id: int | None, part_code: str | None, limit: int) -> list[KbHit]:
        return self.primary.search_docs(text_norm, embedding, kind, model_id, part_code, limit)

    def part_titles(self) -> list[dict]:
        getter = getattr(self.primary, "part_titles", None)
        return list(getter()) if getter else []
