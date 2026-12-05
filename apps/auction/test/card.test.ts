// The card rail wired into the auction (brief §8.2, API.md §4 and §7 D): hold on register, capture
// after a verified settle, record_refund and payment.failed on a declined capture, a new hold after
// a capture, release at expiry. Uses the TBC mock from packages/payments.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { TbcMock } from "@autobroker/payments";
import type { WebhookEvent } from "@autobroker/shared";
import { MockChain } from "../src/chain/mock.js";
import type { MandateInfo } from "../src/chain/types.js";
import { AuctionError } from "../src/errors.js";
import { createApp } from "../src/http/app.js";
import { AuctionService } from "../src/service.js";

const START = Date.parse("2026-12-05T12:00:00.000Z");
const WEBHOOK = "http://localhost:4100/webhooks/auction";

/** The mock, with captures that can be held back to look at the "capturing" state. */
class GatedMock extends TbcMock {
  gate: Promise<void> | null = null;
  override async capture(payId: string, amountTetri: number) {
    if (this.gate) await this.gate;
    return super.capture(payId, amountTetri);
  }
}

function setup() {
  let now = START;
  const clock = () => now;
  const chain = new MockChain("Merchant1", "MerchantAta1", "Mint1");
  const callbacks: string[] = [];
  const rail = new GatedMock({
    clock, approvalBaseUrl: "http://auction.test/tbc-mock/approve", notify: (_url, payId) => void callbacks.push(payId),
  });
  const service = new AuctionService({
    chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", cardRail: rail,
    publicUrl: "http://auction.test", clock, log: () => {},
  });
  const mandate = (address: string, over: Partial<MandateInfo> = {}): MandateInfo => {
    const m: MandateInfo = {
      address, user: "User1", agent: "Agent1", merchant: "Merchant1", mint: "Mint1", rail: "tbc",
      totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
      expiresAt: START / 1000 + 86_400, revoked: false, ...over,
    };
    chain.mandates.set(address, m);
    return m;
  };
  const register = (m: MandateInfo) => service.registerMandate(m, { mandate: m.address, webhookUrl: WEBHOOK });
  /** The user approves the hold on the approval page. */
  const approve = async (payId: string) => {
    await rail.approve(payId);
    await service.syncCard(payId);
  };
  const at = async (seconds: number) => {
    now = START + seconds * 1000;
    service.advance();
    await service.idle();
  };
  /** A card mandate, registered and approved, that has won LOT-0011 (as in service.test.ts). */
  const wonOrder = async (m: MandateInfo) => {
    const { registration } = await register(m);
    await approve(registration.hold!.tbcPayId);
    await at(118);
    const { bid } = await service.placeBid(m, { lotId: "LOT-0011", amountUsd: 125_000 });
    await at(150);
    const orderId = service.getBid(m, bid.bidId).orderId!;
    return { holdId: registration.hold!.tbcPayId, orderId };
  };
  const events = <T extends WebhookEvent["type"]>(type: T) =>
    service.events.map((r) => r.event).filter((e): e is Extract<WebhookEvent, { type: T }> => e.type === type);
  return { chain, rail, service, callbacks, mandate, register, approve, at, wonOrder, events };
}

async function rejectsWith(fn: () => unknown, code: string) {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof AuctionError, `expected AuctionError ${code}, got ${e}`);
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test("card: hold for the buying power, ready after approval; captured after a verified settle; then a new hold", async () => {
  const { rail, service, callbacks, mandate, register, approve, at, events } = setup();
  const card = mandate("CardA");
  const { created, registration } = await register(card);
  const holdId = registration.hold!.tbcPayId;
  assert.equal(created, true);
  assert.equal(registration.status, "pending_hold");
  // $20,000.00 at 2.70 = 54,000.00 GEL
  assert.deepEqual(registration.hold, {
    tbcPayId: holdId, approvalUrl: `http://auction.test/tbc-mock/approve/${holdId}`, amountTetri: 5_400_000, fxUsdGel: 2.7,
  });
  const payment = await rail.getPayment(holdId);
  assert.deepEqual([payment.returnUrl, payment.callbackUrl], ["http://auction.test/tbc/return", "http://auction.test/api/tbc/callback"]);
  await rejectsWith(() => service.placeBid(card, { lotId: "LOT-0011", amountUsd: 125_000 }), "MANDATE_NOT_READY");

  await approve(holdId);
  assert.equal(service.getRegistration(card, "CardA").status, "active");
  assert.deepEqual(events("mandate.ready").map((e) => e.data), [{ mandate: "CardA", rail: "tbc", buyingPowerUsd: 2_000_000 }]);
  await service.cardCallback(holdId); // the bank's callback arriving too changes nothing
  assert.equal(events("mandate.ready").length, 1);
  assert.ok(callbacks.includes(holdId), "the mock called the callback URL");

  await at(118);
  const { bid } = await service.placeBid(card, { lotId: "LOT-0011", amountUsd: 125_000 });
  await at(150);
  const orderId = service.getBid(card, bid.bidId).orderId!;
  const { invoice } = service.getOrder(card, orderId);
  assert.equal(invoice.totalTetri, Math.ceil((invoice.totalUsd * 270) / 100));

  let open!: () => void;
  rail.gate = new Promise((r) => (open = r));
  let renewing!: () => void;
  const paying = await service.payOrder(card, orderId, { txSig: "mock_settle_card" });
  assert.deepEqual([paying.status, paying.payment.status, paying.payment.tbcPayId], ["awaiting_payment", "capturing", holdId]);
  const retry = await service.payOrder(card, orderId, { txSig: "mock_settle_card" });
  assert.equal(retry.payment.status, "capturing");
  await rejectsWith(() => service.payOrder(card, orderId, { txSig: "mock_other" }), "ORDER_NOT_PAYABLE");
  // Hold the new hold back too, to see the registration between the capture and the new hold.
  const createHold = rail.createHold.bind(rail);
  const renewal = new Promise<void>((r) => (renewing = r));
  rail.createHold = async (...args) => {
    await renewal;
    return createHold(...args);
  };
  open();
  await new Promise((r) => setImmediate(r));
  const between = service.getRegistration(card, "CardA");
  assert.deepEqual([between.status, between.hold], ["pending_hold", undefined], "the used hold is not offered again");
  await rejectsWith(() => service.placeBid(card, { lotId: "LOT-0004", amountUsd: 400_000 }), "MANDATE_NOT_READY");
  renewing();
  await service.idle();

  const paid = service.getOrder(card, orderId);
  assert.deepEqual([paid.status, paid.payment.status, paid.rail], ["paid", "succeeded", "tbc"]);
  assert.equal((await rail.getPayment(holdId)).capturedTetri, invoice.totalTetri);
  assert.deepEqual(events("payment.succeeded").map((e) => e.data),
    [{ orderId, rail: "tbc", settleTxSig: "mock_settle_card", tbcPayId: holdId }]);

  // One hold covers one capture: a new hold for what is left, waiting for approval again.
  const next = service.getRegistration(card, "CardA");
  assert.equal(next.status, "pending_hold");
  assert.notEqual(next.hold!.tbcPayId, holdId);
  await approve(next.hold!.tbcPayId);
  assert.equal(service.getRegistration(card, "CardA").status, "active");
  assert.equal(events("mandate.ready").length, 2);
});

test("card: a declined capture is undone on chain and the order stays payable on the Solana rail (flow D)", async () => {
  const { chain, rail, service, mandate, wonOrder, events } = setup();
  const card = mandate("CardA");
  const { holdId, orderId } = await wonOrder(card);
  const { invoice } = service.getOrder(card, orderId);

  // While record_refund is on its way, the order still shows "capturing"; the bank's callback
  // arriving then does not start a second reversal.
  let landed!: () => void;
  const onChain = new Promise<void>((r) => (landed = r));
  const recordRefund = chain.recordRefund.bind(chain);
  chain.recordRefund = async (...args) => {
    await onChain;
    return recordRefund(...args);
  };
  rail.declineNext("capture");
  const paying = await service.payOrder(card, orderId, { txSig: "mock_settle_card" });
  assert.equal(paying.payment.status, "capturing");
  await new Promise((r) => setImmediate(r));
  assert.equal(service.getOrder(card, orderId).payment.status, "capturing");
  await service.cardCallback(holdId);
  landed();
  await service.idle();

  const declined = service.getOrder(card, orderId);
  assert.deepEqual([declined.status, declined.payment.status, declined.payment.failureCode],
    ["awaiting_payment", "failed", "CARD_DECLINED"]);
  assert.deepEqual(chain.refunds.map((r) => [r.mandate, r.amount]), [["CardA", BigInt(invoice.totalBaseUnits)]]);
  const reversal = chain.refunds[0].sig;
  assert.equal(declined.payment.reversalTxSig, reversal);
  assert.deepEqual(events("payment.failed").map((e) => e.data), [{
    orderId, rail: "tbc", reason: "CARD_DECLINED", reversalTxSig: reversal, payableUntil: invoice.dueAt,
  }]);
  assert.equal((await rail.getPayment(holdId)).failureReason, "CAPTURE_DECLINED");
  assert.equal(service.getRegistration(card, "CardA").status, "hold_failed");
  await rejectsWith(() => service.payOrder(card, orderId, { txSig: "mock_settle_card" }), "MANDATE_NOT_READY");

  // The user makes a Solana-rail mandate (same user and agent); the agent settles and pays with it.
  const sol = mandate("SolanaB", { rail: "solana" });
  await service.registerMandate(sol, { mandate: "SolanaB", webhookUrl: WEBHOOK });
  const paid = await service.payOrder(sol, orderId, { txSig: "mock_settle_sol" });
  assert.deepEqual([paid.status, paid.rail, paid.mandate, paid.payment.status, paid.payment.reversalTxSig],
    ["paid", "solana", "SolanaB", "succeeded", reversal]);
  assert.deepEqual(events("payment.succeeded").map((e) => e.data), [{ orderId, rail: "solana", settleTxSig: "mock_settle_sol" }]);
});

test("card: a declined or unapproved hold fails the registration; registering again opens a new hold", async () => {
  const { rail, service, mandate, register, approve, at, events } = setup();
  const card = mandate("CardA");
  rail.declineNext("hold");
  const first = (await register(card)).registration.hold!.tbcPayId;
  await approve(first);
  assert.equal(service.getRegistration(card, "CardA").status, "hold_failed");
  assert.deepEqual(events("mandate.failed").map((e) => e.data), [{ mandate: "CardA", rail: "tbc", reason: "HOLD_DECLINED" }]);

  const again = await register(card);
  assert.equal(again.created, true);
  assert.equal(again.registration.status, "pending_hold");
  assert.notEqual(again.registration.hold!.tbcPayId, first);

  // Not approved within 15 minutes: the mock expires it, and the auction's poll notices.
  await at(901);
  assert.equal(service.getRegistration(card, "CardA").status, "hold_failed");
  assert.deepEqual(events("mandate.failed").map((e) => e.data.reason), ["HOLD_DECLINED", "HOLD_EXPIRED"]);
});

test("card: when the user revokes the mandate, the unused hold is released", async () => {
  const { chain, rail, service, mandate, register, approve, at } = setup();
  const card = mandate("CardA");
  const holdId = (await register(card)).registration.hold!.tbcPayId;
  await approve(holdId);
  await at(10);
  assert.equal(await rail.getStatus(holdId), "waiting_confirm");
  chain.mandates.get("CardA")!.revoked = true;
  await at(16); // the 5 s re-read from chain
  assert.equal(await rail.getStatus(holdId), "returned");
});

test("card: at the mandate's expiry the unused hold is released", async () => {
  const { rail, service, mandate, register, approve, at } = setup();
  const card = mandate("CardA", { expiresAt: START / 1000 + 60 });
  const holdId = (await register(card)).registration.hold!.tbcPayId;
  await approve(holdId);
  await at(59);
  assert.equal(await rail.getStatus(holdId), "waiting_confirm");
  await at(60);
  assert.equal(await rail.getStatus(holdId), "returned");
  assert.equal(service.getRegistration(card, "CardA").status, "inactive");
});

test("card over HTTP: the mock approval page, the bank callback and admin decline-next", async () => {
  const { service, mandate, register } = setup();
  const server = createApp({ service, adminToken: "admin-secret", log: () => {} }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const admin = (body: unknown) => fetch(`${base}/api/admin/tbc/decline-next`, {
    method: "POST", headers: { "X-Admin-Token": "admin-secret", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const form = (payId: string, action: string) => fetch(`${base}/tbc-mock/approve/${payId}`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `action=${action}`,
  });
  try {
    const card = mandate("CardA");
    const holdId = (await register(card)).registration.hold!.tbcPayId;
    const page = await fetch(`${base}/tbc-mock/approve/${holdId}`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /SANDBOX/);
    assert.match(html, /54000\.00 GEL/);
    assert.match(html, /mandate-CardA/);
    assert.equal((await fetch(`${base}/tbc-mock/approve/mock_tbc_unknown`)).status, 404);

    // The user presses "Decline": the hold fails and the agent hears about it.
    assert.match(await (await form(holdId, "decline")).text(), /Declined/);
    assert.equal(service.getRegistration(card, "CardA").status, "hold_failed");

    // Registered again; the admin sets a one-shot hold decline, then the next approval is declined.
    assert.equal((await admin({ kind: "bogus" })).status, 400);
    assert.deepEqual(await (await admin({ kind: "hold" })).json(), { ok: true, next: "hold" });
    const second = (await register(card)).registration.hold!.tbcPayId;
    assert.match(await (await form(second, "approve")).text(), /failed/);
    const third = (await register(card)).registration.hold!.tbcPayId;
    assert.match(await (await form(third, "approve")).text(), /Approved/);
    assert.equal(service.getRegistration(card, "CardA").status, "active");

    // The bank's callback: only the id is used, the status is fetched. Unknown ids are ignored.
    const callback = (body: unknown) => fetch(`${base}/api/tbc/callback`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.deepEqual(await (await callback({ PaymentId: third })).json(), { ok: true });
    assert.deepEqual(await (await callback({ PaymentId: "mock_tbc_unknown" })).json(), { ok: false });
    assert.equal((await callback({})).status, 400);
  } finally {
    server.close();
  }
});
