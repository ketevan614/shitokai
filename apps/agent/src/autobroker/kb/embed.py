"""Optional local text embedder for the kb_doc vector arm.

Off unless KB_EMBED=1 and the `embed` extra is installed (`uv sync --extra embed`). The model must
be the one the kb_doc rows were embedded with (scripts/build_kb_docs.py); the column is vector(1024).
"""
from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any

# Everything inside the system is English: documents are written in English and the chat model
# translates the user's Georgian question before searching, so an English model is enough.
MODEL = os.getenv("KB_EMBED_MODEL", "mixedbread-ai/mxbai-embed-large-v1")
QUERY_PREFIX = "Represent this sentence for searching relevant passages: "
# Model files (about 0.6 GB) stay in the project folder, never in the system temp directory.
CACHE_DIR = Path(__file__).resolve().parents[3] / ".models"

_model: Any = None
_lock = threading.Lock()


def enabled() -> bool:
    return os.getenv("KB_EMBED", "0").strip() in ("1", "true", "yes")


def _load() -> Any:
    global _model
    with _lock:
        if _model is None:
            from fastembed import TextEmbedding

            _model = TextEmbedding(MODEL, cache_dir=str(CACHE_DIR), threads=2)
        return _model


def embed_passages(texts: list[str]) -> list[list[float]]:
    model = _load()
    with _lock:
        return [v.tolist() for v in model.embed(texts, batch_size=16)]


def embed_query(text: str) -> list[float]:
    model = _load()
    with _lock:
        return next(iter(model.embed([QUERY_PREFIX + text]))).tolist()
