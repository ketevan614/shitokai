"""Knowledge-base search layer. `get_kb()` picks the backend from settings().kb_mode."""
from __future__ import annotations

import logging

from ..config import settings
from . import embed
from .base import (
    CustomsResult,
    FeeResult,
    KbHit,
    KnowledgeBase,
    ModelRef,
    PriceStat,
    RowSource,
    ShippingResult,
)
from .hybrid import HybridRows
from .mock import MockRows

__all__ = [
    "CustomsResult", "FeeResult", "KbHit", "KnowledgeBase", "ModelRef", "PriceStat", "RowSource",
    "ShippingResult", "MockRows", "HybridRows", "get_kb", "reset_kb",
]

log = logging.getLogger(__name__)
_kb: KnowledgeBase | None = None


def _build() -> KnowledgeBase:
    mode = settings().kb_mode.strip().lower()
    if mode == "mock":
        return KnowledgeBase(MockRows())
    from .pg import PgRows

    rows = PgRows(settings().database_url)
    embedder = None
    if embed.enabled():  # vector arm of the hybrid search; without it search is trigram-only
        embedder = embed.embed_query
    if mode == "pg":
        return KnowledgeBase(HybridRows(rows, MockRows()), embedder)
    # auto: use Postgres only when it answers and has data; empty tables fall back to the mock.
    try:
        if rows.probe() > 0:
            return KnowledgeBase(HybridRows(rows, MockRows()), embedder)
        log.info("KB: vehicle_model is empty, using the mock fixture")
    except Exception as exc:  # connection refused, timeout, missing table, missing driver
        log.info("KB: Postgres not usable (%s), using the mock fixture", type(exc).__name__)
    rows.close()
    return KnowledgeBase(MockRows())


def get_kb() -> KnowledgeBase:
    global _kb
    if _kb is None:
        _kb = _build()
    return _kb


def reset_kb() -> None:
    """Drop the cached instance (tests, or after the DB comes up)."""
    global _kb
    _kb = None
