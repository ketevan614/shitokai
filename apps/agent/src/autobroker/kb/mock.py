"""Mock row source: reads fixtures/kb.json (same table and column names as packages/kb/schema.sql)."""
from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path

from ..normalize import word_similarity
from .base import KbHit

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "kb.json"
_MIN_SCORE = 0.2


class MockRows:
    backend = "mock"

    def __init__(self, path: Path | str = FIXTURE_PATH):
        self._t: dict[str, list[dict]] = json.loads(Path(path).read_text(encoding="utf-8"))

    def _table(self, name: str) -> list[dict]:
        return self._t.get(name, [])

    def models(self) -> list[dict]:
        return list(self._table("vehicle_model"))

    def part_rows(self, model_id: int, part_code: str) -> list[dict]:
        return [r for r in self._table("part_price")
                if r["model_id"] == model_id and r["part_code"] == part_code]

    def labor_rows(self, job_code: str) -> list[dict]:
        return [r for r in self._table("labor_price") if r["job_code"] == job_code]

    def customs_rules(self) -> list[dict]:
        return list(self._table("customs_rule"))

    def shipping_rows(self) -> list[dict]:
        return list(self._table("shipping_rate"))

    def fee_rules(self) -> list[dict]:
        return sorted(self._table("auction_fee_rule"), key=lambda r: r["bid_from_cents"] or 0)

    def resale_rows(self, model_id: int) -> list[dict]:
        return [r for r in self._table("resale_listing") if r["model_id"] == model_id]

    def part_titles(self) -> list[dict]:
        return [{k: r.get(k) for k in ("id", "model_id", "part_code", "title_ka", "untrusted")}
                for r in self._table("part_price") if r.get("title_ka")]

    def latest_fx(self) -> Decimal | None:
        rows = sorted(self._table("fx_rate"), key=lambda r: r["day"])
        return Decimal(str(rows[-1]["usd_gel"])) if rows else None

    def search_docs(self, text_norm: str, embedding: list[float] | None, kind: str | None,
                    model_id: int | None, part_code: str | None, limit: int) -> list[KbHit]:
        """Trigram-only search (the embedding is ignored in the mock)."""
        if not text_norm:
            return []
        hits: list[KbHit] = []
        for d in self._table("kb_doc"):
            if kind is not None and d.get("kind") != kind:
                continue
            if model_id is not None and d.get("model_id") != model_id:
                continue
            if part_code is not None and d.get("part_code") != part_code:
                continue
            score = word_similarity(text_norm, d.get("text_norm") or "")
            if score <= _MIN_SCORE:
                continue
            hits.append(KbHit(
                docId=d["id"], kind=d["kind"], refTable=d.get("ref_table"), refId=d.get("ref_id"),
                textKa=d.get("text_ka") or "", score=score, modelId=d.get("model_id"),
                partCode=d.get("part_code"), jobCode=d.get("job_code"),
                untrusted=bool(d.get("untrusted", True)),
            ))
        hits.sort(key=lambda h: (-h.score, h.docId))
        return hits[: max(0, limit)]
