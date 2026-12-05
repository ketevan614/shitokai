# Card rail (`packages/payments`)

One interface for card payments (PROJECT_BRIEF §8.2), chosen by `TBC_MODE`. Test funds only:
no real cards, no real money, no production keys.

TBC publishes no sandbox for Checkout (its card-payments API): the only documented host is
production, and its credentials need a registered merchant company. So this package ships a
**local emulator of TBC Checkout**. It answers TBC's documented API (developers.tbcbank.ge,
`/v1/tpay`) at the same paths, with the same fields and statuses, and the auction talks to it
through a real HTTP client. Pointing that client at a TBC test host later is a setting, not new code.

| `TBC_MODE` | What runs | Use |
|---|---|---|
| `emulator` (default) | `TbcCheckout`, the HTTP client, against `TbcEmulator` on `127.0.0.1:4010` | the auction, the demo |
| `sandbox` | `TbcCheckout` against `TBC_BASE_URL` with `TBC_API_KEY`, `TBC_CLIENT_ID`, `TBC_CLIENT_SECRET` | a TBC test host, if one is ever given |
| `mock` | `TbcMock`, in process, no HTTP | unit tests |

```ts
import { createCardRail } from "@autobroker/payments";
const card = createCardRail();                     // TBC_MODE=emulator (default)
const { payId, approvalUrl } = await card.createHold(540_000, "mandate-…", returnUrl, callbackUrl);
await card.getStatus(payId);                       // created -> waiting_confirm after approval
await card.capture(payId, 472_365);                // on a win: the invoice total in tetri
await card.cancel(payId);                          // on a loss: release; after a capture: refund
```

| Status | Meaning |
|---|---|
| `created` | hold requested, the user has not approved it |
| `waiting_confirm` | approved: the money is held, waiting for a capture |
| `succeeded` | captured (`refundedTetri` shows partial refunds) |
| `failed` | the bank declined the hold or the capture (`failureReason`) |
| `expired` | not approved in time (default 15 minutes) |
| `returned` | hold released, or the capture fully refunded |

## The TBC Checkout client (`TbcCheckout`, src/client.ts)

| Card rail | TBC Checkout call |
|---|---|
| (every call) | `POST /v1/tpay/access-token` (header `apikey`, form `client_id`, `client_secret`), then `apikey` + `Authorization: Bearer`. The token is cached and renewed once on a 401 |
| `createHold` | `POST /v1/tpay/payments` with `preAuth: true`, `amount: {currency: "GEL", total}` in decimal GEL, `returnurl`, `callbackUrl`, `merchantPaymentId`, `expirationMinutes`, `methods: [5]`. `approvalUrl` is the `approval_url` link |
| `getStatus`, `getPayment` | `GET /v1/tpay/payments/{payId}` |
| `capture` | `POST /v1/tpay/payments/{payId}/completion {amount}`. Less than the hold releases the rest |
| `cancel` | `POST /v1/tpay/payments/{payId}/cancel {amount}`: the whole hold before a capture, or a refund after it |

TBC's statuses map like this: `Created`, `Processing` → `created`; `WaitingConfirm`,
`PaymentCompletionProcessing` → `waiting_confirm`; `Succeeded`, `PartialReturned` → `succeeded`;
`Returned` → `returned`; `Failed` → `failed`; `Expired` → `expired`. `capture` and `cancel` wait
out the `*Processing` statuses (up to 15 s).

Safety:
- It refuses TBC's production hosts (`api.tbcbank.ge` and other `*.tbcbank.ge` hosts not named
  `test…`, and `*.tbcpayments.ge`).
- Emulator mode always uses the emulator's test credentials, so keys meant for TBC never reach it.
- A lost answer to `completion` or `cancel` is never simply sent again: the client re-reads the
  payment first, so nothing is captured or refunded twice. `createHold` is not retried.

## The emulator (`TbcEmulator`, src/emulator.ts)

The auction starts it in its own process (`TBC_MODE=emulator` without `TBC_BASE_URL`). To run it
alone, `pnpm --filter @autobroker/payments emulator`, then start the auction with
`TBC_BASE_URL=http://127.0.0.1:4010`.

- **TBC's API:** `POST /v1/tpay/access-token`, `POST /v1/tpay/payments`, `GET /v1/tpay/payments/{payId}`,
  `POST …/completion`, `POST …/cancel`. Errors are `application/problem+json`
  (`type, title, status, detail, systemCode`, and `resultCode` on a decline).
- **Test credentials:** `apikey: emulator-api-key`, `client_id: emulator-client-id`,
  `client_secret: emulator-client-secret` (`EMULATOR_CREDENTIALS`). They open nothing but the emulator.
- **Payment page** (`approval_url`): `GET /checkout/{payId}` shows the amount, marked "LOCAL
  EMULATOR · NOT TBC · NO REAL CARD OR MONEY", with no card fields and two test-card buttons. One
  approves (`WaitingConfirm` for a hold); the other is declined (`Failed`,
  `decline_not_sufficient_funds`). Both then send the user to `returnurl`. Scripts can `POST` the
  form field `action=approve` or `action=decline`.
- **Callbacks:** `POST {"PaymentId": payId}` to `callbackUrl` on `Succeeded`, `Failed`, `Expired`
  and `WaitingConfirm`, as TBC's FAQ lists them. A failed callback is retried after 1 s and 3 s.
  Receivers re-fetch the status rather than trust the body.
- **Controls (not TBC; header `apikey`):** `POST /emulator/decline-next {kind}` declines the next
  approval or completion (flow D; the auction's `POST /api/admin/tbc/decline-next` calls it), and
  `GET /emulator/payments` lists every payment with its history.
- Options: `autoApprove` (`TBC_AUTO_APPROVE=1`), `processingMs` (show `*Processing` first),
  `tokenSeconds`, `clock`, `notify`.

**Where the emulator picks a behaviour TBC's docs leave open, or differs from real TBC:**
- Only GEL and the card method (`5`) are enabled. There is no 100 GEL test limit; real TBC test
  mode has one, and our holds cover the whole buying power.
- Partial refunds may be made any number of times. Real TBC allows one partial cancel on the day
  of the payment; later ones go through the bank.
- A hold is released only whole (TBC: no partial cancel before completion). A declined completion
  answers 400 with `resultCode` and the payment becomes `Failed`.
- An unpaid payment expires after `expirationMinutes` (default 15). Holds do not expire; at TBC
  they last up to 30 days.
- No IP allowlist, and callbacks may go to `localhost`. Real TBC needs a public callback URL,
  registered in its merchant dashboard.

## The mock (`TbcMock`, src/mock.ts)

The card rail in process, with no HTTP and no TBC wire format, for unit tests (`TBC_MODE=mock`).
Extras: `approve(payId)` (the auction serves its approval page at `/tbc-mock/approve/:payId`),
`declineNext(kind)`, and the options `declineHolds`, `declineCaptures`, `autoApprove`,
`approvalTimeoutSeconds`, `approvalBaseUrl` and `notify`.

```bash
pnpm --filter @autobroker/payments test       # mock, emulator (wire level), client against the emulator
pnpm --filter @autobroker/payments emulator   # the emulator alone on :4010
```
