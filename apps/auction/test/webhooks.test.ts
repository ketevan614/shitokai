import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { WebhookEvent } from "@autobroker/shared";
import { MockChain } from "../src/chain/mock.js";
import { AuctionService } from "../src/service.js";
import { WebhookDispatcher } from "../src/webhooks.js";

const SECRET = "test-webhook-secret";
const FAST = [5, 5, 5, 5, 5]; // retry delays for tests

/** The receiver check from API.md §6, as the agent writes it. */
function verifyWebhook(rawBody: string, ts: string, sigHeader: string, secret: string) {
  if (Math.abs(Date.now() - Number(ts)) > 5 * 60_000) return false;
  const expected = Buffer.from("v1=" + createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex"));
  const got = Buffer.from(sigHeader);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

interface Received { id: string; valid: boolean; event: WebhookEvent }

/** A test receiver: answers each request with the next status in `statuses` (then 200). */
async function receiver(statuses: number[] = []): Promise<{ url: string; got: Received[]; server: Server }> {
  const got: Received[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const h = (n: string) => String(req.headers[n] ?? "");
      got.push({ id: h("x-auction-event-id"), valid: verifyWebhook(raw, h("x-auction-timestamp"), h("x-auction-signature"), SECRET), event: JSON.parse(raw) });
      res.writeHead(statuses.shift() ?? 200).end();
    });
  }).listen(0);
  await new Promise((r) => server.once("listening", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/auction`, got, server };
}

const sample = (url: string | null) => ({
  webhookUrl: url,
  event: { id: "evt_1", type: "mandate.ready", createdAt: new Date().toISOString(), mandate: "M", data: { mandate: "M", rail: "solana", buyingPowerUsd: 1 } } as WebhookEvent,
});

test("a webhook arrives signed; failed attempts are retried with the same event id", async () => {
  const r = await receiver([500, 503]);
  const hooks = new WebhookDispatcher({ secret: SECRET, retryDelaysMs: FAST, log: () => {} });
  hooks.send(sample(r.url));
  await hooks.idle();
  r.server.close();
  assert.deepEqual(r.got.map((g) => [g.id, g.valid]), [["evt_1", true], ["evt_1", true], ["evt_1", true]]);
  assert.deepEqual(r.got[0].event, r.got[2].event); // the same body on every attempt
  assert.deepEqual([hooks.deliveries[0].status, hooks.deliveries[0].attempts], ["delivered", 3]);
});

test("after 6 failed attempts a delivery is marked failed; no webhookUrl means nothing is sent", async () => {
  const r = await receiver(Array(10).fill(500));
  const hooks = new WebhookDispatcher({ secret: SECRET, retryDelaysMs: FAST, log: () => {} });
  hooks.send(sample(r.url));
  hooks.send(sample(null));
  await hooks.idle();
  r.server.close();
  assert.equal(r.got.length, 6);
  assert.equal(hooks.deliveries.length, 1);
  assert.deepEqual([hooks.deliveries[0].status, hooks.deliveries[0].lastError], ["failed", "HTTP 500"]);
});

test("auction events reach the mandate's webhookUrl with a valid signature", async () => {
  const r = await receiver();
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const chain = new MockChain("Merchant1", "MerchantAta1", "Mint1");
  const service = new AuctionService({ chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", clock: () => now, log: () => {} });
  const hooks = new WebhookDispatcher({ secret: SECRET, retryDelaysMs: FAST, log: () => {} });
  service.onEvent((rec) => hooks.send(rec));
  const m = {
    address: "MandateA", user: "U", agent: "A", merchant: "Merchant1", mint: "Mint1", rail: "solana" as const,
    totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
    expiresAt: now / 1000 + 86_400, revoked: false,
  };
  chain.mandates.set(m.address, m);
  service.registerMandate(m, { mandate: "MandateA", webhookUrl: r.url });
  const { bid } = await service.placeBid(m, { lotId: "LOT-0001", amountUsd: 422_500 });
  now += 5_000; // LOT-0001's rivals answer after 5 s
  service.advance();
  now += 150_000;
  service.advance();
  await service.idle();
  await hooks.idle();
  r.server.close();
  assert.deepEqual(r.got.map((g) => [g.event.type, g.valid]), [["bid.outbid", true], ["lot.lost", true]]);
  assert.equal((r.got[0].event.data as { bidId: string }).bidId, bid.bidId);
  assert.equal(r.got[1].event.mandate, "MandateA");
});
