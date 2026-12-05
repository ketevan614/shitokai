"""Hash-chained audit log.

Each entry's hash covers the previous entry's hash, so changing or removing any earlier
entry breaks every hash after it. The head hash can be anchored on-chain
(ChainClient.set_audit_root).

hash = sha256(prevHash + canonical_json({seq, at, actor, action, payload, solanaSig}))
"""
from __future__ import annotations

import hashlib
import json
import threading
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from .models import AuditEntry

GENESIS_HASH = "0" * 64


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def json_safe(value: Any) -> Any:
    """Reduce a payload to plain JSON types, so it hashes the same before and after a reload."""
    if isinstance(value, BaseModel):
        return json_safe(value.model_dump(mode="json"))
    if value is None or isinstance(value, (str, bool, int, float)):
        return value
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted((json_safe(v) for v in value), key=canonical_json)
    return str(value)


def entry_hash(entry: AuditEntry) -> str:
    body = canonical_json({
        "seq": entry.seq,
        "at": entry.at,
        "actor": entry.actor,
        "action": entry.action,
        "payload": entry.payload,
        "solanaSig": entry.solanaSig,
    })
    return hashlib.sha256((entry.prevHash + body).encode("utf-8")).hexdigest()


class AuditLog:
    def __init__(self, path: Path | None = None):
        """path=None keeps the log in memory only; otherwise a JSON-lines file, loaded now."""
        self._path = Path(path) if path is not None else None
        self._lock = threading.Lock()
        self._entries: list[AuditEntry] = []
        if self._path is not None and self._path.exists():
            with self._path.open("r", encoding="utf-8") as f:
                for line in f:
                    if line.strip():
                        self._entries.append(AuditEntry.model_validate(json.loads(line)))

    def append(self, actor, action: str, payload, solana_sig: str | None = None) -> AuditEntry:
        with self._lock:
            entry = AuditEntry(
                seq=len(self._entries),
                at=datetime.now(timezone.utc).isoformat(),
                actor=actor,
                action=action,
                payload=json_safe(payload),
                prevHash=self._entries[-1].hash if self._entries else GENESIS_HASH,
                hash="",
                solanaSig=solana_sig,
            )
            entry.hash = entry_hash(entry)
            if self._path is not None:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                with self._path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(entry.model_dump(mode="json"), ensure_ascii=False) + "\n")
            self._entries.append(entry)
            return entry

    def entries(self) -> list[AuditEntry]:
        with self._lock:
            return list(self._entries)

    def head_hash(self) -> str:
        with self._lock:
            return self._entries[-1].hash if self._entries else GENESIS_HASH

    def verify(self) -> tuple[bool, int | None]:
        """(ok, seq of the first bad entry). Checks order, the link to the previous entry, and the hash."""
        with self._lock:
            prev = GENESIS_HASH
            for i, entry in enumerate(self._entries):
                if entry.seq != i:
                    return False, i
                if entry.prevHash != prev or entry.hash != entry_hash(entry):
                    return False, entry.seq
                prev = entry.hash
            return True, None
