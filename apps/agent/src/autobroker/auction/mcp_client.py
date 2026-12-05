"""REAL client for Akaki's auction MCP server (streamable HTTP). Not a mock.

Contract: apps/auction/API.md v1 (sections 2, 4, 5). Every HTTP request is signed in the
transport by `signing.AgentAuth`; keys, headers and signatures never appear in tool arguments.
One `McpAuction` = one MCP session = one mandate (sent as X-Mandate). Without a mandate only the
catalog calls work (search_lots, get_lot, get_seller_description, quote_fees).

Written against the installed `mcp` SDK 2.3.0 (which runs on `httpx2`):
  mcp.client.streamable_http.streamable_http_client(url, *, http_client=None, ...) -> (read, write)
  mcp.client.streamable_http.create_mcp_http_client(headers=None, timeout=None, auth=None)
  mcp.ClientSession(read, write): initialize(), list_tools(), call_tool(name, arguments)
  CallToolResult: .structured_content, .content[].text, .is_error; Tool: .input_schema

NOT YET RUN AGAINST A LIVE SERVER (the service is not up yet). Points to check on first contact
are marked "UNVERIFIED".
"""
from __future__ import annotations

import json
from contextlib import AsyncExitStack
from typing import Any

from mcp import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client
from mcp.shared.exceptions import MCPError
from nacl.signing import SigningKey

from .base import (
    READ_TOOLS,
    AuctionError,
    Bid,
    Dispute,
    Evidence,
    FeeQuote,
    LotDetail,
    LotPublic,
    Order,
    Refund,
    Registration,
    as_evidence,
    sanitize_payload,
)
from .signing import AgentAuth, public_key_b58

# Tool argument names as published in API.md section 5: our name -> server name. This dict is the
# ONE place to correct them if the server changes.
ARG_NAMES: dict[str, str] = {
    "lot_id": "lotId",
    "bid_id": "bidId",
    "order_id": "orderId",
    "amount_usd": "amountUsd",
    "bid_usd": "bidUsd",
    "client_bid_id": "clientBidId",
    "tx_sig": "txSig",
    "mandate": "mandate",
    "webhook_url": "webhookUrl",
    "rail": "rail",
    "reason": "reason",
    "evidence": "evidence",
    "note": "note",
    "make": "make",
    "model": "model",
    "year_from": "yearFrom",
    "year_to": "yearTo",
    "fuel": "fuel",
    "max_bid_usd": "maxBidUsd",
    "status": "status",
    "limit": "limit",
}

RETRY_ONCE_CODES = {"REQUEST_EXPIRED"}  # clock skew: sign again and retry once (API.md section 8)


def _args(**values: Any) -> dict[str, Any]:
    """Map our argument names to the server's and drop the ones left as None."""
    return {ARG_NAMES[k]: v for k, v in values.items() if v is not None}


class McpAuction:
    """REAL auction client over MCP. Use as `async with McpAuction(url, key, mandate) as auction:`.

    Enter and exit must happen in the same asyncio task (the SDK transport uses anyio task groups).
    """

    def __init__(self, url: str, key: SigningKey, mandate: str | None = None) -> None:
        self.url = url
        self._mandate = mandate
        self._auth = AgentAuth(key, mandate)
        self._agent = public_key_b58(key)
        self._stack: AsyncExitStack | None = None
        self._session: ClientSession | None = None

    @property
    def mandate(self) -> str | None:
        """Fixed for the life of the session: open another McpAuction for another mandate."""
        return self._mandate

    def __repr__(self) -> str:  # never the key
        return f"McpAuction(url={self.url!r}, agent={self._agent}, mandate={self._mandate or '-'})"

    async def connect(self) -> "McpAuction":
        if self._session is not None:
            return self
        stack = AsyncExitStack()
        try:
            http = await stack.enter_async_context(create_mcp_http_client(auth=self._auth))
            read, write = await stack.enter_async_context(
                streamable_http_client(self.url, http_client=http)
            )
            session = await stack.enter_async_context(ClientSession(read, write))
            await session.initialize()
        except BaseException:
            await stack.aclose()
            raise
        self._stack, self._session = stack, session
        return self

    async def close(self) -> None:
        stack, self._stack, self._session = self._stack, None, None
        if stack is not None:
            await stack.aclose()

    async def __aenter__(self) -> "McpAuction":
        return await self.connect()

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    # ---------------------------------------------------------------- calls

    def _require_session(self) -> ClientSession:
        if self._session is None:
            raise RuntimeError("McpAuction is not connected; use it as an async context manager")
        return self._session

    async def _call_once(self, name: str, arguments: dict[str, Any]) -> Any:
        session = self._require_session()
        try:
            result = await session.call_tool(name, arguments)
        except MCPError as exc:
            # UNVERIFIED: whether signing failures arrive as tool error results, JSON-RPC errors or
            # plain HTTP 401s. A JSON-RPC error carrying {"error": {...}} in its data is mapped;
            # an HTTP-level failure surfaces as the SDK's own exception.
            data = getattr(getattr(exc, "error", None), "data", None)
            if isinstance(data, dict) and "error" in data:
                raise AuctionError.from_body(data) from exc
            raise AuctionError("MCP_ERROR", str(exc)) from exc
        is_error = bool(getattr(result, "is_error", False))
        # structuredContent is the REST body; the text block carries the same JSON.
        payload = getattr(result, "structured_content", None)
        if payload is None:
            text = "".join(getattr(c, "text", "") or "" for c in getattr(result, "content", None) or [])
            try:
                payload = json.loads(text) if text.strip() else None
            except json.JSONDecodeError:
                code = "TOOL_ERROR" if is_error else "BAD_RESPONSE"
                raise AuctionError(code, text[:300] if is_error else f"{name} did not return JSON") from None
        if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
            raise AuctionError.from_body(payload)
        if is_error:
            raise AuctionError("TOOL_ERROR", str(payload)[:300])
        return payload

    async def _call(self, name: str, arguments: dict[str, Any]) -> Any:
        try:
            return await self._call_once(name, arguments)
        except AuctionError as exc:
            # Only an expired request is retried, exactly once. AgentAuth signs every HTTP request
            # with a fresh timestamp and nonce, so the retry is a newly signed request. Every other
            # signing error (SIGNATURE_*, NONCE_REUSED, AGENT_NOT_IN_MANDATE, ...) goes to the caller.
            if exc.code not in RETRY_ONCE_CODES:
                raise
        return await self._call_once(name, arguments)

    # -------------------------------------------------------------- protocol

    async def search_lots(
        self,
        make: str | None = None,
        model: str | None = None,
        year_from: int | None = None,
        year_to: int | None = None,
        fuel: str | None = None,
        max_bid_usd: int | None = None,
        status: str | None = "open",
        limit: int | None = None,
    ) -> list[LotPublic]:
        payload = await self._call("search_lots", _args(
            make=make, model=model, year_from=year_from, year_to=year_to, fuel=fuel,
            max_bid_usd=max_bid_usd, status=status, limit=limit))
        rows = payload.get("lots", []) if isinstance(payload, dict) else (payload or [])
        return [LotPublic.model_validate(r) for r in rows]  # first page only; no cursor paging

    async def get_lot(self, lot_id: str) -> LotDetail:
        return LotDetail.model_validate(await self._call("get_lot", _args(lot_id=lot_id)))

    async def get_seller_description(self, lot_id: str) -> str:
        """UNTRUSTED seller text. For the firewall only; never pass it to the planning model."""
        payload = await self._call("get_seller_description", _args(lot_id=lot_id))
        return str(payload.get("text", "")) if isinstance(payload, dict) else ""

    async def quote_fees(self, bid_usd: int) -> FeeQuote:
        return FeeQuote.model_validate(await self._call("quote_fees", _args(bid_usd=bid_usd)))

    async def register_mandate(
        self, mandate: str, webhook_url: str, rail: str | None = None
    ) -> Registration:
        if mandate != self._mandate:
            raise AuctionError("MANDATE_MISMATCH", "register a mandate from its own session (X-Mandate)", 403)
        return Registration.model_validate(await self._call("register_mandate", _args(
            mandate=mandate, webhook_url=webhook_url, rail=rail)))

    async def get_mandate_registration(self, mandate: str) -> Registration:
        return Registration.model_validate(
            await self._call("get_mandate_registration", _args(mandate=mandate)))

    async def place_bid(
        self, lot_id: str, amount_usd: int, client_bid_id: str | None = None
    ) -> Bid:
        """The mandate comes from X-Mandate. Reuse `client_bid_id` when retrying after a timeout."""
        return Bid.model_validate(await self._call("place_bid", _args(
            lot_id=lot_id, amount_usd=amount_usd, client_bid_id=client_bid_id)))

    async def get_bid_status(self, bid_id: str) -> Bid:
        return Bid.model_validate(await self._call("get_bid_status", _args(bid_id=bid_id)))

    async def get_order(self, order_id: str) -> Order:
        return Order.model_validate(await self._call("get_order", _args(order_id=order_id)))

    async def pay_order(self, order_id: str, tx_sig: str | None = None) -> Order:
        """Without tx_sig the server answers PAYMENT_REQUIRED (raised, invoice in `details`)."""
        return Order.model_validate(await self._call("pay_order", _args(
            order_id=order_id, tx_sig=tx_sig)))

    async def request_refund(
        self,
        order_id: str,
        reason: str,
        evidence: list[Evidence],
        amount_usd: int | None = None,
        note: str | None = None,
    ) -> Refund:
        items = [e.model_dump() for e in as_evidence(evidence)]
        args = _args(order_id=order_id, reason=reason, amount_usd=amount_usd, note=note)
        args[ARG_NAMES["evidence"]] = items
        return Refund.model_validate(await self._call("request_refund", args))

    async def open_dispute(
        self, order_id: str, reason: str, evidence: list[Evidence], note: str | None = None
    ) -> Dispute:
        items = [e.model_dump() for e in as_evidence(evidence)]
        args = _args(order_id=order_id, reason=reason, note=note)
        args[ARG_NAMES["evidence"]] = items
        return Dispute.model_validate(await self._call("open_dispute", args))

    # ----------------------------------------------------------- LLM tooling

    async def read_tool_definitions(self) -> list[dict]:
        """The server's own descriptions of the READ tools, as Anthropic tool definitions.

        place_bid, get_seller_description and every other write tool are filtered out.
        """
        listed = await self._require_session().list_tools()
        return [
            {
                "name": tool.name,
                "description": tool.description or "",
                "input_schema": tool.input_schema or {"type": "object", "properties": {}},
            }
            for tool in listed.tools
            if tool.name in READ_TOOLS
        ]

    async def call_read_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        """Run a READ tool with the model's arguments (already in the server's schema) and strip
        any untrusted seller text from the result before it goes back to the model."""
        if name not in READ_TOOLS:
            raise AuctionError("TOOL_NOT_ALLOWED", f"{name} is not a read tool")
        args = {k: v for k, v in (arguments or {}).items() if v is not None}
        return sanitize_payload(await self._call(name, args))
