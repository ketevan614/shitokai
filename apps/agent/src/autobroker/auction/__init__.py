"""Auction client layer: a MOCK auction (mock.MockAuction) and the REAL signed MCP client
(mcp_client.McpAuction). Both follow base.AuctionClient; the contract is apps/auction/API.md.
"""
from __future__ import annotations

from typing import Any

from ..config import settings
from .base import (
    READ_TOOLS,
    AuctionClient,
    AuctionError,
    AuctionEvent,
    Bid,
    BidHistoryEntry,
    BidLot,
    ConditionReport,
    Delivery,
    DeliveryEvent,
    Dispute,
    Evidence,
    FeeQuote,
    Invoice,
    LotDetail,
    LotPublic,
    Order,
    Payment,
    Refund,
    Registration,
    RegistrationHold,
    sanitize_lot,
    sanitize_payload,
)
from .mock import MockAuction
from .signing import (
    AgentAuth,
    generate_keypair,
    load_keypair,
    public_key_b58,
    sign_webhook,
    signed_headers,
    verify_headers,
    verify_webhook,
)

__all__ = [
    "READ_TOOLS", "AuctionClient", "AuctionError", "AuctionEvent", "Bid", "BidHistoryEntry",
    "BidLot", "ConditionReport", "Delivery", "DeliveryEvent", "Dispute", "Evidence", "FeeQuote",
    "Invoice", "LotDetail", "LotPublic", "Order", "Payment", "Refund", "Registration",
    "RegistrationHold", "sanitize_lot", "sanitize_payload", "MockAuction", "McpAuction",
    "AgentAuth", "generate_keypair", "load_keypair", "public_key_b58", "sign_webhook",
    "signed_headers", "verify_headers", "verify_webhook", "get_auction",
]

_mock: MockAuction | None = None


def get_auction(chain: Any) -> AuctionClient:
    """The process-wide auction client for AUCTION_MODE.

    mock -> one cached MockAuction(chain); set its `mandate` attribute before mandate-scoped
    calls. mcp -> an error: the real client owns a network session per mandate and must be
    opened by the caller with `async with McpAuction(...)`.
    """
    global _mock
    mode = settings().auction_mode
    if mode == "mock":
        if _mock is None:
            _mock = MockAuction(chain)
        return _mock
    if mode == "mcp":
        raise RuntimeError(
            "AUCTION_MODE=mcp: get_auction() cannot return a client. Open one session per mandate "
            "with `async with McpAuction(settings().auction_mcp_url, key, mandate) as auction:`."
        )
    raise RuntimeError(f"unknown AUCTION_MODE {mode!r} (expected 'mock' or 'mcp')")


def __getattr__(name: str) -> Any:
    # McpAuction is imported lazily so mock mode never loads the MCP SDK.
    if name == "McpAuction":
        from .mcp_client import McpAuction

        return McpAuction
    raise AttributeError(name)
