"""Environment settings. Values come from the repo-root .env (gitignored)."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parents[4]
PKG_DIR = Path(__file__).resolve().parent
DATA_DIR = REPO_ROOT / "apps" / "agent" / ".data"

load_dotenv(REPO_ROOT / ".env")


def _flag(name: str, default: str = "0") -> bool:
    return os.getenv(name, default).strip() in ("1", "true", "yes")


@dataclass(frozen=True)
class Settings:
    llm_model: str = os.getenv("LLM_MODEL", "claude-haiku-5-5")
    llm_mode: str = os.getenv("LLM_MODE", "live")  # live | mock
    llm_budget_usd: float = float(os.getenv("LLM_BUDGET_USD", "1.00"))  # not money in the product sense
    database_url: str = os.getenv(
        "DATABASE_URL", "postgres://autobroker:autobroker@localhost:5432/autobroker"
    )
    kb_mode: str = os.getenv("KB_MODE", "auto")  # auto | pg | mock
    auction_mode: str = os.getenv("AUCTION_MODE", "mock")  # mock | mcp
    auction_mcp_url: str = os.getenv("AUCTION_MCP_URL", "http://localhost:4001/mcp")
    webhook_secret: str = os.getenv("AUCTION_WEBHOOK_SECRET", "change-me")
    chain_mode: str = os.getenv("CHAIN_MODE", "mock")  # mock | solana
    agent_keypair_path: str = os.getenv("AGENT_KEYPAIR_PATH", "./keys/agent-keypair.json")
    demo_disable_firewall: bool = _flag("DEMO_DISABLE_FIREWALL")


def settings() -> Settings:
    return Settings()
