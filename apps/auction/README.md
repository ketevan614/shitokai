# Sandbox auction (`apps/auction`)

The "shop" the agent buys from: car lots on timers, rival bidder bots, signed REST and MCP calls,
on-chain checks against the Mandate Vault program, and the card rail (TBC Checkout's API, against a
local TBC Checkout emulator). Contract: [`API.md`](API.md). Devnet, test tokens and the TBC emulator
only.

## Run

```bash
pnpm install
pnpm --filter @autobroker/auction start          # REST :4000/api, MCP :4001/mcp, devnet
AUCTION_CHAIN_MODE=mock pnpm --filter @autobroker/auction start   # no devnet needed
pnpm --filter @autobroker/auction test           # service rules + signed HTTP calls
```

- **Devnet mode** reads mandates and BidAuths from the program and signs `release_bid` with
  `keys/merchant-keypair.json` (`EmyDoj…SR1Cw`). Agents' mandates must name that merchant.
- **Mock mode** takes mandates from `fixtures/chain.json`, which names your `AGENT_KEYPAIR_PATH`
  key. A BidAuth exists for every lot up to the mandate's `maxPerLot`, and `pay_order` accepts any
  `txSig` starting with `mock_`.
- **Card rail** (`TBC_MODE=emulator`, the default): the auction speaks TBC Checkout's API to the
  TBC Checkout emulator from `packages/payments`, which it starts on `127.0.0.1:4010`. TBC has no
  public Checkout sandbox; the emulator stands in for it (no real cards or money). Registering a
  card-rail mandate opens a TBC pre-authorization (the hold); the user approves it on the
  emulator's payment page at `hold.approvalUrl`, or set `TBC_AUTO_APPROVE=1`. `TBC_MODE=mock`
  keeps the in-process mock. Mock mode's fixture has a card-rail mandate, `2FzVfS…17xB`.
- Set `AUCTION_ADMIN_TOKEN` to use `/api/admin/*`: `reset`, `lots/:lotId/end-in`, `events`,
  `webhooks`, `tbc/decline-next`, delivery (`orders/:orderId/advance`, `orders/:orderId/damage`)
  refunds (`refunds`, `refunds/:refundId/approve`, `/reject`) and disputes (`disputes`,
  `disputes/:disputeId/resolve`) (API.md §9).
- Set `AUCTION_WEBHOOK_SECRET` to send webhooks (signed, retried up to 6 times; API.md §6).

## Try it

```bash
pnpm --filter auction signed-call GET "/api/lots?make=Toyota"          # signs with the agent key
AUCTION_ADMIN_TOKEN=<same as the server> pnpm --filter auction smoke:devnet
AUCTION_ADMIN_TOKEN=<same as the server> pnpm --filter auction smoke:devnet:card
AUCTION_ADMIN_TOKEN=<same as the server> pnpm --filter auction smoke:devnet:refund
```

`smoke:devnet` runs the whole Solana-rail flow on devnet. The user creates a mandate. The agent
registers it and bids, first without a BidAuth (`BID_AUTH_MISSING`) and then with one. The agent
wins, gets `PAYMENT_REQUIRED` with the invoice, then pays with its own `settle_lot`, which the
auction verifies. Finally the user revokes the mandate and withdraws the rest.

`smoke:devnet:card` runs the card rail on devnet: a card-rail mandate, a hold approved on the
emulator's payment page, a win captured from the hold, and a new hold. Then demo flow D: the next capture is declined,
the auction undoes `spent` with `record_refund`, and the agent pays the same order from a new
Solana-rail mandate.

`smoke:devnet:refund` runs delivery and refunds on devnet: on the Solana rail the car "arrives
worse", the refund is approved at once and the test USDC goes back to the vault; on the card rail
a partial refund waits for the admin, then the TBC capture is refunded and `spent` goes down.

## How it works

| File | What |
|---|---|
| `src/service.ts` | lots, timers, rival bots, bids, the close, orders, invoices, overdue relisting, card holds and captures, delivery |
| `src/http/auth.ts` | the signing checks of API.md §2, in order |
| `src/http/app.ts` | REST routes, admin endpoints, the TBC callback, and the approval page for `TBC_MODE=mock` |
| `src/mcp.ts` | MCP tools: the same service functions, signed the same way |
| `src/webhooks.ts` | signed webhook delivery with retries |
| `src/chain/devnet.ts` | Mandate/BidAuth reads, merchant `release_bid` and `record_refund`, `LotSettled` check for `pay_order` |
| `src/chain/mock.ts` | chain mock mode and the tests' chain |
| `src/fees.ts` | fee bands: the knowledge base's `auction_fee_rule` seed (mock values), + broker fee |
| `src/seed-lots.json` | the 12 lots, the same as the agent's mock auction (LOT-0007 is the poisoned one) |

- **Rivals** open at 20% of a lot's time, answer an agent's bid after the lot's reaction time
  (4–8 s), and stop at a hidden ceiling. A bid in the last seconds can't be answered (sniping).
- **The close** reads the leading bid's mandate and BidAuth again. If either is no longer active,
  that bid is rejected and the next bid down wins (a rival bid always stands). Losers' BidAuths are
  released by the merchant.
- **Unpaid invoices** are cancelled at `dueAt`. The BidAuth is released and the lot is relisted
  under a new id.
- **Card rail.** A hold for the buying power on register; after a verified `settle_lot`, the
  invoice is captured from it (`202`, then `payment.succeeded`). One hold covers one capture, so a
  new hold follows. A declined capture is undone on chain with `record_refund` (`payment.failed`,
  `CARD_DECLINED`), and the order stays payable from another mandate. Holds are released when the
  mandate expires or is revoked.

MCP and webhooks were checked with Luka's real Python client (`McpAuction`, mcp 2.3.0).

- **Delivery** is moved by the admin: `advance` goes through `at_yard`, `shipped`, `in_poti`,
  `delivered`; `damage` marks the car as arrived worse than described (a `conditionReport`, which
  starts the refund flow). Each step sends `delivery.updated`.
- **Refunds.** `WORSE_THAN_DESCRIBED` with a condition report is approved at once; anything else
  waits for the admin. Approved: the TBC capture is refunded (card rail), then the merchant's
  `record_refund` lowers `spent` (Solana rail: test USDC back to the vault), then
  `refund.completed`. A failed step leaves it `approved`; approving again retries.
- **Disputes** are files for a person: the agent's reason, evidence and note, listed for the
  admin, who marks them resolved. No money moves.

Not built yet: the site UI. `TBC_MODE=sandbox` is built but unused: TBC publishes no Checkout
test host, and its keys need a registered merchant company.
