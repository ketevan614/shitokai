// The TBC Checkout emulator at the wire level: TBC's paths, fields, statuses, problem+json errors
// and the {"PaymentId"} callback (developers.tbcbank.ge, /v1/tpay).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { EMULATOR_CREDENTIALS as C, TbcEmulator } from "../src/index.js";

const RETURN = "http://localhost:3000/after-card";
const CALLBACK = "http://localhost:4000/api/tbc/callback";

let now = Date.parse("2026-12-05T12:00:00.000Z");
const callbacks: string[] = [];
const emu = new TbcEmulator({ clock: () => now, notify: (_url, payId) => void callbacks.push(payId), log: () => {} });
let base = "";
let token = "";

before(async () => {
  base = await emu.listen(0);
});
after(() => emu.close());

const flush = () => new Promise((r) => setImmediate(r));

async function tokenFor(apikey: string, clientId: string, clientSecret: string) {
  return fetch(`${base}/v1/tpay/access-token`, {
    method: "POST",
    headers: { apikey, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }).toString(),
  });
}

async function api(method: string, path: string, body?: unknown, auth = true) {
  const res = await fetch(base + path, {
    method,
    headers: { apikey: C.apiKey, ...(auth ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, type: res.headers.get("content-type") ?? "", json: (await res.json()) as any };
}

const hold = (total: number, extra: Record<string, unknown> = {}) => api("POST", "/v1/tpay/payments", {
  amount: { currency: "GEL", total, subtotal: total, tax: 0, shipping: 0 }, returnurl: RETURN, callbackUrl: CALLBACK,
  preAuth: true, language: "EN", merchantPaymentId: "mandate-A", methods: [5], ...extra,
});

/** The customer on the payment page: opens it, then presses a test-card button. */
async function payOnPage(approvalUrl: string, action: "approve" | "decline") {
  const page = await fetch(approvalUrl);
  const html = await page.text();
  const res = await fetch(approvalUrl, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `action=${action}`, redirect: "manual",
  });
  return { html, status: res.status, location: res.headers.get("location") };
}

test("access token: apikey header and client_id/client_secret; every other call needs both", async () => {
  const badKey = await tokenFor("nope", C.clientId, C.clientSecret);
  assert.equal(badKey.status, 401);
  assert.match(badKey.headers.get("content-type")!, /application\/problem\+json/);
  assert.equal(((await badKey.json()) as any).title, "Invalid Api Key");
  assert.equal((await tokenFor(C.apiKey, C.clientId, "wrong")).status, 400);

  const ok = await tokenFor(C.apiKey, C.clientId, C.clientSecret);
  const body = (await ok.json()) as any;
  assert.deepEqual([ok.status, body.token_type, body.expires_in], [200, "Bearer", 86_400]);
  token = body.access_token;

  const noToken = await api("GET", "/v1/tpay/payments/tpay-emu-x", undefined, false);
  assert.deepEqual([noToken.status, noToken.json.systemCode], [401, "tpay.401.002"]);
  const unknown = await api("GET", "/v1/tpay/payments/tpay-emu-x");
  assert.deepEqual([unknown.status, unknown.json.title, unknown.json.status], [404, "Not Found", 404]);
});

test("create payment: validation, GEL and the card method only; the answer links the payment page", async () => {
  const bad = await api("POST", "/v1/tpay/payments", { amount: { currency: "GEL", total: 1.234 }, returnurl: "ftp://x", preAuth: "maybe" });
  assert.equal(bad.status, 400);
  assert.match(bad.type, /problem\+json/);
  assert.equal(bad.json.detail, "invalid: amount.total, returnurl, preAuth");
  assert.equal((await hold(10, { amount: { currency: "USD", total: 10 } })).json.systemCode, "tpay-payments.400.002");
  assert.match((await hold(10, { methods: [5, 9] })).json.detail, /method 9 is not enabled/);

  const r = await hold(5403.65);
  assert.equal(r.status, 200);
  assert.match(r.json.payId, /^tpay-emu-[0-9a-f]{12}$/);
  assert.deepEqual([r.json.status, r.json.amount, r.json.currency, r.json.preAuth, r.json.httpStatusCode], ["Created", 5403.65, "GEL", true, 200]);
  assert.deepEqual(r.json.links.map((l: any) => [l.rel, l.method]), [["self", "GET"], ["approval_url", "REDIRECT"]]);
  assert.equal(r.json.links[1].uri, `${base}/checkout/${r.json.payId}`);
});

test("pre-authorization: the page approves it (WaitingConfirm + callback); completion takes part, the rest is released", async () => {
  const { json: created } = await hold(5403.65);
  const payId = created.payId;
  const page = await payOnPage(created.links[1].uri, "approve");
  assert.match(page.html, /LOCAL EMULATOR · NOT TBC/);
  assert.match(page.html, /5403\.65 GEL/);
  assert.doesNotMatch(page.html, /<input/); // no card fields
  assert.deepEqual([page.status, page.location], [303, RETURN]);

  let d = (await api("GET", `/v1/tpay/payments/${payId}`)).json;
  assert.deepEqual([d.status, d.resultCode, d.paymentMethod, d.PaymentCardNumber, d.confirmedAmount], ["WaitingConfirm", "approved", 5, "000000******0001", 0]);
  assert.match(d.RNN, /^\d{12}$/);
  await flush();
  assert.deepEqual(callbacks.splice(0), [payId]); // Processing (page opened) sends none; WaitingConfirm does

  assert.equal((await api("POST", `/v1/tpay/payments/${payId}/completion`, { amount: 5403.66 })).status, 400);
  assert.equal((await api("POST", `/v1/tpay/payments/${payId}/cancel`, { amount: 100 })).json.systemCode, "tpay-payment-cancel.400.002");
  const done = await api("POST", `/v1/tpay/payments/${payId}/completion`, { amount: 4723.65 });
  assert.deepEqual([done.status, done.json.status, done.json.amount, done.json.confirmedAmount], [200, "Succeeded", 5403.65, 4723.65]);
  assert.equal((await api("POST", `/v1/tpay/payments/${payId}/completion`, { amount: 4723.65 })).status, 400); // once only

  // Refunds: /cancel after completion, partial then the rest.
  assert.match((await api("POST", `/v1/tpay/payments/${payId}/cancel`, { amount: 5000 })).json.detail, /4723\.65 that can still be returned/);
  await api("POST", `/v1/tpay/payments/${payId}/cancel`, { amount: 1350 });
  d = (await api("GET", `/v1/tpay/payments/${payId}`)).json;
  assert.deepEqual([d.status, d.confirmedAmount, d.returnedAmount, d.initiator], ["PartialReturned", 4723.65, 1350, "Merchant"]);
  await api("POST", `/v1/tpay/payments/${payId}/cancel`, { amount: 3373.65 });
  d = (await api("GET", `/v1/tpay/payments/${payId}`)).json;
  assert.deepEqual([d.status, d.returnedAmount], ["Returned", 4723.65]);
  assert.deepEqual(d.history.map((h: any) => h.status),
    ["Created", "Processing", "WaitingConfirm", "Succeeded", "PartialReturned", "Returned"]);
  await flush();
  assert.deepEqual(callbacks.splice(0), [payId]); // Succeeded only: TBC calls back on final statuses
});

test("a hold is released whole; declines from the page's second card and from decline-next; expiry", async () => {
  const a = (await hold(100)).json;
  await payOnPage(a.links[1].uri, "approve");
  await api("POST", `/v1/tpay/payments/${a.payId}/cancel`, { amount: 100 });
  assert.equal((await api("GET", `/v1/tpay/payments/${a.payId}`)).json.status, "Returned");

  const b = (await hold(100)).json;
  await payOnPage(b.links[1].uri, "decline");
  const db = (await api("GET", `/v1/tpay/payments/${b.payId}`)).json;
  assert.deepEqual([db.status, db.resultCode, db.PaymentCardNumber], ["Failed", "decline_not_sufficient_funds", "000000******0002"]);

  // decline-next is an emulator control, behind the apikey.
  const control = (apikey: string) => fetch(`${base}/emulator/decline-next`, {
    method: "POST", headers: { apikey, "Content-Type": "application/json" }, body: JSON.stringify({ kind: "capture" }),
  });
  assert.equal((await control("nope")).status, 401);
  assert.equal((await control(C.apiKey)).status, 200);
  const c = (await hold(100)).json;
  emu.pay(c.payId); // the capture decline does not hit the approval
  const declined = await api("POST", `/v1/tpay/payments/${c.payId}/completion`, { amount: 90 });
  assert.deepEqual([declined.status, declined.json.title, declined.json.resultCode], [400, "Payment completion declined", "decline_general"]);
  assert.equal((await api("GET", `/v1/tpay/payments/${c.payId}`)).json.status, "Failed");

  const d = (await hold(100, { expirationMinutes: 2 })).json;
  now += 121_000;
  const expired = (await api("GET", `/v1/tpay/payments/${d.payId}`)).json;
  assert.deepEqual([expired.status, expired.resultCode], ["Expired", null]);
  await flush();
  assert.deepEqual(callbacks.splice(0), [a.payId, b.payId, c.payId, c.payId, d.payId]);
});

test("processingMs: completion answers PaymentCompletionProcessing, then Succeeded", async () => {
  const slow = new TbcEmulator({ processingMs: 50, autoApprove: true, notify: () => {}, log: () => {} });
  const url = await slow.listen(0);
  try {
    const t = (await (await fetch(`${url}/v1/tpay/access-token`, {
      method: "POST", headers: { apikey: C.apiKey, "Content-Type": "application/x-www-form-urlencoded" },
      body: `client_id=${C.clientId}&client_secret=${C.clientSecret}`,
    })).json()) as any;
    const call = async (method: string, path: string, body?: unknown) => (await (await fetch(url + path, {
      method, headers: { apikey: C.apiKey, Authorization: `Bearer ${t.access_token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })).json()) as any;
    const p = await call("POST", "/v1/tpay/payments", { amount: { currency: "GEL", total: 20 }, returnurl: RETURN, preAuth: true });
    assert.equal(p.status, "WaitingConfirm"); // autoApprove
    assert.equal((await call("POST", `/v1/tpay/payments/${p.payId}/completion`, { amount: 20 })).status, "PaymentCompletionProcessing");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal((await call("GET", `/v1/tpay/payments/${p.payId}`)).status, "Succeeded");
  } finally {
    await slow.close();
  }
});
