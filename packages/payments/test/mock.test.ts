import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CardRailError, createCardRail, TbcMock, type TbcMockOptions } from "../src/index.js";

const RETURN = "http://localhost:3000/after-card";
const CALLBACK = "http://localhost:4000/api/tbc/callback";

function setup(opts: TbcMockOptions = {}) {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const calls: string[] = [];
  const tbc = new TbcMock({ clock: () => now, notify: (_url, payId) => void calls.push(payId), ...opts });
  const flush = () => new Promise((r) => setImmediate(r)); // callbacks run after the state change
  return { tbc, calls, flush, later: (s: number) => (now += s * 1000) };
}

async function rejectsWith(fn: () => Promise<unknown>, code: string) {
  await assert.rejects(fn, (e: unknown) => e instanceof CardRailError && e.code === code);
}

test("hold -> approve -> capture the invoice total; the rest of the hold is released", async () => {
  const { tbc, calls, flush } = setup();
  const hold = await tbc.createHold(540_000, "mandate-1", RETURN, CALLBACK);
  assert.match(hold.payId, /^mock_tbc_[0-9a-f]{16}$/);
  assert.equal(hold.approvalUrl, `http://localhost:4000/tbc-mock/approve/${hold.payId}`);
  assert.equal(await tbc.getStatus(hold.payId), "created");
  await rejectsWith(() => tbc.capture(hold.payId, 1), "INVALID_STATE"); // not approved yet

  assert.equal(await tbc.approve(hold.payId), "waiting_confirm");
  await rejectsWith(() => tbc.capture(hold.payId, 540_001), "INVALID_REQUEST");
  assert.equal(await tbc.capture(hold.payId, 472_365), "succeeded");
  assert.equal(await tbc.capture(hold.payId, 472_365), "succeeded"); // a retry changes nothing
  await rejectsWith(() => tbc.capture(hold.payId, 1_000), "INVALID_STATE");
  const p = await tbc.getPayment(hold.payId);
  assert.deepEqual([p.amountTetri, p.capturedTetri, p.refundedTetri], [540_000, 472_365, 0]);
  assert.deepEqual(p.history.map((h) => h.status), ["created", "waiting_confirm", "succeeded"]);
  assert.match(p.history[2].note!, /released 67635/);
  await flush();
  assert.deepEqual(calls, [hold.payId, hold.payId]); // one callback per state change
});

test("declineNext() declines the next hold approval or capture, once", async () => {
  const { tbc } = setup();
  tbc.declineNext();
  const a = await tbc.createHold(100_000, "a", RETURN, CALLBACK);
  assert.equal(await tbc.approve(a.payId), "failed");
  assert.equal((await tbc.getPayment(a.payId)).failureReason, "HOLD_DECLINED");
  const b = await tbc.createHold(100_000, "b", RETURN, CALLBACK);
  assert.equal(await tbc.approve(b.payId), "waiting_confirm");

  // Flow D: the hold is fine, the capture is declined.
  tbc.declineNext("capture");
  const c = await tbc.createHold(100_000, "c", RETURN, CALLBACK);
  assert.equal(await tbc.approve(c.payId), "waiting_confirm");
  assert.equal(await tbc.capture(c.payId, 90_000), "failed");
  const failed = await tbc.getPayment(c.payId);
  assert.deepEqual([failed.failureReason, failed.capturedTetri], ["CAPTURE_DECLINED", 0]);
  await rejectsWith(() => tbc.cancel(c.payId), "INVALID_STATE");
  assert.equal(await tbc.capture(b.payId, 90_000), "succeeded"); // the decline was used up
});

test("declineHolds / declineCaptures decline every time", async () => {
  const holds = setup({ declineHolds: true }).tbc;
  for (const ref of ["x", "y"]) {
    const h = await holds.createHold(1_000, ref, RETURN, CALLBACK);
    assert.equal(await holds.approve(h.payId), "failed");
  }
  const captures = setup({ declineCaptures: true, autoApprove: true }).tbc;
  const h = await captures.createHold(1_000, "z", RETURN, CALLBACK);
  assert.equal(await captures.getStatus(h.payId), "waiting_confirm");
  assert.equal(await captures.capture(h.payId, 1_000), "failed");
});

test("cancel: releases a hold whole, refunds after a capture, and is safe to retry", async () => {
  const { tbc } = setup({ autoApprove: true });
  const hold = await tbc.createHold(50_000, "loss", RETURN, CALLBACK);
  await rejectsWith(() => tbc.cancel(hold.payId, 10_000), "INVALID_REQUEST");
  assert.equal(await tbc.cancel(hold.payId), "returned");
  assert.equal(await tbc.cancel(hold.payId), "returned");
  await rejectsWith(() => tbc.capture(hold.payId, 1), "INVALID_STATE");

  const won = await tbc.createHold(50_000, "won", RETURN, CALLBACK);
  await tbc.capture(won.payId, 40_000);
  assert.equal(await tbc.cancel(won.payId, 15_000), "succeeded"); // partial refund
  await rejectsWith(() => tbc.cancel(won.payId, 30_000), "INVALID_REQUEST");
  assert.equal(await tbc.cancel(won.payId), "returned"); // the remaining 25,000
  const p = await tbc.getPayment(won.payId);
  assert.deepEqual([p.capturedTetri, p.refundedTetri], [40_000, 40_000]);
  await rejectsWith(() => tbc.cancel(won.payId, 1), "INVALID_STATE");
});

test("an unapproved hold expires; it cannot be approved afterwards", async () => {
  const { tbc, later, calls, flush } = setup({ approvalTimeoutSeconds: 60 });
  const hold = await tbc.createHold(10_000, "slow", RETURN, CALLBACK);
  later(59);
  assert.equal(await tbc.getStatus(hold.payId), "created");
  later(1);
  assert.equal(await tbc.getStatus(hold.payId), "expired");
  await rejectsWith(() => tbc.approve(hold.payId), "INVALID_STATE");
  await flush();
  assert.deepEqual(calls, [hold.payId]);
});

test("validation and unknown payments", async () => {
  const { tbc } = setup();
  await rejectsWith(() => tbc.createHold(0, "r", RETURN, CALLBACK), "INVALID_REQUEST");
  await rejectsWith(() => tbc.createHold(1.5, "r", RETURN, CALLBACK), "INVALID_REQUEST");
  await rejectsWith(() => tbc.createHold(100, "", RETURN, CALLBACK), "INVALID_REQUEST");
  await rejectsWith(() => tbc.createHold(100, "r", RETURN, "ftp://x"), "INVALID_REQUEST");
  await rejectsWith(() => tbc.getStatus("mock_tbc_nope"), "NOT_FOUND");
  const hold = await tbc.createHold(100, "r", RETURN, CALLBACK);
  const copy = await tbc.getPayment(hold.payId);
  copy.status = "succeeded";
  assert.equal(await tbc.getStatus(hold.payId), "created"); // getPayment returns a copy
});

test("createCardRail: mock by default; sandbox is not built without keys", () => {
  assert.equal(createCardRail({}).mode, "mock");
  assert.equal(createCardRail({ TBC_MODE: "mock" }).mode, "mock");
  assert.throws(() => createCardRail({ TBC_MODE: "sandbox" }), (e: unknown) => e instanceof CardRailError && e.code === "UNAVAILABLE");
  assert.throws(() => createCardRail({ TBC_MODE: "live" }), /mock or sandbox/);
});

test("the default callback POSTs the payment id to callbackUrl", async () => {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(`${req.method} ${req.url} ${body}`);
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tbc/callback`;
  try {
    const tbc = new TbcMock({ autoApprove: true });
    const hold = await tbc.createHold(1_000, "cb", RETURN, url);
    for (let i = 0; i < 50 && bodies.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(bodies, [`POST /api/tbc/callback ${JSON.stringify({ PaymentId: hold.payId })}`]);
  } finally {
    server.close();
  }
});
