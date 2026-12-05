// Disputes (API.md §4 POST /orders/:orderId/dispute, §7 H): a file for human review, no money moves.
// The admin lists them with the agent's evidence and marks them resolved.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { MockChain } from "../src/chain/mock.js";
import type { MandateInfo } from "../src/chain/types.js";
import { AuctionError } from "../src/errors.js";
import { createApp } from "../src/http/app.js";
import { AuctionService } from "../src/service.js";

const START = Date.parse("2026-12-05T12:00:00.000Z");
const EVIDENCE = [{ kind: "audit_hash", value: "9f2c1e" }, { kind: "note", value: "The refund was rejected without a reason." }];

/** A paid order for LOT-0011 whose refund was rejected (flow H). */
async function setup() {
  let now = START;
  const chain = new MockChain("Merchant1", "MerchantAta1", "Mint1");
  const service = new AuctionService({
    chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", clock: () => now, log: () => {},
  });
  const m: MandateInfo = {
    address: "MandateA", user: "User1", agent: "Agent1", merchant: "Merchant1", mint: "Mint1", rail: "solana",
    totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
    expiresAt: START / 1000 + 86_400, revoked: false,
  };
  chain.mandates.set(m.address, m);
  await service.registerMandate(m, { mandate: m.address, webhookUrl: "http://localhost:4100/webhooks/auction" });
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
  const refund = service.requestRefund(m, orderId, { reason: "NOT_DELIVERED", evidence: [] });
  service.rejectRefund(refund.refundId);
  return { chain, service, m, orderId };
}

function throwsCode(fn: () => unknown, code: string, fields?: string[]) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof AuctionError, `expected AuctionError ${code}, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (fields) assert.deepEqual(e.details?.fields, fields);
    return true;
  });
}

test("dispute: opened on the user's order with evidence; shows in get_order; no money moves; resolved by the admin", async () => {
  const { chain, service, m, orderId } = await setup();
  throwsCode(() => service.openDispute(m, orderId, { reason: "MAYBE", evidence: EVIDENCE }), "VALIDATION_FAILED", ["reason"]);
  throwsCode(() => service.openDispute(m, orderId, { reason: "OTHER", evidence: "none" }), "VALIDATION_FAILED", ["evidence"]);
  throwsCode(() => service.openDispute(m, orderId, { reason: "OTHER", evidence: [], note: "x".repeat(501) }), "VALIDATION_FAILED", ["note"]);
  throwsCode(() => service.openDispute({ ...m, agent: "Agent9" }, orderId, { reason: "OTHER", evidence: [] }), "NOT_YOUR_RESOURCE");
  throwsCode(() => service.openDispute(m, "ORD-nope", { reason: "OTHER", evidence: [] }), "ORDER_NOT_FOUND");

  const eventsBefore = service.events.length;
  const dispute = service.openDispute(m, orderId, { reason: "NOT_DELIVERED", evidence: EVIDENCE, note: "please review" });
  assert.match(dispute.disputeId, /^DSP-/);
  assert.deepEqual([dispute.reason, dispute.status], ["NOT_DELIVERED", "open"]);
  const second = service.openDispute(m, orderId, { reason: "OTHER", evidence: [] }); // several may be open
  const order = service.getOrder(m, orderId);
  assert.deepEqual(order.disputes, [dispute, second]);
  assert.equal(order.status, "paid");
  assert.equal(chain.refunds.length, 0);
  assert.equal(service.events.length, eventsBefore, "no webhook for a dispute");

  assert.deepEqual(service.listDisputes(), [
    { orderId, mandate: "MandateA", dispute: second, evidence: [] },
    { orderId, mandate: "MandateA", dispute, evidence: EVIDENCE, note: "please review" },
  ]);
  assert.equal(service.resolveDispute(dispute.disputeId).status, "resolved");
  assert.equal(service.resolveDispute(dispute.disputeId).status, "resolved"); // again: nothing new
  assert.deepEqual(service.getOrder(m, orderId).disputes.map((d) => d.status), ["resolved", "open"]);
  throwsCode(() => service.resolveDispute("DSP-nope"), "VALIDATION_FAILED", ["disputeId"]);

  service.reset(); // clears disputes with the orders

  assert.equal(service.listDisputes().length, 0);
});

test("dispute admin over HTTP: list and resolve", async () => {
  const { service, m, orderId } = await setup();
  const server = createApp({ service, adminToken: "admin-secret", log: () => {} }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
  const call = (method: string, path: string) => fetch(base + path, { method, headers: { "X-Admin-Token": "admin-secret" } });
  try {
    const dispute = service.openDispute(m, orderId, { reason: "OTHER", evidence: EVIDENCE });
    const list = (await (await call("GET", "/disputes")).json()) as any;
    assert.deepEqual(list.disputes, [{ orderId, mandate: "MandateA", dispute, evidence: EVIDENCE }]);
    const resolved = await call("POST", `/disputes/${dispute.disputeId}/resolve`);
    assert.deepEqual([resolved.status, ((await resolved.json()) as any).status], [200, "resolved"]);
    assert.equal((await call("POST", "/disputes/DSP-nope/resolve")).status, 400);
  } finally {
    server.close();
  }
});
