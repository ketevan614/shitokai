// Refunds (API.md §4 POST /orders/:orderId/refund, §7 G, §9 admin): the sandbox approval rule, admin
// decisions, partial refunds, the money going back (record_refund on chain; the TBC capture on
// the card rail), and retrying after a failure.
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
const EVIDENCE = [
  { kind: "photo_url", value: "https://example.test/delivery/side.jpg" },
  { kind: "listing_photo_url", value: "https://example.test/listing/side.jpg" },
  { kind: "note", value: "Left side damage that is not in the listing." },
];

/** A paid order for LOT-0011 (invoice total $1,693.75 here) on the given rail. */
async function setup(rail: "solana" | "tbc" = "solana") {
  let now = START;
  const clock = () => now;
  const chain = new MockChain("Merchant1", "MerchantAta1", "Mint1");
  const card = new TbcMock({ clock, notify: () => {} });
  const service = new AuctionService({
    chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", cardRail: card, publicUrl: "http://auction.test",
    clock, log: () => {},
  });
  const m: MandateInfo = {
    address: "MandateA", user: "User1", agent: "Agent1", merchant: "Merchant1", mint: "Mint1", rail,
    totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
    expiresAt: START / 1000 + 86_400, revoked: false,
  };
  chain.mandates.set(m.address, m);
  const { registration } = await service.registerMandate(m, { mandate: m.address, webhookUrl: WEBHOOK });
  if (rail === "tbc") {
    await card.approve(registration.hold!.tbcPayId);
    await service.syncCard(registration.hold!.tbcPayId);
  }
  const at = async (seconds: number) => {
    now = START + seconds * 1000;
    service.advance();
    await service.idle();
  };
  await at(118);
  const { bid } = await service.placeBid(m, { lotId: "LOT-0011", amountUsd: 125_000 });
  await at(150);
  const orderId = service.getBid(m, bid.bidId).orderId!;
  await service.payOrder(m, orderId, { txSig: "mock_settle_1" });
  await service.idle();
  assert.equal(service.getOrder(m, orderId).status, "paid");
  const total = service.getOrder(m, orderId).invoice.totalUsd;
  const completed = () => service.events.map((r) => r.event)
    .filter((e): e is Extract<WebhookEvent, { type: "refund.completed" }> => e.type === "refund.completed");
  return { chain, card, service, m, orderId, total, completed, holdId: registration.hold?.tbcPayId };
}

function throwsCode(fn: () => unknown, code: string, fields?: string[]) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof AuctionError, `expected AuctionError ${code}, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (fields) assert.deepEqual(e.details?.fields, fields);
    return true;
  });
}

test("refund: arrived worse than described -> approved at once -> paid back on chain -> refund.completed", async () => {
  const { chain, service, m, orderId, total, completed } = await setup();
  service.reportDamage(orderId, { newDamage: ["side_left"] });
  const refund = service.requestRefund(m, orderId, { reason: "WORSE_THAN_DESCRIBED", evidence: EVIDENCE });
  assert.deepEqual([refund.status, refund.amountUsd, refund.reason], ["approved", total, "WORSE_THAN_DESCRIBED"]);
  await service.idle();

  const order = service.getOrder(m, orderId);
  assert.equal(order.status, "refunded");
  const done = order.refunds[0];
  assert.equal(done.status, "completed");
  assert.match(done.txSig!, /^mock_refund_/);
  assert.ok(done.completedAt);
  assert.deepEqual(chain.refunds.map((r) => [r.mandate, r.amount, r.sig]), [["MandateA", BigInt(total) * 10_000n, done.txSig]]);
  assert.deepEqual(completed().map((e) => e.data), [{ orderId, refundId: refund.refundId, amountUsd: total, txSig: done.txSig }]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: [] }), "ORDER_NOT_PAID");
});

test("refund: validation, paid orders only, one open refund at a time, at most what is left", async () => {
  const { service, m, orderId, total } = await setup();
  throwsCode(() => service.requestRefund(m, orderId, { evidence: [] }), "VALIDATION_FAILED", ["reason"]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER" }), "VALIDATION_FAILED", ["evidence"]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: Array(21).fill(EVIDENCE[0]) }),
    "VALIDATION_FAILED", ["evidence"]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: [{ kind: "note", value: "x".repeat(501) }] }),
    "VALIDATION_FAILED", ["evidence"]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: [{ kind: "video", value: "x" }] }),
    "VALIDATION_FAILED", ["evidence"]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: [], amountUsd: 0, note: 5 }),
    "VALIDATION_FAILED", ["amountUsd", "note"]);
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: [], amountUsd: total + 1 }),
    "VALIDATION_FAILED", ["amountUsd"]);
  throwsCode(() => service.requestRefund(m, "ORD-nope", { reason: "OTHER", evidence: [] }), "ORDER_NOT_FOUND");
  throwsCode(() => service.requestRefund({ ...m, user: "User9" }, orderId, { reason: "OTHER", evidence: [] }), "NOT_YOUR_RESOURCE");

  // A condition report is needed for the automatic approval, and only for WORSE_THAN_DESCRIBED.
  const first = service.requestRefund(m, orderId, { reason: "WORSE_THAN_DESCRIBED", evidence: EVIDENCE, note: "see photos" });
  assert.equal(first.status, "under_review");
  throwsCode(() => service.requestRefund(m, orderId, { reason: "OTHER", evidence: [] }), "REFUND_ALREADY_OPEN");
});

test("refund: under review until the admin decides; partial refunds add up; rejected ones count for nothing", async () => {
  const { chain, service, m, orderId, total, completed } = await setup();
  service.reportDamage(orderId, { newDamage: ["flood"] });
  const notDelivered = service.requestRefund(m, orderId, { reason: "NOT_DELIVERED", evidence: [], amountUsd: 50_000 });
  assert.equal(notDelivered.status, "under_review"); // only WORSE_THAN_DESCRIBED is approved at once
  assert.equal(service.approveRefund(notDelivered.refundId).status, "approved");
  await service.idle();
  assert.equal(service.getOrder(m, orderId).status, "partially_refunded");
  assert.equal(service.approveRefund(notDelivered.refundId).status, "completed"); // again: nothing new
  throwsCode(() => service.rejectRefund(notDelivered.refundId), "VALIDATION_FAILED");

  const other = service.requestRefund(m, orderId, { reason: "OTHER", evidence: [] });
  assert.equal(other.amountUsd, total - 50_000);
  assert.equal(service.rejectRefund(other.refundId).status, "rejected");
  throwsCode(() => service.approveRefund(other.refundId), "VALIDATION_FAILED");
  throwsCode(() => service.approveRefund("RFD-nope"), "VALIDATION_FAILED", ["refundId"]);

  const rest = service.requestRefund(m, orderId, { reason: "OTHER", evidence: [] });
  assert.equal(rest.amountUsd, total - 50_000);
  service.approveRefund(rest.refundId);
  await service.idle();
  const order = service.getOrder(m, orderId);
  assert.equal(order.status, "refunded");
  assert.deepEqual(order.refunds.map((r) => r.status), ["completed", "rejected", "completed"]);
  assert.deepEqual(chain.refunds.map((r) => r.amount), [500_000_000n, BigInt(total - 50_000) * 10_000n]);
  assert.deepEqual(completed().map((e) => e.data.amountUsd), [50_000, total - 50_000]);
  assert.deepEqual(service.listRefunds().map((r) => [r.refund.refundId, r.refund.status]),
    [[rest.refundId, "completed"], [other.refundId, "rejected"], [notDelivered.refundId, "completed"]]);
});

test("refund on the card rail: the TBC capture is refunded too; the last refund takes what is left", async () => {
  const { chain, card, service, m, orderId, total, completed, holdId } = await setup("tbc");
  const captured = (await card.getPayment(holdId!)).capturedTetri;
  assert.equal(captured, Math.ceil((total * 270) / 100));

  const part = service.requestRefund(m, orderId, { reason: "OTHER", evidence: [], amountUsd: 33_333 });
  service.approveRefund(part.refundId);
  await service.idle();
  let payment = await card.getPayment(holdId!);
  assert.deepEqual([payment.status, payment.refundedTetri], ["succeeded", Math.floor((33_333 * 270) / 100)]);

  const rest = service.requestRefund(m, orderId, { reason: "OTHER", evidence: [] });
  service.approveRefund(rest.refundId);
  await service.idle();
  payment = await card.getPayment(holdId!);
  assert.deepEqual([payment.status, payment.refundedTetri], ["returned", captured]);
  assert.deepEqual(chain.refunds.map((r) => r.amount), [333_330_000n, BigInt(total - 33_333) * 10_000n]);
  assert.deepEqual(completed().map((e) => [e.data.amountUsd, e.data.tbcPayId]), [[33_333, holdId], [total - 33_333, holdId]]);
  assert.equal(service.getOrder(m, orderId).status, "refunded");
});

test("refund: a failed step leaves it approved; approving again retries without refunding the card twice", async () => {
  const { chain, card, service, m, orderId, completed, holdId } = await setup("tbc");
  const recordRefund = chain.recordRefund.bind(chain);
  let fail = true;
  chain.recordRefund = async (...args) => {
    if (fail) throw new Error("devnet RPC failed");
    return recordRefund(...args);
  };
  const refund = service.requestRefund(m, orderId, { reason: "OTHER", evidence: [], amountUsd: 10_000 });
  service.approveRefund(refund.refundId);
  await service.idle();
  const stuck = service.getOrder(m, orderId).refunds[0];
  assert.deepEqual([stuck.status, stuck.tbcPayId, stuck.txSig], ["approved", holdId, undefined]);
  assert.equal(completed().length, 0);
  const refunded = (await card.getPayment(holdId!)).refundedTetri;

  fail = false;
  service.approveRefund(refund.refundId);
  await service.idle();
  assert.equal(service.getOrder(m, orderId).refunds[0].status, "completed");
  assert.equal((await card.getPayment(holdId!)).refundedTetri, refunded, "the card was refunded once");
  assert.equal(completed().length, 1);
});

test("refund admin over HTTP: list with evidence, approve, reject", async () => {
  const { service, m, orderId } = await setup();
  const server = createApp({ service, adminToken: "admin-secret", log: () => {} }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
  const call = (method: string, path: string) => fetch(base + path, { method, headers: { "X-Admin-Token": "admin-secret" } });
  try {
    const refund = service.requestRefund(m, orderId, { reason: "OTHER", evidence: EVIDENCE, amountUsd: 1_000, note: "keys missing" });
    const list = (await (await call("GET", "/refunds")).json()) as any;
    assert.deepEqual(list.refunds[0], {
      orderId, mandate: "MandateA", rail: "solana", refund, evidence: EVIDENCE, note: "keys missing",
    });
    const rejected = await call("POST", `/refunds/${refund.refundId}/reject`);
    assert.deepEqual([rejected.status, ((await rejected.json()) as any).status], [200, "rejected"]);
    const second = service.requestRefund(m, orderId, { reason: "OTHER", evidence: [], amountUsd: 1_000 });
    const approved = await call("POST", `/refunds/${second.refundId}/approve`);
    assert.deepEqual([approved.status, ((await approved.json()) as any).status], [200, "approved"]);
    assert.equal((await call("POST", "/refunds/RFD-nope/approve")).status, 400);
    await service.idle();
  } finally {
    server.close();
  }
});
