import { test } from "node:test";
import assert from "node:assert/strict";
import { lotIdHashHex, paymentRefHex, type WebhookEvent } from "@autobroker/shared";
import { MockChain } from "../src/chain/mock.js";
import { judgeSettlement, type MandateInfo } from "../src/chain/types.js";
import { AuctionError } from "../src/errors.js";
import { auctionFeeUsd, quoteFees } from "../src/fees.js";
import { AuctionService } from "../src/service.js";

const START = Date.parse("2026-12-05T12:00:00.000Z");

function setup() {
  let now = START;
  const chain = new MockChain("Merchant1", "MerchantAta1", "Mint1");
  const service = new AuctionService({
    chain, brokerFeeUsd: 30_000, invoiceDueSeconds: 180, fxUsdGel: "2.70", clock: () => now, log: () => {},
  });
  const mandate = (address: string, over: Partial<MandateInfo> = {}): MandateInfo => {
    const m: MandateInfo = {
      address, user: "User1", agent: "Agent1", merchant: "Merchant1", mint: "Mint1", rail: "solana",
      totalCap: 20_000_000_000n, maxPerLot: 8_000_000_000n, spent: 0n, reserved: 0n, maxLots: 2, lotsWon: 0,
      expiresAt: START / 1000 + 86_400, revoked: false, ...over,
    };
    chain.mandates.set(address, m);
    return m;
  };
  const registered = (address: string, over: Partial<MandateInfo> = {}) => {
    const m = mandate(address, over);
    service.registerMandate(m, { mandate: address, webhookUrl: "http://localhost:4100/webhooks/auction" });
    return m;
  };
  /** Moves the clock to `seconds` after the start, then lets closes and releases finish. */
  const at = async (seconds: number) => {
    now = START + seconds * 1000;
    service.advance();
    await service.idle();
  };
  const events = (type?: WebhookEvent["type"]) => service.events.map((r) => r.event).filter((e) => !type || e.type === type);
  return { chain, service, mandate, registered, at, events };
}

async function rejectsWith(fn: () => unknown, code: string, details?: Record<string, unknown>) {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof AuctionError, `expected AuctionError ${code}, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (details) for (const [k, v] of Object.entries(details)) assert.deepEqual(e.details?.[k], v, k);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test("fees: knowledge-base bands, flat + percent rounded half up, plus the broker fee", () => {
  assert.equal(auctionFeeUsd(49_999), 9_900);
  assert.equal(auctionFeeUsd(50_025), 20_000 + 1_001); // 2% of 500.25 = 10.005 -> 10.01
  assert.equal(auctionFeeUsd(1_000_000), 30_000 + 65_000);
  assert.deepEqual(quoteFees(500_000, 30_000), {
    bidUsd: 500_000, auctionFeeUsd: 65_000, brokerFeeUsd: 30_000, totalUsd: 595_000, totalBaseUnits: "5950000000",
  });
});

test("catalog: soonest-ending first, no seller text, filters, paging, validation", async () => {
  const { service } = setup();
  const all = service.searchLots({ limit: 50 });
  assert.equal(all.lots.length, 12);
  assert.deepEqual(all.lots.map((l) => l.endsAt), [...all.lots.map((l) => l.endsAt)].sort());
  assert.ok(all.lots.every((l) => !("sellerDescription" in l)));
  const poisoned = all.lots.find((l) => l.lotId === "LOT-0007")!;
  assert.equal(poisoned.hasSellerDescription, true);
  assert.match(service.getSellerDescription("LOT-0007").text, /SYSTEM/);

  const prius = service.searchLots({ make: "toyota", model: "PRIUS" });
  assert.deepEqual(prius.lots.map((l) => l.lotId).sort(), ["LOT-0001", "LOT-0003", "LOT-0007"]);
  assert.deepEqual(service.searchLots({ fuel: "hybrid", maxBidUsd: 450_000 }).lots.map((l) => l.lotId).sort(), ["LOT-0001", "LOT-0007", "LOT-0008"]);

  const page1 = service.searchLots({ limit: 5 });
  const page2 = service.searchLots({ limit: 5, cursor: page1.nextCursor });
  const page3 = service.searchLots({ limit: 5, cursor: page2.nextCursor });
  assert.equal(page3.nextCursor, null);
  assert.deepEqual([...page1.lots, ...page2.lots, ...page3.lots].map((l) => l.lotId), all.lots.map((l) => l.lotId));

  await rejectsWith(() => service.searchLots({ fuel: "coal", limit: 0, yearFrom: 20.5 }), "VALIDATION_FAILED",
    { fields: ["yearFrom", "limit", "fuel"] });
  await rejectsWith(() => service.getLot("LOT-9999"), "LOT_NOT_FOUND");
  await rejectsWith(() => service.quoteFees(-5), "VALIDATION_FAILED");
});

test("rivals open at 20% of the lot, answer an agent's bid after their reaction time, stop at the ceiling", async () => {
  const { service, registered, at, events } = setup();
  const a = registered("MandateA");
  // LOT-0001: 150 s, starts at $4,200, increment $25, rivals react in 5 s, ceiling $4,800.
  await at(29);
  assert.equal(service.getLot("LOT-0001").bidCount, 0);
  await at(31);
  assert.equal(service.getLot("LOT-0001").currentBidUsd, 422_500);

  const { bid } = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 425_000 });
  assert.equal(bid.status, "leading");
  await at(35.9);
  assert.equal(service.getBid(a, bid.bidId).status, "leading");
  await at(36);
  assert.equal(service.getBid(a, bid.bidId).status, "outbid");
  const [outbid] = events("bid.outbid");
  assert.deepEqual(outbid.data, {
    bidId: bid.bidId, lotId: "LOT-0001", yourAmountUsd: 425_000, currentBidUsd: 427_500, minNextBidUsd: 430_000,
    endsAt: service.getLot("LOT-0001").endsAt,
  });
  assert.equal(outbid.createdAt, new Date(START + 36_000).toISOString()); // the rival's bid time
  assert.equal(service.getLot("LOT-0001", "MandateA").bidHistory[1].mine, true);

  // At the ceiling the rivals give up and the agent keeps the lead to the end.
  const top = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 480_000 });
  await at(149);
  assert.equal(service.getBid(a, top.bid.bidId).status, "leading");
  await at(150);
  const won = service.getBid(a, top.bid.bidId);
  assert.equal(won.status, "won");
  assert.equal(won.lot.status, "sold");
});

test("a bid in the last seconds wins before the rivals can react, with a full invoice", async () => {
  const { service, registered, at, events } = setup();
  const a = registered("MandateA");
  await at(148); // rivals lead at $4,225 since 30 s
  const { bid } = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 425_000, clientBidId: "c-1" });
  await at(150);
  const won = service.getBid(a, bid.bidId);
  assert.equal(won.status, "won");
  const order = service.getOrder(a, won.orderId);
  assert.equal(order.status, "awaiting_payment");
  assert.deepEqual(order.invoice, {
    hammerUsd: 425_000, auctionFeeUsd: 62_750, brokerFeeUsd: 30_000, totalUsd: 517_750, totalBaseUnits: "5177500000",
    paymentRef: paymentRefHex(order.orderId), lotIdHash: lotIdHashHex("LOT-0001"),
    merchant: "Merchant1", merchantTokenAccount: "MerchantAta1", mint: "Mint1",
    dueAt: new Date(START + 150_000 + 180_000).toISOString(),
  });
  const [lotWon] = events("lot.won");
  assert.equal(lotWon.mandate, "MandateA");
  assert.deepEqual(lotWon.data, { bidId: bid.bidId, lotId: "LOT-0001", orderId: order.orderId, invoice: order.invoice });
});

test("place_bid checks run in the documented order", async () => {
  const { service, chain, mandate, registered, at } = setup();
  const loner = mandate("Unregistered");
  const a = registered("MandateA");
  await rejectsWith(() => service.placeBid(a, { lotId: "LOT-0001" }), "VALIDATION_FAILED", { fields: ["amountUsd"] });
  await rejectsWith(() => service.placeBid(a, { lotId: "LOT-0404", amountUsd: 1 }), "LOT_NOT_FOUND");
  await rejectsWith(() => service.placeBid(loner, { lotId: "LOT-0001", amountUsd: 1 }), "MANDATE_NOT_REGISTERED");
  await rejectsWith(() => service.placeBid(a, { lotId: "LOT-0001", amountUsd: 420_000 }), "BID_TOO_LOW",
    { minNextBidUsd: 422_500 });
  chain.setBidAuth("MandateA", "LOT-0001", null);
  await rejectsWith(() => service.placeBid(a, { lotId: "LOT-0001", amountUsd: 422_500 }), "BID_AUTH_MISSING");
  chain.setBidAuth("MandateA", "LOT-0001", { amount: 5_000_000_000n, status: "active" });
  // $4,225 + fee $626.75 + broker $300 = $5,151.75: the BidAuth must cover the invoice, not the bid.
  await rejectsWith(() => service.placeBid(a, { lotId: "LOT-0001", amountUsd: 422_500 }), "BID_AUTH_TOO_LOW",
    { requiredAuthBaseUnits: "5151750000", authorizedBaseUnits: "5000000000" });
  chain.setBidAuth("MandateA", "LOT-0001", { amount: 5_151_750_000n, status: "active" });
  const first = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 422_500, clientBidId: "retry-me" });
  assert.equal(first.created, true);
  const again = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 999_999, clientBidId: "retry-me" });
  assert.deepEqual([again.created, again.bid.bidId, again.bid.amountUsd], [false, first.bid.bidId, 422_500]);
  assert.equal(service.getLot("LOT-0001").bidCount, 1);
  await at(150);
  await rejectsWith(() => service.placeBid(a, { lotId: "LOT-0001", amountUsd: 999_999 }), "LOT_CLOSED");
  const other = registered("MandateB", { user: "User2" });
  await rejectsWith(() => service.getBid(other, first.bid.bidId), "NOT_YOUR_RESOURCE");
});

test("losers' BidAuths are released by the auction and they get lot.lost", async () => {
  const { service, chain, registered, at, events } = setup();
  const a = registered("MandateA");
  const b = registered("MandateB", { user: "User2" });
  await at(147);
  const bidA = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 425_000 });
  const bidB = await service.placeBid(b, { lotId: "LOT-0001", amountUsd: 427_500 });
  assert.equal(events("bid.outbid")[0].mandate, "MandateA");
  await at(150);
  assert.equal(service.getBid(b, bidB.bid.bidId).status, "won");
  assert.equal(service.getBid(a, bidA.bid.bidId).status, "lost");
  assert.deepEqual(chain.releases.map((r) => [r.mandate, r.lotId]), [["MandateA", "LOT-0001"]]);
  const [lost] = events("lot.lost");
  assert.deepEqual(lost.data, {
    bidId: bidA.bid.bidId, lotId: "LOT-0001", finalPriceUsd: 427_500, reason: "OUTBID", releaseTxSig: chain.releases[0].sig,
  });
});

test("at close a rejected leader loses and the next valid bid wins; a rival bid always stands", async () => {
  const { service, chain, registered, at, events } = setup();
  const a = registered("MandateA");
  const b = registered("MandateB", { user: "User2" });
  // LOT-0011: 120 s, rivals open at 24 s with $1,225 and react in 7 s. B's BidAuth is released
  // before the close, so B's bid is rejected and the rivals' last bid wins.
  await at(115);
  const solo = await service.placeBid(b, { lotId: "LOT-0011", amountUsd: 125_000 });
  chain.setBidAuth("MandateB", "LOT-0011", { amount: 8_000_000_000n, status: "released" });
  await at(120);
  const rejected = service.getBid(b, solo.bid.bidId);
  assert.equal(rejected.rejectReason, "BID_AUTH_INACTIVE_AT_CLOSE");
  assert.equal(rejected.lot.status, "sold"); // to the rivals, at their last bid
  assert.equal(rejected.lot.currentBidUsd, 122_500);

  // LOT-0005: 135 s, rivals open at 27 s with $3,625 and react in 6 s. A leads, then is revoked.
  await at(130);
  const bidB = await service.placeBid(b, { lotId: "LOT-0005", amountUsd: 365_000 });
  const bidA = await service.placeBid(a, { lotId: "LOT-0005", amountUsd: 367_500 });
  chain.mandates.get("MandateA")!.revoked = true;
  await at(135);
  assert.equal(service.getBid(a, bidA.bid.bidId).status, "rejected");
  assert.equal(service.getBid(a, bidA.bid.bidId).rejectReason, "MANDATE_INACTIVE_AT_CLOSE");
  const wonB = service.getBid(b, bidB.bid.bidId);
  assert.equal(wonB.status, "won");
  assert.equal(wonB.lot.currentBidUsd, 365_000);
  assert.equal(service.getOrder(b, wonB.orderId).invoice.hammerUsd, 365_000);
  const lost = events("lot.lost").find((e) => e.mandate === "MandateA")!;
  assert.equal((lost.data as { reason: string }).reason, "BID_REJECTED_AT_CLOSE");
});

test("an unpaid invoice is cancelled at dueAt, the BidAuth released and the lot relisted", async () => {
  const { service, chain, registered, at, events } = setup();
  const a = registered("MandateA");
  await at(148);
  const { bid } = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 425_000 });
  await at(150);
  const orderId = service.getBid(a, bid.bidId).orderId!;
  await at(329);
  assert.equal(service.getOrder(a, orderId).status, "awaiting_payment");
  await at(330);
  const order = service.getOrder(a, orderId);
  assert.equal(order.status, "cancelled_unpaid");
  assert.equal(order.payment.failureCode, "INVOICE_OVERDUE");
  const [failed] = events("payment.failed");
  assert.deepEqual(failed.data, { orderId, rail: "solana", reason: "INVOICE_OVERDUE", releaseTxSig: chain.releases[0].sig });
  assert.equal(service.searchLots({ status: "cancelled" }).lots[0].lotId, "LOT-0001");
  const relisted = service.getLot("LOT-0013");
  assert.deepEqual([relisted.status, relisted.make, relisted.model, relisted.currentBidUsd], ["open", "Toyota", "Prius", 420_000]);
  await rejectsWith(() => service.payOrder(a, orderId, { txSig: "mock_late" }), "ORDER_NOT_PAYABLE");
});

test("pay_order: invoice first, then a verified settle; idempotent, no reuse, same user and agent only", async () => {
  const { service, registered, mandate, at, events } = setup();
  const a = registered("MandateA");
  await at(118);
  const one = await service.placeBid(a, { lotId: "LOT-0011", amountUsd: 125_000 });
  await at(148);
  const two = await service.placeBid(a, { lotId: "LOT-0001", amountUsd: 425_000 });
  await at(150);
  const orderOne = service.getBid(a, one.bid.bidId).orderId!;
  const orderTwo = service.getBid(a, two.bid.bidId).orderId!;

  const required = await rejectsWith(() => service.payOrder(a, orderOne, {}), "PAYMENT_REQUIRED");
  assert.deepEqual(required.details?.invoice, service.getOrder(a, orderOne).invoice);
  await rejectsWith(() => service.payOrder(a, orderOne, { txSig: "5abc" }), "PAYMENT_TX_INVALID", { reason: "TX_FAILED" });
  assert.equal(service.getOrder(a, orderOne).payment.status, "none");

  const stranger = registered("Stranger", { user: "User9" });
  await rejectsWith(() => service.getOrder(stranger, orderOne), "NOT_YOUR_RESOURCE");

  // A second mandate of the same user and agent may pay (rail switch, API.md §7 D).
  const second = registered("MandateA2");
  const paid = await service.payOrder(second, orderOne, { txSig: "mock_settle_1" });
  assert.deepEqual([paid.status, paid.mandate, paid.payment.status, paid.payment.settleTxSig],
    ["paid", "MandateA2", "succeeded", "mock_settle_1"]);
  assert.equal(events("payment.succeeded").length, 1);
  const repeat = await service.payOrder(second, orderOne, { txSig: "mock_settle_1" });
  assert.equal(repeat.status, "paid");
  assert.equal(events("payment.succeeded").length, 1);
  await rejectsWith(() => service.payOrder(a, orderTwo, { txSig: "mock_settle_1" }), "PAYMENT_TX_REUSED");
  await rejectsWith(() => service.payOrder(a, orderOne, { txSig: "mock_other" }), "ORDER_NOT_PAYABLE");
  await rejectsWith(() => service.payOrder(mandate("Unregistered"), orderTwo, { txSig: "mock_x" }), "MANDATE_NOT_REGISTERED");
});

test("register_mandate: mismatch, rail and mint checks; again only updates the webhook URL", async () => {
  const { service, mandate } = setup();
  const m = mandate("MandateA");
  await rejectsWith(() => service.registerMandate(m, { mandate: "Other", webhookUrl: "http://x" }), "MANDATE_MISMATCH");
  await rejectsWith(() => service.registerMandate(m, { mandate: "MandateA", webhookUrl: "ftp://x" }), "VALIDATION_FAILED",
    { fields: ["webhookUrl"] });
  await rejectsWith(() => service.registerMandate(m, { mandate: "MandateA", webhookUrl: "http://x", rail: "tbc" }), "RAIL_MISMATCH");
  const otherMint = mandate("OtherMint", { mint: "SomeOtherMint" });
  await rejectsWith(() => service.registerMandate(otherMint, { mandate: "OtherMint", webhookUrl: "http://x" }), "RAIL_MISMATCH");
  const card = mandate("CardMandate", { rail: "tbc" });
  await rejectsWith(() => service.registerMandate(card, { mandate: "CardMandate", webhookUrl: "http://x" }), "TBC_UNAVAILABLE");
  const first = await service.registerMandate(m, { mandate: "MandateA", webhookUrl: "http://a" });
  assert.deepEqual([first.created, first.registration.status, first.registration.buyingPowerUsd], [true, "active", 2_000_000]);
  const again = await service.registerMandate({ ...m, reserved: 1_000_000_000n }, { mandate: "MandateA", webhookUrl: "http://b" });
  assert.deepEqual([again.created, again.registration.webhookUrl, again.registration.buyingPowerUsd], [false, "http://b", 1_900_000]);
  assert.equal(again.registration.registeredAt, first.registration.registeredAt);
  await rejectsWith(() => service.getRegistration(m, "Other"), "MANDATE_MISMATCH");
});

test("judgeSettlement checks the LotSettled event field by field, in API.md's order", () => {
  const expected = { mandate: "M", lotIdHash: "aa", paymentRef: "bb", finalAmount: 5n, merchant: "Mer" };
  const event = { ...expected };
  const judge = (over: object, tx: object = {}) =>
    judgeSettlement({ failed: false, programInvoked: true, events: [{ ...event, ...over }], ...tx }, expected);
  assert.deepEqual(judge({}), { ok: true });
  assert.deepEqual(judge({}, { failed: true }), { ok: false, reason: "TX_FAILED" });
  assert.deepEqual(judge({}, { programInvoked: false }), { ok: false, reason: "WRONG_PROGRAM" });
  assert.deepEqual(judge({}, { events: [] }), { ok: false, reason: "NO_SETTLE_EVENT" });
  assert.deepEqual(judge({ mandate: "X", lotIdHash: "x" }), { ok: false, reason: "WRONG_MANDATE" });
  assert.deepEqual(judge({ lotIdHash: "x" }), { ok: false, reason: "WRONG_LOT" });
  assert.deepEqual(judge({ paymentRef: "x" }), { ok: false, reason: "WRONG_PAYMENT_REF" });
  assert.deepEqual(judge({ finalAmount: 4n }), { ok: false, reason: "AMOUNT_MISMATCH" });
  assert.deepEqual(judge({ merchant: "x" }), { ok: false, reason: "WRONG_MERCHANT" });
  assert.deepEqual(judge({}, { events: [{ ...event, finalAmount: 1n }, event] }), { ok: true });
});

test("reset reseeds lots and clears bids, orders and registrations", async () => {
  const { service, registered, at } = setup();
  const a = registered("MandateA");
  await at(100);
  await service.placeBid(a, { lotId: "LOT-0011", amountUsd: 125_000 });
  service.reset();
  assert.equal(service.getLot("LOT-0011").bidCount, 0);
  assert.equal(service.getLot("LOT-0011").endsInMs, 120_000);
  await rejectsWith(() => service.getRegistration(a, "MandateA"), "MANDATE_NOT_REGISTERED");
});
