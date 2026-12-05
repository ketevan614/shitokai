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
from pathlib import Path

from .live import LiveAuction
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
_live: "LiveAuction | None" = None


def get_auction(chain: Any) -> AuctionClient:
    """The process-wide auction client for AUCTION_MODE.

    mock -> one cached MockAuction(chain). mcp -> one cached LiveAuction, which keeps a real
    session per mandate. Either way: set the `mandate` attribute before mandate-scoped calls.
    """
    global _mock
    mode = settings().auction_mode
    if mode == "mock":
        if _mock is None:
            _mock = MockAuction(chain)
        return _mock
    if mode == "mcp":
        global _live
        if _live is None:
            path = Path(settings().agent_keypair_path)
            if not path.is_absolute():  # the setting is written relative to the repository root
                path = Path(__file__).resolve().parents[5] / path
            from .mcp_client import McpAuction  # lazy: mock mode never loads the MCP SDK

            key, url = load_keypair(path), settings().auction_mcp_url
            _live = LiveAuction(lambda mandate: McpAuction(url, key, mandate))
        return _live
    raise RuntimeError(f"unknown AUCTION_MODE {mode!r} (expected 'mock' or 'mcp')")


def __getattr__(name: str) -> Any:
    # McpAuction is imported lazily so mock mode never loads the MCP SDK.
    if name == "McpAuction":
        from .mcp_client import McpAuction

        return McpAuction
    raise AttributeError(name)
