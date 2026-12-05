# Shared contracts (`packages/shared`)

Types, money helpers, fixed vocabularies and on-chain hash rules that every service uses. One copy
for TypeScript (`src/`) and one for Python (`python/autobroker_shared/`) with the same JSON shapes.
Owned by all three; propose changes in the team chat first (brief §3).

| File (TS / Python) | What |
|---|---|
| `src/types.ts` / `types.py` | brief §6.5 types, every object of `apps/auction/API.md`, request bodies, error codes, webhook events |
| `src/money.ts` / `money.py` | integer money: cents, tetri, test-USDC base units, FX, parsing and formatting |
| `src/vocab.ts` / `vocab.py` | `PART_CODES`, `JOB_CODES`, `DAMAGE_CODES`, fuels, default parts and jobs per damage |
| `src/chain.ts` / `chain.py` | `lotIdHash`, `paymentRef` (sha256 rules from API.md), PDA seed names, USDC decimals |

## Units

| Name ends in | Unit | JSON |
|---|---|---|
| `Usd` | integer US cents | number |
| `Gel`, `Tetri` | integer tetri | number |
| `BaseUnits` | test-USDC base units (6 decimals) | decimal string (`bigint` in TS, `int` in Python) |

Never use floats for money. FX rates go through `fxRate("2.71")` / `fx_rate("2.71")`, which keep 4
decimals as an integer. Costs round up, budgets round down, unless you pass another rounding.

## TypeScript

```ts
import { formatGel, usdCentsToTetri, fxRate, lotIdHash, type Invoice } from "@autobroker/shared";
```

Add `"@autobroker/shared": "workspace:*"` to your package's dependencies. The package exports
TypeScript source, so run it with `tsx` (or let your bundler compile it).

## Python

```bash
pip install -e packages/shared/python          # from the repo root
```

```python
from autobroker_shared import PlaceBidRequest, parse_webhook, to_json, usd_cents_to_tetri, fx_rate

req = PlaceBidRequest(lot_id="LOT-0007", amount_usd=512300)   # snake_case in Python
body = to_json(req)                                         # {"lotId": ..., "amountUsd": ...}
event = parse_webhook(raw_body)                             # picks the model by event "type"
```

Models accept the camelCase JSON the auction sends; `to_json()` writes it back the same way.

## Keeping both sides the same

`scripts/gen-fixture.ts` runs the TS code and writes `fixtures/shared-check.json`: the vocab lists,
results of every money and hash function on fixed inputs, and one sample of every object. The
Python tests compare against it. After any change:

```bash
pnpm --filter @autobroker/shared gen:fixture      # regenerate from TS
pnpm --filter @autobroker/shared test             # TS tests; fails if the fixture is stale
cd packages/shared/python && pytest               # Python must give the same answers
```

Check types with `pnpm --filter @autobroker/shared typecheck`.
