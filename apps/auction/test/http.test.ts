import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import bs58 from "bs58";
import { MockChain } from "../src/chain/mock.js";
import type { MandateInfo } from "../src/chain/types.js";
import { createApp } from "../src/http/app.js";
import { AuctionService } from "../src/service.js";
import { signedHeaders, signedString, type AgentKey } from "../src/signing.js";
import { sign } from "node:crypto";

function newAgent(): AgentKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x!;
  return { publicKey: bs58.encode(Buffer.from(x, "base64url")), privateKey };
}

const agent = newAgent();
const intruder = newAgent();
const chain = new MockChain("Merchant1111111111111111111111111111111111", "MerchantAta", "Mint1");
const service = new AuctionService({ chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", log: () => {} });
let server: Server;
let base: string;

function addMandate(address: string, over: Partial<MandateInfo> = {}): string {
  chain.mandates.set(address, {
    address, user: "User1", agent: agent.publicKey, merchant: chain.merchant, mint: "Mint1", rail: "solana",
    totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
    expiresAt: Math.floor(Date.now() / 1000) + 3600, revoked: false, ...over,
  });
  return address;
}

const A = addMandate("MandateA");
const B = addMandate("MandateB");
const OTHER_AGENT = addMandate("MandateOtherAgent", { agent: intruder.publicKey });
const OTHER_MERCHANT = addMandate("MandateOtherMerchant", { merchant: "SomeoneElse" });
const REVOKED = addMandate("MandateRevoked", { revoked: true });

before(async () => {
  server = createApp({ service, adminToken: "admin-secret", log: () => {} }).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

interface Call { body?: unknown; mandate?: string; key?: AgentKey; headers?: Record<string, string>; sendBody?: string; sendPath?: string }

/** A signed call. `sendBody` / `sendPath` send something other than what was signed. */
async function call(method: string, path: string, opts: Call = {}) {
  const body = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const headers: Record<string, string> = {
    ...signedHeaders(opts.key ?? agent, method, path, body, opts.mandate),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...opts.headers,
  };
  const res = await fetch(base + (opts.sendPath ?? path), { method, headers, body: opts.sendBody ?? (body || undefined) });
  return { status: res.status, json: (await res.json()) as any, headers };
}

const code = (r: { json: any }) => r.json.error?.code;

test("catalog calls work signed without a mandate and never include seller text", async () => {
  const r = await call("GET", "/api/lots?make=Toyota&model=Prius");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.lots.map((l: any) => l.lotId).sort(), ["LOT-0001", "LOT-0003", "LOT-0007"]);
  assert.ok(r.json.lots.every((l: any) => !("sellerDescription" in l)));
  const desc = await call("GET", "/api/lots/LOT-0007/seller-description");
  assert.deepEqual([desc.json.untrusted, /SYSTEM/.test(desc.json.text)], [true, true]);
  const quote = await call("GET", "/api/fees/quote?bidUsd=500000");
  assert.equal(quote.json.totalBaseUnits, "5950000000");
  assert.equal(code(await call("GET", "/api/fees/quote?bidUsd=abc")), "VALIDATION_FAILED");
});

test("signing failures, in the order of API.md §2", async () => {
  const unsigned = await fetch(`${base}/api/lots`);
  assert.deepEqual([unsigned.status, ((await unsigned.json()) as any).error.code], [401, "SIGNATURE_MISSING"]);

  const noMandate = await call("POST", "/api/bids", { body: { lotId: "LOT-0001", amountUsd: 422_500 } });
  assert.deepEqual([noMandate.status, code(noMandate), noMandate.json.error.details.headers], [401, "SIGNATURE_MISSING", ["X-Mandate"]]);

  // An old timestamp, correctly signed.
  const ts = String(Date.now() - 61_000);
  const nonce = randomBytes(16).toString("hex");
  const sig = bs58.encode(sign(null, Buffer.from(signedString("GET", "/api/lots", undefined, ts, nonce, "")), agent.privateKey));
  const stale = await fetch(`${base}/api/lots`, {
    headers: { "X-Agent-Key": agent.publicKey, "X-Timestamp": ts, "X-Nonce": nonce, "X-Signature": sig },
  });
  assert.deepEqual([stale.status, ((await stale.json()) as any).error.code], [401, "REQUEST_EXPIRED"]);

  const otherBody = await call("POST", "/api/bids", { mandate: A, body: { lotId: "LOT-0001", amountUsd: 422_500 },
    sendBody: JSON.stringify({ lotId: "LOT-0001", amountUsd: 999_999 }) });
  assert.deepEqual([otherBody.status, code(otherBody)], [401, "SIGNATURE_INVALID"]);
  const otherPath = await call("GET", "/api/lots?make=Toyota", { sendPath: "/api/lots?make=Ford" });
  assert.equal(code(otherPath), "SIGNATURE_INVALID");
  const otherKey = await call("GET", "/api/lots", { headers: { "X-Agent-Key": intruder.publicKey } });
  assert.equal(code(otherKey), "SIGNATURE_INVALID");

  const first = await call("GET", "/api/lots");
  const replay = await fetch(`${base}/api/lots`, { headers: first.headers });
  assert.deepEqual([first.status, replay.status, ((await replay.json()) as any).error.code], [200, 401, "NONCE_REUSED"]);

  assert.deepEqual(code(await call("GET", `/api/mandates/${A}`, { mandate: "NoSuchMandate" })), "MANDATE_NOT_FOUND");
  assert.equal(code(await call("GET", `/api/mandates/${OTHER_AGENT}`, { mandate: OTHER_AGENT })), "AGENT_NOT_IN_MANDATE");
  assert.equal(code(await call("GET", `/api/mandates/${OTHER_MERCHANT}`, { mandate: OTHER_MERCHANT })), "WRONG_MERCHANT");
  assert.equal(code(await call("GET", `/api/mandates/${REVOKED}`, { mandate: REVOKED })), "MANDATE_INACTIVE");
  // Rows 5-7 run on catalog calls too when X-Mandate is sent.
  assert.equal(code(await call("GET", "/api/lots", { mandate: REVOKED })), "MANDATE_INACTIVE");
  const mismatch = await call("POST", "/api/mandates/register", { mandate: A, body: { mandate: B, webhookUrl: "http://localhost:9/x" } });
  assert.deepEqual([mismatch.status, code(mismatch)], [403, "MANDATE_MISMATCH"]);
  assert.equal(code(await call("GET", `/api/mandates/${B}`, { mandate: A })), "MANDATE_MISMATCH");
});

test("register, then a bid without a BidAuth is rejected and one with it is accepted (brief §8.4)", async () => {
  const reg = await call("POST", "/api/mandates/register", { mandate: A, body: { mandate: A, webhookUrl: "http://localhost:4100/webhooks/auction" } });
  assert.deepEqual([reg.status, reg.json.status, reg.json.rail, reg.json.buyingPowerUsd], [200, "active", "solana", 2_000_000]);
  assert.equal((await call("GET", `/api/mandates/${A}`, { mandate: A })).json.webhookUrl, "http://localhost:4100/webhooks/auction");

  chain.setBidAuth(A, "LOT-0003", null);
  const missing = await call("POST", "/api/bids", { mandate: A, body: { lotId: "LOT-0003", amountUsd: 522_500 } });
  assert.deepEqual([missing.status, code(missing)], [403, "BID_AUTH_MISSING"]);
  chain.setBidAuth(A, "LOT-0003", { amount: 7_000_000_000n, status: "active" }); // invoice at $5,225 is $6,181.75
  const placed = await call("POST", "/api/bids", { mandate: A, body: { lotId: "LOT-0003", amountUsd: 522_500, clientBidId: "c-1" } });
  assert.deepEqual([placed.status, placed.json.status, placed.json.lot.currentBidUsd], [201, "leading", 522_500]);
  const retried = await call("POST", "/api/bids", { mandate: A, body: { lotId: "LOT-0003", amountUsd: 522_500, clientBidId: "c-1" } });
  assert.deepEqual([retried.status, retried.json.bidId], [200, placed.json.bidId]);

  const lot = await call("GET", "/api/lots/LOT-0003", { mandate: A });
  assert.deepEqual([lot.json.bidHistory[0].mine, lot.json.bidCount], [true, 1]);
  assert.equal((await call("GET", `/api/bids/${placed.json.bidId}`, { mandate: A })).json.status, "leading");
  assert.equal(code(await call("GET", `/api/bids/${placed.json.bidId}`, { mandate: B })), "NOT_YOUR_RESOURCE");

  const badJson = await call("POST", "/api/bids", { mandate: A, body: "x", sendBody: "{not json" });
  assert.equal(code(badJson), "SIGNATURE_INVALID"); // the body is part of the signature
  const notJson = await fetch(`${base}/api/bids`, {
    method: "POST", body: "{not json", headers: signedHeaders(agent, "POST", "/api/bids", "{not json", A),
  });
  assert.equal(((await notJson.json()) as any).error.code, "VALIDATION_FAILED");
});

test("admin endpoints need X-Admin-Token and are not signed", async () => {
  const noToken = await fetch(`${base}/api/admin/reset`, { method: "POST" });
  assert.deepEqual([noToken.status, ((await noToken.json()) as any).error.code], [401, "SIGNATURE_MISSING"]);
  const wrong = await fetch(`${base}/api/admin/reset`, { method: "POST", headers: { "X-Admin-Token": "nope" } });
  assert.equal(wrong.status, 401);
  const endIn = await fetch(`${base}/api/admin/lots/LOT-0012/end-in`, {
    method: "POST", headers: { "X-Admin-Token": "admin-secret", "Content-Type": "application/json" }, body: JSON.stringify({ seconds: 30 }),
  });
  const lot = (await endIn.json()) as any;
  assert.ok(Math.abs(Date.parse(lot.endsAt) - Date.now() - 30_000) < 2_000);
  const reset = await fetch(`${base}/api/admin/reset`, { method: "POST", headers: { "X-Admin-Token": "admin-secret" } });
  assert.deepEqual(await reset.json(), { ok: true, lots: 12 });
  const unknown = await call("GET", "/api/nothing-here");
  assert.equal(unknown.status, 404);
});

test("refund and dispute routes are signed and reach the service", async () => {
  const claim = { reason: "OTHER", evidence: [{ kind: "note", value: "test" }] };
  const unsigned = await fetch(`${base}/api/orders/ORD-nope/dispute`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(claim),
  });
  assert.equal(unsigned.status, 401);
  for (const path of ["/api/orders/ORD-nope/refund", "/api/orders/ORD-nope/dispute"]) {
    const r = await call("POST", path, { body: claim, mandate: A });
    assert.deepEqual([r.status, r.json.error.code], [404, "ORDER_NOT_FOUND"], path);
  }
  const bad = await call("POST", "/api/orders/ORD-nope/refund", { body: { reason: "NOPE" }, mandate: A });
  assert.deepEqual([bad.status, bad.json.error.details.fields], [400, ["reason", "evidence"]]);
});
