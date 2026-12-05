// Delivery and refunds end to end on devnet, against a running auction (AUCTION_CHAIN_MODE=devnet,
// TBC_MODE=mock):
//   Solana rail: win and pay; the car "arrives worse" (admin); request_refund WORSE_THAN_DESCRIBED
//     is approved at once and the merchant's record_refund sends the test USDC back to the vault.
//   Card rail: win and pay from the hold; a partial refund waits for the admin, then the TBC
//     capture is refunded and record_refund lowers `spent`.
// Devnet, test tokens and the TBC mock only. Prints Explorer links.
//
//   terminal 1: AUCTION_ADMIN_TOKEN=<any secret> pnpm --filter @autobroker/auction start
//   terminal 2: AUCTION_ADMIN_TOKEN=<same> pnpm --filter @autobroker/auction smoke:devnet:refund
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { explorerAddress, explorerTx, send } from "@autobroker/program/client";
import {
  WEBHOOK, admin, api, authorizeBid, conn, createMandate, devnetMerchant, endAndWait, expect, freshLot, mint, onChain,
  payOrder, program, settleLot, sleep, user,
} from "./smoke-lib.js";

const links: [string, string][] = [];

async function spent(mandate: PublicKey): Promise<bigint> {
  return BigInt((await program.account.mandate.fetch(mandate, "confirmed")).spent.toString());
}

async function vaultUnits(vault: PublicKey): Promise<bigint> {
  return BigInt((await conn.getTokenAccountBalance(vault, "confirmed")).value.amount);
}

/** Authorize, bid two increments above the minimum, win; returns the order. */
async function win(mandate: PublicKey, lotId: string) {
  const M = mandate.toBase58();
  const lot = (await api("GET", `/api/lots/${lotId}`)).json;
  const amountUsd = lot.minNextBidUsd + 2 * lot.minIncrementUsd;
  const quote = (await api("GET", `/api/fees/quote?bidUsd=${amountUsd}`)).json;
  links.push([`authorize_bid ${lotId}`, await authorizeBid(mandate, lotId, quote.totalBaseUnits)]);
  const placed = await api("POST", "/api/bids", { lotId, amountUsd }, M);
  expect(placed.status === 201, `bid $${amountUsd / 100} on ${lotId}`, placed.json);
  const bid = await endAndWait(lotId, placed.json, M);
  expect(bid.status === "won", `won, order ${bid.orderId}, invoice $${quote.totalUsd / 100}`, bid);
  return (await api("GET", `/api/orders/${bid.orderId}`, undefined, M)).json;
}

async function waitRefund(orderId: string, refundId: string, M: string) {
  for (let i = 0; i < 40; i++) {
    const order = (await api("GET", `/api/orders/${orderId}`, undefined, M)).json;
    const refund = order.refunds.find((r: any) => r.refundId === refundId);
    if (refund.status === "completed") return { order, refund };
    await sleep(500);
  }
  throw new Error(`refund ${refundId} not completed after 20 s`);
}

async function main() {
  const merchant = await devnetMerchant();
  await freshLot("LOT-0011");

  console.log("SOLANA RAIL");
  console.log("1. create_mandate (cap 3,000, per lot 2,500), register, win LOT-0011, settle_lot, pay_order");
  const sol = await createMandate("solana", merchant, 3_000n, 2_500n, 1);
  const S = sol.mandate.toBase58();
  links.push(["create_mandate (solana)", sol.sig]);
  expect((await api("POST", "/api/mandates/register", { mandate: S, webhookUrl: WEBHOOK }, S)).json.status === "active", "registered");
  const orderS = await win(sol.mandate, "LOT-0011");
  const settleS = await settleLot(sol.mandate, sol.vault, "LOT-0011", orderS.invoice);
  links.push(["settle_lot (solana)", settleS]);
  expect((await payOrder(orderS.orderId, settleS, S)).json.status === "paid", "paid");

  console.log("2. delivery (admin): at_yard, then the car arrives worse than described");
  const yard = await admin(`/api/admin/orders/${orderS.orderId}/advance`, {});
  expect(yard.delivery.stage === "at_yard", "at_yard");
  const arrived = await admin(`/api/admin/orders/${orderS.orderId}/damage`, {
    newDamage: ["side_left"], photos: ["https://example.test/delivery/side-left.jpg"],
  });
  expect(arrived.delivery.stage === "delivered" && arrived.delivery.history.at(-1).conditionReport?.newDamage[0] === "side_left",
    "delivered with a condition report", arrived.delivery);

  console.log("3. request_refund WORSE_THAN_DESCRIBED: approved at once; the test USDC goes back to the vault");
  const vaultBefore = await vaultUnits(sol.vault);
  const spentBefore = await spent(sol.mandate);
  const asked = await api("POST", `/api/orders/${orderS.orderId}/refund`, {
    reason: "WORSE_THAN_DESCRIBED",
    evidence: [
      { kind: "photo_url", value: "https://example.test/delivery/side-left.jpg" },
      { kind: "note", value: "Left side damage that the listing does not show." },
    ],
  }, S);
  expect(asked.status === 201 && asked.json.status === "approved", "201 approved", asked.json);
  const doneS = await waitRefund(orderS.orderId, asked.json.refundId, S);
  links.push(["record_refund (solana)", doneS.refund.txSig]);
  console.log(`   ${explorerTx(doneS.refund.txSig)}`);
  const total = BigInt(orderS.invoice.totalBaseUnits);
  expect(doneS.order.status === "refunded", "order refunded");
  expect(await vaultUnits(sol.vault) - vaultBefore === total, `vault +${Number(total) / 1e6} test USDC`);
  expect(spentBefore - await spent(sol.mandate) === total, "spent back down by the invoice total");

  console.log("\nCARD RAIL");
  console.log("4. create_mandate (card), register, approve the hold, win LOT-0006, settle_lot, pay_order");
  const card = await createMandate("tbc", merchant, 6_000n, 3_500n, 1);
  const C = card.mandate.toBase58();
  links.push(["create_mandate (card)", card.sig]);
  const reg = (await api("POST", "/api/mandates/register", { mandate: C, webhookUrl: WEBHOOK }, C)).json;
  await fetch(reg.hold.approvalUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "action=approve" });
  expect((await api("GET", `/api/mandates/${C}`, undefined, C)).json.status === "active", "hold approved");
  const orderC = await win(card.mandate, "LOT-0006");
  const settleC = await settleLot(card.mandate, card.vault, "LOT-0006", orderC.invoice);
  links.push(["settle_lot (card)", settleC]);
  expect((await payOrder(orderC.orderId, settleC, C)).status === 202, "202 capturing");
  for (let i = 0; i < 40 && (await api("GET", `/api/orders/${orderC.orderId}`, undefined, C)).json.status !== "paid"; i++) await sleep(500);

  console.log("5. a partial refund (OTHER, $500) waits for the admin; approved: TBC refund + record_refund");
  const spentCardBefore = await spent(card.mandate);
  const partial = await api("POST", `/api/orders/${orderC.orderId}/refund`, {
    reason: "OTHER", evidence: [{ kind: "note", value: "The spare key was missing." }], amountUsd: 50_000,
  }, C);
  expect(partial.status === 201 && partial.json.status === "under_review", "201 under_review", partial.json);
  await admin(`/api/admin/refunds/${partial.json.refundId}/approve`);
  const doneC = await waitRefund(orderC.orderId, partial.json.refundId, C);
  links.push(["record_refund (card)", doneC.refund.txSig]);
  console.log(`   ${explorerTx(doneC.refund.txSig)}`);
  expect(doneC.order.status === "partially_refunded" && doneC.refund.tbcPayId === reg.hold.tbcPayId,
    "partially_refunded; the TBC capture was refunded", doneC.refund);
  expect(spentCardBefore - await spent(card.mandate) === 500_000_000n, "spent down by $500 on chain");

  console.log("6. clean up (user): revoke both mandates, withdraw the Solana vault");
  const revoke = (mandate: PublicKey) => program.methods.revoke().accountsPartial({ user: user.publicKey, mandate }).instruction();
  const withdraw = program.methods.withdraw().accountsPartial({
    user: user.publicKey, mandate: sol.mandate, mint, vault: sol.vault,
    userToken: getAssociatedTokenAddressSync(mint, user.publicKey), tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  links.push(["revoke x2 + withdraw", onChain(await send(conn, [await revoke(sol.mandate), await revoke(card.mandate), await withdraw], [user]))]);

  console.log(`\nAll good. Solana mandate ${explorerAddress(S)}  Card mandate ${explorerAddress(C)}`);
  for (const [name, sig] of links) console.log(`  ${name.padEnd(24)} ${explorerTx(sig)}`);
}

main().catch((e) => {
  console.error(`\nFAILED: ${(e as Error).message}`);
  process.exit(1);
});
