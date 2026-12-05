// End to end on devnet, against a running auction (AUCTION_CHAIN_MODE=devnet): the user creates a
// mandate naming the auction's merchant, the agent registers it, bids without and then with a
// BidAuth, wins, pays with its own settle_lot, and the auction verifies the payment on chain. Then
// the user revokes the mandate and withdraws what is left. Prints Explorer links.
// Devnet and test tokens only. The card rail: devnet-card-smoke.ts.
//
//   terminal 1: AUCTION_ADMIN_TOKEN=<any secret> pnpm --filter @autobroker/auction start
//   terminal 2: AUCTION_ADMIN_TOKEN=<same> pnpm --filter @autobroker/auction smoke:devnet
//
// Uses keys/user-keypair.json and keys/agent-keypair.json (USER_KEYPAIR_PATH, AGENT_KEYPAIR_PATH).
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { explorerAddress, explorerTx, send } from "@autobroker/program/client";
import {
  WEBHOOK, api, authorizeBid, conn, createMandate, devnetMerchant, endAndWait, expect, freshLot, mint, onChain,
  payOrder, program, settleLot, user,
} from "./smoke-lib.js";

const LOT = process.env.SMOKE_LOT || "LOT-0011";

async function main() {
  const merchant = await devnetMerchant();
  const lot = await freshLot(LOT);

  console.log("1. create_mandate (user): Solana rail, cap 3,000, per lot 2,500, 1 lot, 1 hour");
  const { mandate, vault, sig: createSig } = await createMandate("solana", merchant, 3_000n, 2_500n, 1);
  const M = mandate.toBase58();
  console.log(`   mandate ${explorerAddress(M)}`);

  console.log("2. register_mandate");
  const reg = await api("POST", "/api/mandates/register", { mandate: M, webhookUrl: WEBHOOK }, M);
  expect(reg.status === 200 && reg.json.status === "active" && reg.json.buyingPowerUsd === 300_000,
    "registered, active, buying power $3,000", reg.json);

  console.log(`3. quote_fees and a bid on ${LOT} without a BidAuth`);
  const amountUsd: number = lot.minNextBidUsd;
  const quote = (await api("GET", `/api/fees/quote?bidUsd=${amountUsd}`)).json;
  console.log(`   bid $${amountUsd / 100}, invoice total $${quote.totalUsd / 100} = ${quote.totalBaseUnits} base units`);
  const noAuth = await api("POST", "/api/bids", { lotId: LOT, amountUsd }, M);
  expect(noAuth.status === 403 && noAuth.json.error.code === "BID_AUTH_MISSING", "rejected with BID_AUTH_MISSING", noAuth.json);

  console.log("4. authorize_bid (agent) for the invoice total");
  const authSig = await authorizeBid(mandate, LOT, quote.totalBaseUnits);

  console.log("5. place_bid with the BidAuth");
  const placed = await api("POST", "/api/bids", { lotId: LOT, amountUsd, clientBidId: `smoke-${Date.now()}` }, M);
  expect(placed.status === 201 && placed.json.status === "leading", "accepted, leading", placed.json);

  console.log("6. the lot ends 2 s later (admin), before the rivals can answer");
  const bid = await endAndWait(LOT, placed.json, M);
  expect(bid.status === "won" && typeof bid.orderId === "string", `won, order ${bid.orderId}`, bid);

  console.log("7. pay_order without a payment, then with a transaction that is not a settle");
  const order = (await api("GET", `/api/orders/${bid.orderId}`, undefined, M)).json;
  const invoice = order.invoice;
  const unpaid = await api("POST", `/api/orders/${bid.orderId}/pay`, {}, M);
  expect(unpaid.status === 402 && unpaid.json.error.code === "PAYMENT_REQUIRED"
    && unpaid.json.error.details.invoice.totalBaseUnits === invoice.totalBaseUnits, "402 PAYMENT_REQUIRED with the invoice", unpaid.json);
  const notSettle = await api("POST", `/api/orders/${bid.orderId}/pay`, { txSig: authSig }, M);
  expect(notSettle.status === 422 && notSettle.json.error.details?.reason === "NO_SETTLE_EVENT",
    "the authorize_bid transaction is refused: PAYMENT_TX_INVALID / NO_SETTLE_EVENT", notSettle.json);

  console.log("8. settle_lot (agent): invoice total from the vault to the merchant, payment_ref = sha256(orderId)");
  const settleSig = await settleLot(mandate, vault, LOT, invoice);

  console.log("9. pay_order with the settle signature: the auction verifies LotSettled on devnet");
  const paid = await payOrder(bid.orderId, settleSig, M);
  expect(paid.status === 200 && paid.json.status === "paid" && paid.json.payment.settleTxSig === settleSig, "order paid", paid.json);
  const again = await api("POST", `/api/orders/${bid.orderId}/pay`, { txSig: settleSig }, M);
  expect(again.status === 200 && again.json.status === "paid", "same txSig again: 200, nothing new", again.json);

  console.log("10. revoke + withdraw (user): the rest of the vault goes back to the user");
  const revokeIx = await program.methods.revoke().accountsPartial({ user: user.publicKey, mandate }).instruction();
  const withdrawIx = await program.methods
    .withdraw()
    .accountsPartial({
      user: user.publicKey, mandate, mint, vault, userToken: getAssociatedTokenAddressSync(mint, user.publicKey),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  const cleanupSig = onChain(await send(conn, [revokeIx, withdrawIx], [user]));

  console.log(`\nAll good. Mandate ${explorerAddress(M)}`);
  for (const [name, sig] of [["create_mandate", createSig], ["authorize_bid", authSig], ["settle_lot", settleSig], ["revoke + withdraw", cleanupSig]]) {
    console.log(`  ${name.padEnd(18)} ${explorerTx(sig)}`);
  }
}

main().catch((e) => {
  console.error(`\nFAILED: ${(e as Error).message}`);
  process.exit(1);
});
