// The card rail as it runs by default (TBC_MODE=emulator): the auction's TBC Checkout client talks
// HTTP to the TBC emulator, and the emulator calls the auction's /api/tbc/callback over HTTP.
// Hold approval on the payment page, capture, a partial refund, and flow D's declined capture.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EMULATOR_CREDENTIALS, TbcCheckout, TbcEmulator } from "@autobroker/payments";
import type { WebhookEvent } from "@autobroker/shared";
import { MockChain } from "../src/chain/mock.js";
import type { MandateInfo } from "../src/chain/types.js";
import { createApp } from "../src/http/app.js";
import { AuctionService } from "../src/service.js";

const START = Date.parse("2026-12-05T12:00:00.000Z");
const WEBHOOK = "http://localhost:4100/webhooks/auction";
const closers: (() => Promise<void>)[] = [];
after(async () => {
  for (const close of closers) await close();
});

async function setup() {
  const emu = new TbcEmulator({ log: () => {} });
  const tbcUrl = await emu.listen(0);
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const auctionUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => emu.close(), () => new Promise((r) => server.close(() => r())));

  let now = START;
  const chain = new MockChain("Merchant1", "MerchantAta1", "Mint1");
  const rail = new TbcCheckout({ mode: "emulator", baseUrl: tbcUrl, ...EMULATOR_CREDENTIALS });
  const service = new AuctionService({
    chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", cardRail: rail, publicUrl: auctionUrl,
    clock: () => now, log: () => {},
  });
  server.on("request", createApp({ service, adminToken: "admin-secret", log: () => {} }));

  const card: MandateInfo = {
    address: "CardA", user: "User1", agent: "Agent1", merchant: "Merchant1", mint: "Mint1", rail: "tbc",
    totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
    expiresAt: START / 1000 + 86_400, revoked: false,
  };
  chain.mandates.set(card.address, card);
  const at = async (seconds: number) => {
    now = START + seconds * 1000;
    service.advance();
    await service.idle();
  };
  /** Polls until `check` holds: the emulator's callbacks arrive over HTTP. */
  const until = async (what: string, check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(check(), `timed out waiting for ${what}`);
  };
  const events = <T extends WebhookEvent["type"]>(type: T) =>
    service.events.map((r) => r.event).filter((e): e is Extract<WebhookEvent, { type: T }> => e.type === type);
  const payment = (payId: string) => emu.list().find((p) => p.payId === payId)!;

  /** Register, approve the hold on the emulator's payment page, win LOT-0011. */
  const wonOrder = async () => {
    const { registration } = await service.registerMandate(card, { mandate: card.address, webhookUrl: WEBHOOK });
    const { tbcPayId: holdId, approvalUrl } = registration.hold!;
    assert.equal(approvalUrl, `${tbcUrl}/checkout/${holdId}`);
    const page = await fetch(approvalUrl, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "action=approve", redirect: "manual",
    });
    assert.deepEqual([page.status, page.headers.get("location")], [303, `${auctionUrl}/tbc/return`]);
    await until("mandate.ready", () => service.getRegistration(card, card.address).status === "active");
    await at(118);
    const { bid } = await service.placeBid(card, { lotId: "LOT-0011", amountUsd: 125_000 });
    await at(150);
    return { holdId, orderId: service.getBid(card, bid.bidId).orderId! };
  };
  return { emu, tbcUrl, auctionUrl, chain, service, card, at, until, events, payment, wonOrder };
}

test("emulator: the hold is a TBC pre-authorization in GEL; capture by /completion; a refund by /cancel", async () => {
  const { service, card, until, events, payment, wonOrder } = await setup();
  const { holdId, orderId } = await wonOrder();
  // $20,000.00 of buying power at 2.70: a 54,000.00 GEL pre-authorization.
  let p = payment(holdId);
  assert.deepEqual([p.status, p.amount, p.preAuth, p.merchantPaymentId], ["WaitingConfirm", 54_000, true, "mandate-CardA"]);
  assert.deepEqual(events("mandate.ready").map((e) => e.data.mandate), ["CardA"]);

  const { invoice } = service.getOrder(card, orderId);
  const paying = await service.payOrder(card, orderId, { txSig: "mock_settle_card" });
  assert.equal(paying.payment.status, "capturing");
  await until("the capture", () => service.getOrder(card, orderId).status === "paid");
  p = payment(holdId);
  assert.deepEqual([p.status, p.confirmedAmount], ["Succeeded", invoice.totalTetri! / 100]);
  assert.deepEqual(events("payment.succeeded").map((e) => e.data.tbcPayId), [holdId]);
  await until("the new hold", () => !!service.getRegistration(card, card.address).hold);
  assert.notEqual(service.getRegistration(card, card.address).hold!.tbcPayId, holdId);

  const refund = service.requestRefund(card, orderId, { reason: "OTHER", evidence: [], amountUsd: 50_000 });
  service.approveRefund(refund.refundId);
  await until("the refund", () => service.getOrder(card, orderId).refunds[0].status === "completed");
  p = payment(holdId);
  assert.deepEqual([p.status, p.returnedAmount], ["PartialReturned", 1_350]); // $500.00 at 2.70
  assert.equal(service.getOrder(card, orderId).status, "partially_refunded");
});

test("emulator: admin decline-next reaches the emulator; the declined capture is undone on chain (flow D)", async () => {
  const { auctionUrl, chain, service, card, until, events, payment, wonOrder } = await setup();
  const { holdId, orderId } = await wonOrder();
  const declineNext = await fetch(`${auctionUrl}/api/admin/tbc/decline-next`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-secret" }, body: JSON.stringify({ kind: "capture" }),
  });
  assert.deepEqual(await declineNext.json(), { ok: true, next: "capture" });

  await service.payOrder(card, orderId, { txSig: "mock_settle_card" });
  await until("payment.failed", () => events("payment.failed").length === 1);
  const order = service.getOrder(card, orderId);
  assert.deepEqual([order.status, order.payment.status, order.payment.failureCode], ["awaiting_payment", "failed", "CARD_DECLINED"]);
  assert.equal(order.payment.reversalTxSig, chain.refunds[0].sig);
  const p = payment(holdId);
  assert.deepEqual([p.status, p.resultCode, p.confirmedAmount], ["Failed", "decline_general", 0]);
  assert.equal(service.getRegistration(card, card.address).status, "hold_failed");
});
