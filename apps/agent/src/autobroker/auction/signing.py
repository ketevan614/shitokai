"""Request signing for the auction server (REAL contract: apps/auction/API.md sections 2 and 6).

Uses PyNaCl + base58 (same ed25519 signatures as the `solders` example in API.md; solders is
not installed here).

Headers on every request:
  X-Agent-Key   agent public key, base58
  X-Mandate     mandate address, base58. Optional on the catalog calls (search_lots, get_lot,
                get_seller_description, quote_fees), required elsewhere; when absent the signed
                string uses "-"
  X-Timestamp   unix milliseconds
  X-Nonce       16 random bytes, hex
  X-Signature   ed25519 signature by the agent key over the string below, base58

Signed string = seven lines joined by "\n", UTF-8:
  autobroker-auction-v1 / METHOD / path with query / mandate or "-" / timestamp / nonce /
  hex sha256 of the raw body (of the empty string when there is no body)

The HTTP library is the one the installed `mcp` SDK uses. mcp 2.x ships on `httpx2` (same API as
httpx); older SDKs use `httpx`. We import whichever is present so AgentAuth fits the SDK's client.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time
from collections.abc import Generator, Mapping
from pathlib import Path

import base58
from nacl.exceptions import BadSignatureError
from nacl.signing import SigningKey, VerifyKey

try:  # mcp >= 2 depends on httpx2
    import httpx2 as httpx
except ImportError:  # pragma: no cover - older mcp SDKs
    import httpx  # type: ignore[no-redef]

DOMAIN = "autobroker-auction-v1"
NO_MANDATE = "-"

H_KEY = "X-Agent-Key"
H_MANDATE = "X-Mandate"
H_TIMESTAMP = "X-Timestamp"
H_NONCE = "X-Nonce"
H_SIGNATURE = "X-Signature"


def load_keypair(path: str | Path) -> SigningKey:
    """Read a Solana keypair file: a JSON array of 64 byte values, the first 32 are the seed."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        if not isinstance(raw, list) or len(raw) != 64:
            raise ValueError("expected a JSON array of 64 byte values")
        return SigningKey(bytes(raw[:32]))
    except Exception as exc:
        # Never include file contents in the message: they are the secret key.
        raise ValueError(f"cannot load agent keypair from {path}: {type(exc).__name__}") from None


def generate_keypair() -> SigningKey:
    return SigningKey.generate()


def public_key_b58(key: SigningKey) -> str:
    return base58.b58encode(bytes(key.verify_key)).decode("ascii")


def signing_string(
    *, method: str, path_with_query: str, mandate: str | None, timestamp: str, nonce: str, body: bytes
) -> bytes:
    lines = [
        DOMAIN,
        method.upper(),
        path_with_query,
        mandate or NO_MANDATE,
        str(timestamp),
        nonce,
        hashlib.sha256(body or b"").hexdigest(),
    ]
    return "\n".join(lines).encode("utf-8")


def signed_headers(
    key: SigningKey,
    *,
    method: str,
    path_with_query: str,
    body: bytes = b"",
    mandate: str | None = None,
    now_ms: int | None = None,
    nonce: str | None = None,
) -> dict[str, str]:
    timestamp = str(int(time.time() * 1000) if now_ms is None else int(now_ms))
    nonce = nonce or secrets.token_hex(16)
    message = signing_string(
        method=method, path_with_query=path_with_query, mandate=mandate,
        timestamp=timestamp, nonce=nonce, body=body,
    )
    headers = {
        H_KEY: public_key_b58(key),
        H_TIMESTAMP: timestamp,
        H_NONCE: nonce,
        H_SIGNATURE: base58.b58encode(key.sign(message).signature).decode("ascii"),
    }
    if mandate:
        headers[H_MANDATE] = mandate
    return headers


def verify_headers(
    headers: Mapping[str, str], *, method: str, path_with_query: str, body: bytes = b""
) -> bool:
    """True when X-Signature is a valid signature by X-Agent-Key over this exact request.

    Checks the signature only. Timestamp freshness and nonce reuse are the server's job.
    Used by tests and by a local fake server.
    """
    h = {str(k).lower(): str(v) for k, v in headers.items()}
    try:
        verify_key = VerifyKey(base58.b58decode(h[H_KEY.lower()]))
        signature = base58.b58decode(h[H_SIGNATURE.lower()])
        message = signing_string(
            method=method, path_with_query=path_with_query, mandate=h.get(H_MANDATE.lower()),
            timestamp=h[H_TIMESTAMP.lower()], nonce=h[H_NONCE.lower()], body=body,
        )
        verify_key.verify(message, signature)
        return True
    except (KeyError, ValueError, BadSignatureError):
        return False


def sign_webhook(raw_body: bytes, ts: str, secret: str) -> str:
    """The X-Auction-Signature value the auction sends: v1=<hex HMAC-SHA256(secret, ts + "." + body)>."""
    digest = hmac.new(secret.encode(), str(ts).encode() + b"." + raw_body, hashlib.sha256)
    return "v1=" + digest.hexdigest()


def verify_webhook(raw_body: bytes, ts: str, sig_header: str, secret: str) -> bool:
    """Check a webhook (API.md section 6): timestamp within 5 minutes and a matching HMAC.

    `ts` is X-Auction-Timestamp (unix ms), `sig_header` is X-Auction-Signature. The caller must
    also de-duplicate on the event id.
    """
    try:
        if abs(time.time() * 1000 - int(ts)) > 5 * 60_000:
            return False
    except (TypeError, ValueError):
        return False
    return hmac.compare_digest(sign_webhook(raw_body, ts, secret), sig_header or "")


class AgentAuth(httpx.Auth):
    """Signs every outgoing request in the HTTP transport, so the key and the signature never
    pass through tool arguments or the LLM. A fresh timestamp and nonce are made per request,
    which also means a retried call is re-signed automatically.
    """

    requires_request_body = True

    def __init__(self, key: SigningKey, mandate: str | None = None) -> None:
        self._key = key
        self.mandate = mandate

    def __repr__(self) -> str:  # the key never appears in logs or reprs
        return f"AgentAuth(agent={public_key_b58(self._key)}, mandate={self.mandate or NO_MANDATE})"

    def auth_flow(self, request: "httpx.Request") -> Generator["httpx.Request", "httpx.Response", None]:
        headers = signed_headers(
            self._key,
            method=request.method,
            path_with_query=request.url.raw_path.decode("ascii"),
            body=request.content,
            mandate=self.mandate,
        )
        request.headers.pop(H_MANDATE, None)
        for name, value in headers.items():
            request.headers[name] = value
        yield request


AuctionAuth = AgentAuth  # the name API.md section 2.2 uses
