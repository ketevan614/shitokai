# AutoBroker AI

A Georgian-speaking agent that buys cars at auction for a user, inside a spending mandate the user signs on Solana. Built at the GAIA National AI Hackathon 2026.

> Work in progress. The full README (architecture, real vs mock, trade-offs, error scenarios, scaling) is written as the project comes together.

## Layout

| Folder | What | Owner |
|---|---|---|
| `program/` | Solana mandate program (Anchor) | Akaki |
| `apps/auction/` | Sandbox auction site, REST, MCP, webhooks | Akaki |
| `packages/payments/` | TBC Checkout client, TBC Checkout emulator, mock | Akaki |
| `apps/scraper/` | Scrapers and knowledge-base loaders (Python) | Ketevan |
| `packages/kb/` | Knowledge base: schema + ingest (Ketevan), search (Luka) | Ketevan, Luka |
| `data/` | Seed CSVs (committed), raw snapshots (ignored) | Ketevan |
| `apps/agent/` | Agent service (Python) | Luka |
| `apps/web/` | Chat UI | Luka |
| `packages/policy/` | Policy check + audit log | Luka |
| `packages/shared/` | Shared types, money helpers, vocab, chain hashes; TypeScript in `src/`, Python in `python/` | all |

## Setup

Needs Node 20+, pnpm and Docker. The scraper and knowledge-base loaders (`apps/scraper/`) are Python 3.12+; see `packages/kb/README.md`.

```bash
cp .env.example .env      # fill in your own values
pnpm install
pnpm db:up                # Postgres 16 + pgvector on localhost:5432
```

## Ports

| Service | Port |
|---|---|
| web | 3000 |
| auction REST + site | 4000 |
| auction MCP | 4001 |
| TBC Checkout emulator (started by the auction) | 4010 |
| agent API | 4100 |
| postgres | 5432 |

Sandbox only: Solana devnet, the TBC Checkout emulator or mock. No real money, cards or production keys.
