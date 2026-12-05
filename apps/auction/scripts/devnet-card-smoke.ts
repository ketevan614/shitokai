// The card rail end to end on devnet, against a running auction (AUCTION_CHAIN_MODE=devnet,
// TBC_MODE=mock). A card-rail mandate on chain, a TBC mock hold approved on the mock page, then:
//   A. a won lot is settled on chain and captured from the hold; a new hold is opened for the rest;
//   B. the next capture is declined (admin): the auction undoes `spent` with record_refund on
//      devnet, and the agent pays the same order from a new Solana-rail mandate (demo flow D).
// Devnet, test tokens and the TBC mock only. Prints Explorer links.
//
//   terminal 1: AUCTION_ADMIN_TOKEN=<any secret> pnpm --filter @autobroker/auction start
//   terminal 2: AUCTION_ADMIN_TOKEN=<same> pnpm --filter @autobroker/auction smoke:devnet:card
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { explorerAddress, explorerTx, send } from "@autobroker/program/client";
import {
  WEBHOOK, admin, api, authorizeBid, conn, createMandate, devnetMerchant, endAndWait, expect, freshLot, mint, onChain,
  payOrder, program, settleLot, sleep, user,
} from "./smoke-lib.js";

const LOT_A = "LOT-0011";
const LOT_B = "LOT-0006";
const links: [string, string][] = [];

/** The user presses "Approve hold" on the mock approval page. */
async function approveHold(approvalUrl: string, M: string) {
  const res = await fetch(approvalUrl, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "action=approve",
  });
  expect(res.ok, `approval page ${new URL(approvalUrl).pathname}`, res.status);
  const reg = (await api("GET", `/api/mandates/${M}`, undefined, M)).json;
  expect(reg.status === "active", "registration active (mandate.ready)", reg);
  return reg;
}

/** Authorize, bid (two increments above the minimum, so a rival's opening bid can't undercut it), win. */
async function win(mandate: PublicKey, lotId: string, step: string) {
  const M = mandate.toBase58();
  const lot = (await api("GET", `/api/lots/${lotId}`)).json;
  const amountUsd = lot.minNextBidUsd + 2 * lot.minIncrementUsd;
  const quote = (await api("GET", `/api/fees/quote?bidUsd=${amountUsd}`)).json;
  console.log(`${step}. authorize_bid + place_bid on ${lotId}: bid $${amountUsd / 100}, invoice $${quote.totalUsd / 100}`);
  links.push([`authorize_bid ${lotId}`, await authorizeBid(mandate, lotId, quote.totalBaseUnits)]);
  const placed = await api("POST", "/api/bids", { lotId, amountUsd }, M);
  expect(placed.status === 201 && placed.json.status === "leading", "leading", placed.json);
  const bid = await endAndWait(lotId, placed.json, M);
  expect(bid.status === "won", `won, order ${bid.orderId}`, bid);
  return (await api("GET", `/api/orders/${bid.orderId}`, undefined, M)).json;
}

async function waitCapture(orderId: string, M: string) {
  for (let i = 0; i < 40; i++) {
    const o = (await api("GET", `/api/orders/${orderId}`, undefined, M)).json;
    if (o.payment.status !== "capturing") return o;
    await sleep(500);
  }
  throw new Error("still capturing after 20 s");
}

async function spentOnChain(mandate: PublicKey): Promise<bigint> {
  const m = await program.account.mandate.fetch(mandate, "confirmed");
  return BigInt(m.spent.toString());
}

async function main() {
  const merchant = await devnetMerchant();
  await freshLot(LOT_A);
  await freshLot(LOT_B);

  console.log("1. create_mandate (user): CARD rail, cap 6,000, per lot 3,500, 2 lots, 1 hour (no deposit)");
  const card = await createMandate("tbc", merchant, 6_000n, 3_500n, 2);
  const C = card.mandate.toBase58();
  links.push(["create_mandate (card)", card.sig]);
  console.log(`   mandate ${explorerAddress(C)}`);

  console.log("2. register_mandate: 201, a TBC hold for the buying power, waiting for the user");
  const reg = await api("POST", "/api/mandates/register", { mandate: C, webhookUrl: WEBHOOK }, C);
  expect(reg.status === 201 && reg.json.status === "pending_hold" && reg.json.hold.amountTetri === 1_620_000,
    "201 pending_hold, hold 16,200.00 GEL", reg.json);
  const early = await api("POST", "/api/bids", { lotId: LOT_A, amountUsd: 500_000 }, C);
  expect(early.json.error?.code === "MANDATE_NOT_READY", "bidding waits for the approval: MANDATE_NOT_READY", early.json);

  console.log("3. the user approves the hold on the mock page");
  await approveHold(reg.json.hold.approvalUrl, C);

  console.log("A. capture succeeds");
  const orderA = await win(card.mandate, LOT_A, "4");
  console.log("5. settle_lot (agent, card rail: records the payment on chain, moves no tokens)");
  const settleA = await settleLot(card.mandate, card.vault, LOT_A, orderA.invoice);
  links.push([`settle_lot ${LOT_A} (card)`, settleA]);
  expect(await spentOnChain(card.mandate) === BigInt(orderA.invoice.totalBaseUnits), "spent on chain = invoice total");
  console.log("6. pay_order: 202 capturing, then paid from the hold");
  const payA = await payOrder(orderA.orderId, settleA, C);
  expect(payA.status === 202 && payA.json.payment.status === "capturing", "202 capturing", payA.json);
  const paidA = await waitCapture(orderA.orderId, C);
  expect(paidA.status === "paid" && paidA.payment.status === "succeeded" && paidA.payment.tbcPayId === reg.json.hold.tbcPayId,
    `paid, captured ${orderA.invoice.totalTetri / 100} GEL`, paidA);
  let renewed = (await api("GET", `/api/mandates/${C}`, undefined, C)).json;
  for (let i = 0; i < 20 && !renewed.hold; i++) { // the new hold opens in the background
    await sleep(500);
    renewed = (await api("GET", `/api/mandates/${C}`, undefined, C)).json;
  }
  const leftUsd = 600_000 - orderA.invoice.totalUsd;
  expect(renewed.status === "pending_hold" && renewed.hold.tbcPayId !== reg.json.hold.tbcPayId && renewed.buyingPowerUsd === leftUsd,
    `a new hold for what is left ($${leftUsd / 100}), waiting for approval`, renewed);

  console.log("B. capture declined -> record_refund on chain -> pay on the Solana rail (flow D)");
  await approveHold(renewed.hold.approvalUrl, C);
  const orderB = await win(card.mandate, LOT_B, "7");
  await admin("/api/admin/tbc/decline-next", { kind: "capture" });
  console.log("8. settle_lot (agent, card rail)");
  const settleB = await settleLot(card.mandate, card.vault, LOT_B, orderB.invoice);
  links.push([`settle_lot ${LOT_B} (card)`, settleB]);
  const spentBefore = await spentOnChain(card.mandate);
  console.log("9. pay_order: 202, the bank declines the capture");
  const payB = await payOrder(orderB.orderId, settleB, C);
  expect(payB.status === 202, "202 capturing", payB.json);
  const declined = await waitCapture(orderB.orderId, C);
  expect(declined.status === "awaiting_payment" && declined.payment.failureCode === "CARD_DECLINED" && declined.payment.reversalTxSig,
    "CARD_DECLINED, the order stays payable until dueAt", declined.payment);
  const reversal = declined.payment.reversalTxSig as string;
  links.push(["record_refund (merchant)", reversal]);
  console.log(`   ${explorerTx(reversal)}`);
  const spentAfter = await spentOnChain(card.mandate);
  expect(spentBefore - spentAfter === BigInt(orderB.invoice.totalBaseUnits),
    "record_refund on devnet took the declined invoice back out of `spent`", { spentBefore, spentAfter });

  console.log("10. the user creates a Solana-rail mandate (same agent); the agent settles and pays with it");
  const sol = await createMandate("solana", merchant, 3_500n, 3_500n, 1);
  const S = sol.mandate.toBase58();
  links.push(["create_mandate (solana)", sol.sig]);
  const regS = await api("POST", "/api/mandates/register", { mandate: S, webhookUrl: WEBHOOK }, S);
  expect(regS.status === 200 && regS.json.status === "active", "registered, active", regS.json);
  links.push([`authorize_bid ${LOT_B} (solana)`, await authorizeBid(sol.mandate, LOT_B, orderB.invoice.totalBaseUnits)]);
  const settleS = await settleLot(sol.mandate, sol.vault, LOT_B, orderB.invoice);
  links.push([`settle_lot ${LOT_B} (solana)`, settleS]);
  const paidS = await payOrder(orderB.orderId, settleS, S);
  expect(paidS.status === 200 && paidS.json.status === "paid" && paidS.json.rail === "solana" && paidS.json.mandate === S,
    "order paid on the Solana rail by the new mandate", paidS.json);

  console.log("11. clean up (user): revoke the card mandate; revoke + withdraw the Solana one");
  const revoke = (mandate: PublicKey) => program.methods.revoke().accountsPartial({ user: user.publicKey, mandate }).instruction();
  const withdraw = program.methods
    .withdraw()
    .accountsPartial({
      user: user.publicKey, mandate: sol.mandate, mint, vault: sol.vault,
      userToken: getAssociatedTokenAddressSync(mint, user.publicKey), tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  links.push(["revoke x2 + withdraw", onChain(await send(conn, [await revoke(card.mandate), await revoke(sol.mandate), await withdraw], [user]))]);

  console.log(`\nAll good. Card mandate ${explorerAddress(C)}  Solana mandate ${explorerAddress(S)}`);
  for (const [name, sig] of links) console.log(`  ${name.padEnd(28)} ${explorerTx(sig)}`);
}

main().catch((e) => {
  console.error(`\nFAILED: ${(e as Error).message}`);
  process.exit(1);
});
