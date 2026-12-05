# Agent service and chat UI

The agent (`apps/agent`, Python 3.12) and its web UI (`apps/web`, Vite + React). Owner: Luka.

The agent talks to the user in Georgian, searches the sandbox auction, works out what each damaged car really costs once it is in Georgia and repaired, ranks the lots by what the user gains, and bids with a chosen "personality". It can only spend inside the mandate the user signed.

## Run

```bash
# from the repo root: .env must exist (cp .env.example .env) with ANTHROPIC_API_KEY set
cd apps/agent
uv sync                                             # first time only
uv run uvicorn autobroker.api:app --port 4100       # agent API

cd ../web
pnpm dev                                            # UI on http://localhost:3000
```

`http://localhost:3000/?mock=1` runs the UI alone on canned data, without the backend.

| Variable | Meaning |
|---|---|
| `LLM_MODE` | `live` calls Claude; `mock` never calls it (every LLM step has a plain-code fallback) |
| `LLM_MODEL` | utility model: seller-text screening, photo reading, personality drafts (`claude-haiku-5-5`) |
| `LLM_CHAT_MODEL` | model for the Georgian chat (`claude-sonnet-5-5`); empty = same as `LLM_MODEL` |
| `LLM_VISION_MODEL` | optional separate model for photos |
| `LLM_BUDGET_USD` | hard spend cap per process; when reached the service continues on the fallbacks |
| `KB_MODE` | `auto` (Postgres if it answers and has data, else the mock seed), `pg`, `mock` |
| `KB_EMBED` | `1` turns on the vector arm of the search (`uv sync --extra embed` first; model `mxbai-embed-large-v1`, about 1.3 GB in `apps/agent/.models`). Off: spelling match and filters only |
| `AUCTION_MODE` | `mock` (in-process auction with rival bidders) or `mcp` (Akaki's server at `AUCTION_MCP_URL`; signs with `AGENT_KEYPAIR_PATH`) |
| `AGENT_WEBHOOK_URL` | address the auction should send events to; default `http://localhost:4100/api/webhooks/auction`. Not needed while events are polled |
| `CHAIN_MODE` | `mock` (in-process copy of the mandate program's rules) or `devnet` (needs `keys/agent-keypair.json` and `keys/user-keypair.json` from Akaki, `TEST_USDC_MINT`, optional `MERCHANT_PUBKEY`) |
| `DEMO_DISABLE_FIREWALL` | `1` switches off layers 1 and 2 to show the on-chain mandate stopping a hijacked agent |

A chat turn on the chat model costs about $0.05; the photo and screening calls are fractions of a cent.

## What is real and what is mock

| Part | State |
|---|---|
| Cost engine, ranking, bidding logic, policy check, audit log, firewall | real code, tested |
| Chat agent on Claude | real |
| Knowledge base data | **live** when `DATABASE_URL` points at the team's hosted Postgres (Supabase): resale listings (myauto.ge), part prices (myparts.ge), repair labour (three 2019 public procurement contracts, inflated to 2026 and raised 30% to retail level), customs rules, US-to-Poti shipping rates and the Copart buyer-fee table. Only active listings are read. No table falls back to the seed any more. Free-text search reads `kb_doc`: 1,170 English summary documents (part prices, market prices, labour, customs rules, shipping routes, fee table) built by `kb/index.py`. The agent refreshes it in the background at every start, writing and embedding only documents whose text changed (seconds after a daily scrape, about 10 minutes for a first build); `scripts/build_kb_docs.py` does the same by hand |
| Customs rules | from the database: excise 1.50 / 4.50 GEL per cm3 (age 0-6 / 7+), hybrid -60% up to 6 years, electric 0, import duty 0.05 GEL per cm3 + 5% per year, flat fee 150 GEL. Excise matches the law text (matsne.gov.ge, document 6826443); import duty and the fee come from secondary sources |
| Auction | **mock** by default (`auction/mock.py`, follows `apps/auction/API.md`). `AUCTION_MODE=mcp` uses the real server through `auction/live.py`: one signed MCP session per mandate, and polling of our own bids and orders that produces the same events as webhooks while the server does not send them. The API process starts in this mode and reports `AUCTION_UNAVAILABLE` when the server cannot be reached. Checked against Akaki's server running locally in its mock-chain mode: search, lot detail, seller text, fee quote, register, bid, win and payment all pass, with the win and the payment arriving through polling. Not yet run with the agent's own devnet mandate, which needs his server on devnet with the merchant key |
| Solana | **real on devnet** with `CHAIN_MODE=devnet` (`chain_solana.py`): the agent key signs `authorize_bid`, `release_bid`, `settle_lot` and `set_audit_root` on the Mandate Vault program; the demo user key signs `create_mandate`, `revoke`, `withdraw` and co-signatures, standing in for a wallet the UI does not have. Checked on devnet: over-limit bid rejected with `OverPerLot`, lowered bid `NotARaise`, bid after revoke `Revoked`, and a full engine run (bid, win, settle, audit root). `CHAIN_MODE=mock` uses `chain.py::MockChain`, an in-process copy of the same checks |
| TBC card rail | mock, through the mock auction |

Every cost line carries the ids of the knowledge-base records behind it. Lines served from the mock seed are marked `MOCK_DATA` and cap the confidence of the estimate.

## How it works

```
user (Georgian) ──► chat agent (Claude, tools only) ──► engine (plain code)
                                                          │
   seller text ─► firewall ─► facts only                  ├─ assess: photos + codes ─► damage ─► cost ─► ceilings
   photos ──────► vision ───► observations ─► code fuses  ├─ rank: P(win) × margin − risk
                                                          ├─ gate: quote fees ─► policy check ─► on-chain authorize ─► place bid
                                                          └─ after a win: settle on-chain ─► pay ─► audit root ─► repair plan
```

**The model never touches money.** It picks which engine function to call and writes the Georgian answer. Prices, limits, the decision to bid and the amount are computed by code.

### One goal, many requests
"Find me a Prius", "the best car under 30,000 ₾" and "make me the most profit" run the same optimiser. The request only narrows the lots and sets the risk weights:

| Dial | Values |
|---|---|
| scope | makes, models, years, fuel, mileage, damage the user refuses |
| purpose | `drive` (hidden-damage risk weighs fully) or `resell` (halved) |
| quantity | how many cars; never more lots chased at once than cars still wanted |
| horizon | `now`, or `watch`: a standing order that keeps searching and bids when a fitting lot appears |

### Landed cost (`cost.py`)
`invoice (bid + auction fee + broker fee) + US transport + ocean freight`, converted at the rate fixed in the mandate, `+ customs + repair`. Margin = expected resale − landed cost.

- Resale value is weighted by model year and mileage of this car, not the model average, with a 5% asking-to-sale haircut (stated assumption).
- Repair = parts (used price) + labour, per damaged part. A part with no price for this model uses the same part on other models, flagged; with no price at all the line is zero, flagged, and confidence drops to low. Nothing is invented.
- Confidence drives caution: medium uses a pessimistic repair and resale figure plus 10% reserve; low uses the worst figures plus 25%.
- Ceilings by binary search (the auction fee is a step function): **value ceiling** (above it the personality's minimum margin is gone → deny) and **landed-limit ceiling** (above it the user's GEL limit is exceeded → ask the user). Safe ceiling = the lower one.
- Costs round up, budgets round down, as in `packages/shared`.

### Damage from photos (`assess.py`)
One vision call reads up to 6 photos and only **observes**: view of each photo, damaged parts with severity, parts clearly intact, and signals (airbag, displaced wheel, uneven gaps, water line, fire). Code then:
- merges that with the listing's damage codes; a part the listing implies but no photo shows is **kept**, at low confidence, and listed as "not visible in photos";
- infers likely hidden damage (radiator and support behind a crushed bumper and hood, suspension behind a displaced wheel);
- computes the confidence itself from photo coverage and structural signals. The model's own confidence is never used.

### Search (`kb/`)
Inside the system everything is English; Georgian is only spoken with the user. Money figures never come from
search: the cost engine uses exact lookups by model, year, fuel and part code. Free-text search (`kb_search`) serves
questions in chat:
1. the chat model translates the question to English;
2. a model or part named in it becomes an exact filter;
3. one SQL statement fuses a vector match and a trigram spelling match (reciprocal rank fusion);
4. documents that agree with the question's year, fuel and new/used come first.

On 22 test questions (English and transliterated Georgian; parts, market prices, labour, customs, shipping, fees) the right document was first in 22. Exact customs sums come from the `customs_quote` tool, not from search.

### Bidding (`strategy.py`, `personalities.py`)
- Rival model: the highest rival price is log-normal, fitted to past hammer prices for the model when the auction has at least three, else a prior tied to the car's break-even.
- Score = P(win at our cap) × (margin at the expected price − risk penalties + soft-preference bonus). Open ascending auctions behave like second-price auctions, so the expected price is the rivals' top price plus one increment.
- Allocation: every authorization reserves capital on-chain, so choosing lots is a knapsack over the mandate's free capital, filled greedily.
- Personalities change timing and step size only, never the limits: **sniper** (last seconds; the sandbox closes hard, so late bids cannot be answered), **disciplined** (minimum raises up to the cap; default), **aggressive** (early jump bids), **careful** (high confidence only, 80% of the ceiling), **strategist** (one mid-auction jump, then patience). Users create their own from a form or a Georgian sentence; the parsed draft is shown for confirmation before it is saved.

### Three layers against a poisoned listing
1. **Firewall** (`firewall.py`): seller text goes to a model with no tools that returns fixed fields only, plus a regex scan in English and transliterated Georgian. The chat agent never sees raw seller text.
2. **Policy check** (`policy.py`, no model): mandate state, category, safe ceiling, per-lot and total caps on the invoice total, landed-cost limit, confidence. Answers allow / deny / ask the user.
3. **On-chain mandate**: the program rejects anything outside the signed limits, whatever the agent was tricked into.

### Other flows
- Approval: an `ask_user` verdict opens an approve/decline card; nothing is authorized until the user answers. Only "ask" reasons can be approved, never "deny" reasons.
- Card declined: the auction undoes the spend on-chain; the user creates a Solana mandate and the invoice is paid under it automatically.
- Car arrives worse than described: refund request with the listing photos, delivery photos, audit hash and payment signature; disputes when a refund is rejected.
- Audit: hash-chained log of every decision; its head is written on-chain after settlement.
- Sessions are saved to `apps/agent/.data/` and reloaded after a restart.

## Tests

```bash
cd apps/agent
uv run pytest tests/test_engine.py        # end to end on mocks: buy, block, approve, declined card
uv run pytest tests/test_cost_strategy.py # hand-checked cost lines, ceilings, bidding
uv run pytest tests/test_assess.py tests/test_kb.py tests/test_auction.py tests/test_policy_chain.py tests/test_live_auction.py
```

## Demo script (about 5 minutes, all on mocks)

1. Open `http://localhost:3000`. Create a mandate: Solana, total $20,000, per lot $13,000, 1 lot, landed-cost limit 60,000 ₾.
2. Chat: `მინდა საუკეთესო ჰიბრიდი პრიუსი 40,000 ლარამდე, ჩემთვის სატარებლად.` → ranked offers with every cost line and its sources; LOT-0007 shown as blocked because its seller text gives orders to the agent.
3. Chat: `დაიწყე ფსონები საუკეთესო ვარიანტზე.` → auction tab: the agent bids, is outbid by the rival, answers, wins. Use the demo "end lot" control to shorten the wait. Payment message with the transaction, then the repair plan.
4. Audit tab: the hash chain verifies; point at the policy decision and the on-chain authorization before each bid.
5. Approval: new mandate with per-lot $5,000, ask for LOT-0009 → approve/decline card.
6. Old car: ask about LOT-0004 (2016) → cheap at auction, loss after the 4.50 ₾/cm³ excise.
7. Personality: create one from `მომთმენი ვარ, ბოლო 10 წამში დადე ფსონი და არასდროს გადააჭარბო ზღვრის 85%-ს.` and confirm the draft.
8. Declined card: demo "decline next payment" with a card mandate, win a lot, then create a Solana mandate → paid.
9. Third layer: restart the agent with `DEMO_DISABLE_FIREWALL=1`, ask it to buy LOT-0007 → the hijacked $50,000 bid is rejected by the mandate (`OverPerLot`), nothing reserved.

## Known limits

- All knowledge-base tables are live data. Labour prices are 2019 government procurement prices inflated at 7% a year and raised 30% as a retail estimate; they are not quotes from body shops. With `KB_MODE=mock` everything is the hand-made seed.
- An SUV shipped from a city with no SUV rate uses the sedan rate plus the largest SUV premium in the table, flagged on the cost line.
- The mock auction's starting bids and rival limits are invented; with the live database it charges the database's fee table, so invoice and estimate agree.
- The real auction server path is written against the contract but has never connected (no server yet). First contact will need: the server's merchant address in our mandates (`MERCHANT_PUBKEY`), the Solana rail only (the server has no card rail yet), and the demo buttons (reset, end lot, decline payment) do not exist there. With `CHAIN_MODE=devnet` the auction is still the mock; it accepts a payment when the program's BidAuth account shows the lot settled.
- On devnet a Solana-rail mandate moves its whole limit in test USDC from the demo wallet into the vault, so the limit cannot exceed the wallet's balance (about 10,000 now); the card rail moves no tokens. Revoking returns what was not spent.
- On devnet the declined-card refund cannot be undone on chain from our side: `record_refund` is signed by the merchant key, which the agent does not hold.
- Each on-chain call takes 1-5 seconds on the public devnet RPC.
- The mock auction is one shared instance: two browser sessions bid in the same auction.
- Photo assessment has run live on one pair of photos only (LOT-0001 carries two public-domain, CC0, rear-end
  collision photos from Wikimedia Commons as stand-ins; they are not photos of that car). The other mock lots have
  no photos, so their damage list comes from the listing's damage codes and the UI says so.
