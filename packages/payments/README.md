# Card rail (`packages/payments`)

One interface for card payments (PROJECT_BRIEF §8.2), chosen by `TBC_MODE`. Sandbox and test data
only: no real cards or money.

```ts
import { createCardRail } from "@autobroker/payments";
const card = createCardRail();                     // TBC_MODE=mock (default)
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

**TbcMock** extras:
- `approve(payId)`: the user approved the hold. The auction's mock approval page
  (`/tbc-mock/approve/:payId`, apps/auction) calls this.
- `declineNext("hold" | "capture" | "any")`: one-shot decline, for demo flow D and
  `POST /api/admin/tbc/decline-next`.
- Options: `declineHolds`, `declineCaptures`, `autoApprove`, `approvalTimeoutSeconds`,
  `approvalBaseUrl`, `notify`.
- After every state change the mock POSTs `{"PaymentId": payId}` to `callbackUrl`. Receivers must
  re-fetch the status rather than trust the body.

**TbcSandbox is not built.** TBC's sandbox keys have not arrived, and the brief's cut list keeps
the mock in that case; `TBC_MODE=sandbox` throws `UNAVAILABLE`. Before building it, check every
path and field at https://developers.tbcbank.ge.

```bash
pnpm --filter @autobroker/payments test
```
