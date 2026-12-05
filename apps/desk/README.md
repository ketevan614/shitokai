# Desk (`apps/desk`)

The Georgian client UI: chat with the agent, pick a bidding strategy, set the mandate, browse the
auction and watch the agent's candidates. Everything on screen is live data from the agent API.

## Run

```bash
# 1. the agent API (needs the repo .env; see apps/agent/README.md)
cd apps/agent && uv run uvicorn autobroker.api:app --port 4100
# 2. this UI
pnpm install
cd apps/desk && ./node_modules/.bin/vite          # http://localhost:3001
```

`/api` is proxied to `http://localhost:4100` (`vite.config.ts`).

## What is wired to what

| Screen | Agent API |
|---|---|
| Chat | `POST /sessions/{id}/chat`; the agent's questions before a risky bid are answered with `POST /sessions/{id}/answer` |
| Strategy picker | `POST /sessions/{id}/personality`. The five built-in strategies are the agent's `sniper`, `aggressive`, `conservative`, `proxy` and `strategist`. A strategy the user builds is saved with `POST /personalities` (the three sliders become bidding parameters in `src/live/adapt.ts`) |
| Mandate chip | `POST /sessions/{id}/mandate` and `/mandate/revoke`. Limits are entered in GEL and sent in USD |
| Catalogue | `GET /lots`, refreshed every 3 seconds |
| Candidates | `state.tracked`, `state.opportunities`, `state.assessments` and `state.orders`. Adding a lot calls `/lots/{lotId}/track` when there is a mandate and `/lots/{lotId}/assess` when there is not |
| Live updates | `GET /sessions/{id}/events` (server-sent events) |

All of that lives in `src/live/`: `api.ts` (the client), `useAutoBroker.ts` (one hook with the
session, the state and every action), `adapt.ts` (API shapes to the Desk's shapes), `live.css`.

The seller's free text and the car photos still come from `src/data/lots.ts`: the agent API never
returns seller text, because it is untrusted input.

The audit journal and the demo controls (end a lot early, decline a card, mark a car as arrived
worse) are in the operator console (`apps/web`, port 3000). Open it on the same session with
`http://localhost:3000/?session=<id>`; the id is in the browser's localStorage as `autobroker.sessionId`.
