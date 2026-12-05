// Delivery (API.md §9 admin endpoints, §6 delivery.updated): admin-driven stages after payment, and
// "arrived worse than described", which files a condition report and starts the refund flow (§7 G).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { WebhookEvent } from "@autobroker/shared";
import { MockChain } from "../src/chain/mock.js";
import type { MandateInfo } from "../src/chain/types.js";
import { AuctionError } from "../src/errors.js";
import { createApp } from "../src/http/app.js";
import { AuctionService } from "../src/service.js";

const START = Date.parse("2026-12-05T12:00:00.000Z");
const PHOTO = "https://example.test/delivery/front.jpg";

/** A paid order for LOT-0011 (listed damage: mechanical, minor_dents), as in service.test.ts. */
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
  const events = () => service.events.map((r) => r.event)
    .filter((e): e is Extract<WebhookEvent, { type: "delivery.updated" }> => e.type === "delivery.updated");
  return { service, m, orderId, at, events, pay: () => service.payOrder(m, orderId, { txSig: "mock_settle_1" }) };
}

function throwsCode(fn: () => unknown, code: string, message?: RegExp) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof AuctionError, `expected AuctionError ${code}, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (message) assert.match(e.message, message);
    return true;
  });
}

test("delivery: only paid orders move; four stages, each with delivery.updated; then it is done", async () => {
  const { service, m, orderId, at, events, pay } = await setup();
  throwsCode(() => service.advanceDelivery(orderId, {}), "ORDER_NOT_PAID");
  throwsCode(() => service.advanceDelivery("ORD-nope", {}), "ORDER_NOT_FOUND");
  await pay();
  assert.equal(service.getOrder(m, orderId).delivery.stage, "not_started");

  throwsCode(() => service.advanceDelivery(orderId, { photos: ["ftp://x"] }), "VALIDATION_FAILED");
  const first = service.advanceDelivery(orderId, { photos: [PHOTO] });
  assert.deepEqual(first.delivery.history, [{ stage: "at_yard", at: "2026-12-05T12:02:30.000Z", photos: [PHOTO] }]);
  for (const s of [160, 170, 180]) {
    await at(s);
    service.advanceDelivery(orderId, undefined);
  }
  const order = service.getOrder(m, orderId);
  assert.equal(order.delivery.stage, "delivered");
  assert.deepEqual(order.delivery.history.map((e) => e.stage), ["at_yard", "shipped", "in_poti", "delivered"]);
  assert.deepEqual(events().map((e) => [e.mandate, e.data.stage, e.data.photos.length]),
    [["MandateA", "at_yard", 1], ["MandateA", "shipped", 0], ["MandateA", "in_poti", 0], ["MandateA", "delivered", 0]]);
  assert.ok(events().every((e) => e.data.orderId === orderId && !("conditionReport" in e.data)));
  throwsCode(() => service.advanceDelivery(orderId, {}), "VALIDATION_FAILED", /already delivered/);
  // The unpaid-invoice timer does not touch a paid order.
  await at(400);
  assert.equal(service.getOrder(m, orderId).status, "paid");
});

test("delivery: arrived worse than described -> delivered with a condition report, once", async () => {
  const { service, m, orderId, events, pay } = await setup();
  throwsCode(() => service.reportDamage(orderId, { newDamage: ["side_left"] }), "ORDER_NOT_PAID");
  await pay();
  service.advanceDelivery(orderId, {}); // at_yard

  for (const bad of [undefined, [], ["no_such_code"], ["side_left", "side_left"], "side_left"]) {
    throwsCode(() => service.reportDamage(orderId, { newDamage: bad }), "VALIDATION_FAILED");
  }
  throwsCode(() => service.reportDamage(orderId, { newDamage: ["side_left", "minor_dents"] }), "VALIDATION_FAILED",
    /already in the listing: minor_dents/);

  const order = service.reportDamage(orderId, { newDamage: ["side_left", "flood"], photos: [PHOTO] });
  assert.equal(order.delivery.stage, "delivered");
  assert.deepEqual(order.delivery.history.at(-1), {
    stage: "delivered", at: order.delivery.history.at(-1)!.at, photos: [PHOTO], conditionReport: { newDamage: ["side_left", "flood"] },
  });
  assert.deepEqual(events().at(-1)!.data, {
    orderId, stage: "delivered", at: order.delivery.history.at(-1)!.at, photos: [PHOTO],
    conditionReport: { newDamage: ["side_left", "flood"] },
  });
  assert.deepEqual(service.getOrder(m, orderId).delivery, order.delivery);
  throwsCode(() => service.reportDamage(orderId, { newDamage: ["hail"] }), "VALIDATION_FAILED", /already has a condition report/);
});

test("delivery over HTTP: admin token required; advance and damage routes", async () => {
  const { service, orderId, pay } = await setup();
  await pay();
  const server = createApp({ service, adminToken: "admin-secret", log: () => {} }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, token: string | null = "admin-secret") => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "X-Admin-Token": token } : {}) },
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await post(`/api/admin/orders/${orderId}/advance`, {}, null)).status, 401);
    const advanced = await post(`/api/admin/orders/${orderId}/advance`, {});
    assert.equal(advanced.status, 200);
    assert.equal(((await advanced.json()) as any).delivery.stage, "at_yard");
    const notFound = await post("/api/admin/orders/ORD-nope/advance", {});
    assert.deepEqual([notFound.status, ((await notFound.json()) as any).error.code], [404, "ORDER_NOT_FOUND"]);
    const damaged = await post(`/api/admin/orders/${orderId}/damage`, { newDamage: ["flood"] });
    const body = (await damaged.json()) as any;
    assert.deepEqual([damaged.status, body.delivery.stage, body.delivery.history.at(-1).conditionReport],
      [200, "delivered", { newDamage: ["flood"] }]);
    assert.equal((await post(`/api/admin/orders/${orderId}/damage`, { newDamage: ["oops"] })).status, 400);
  } finally {
    server.close();
  }
});
