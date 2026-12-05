// TbcCheckout, the HTTP card rail, against the TBC Checkout emulator: the same lifecycle as the mock
// (hold, approve, capture, refunds, declines), plus tokens, lost answers and the production guard.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  CardRailError, EMULATOR_CREDENTIALS as C, TbcCheckout, TbcEmulator, checkTestHost, createCardRail, type TbcCheckoutOptions,
} from "../src/index.js";

const RETURN = "http://localhost:3000/after-card";
const CALLBACK = "http://localhost:4000/api/tbc/callback";

const emu = new TbcEmulator({ notify: () => {}, log: () => {} });
let base = "";
before(async () => {
  base = await emu.listen(0);
});
after(() => emu.close());

/** A client; `calls` records every request it makes, and `lose` can drop one answer after TBC acted. */
function client(over: Partial<TbcCheckoutOptions> = {}) {
  const calls: string[] = [];
  let lose: RegExp | null = null;
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    const res = await fetch(input, init);
    if (lose && lose.test(`${init?.method} ${url.pathname}`)) {
      lose = null;
      throw new TypeError("fetch failed (answer lost)");
    }
    return res;
  };
  const tbc = new TbcCheckout({ mode: "emulator", baseUrl: base, ...C, fetch: http, ...over });
  return { tbc, calls, loseNext: (re: RegExp) => (lose = re) };
}

async function rejectsWith(fn: () => Promise<unknown>, code: string, message?: RegExp) {
  await assert.rejects(fn, (e: unknown) => e instanceof CardRailError && e.code === code && (!message || message.test(e.message)));
}

test("hold -> approve on the page -> capture part; amounts in tetri; one token for every call", async () => {
  const { tbc, calls } = client();
  const hold = await tbc.createHold(540_000, "mandate-1", RETURN, CALLBACK);
  assert.match(hold.payId, /^tpay-emu-/);
  assert.equal(hold.approvalUrl, `${base}/checkout/${hold.payId}`);
  assert.equal(await tbc.getStatus(hold.payId), "created");
  await rejectsWith(() => tbc.capture(hold.payId, 1), "INVALID_STATE");

  const page = await fetch(hold.approvalUrl, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "action=approve", redirect: "manual",
  });
  assert.equal(page.headers.get("location"), RETURN);
  assert.equal(await tbc.getStatus(hold.payId), "waiting_confirm");
  await rejectsWith(() => tbc.capture(hold.payId, 540_001), "INVALID_REQUEST");
  assert.equal(await tbc.capture(hold.payId, 472_365), "succeeded");
  assert.equal(await tbc.capture(hold.payId, 472_365), "succeeded"); // a retry changes nothing
  await rejectsWith(() => tbc.capture(hold.payId, 1_000), "INVALID_STATE");
  const p = await tbc.getPayment(hold.payId);
  assert.deepEqual([p.orderRef, p.amountTetri, p.capturedTetri, p.refundedTetri], ["mandate-1", 540_000, 472_365, 0]);
  assert.deepEqual(p.history.map((h) => h.status), ["created", "waiting_confirm", "succeeded"]);
  assert.equal(calls.filter((c) => c.endsWith("/access-token")).length, 1);
  assert.equal(calls.filter((c) => c === "POST /v1/tpay/payments/" + hold.payId + "/completion").length, 1);
});

test("cancel: a hold is released whole; a capture is refunded in parts, then the rest", async () => {
  const { tbc } = client();
  const a = await tbc.createHold(100_000, "a", RETURN, CALLBACK);
  emu.pay(a.payId);
  await rejectsWith(() => tbc.cancel(a.payId, 50_000), "INVALID_REQUEST");
  assert.equal(await tbc.cancel(a.payId), "returned");
  assert.equal(await tbc.cancel(a.payId), "returned"); // a retry
  assert.equal((await tbc.getPayment(a.payId)).refundedTetri, 0); // a released hold is not a refund

  const b = await tbc.createHold(100_000, "b", RETURN, CALLBACK);
  emu.pay(b.payId);
  await tbc.capture(b.payId, 90_001);
  await rejectsWith(() => tbc.cancel(b.payId, 90_002), "INVALID_REQUEST");
  assert.equal(await tbc.cancel(b.payId, 30_000), "succeeded");
  assert.equal((await tbc.getPayment(b.payId)).refundedTetri, 30_000);
  assert.equal(await tbc.cancel(b.payId), "returned"); // the rest: 600.01 GEL
  const p = await tbc.getPayment(b.payId);
  assert.deepEqual([p.status, p.capturedTetri, p.refundedTetri], ["returned", 90_001, 90_001]);
  await rejectsWith(() => tbc.cancel(b.payId, 1), "INVALID_STATE");
});

test("declines: the page's declining card fails the hold; decline-next fails the capture (flow D)", async () => {
  const { tbc } = client();
  const a = await tbc.createHold(100_000, "a", RETURN, CALLBACK);
  emu.pay(a.payId, "decline");
  assert.equal(await tbc.getStatus(a.payId), "failed");
  assert.equal((await tbc.getPayment(a.payId)).failureReason, "HOLD_DECLINED");

  await tbc.declineNext("capture");
  const b = await tbc.createHold(100_000, "b", RETURN, CALLBACK);
  emu.pay(b.payId);
  assert.equal(await tbc.capture(b.payId, 90_000), "failed");
  const failed = await tbc.getPayment(b.payId);
  assert.deepEqual([failed.failureReason, failed.capturedTetri], ["CAPTURE_DECLINED", 0]);
  await rejectsWith(() => tbc.cancel(b.payId), "INVALID_STATE");

  const sandbox = new TbcCheckout({ mode: "sandbox", baseUrl: base, ...C });
  await rejectsWith(() => sandbox.declineNext("capture"), "UNAVAILABLE", /emulator control/);
});

test("lost answers: the client looks before it asks again, so nothing is captured or refunded twice", async () => {
  const { tbc, calls, loseNext } = client();
  const h = await tbc.createHold(200_000, "lost", RETURN, CALLBACK);
  emu.pay(h.payId);
  loseNext(/completion$/);
  assert.equal(await tbc.capture(h.payId, 150_000), "succeeded");
  assert.equal(calls.filter((c) => c.endsWith("/completion")).length, 1);

  loseNext(/cancel$/);
  assert.equal(await tbc.cancel(h.payId, 50_000), "succeeded");
  assert.equal(calls.filter((c) => c.endsWith("/cancel")).length, 1);
  assert.equal((await tbc.getPayment(h.payId)).refundedTetri, 50_000);
});

test("tokens: a refused token is renewed once; wrong credentials are TBC_UNAVAILABLE with a reason", async () => {
  const { tbc, calls } = client();
  const h = await tbc.createHold(10_000, "t", RETURN, CALLBACK);
  emu.revokeTokens();
  assert.equal(await tbc.getStatus(h.payId), "created");
  assert.equal(calls.filter((c) => c.endsWith("/access-token")).length, 2);

  await rejectsWith(() => client({ clientSecret: "wrong" }).tbc.getStatus(h.payId), "UNAVAILABLE", /client_id\/client_secret/);
  await rejectsWith(() => client({ apiKey: "wrong" }).tbc.getStatus(h.payId), "UNAVAILABLE", /API key/);
  await rejectsWith(() => client({ baseUrl: "http://127.0.0.1:9" }).tbc.getStatus(h.payId), "UNAVAILABLE");
  await rejectsWith(() => tbc.getStatus("tpay-emu-none"), "NOT_FOUND");
  await rejectsWith(() => tbc.getStatus("../etc"), "NOT_FOUND");
});

test("processing statuses are waited out", async () => {
  const slow = new TbcEmulator({ processingMs: 80, autoApprove: true, notify: () => {}, log: () => {} });
  const url = await slow.listen(0);
  try {
    const tbc = new TbcCheckout({ mode: "emulator", baseUrl: url, ...C });
    const h = await tbc.createHold(10_000, "slow", RETURN, CALLBACK);
    assert.equal(await tbc.capture(h.payId, 9_000), "succeeded");
    assert.equal(await tbc.cancel(h.payId, 4_000), "succeeded");
    assert.equal((await tbc.getPayment(h.payId)).refundedTetri, 4_000);
  } finally {
    await slow.close();
  }
});

test("TBC's production hosts are refused; createCardRail picks the mode", () => {
  for (const url of ["https://api.tbcbank.ge", "https://API.tbcbank.ge/v1", "https://ecom.tbcpayments.ge"]) {
    assert.throws(() => checkTestHost(url), (e: unknown) => e instanceof CardRailError && /production/.test(e.message), url);
  }
  for (const url of ["https://test-api.tbcbank.ge", "http://127.0.0.1:4010", "http://localhost:4010"]) checkTestHost(url);

  const def = createCardRail({});
  assert.equal(def.mode, "emulator");
  assert.equal(createCardRail({ TBC_MODE: "mock" }).mode, "mock");
  assert.throws(() => createCardRail({ TBC_MODE: "sandbox" }), (e: unknown) => e instanceof CardRailError && e.code === "UNAVAILABLE"
    && /TBC_BASE_URL, TBC_API_KEY, TBC_CLIENT_ID, TBC_CLIENT_SECRET/.test(e.message));
  assert.throws(() => createCardRail({ TBC_MODE: "sandbox", TBC_BASE_URL: "https://api.tbcbank.ge", TBC_API_KEY: "k", TBC_CLIENT_ID: "i", TBC_CLIENT_SECRET: "s" }),
    /production/);
  assert.equal(createCardRail({ TBC_MODE: "sandbox", TBC_BASE_URL: "https://test-api.tbcbank.ge", TBC_API_KEY: "k", TBC_CLIENT_ID: "i", TBC_CLIENT_SECRET: "s" }).mode, "sandbox");
  assert.throws(() => createCardRail({ TBC_MODE: "live" }), /emulator, mock or sandbox/);
});
