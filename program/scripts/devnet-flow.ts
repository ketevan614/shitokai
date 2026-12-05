// One real devnet run of the mandate flow, for the Solana Track submission (Explorer links) and
// as a smoke test after deploy. Run setup-devnet.ts and `anchor deploy` first.
//
//   pnpm --filter @autobroker/program flow:devnet
//
// 1. user creates a mandate: cap 10,000 test USDC, 8,000 per lot, 2 lots, 2 hours
// 2. agent authorizes a bid of 6,063 on a lot                         -> success
// 3. agent tries 9,000 on another lot (over per-lot)                   -> lands and FAILS: OverPerLot
// 4. agent settles the first lot for 6,000; vault -> merchant          -> LotSettled event
// 5. agent anchors an audit-log hash                                   -> success
// Devnet only. Test tokens only.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { TOKEN_PROGRAM_ID, getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  BN, PROGRAM_ID, bidPda, explorerAddress, explorerTx, getLotSettled, loadKeypair, lotIdHash,
  mandatePda, mandateVault, paymentRef, send, vaultAddress, type SendResult,
} from "../client/index.js";

const RPC = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
if (!RPC.includes("devnet") && !RPC.includes("localhost") && !RPC.includes("127.0.0.1")) {
  throw new Error(`Refusing to run against ${RPC}: devnet or localhost only.`);
}
const KEYS = fileURLToPath(new URL("../../keys/", import.meta.url));
const USDC = 1_000_000n;
const usdc = (n: number) => new BN((BigInt(n) * USDC).toString());

function report(step: string, r: SendResult, expectError?: string) {
  const link = r.signature ? explorerTx(r.signature) : "(not landed)";
  if (expectError) {
    const good = !r.ok && r.errorName === expectError;
    console.log(`${good ? "OK  " : "BAD "} ${step}: rejected with ${r.errorName ?? "?"} (expected ${expectError})\n     ${link}`);
    if (!good) throw new Error(`${step}: expected ${expectError}\n${r.logs.join("\n")}`);
  } else {
    console.log(`${r.ok ? "OK  " : "BAD "} ${step}\n     ${link}`);
    if (!r.ok) throw new Error(`${step} failed: ${r.errorName ?? ""}\n${r.logs.join("\n")}`);
  }
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const user = loadKeypair(`${KEYS}user-keypair.json`);
  const agent = loadKeypair(`${KEYS}agent-keypair.json`);
  const merchant = loadKeypair(`${KEYS}merchant-keypair.json`);
  const mint = process.env.TEST_USDC_MINT
    ? new PublicKey(process.env.TEST_USDC_MINT)
    : loadKeypair(`${KEYS}test-usdc-mint-keypair.json`).publicKey;
  if (!(await conn.getAccountInfo(PROGRAM_ID))) {
    throw new Error(`Program ${PROGRAM_ID.toBase58()} is not deployed here. Run: anchor deploy --provider.cluster devnet`);
  }

  const program = mandateVault(conn);
  const runId = Date.now();
  const mandateId = BigInt(runId);
  const mandate = mandatePda(user.publicKey, mandateId);
  const vault = vaultAddress(mandate, mint);
  const userToken = getAssociatedTokenAddressSync(mint, user.publicKey);
  const merchantToken = getAssociatedTokenAddressSync(mint, merchant.publicKey);
  const lotA = `LOT-DEMO-${runId}-A`;
  const lotB = `LOT-DEMO-${runId}-B`;
  const orderA = `ORD-DEMO-${runId}-A`;
  const merchantBefore = (await getAccount(conn, merchantToken)).amount;

  console.log(`Program  ${explorerAddress(PROGRAM_ID)}\nMandate  ${explorerAddress(mandate)}\n`);

  // 1. Mandate (user signs; 10,000 test USDC moves into the vault).
  const expiresAt = Math.floor(Date.now() / 1000) + 2 * 3600;
  const create = await program.methods
    .createMandate({
      mandateId: new BN(mandateId.toString()),
      rail: { solana: {} },
      agent: agent.publicKey,
      merchant: merchant.publicKey,
      totalCap: usdc(10_000),
      maxPerLot: usdc(8_000),
      maxLots: 2,
      expiresAt: new BN(expiresAt),
    })
    .accountsPartial({
      user: user.publicKey, mandate, mint, userToken, vault,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .instruction();
  report("1. create_mandate (user): cap 10,000, per lot 8,000, 2 lots", await send(conn, [create], [user]));

  // 2. Bid inside the limits.
  const authA = await program.methods
    .authorizeBid(lotIdHash(lotA), usdc(6_063))
    .accountsPartial({ agent: agent.publicKey, mandate, bidAuth: bidPda(mandate, lotA), systemProgram: SystemProgram.programId })
    .instruction();
  report(`2. authorize_bid (agent): ${lotA} up to 6,063`, await send(conn, [authA], [agent]));

  // 3. Failure scenario: over the per-lot limit. Lands on chain so Explorer shows the rejection.
  const authB = await program.methods
    .authorizeBid(lotIdHash(lotB), usdc(9_000))
    .accountsPartial({ agent: agent.publicKey, mandate, bidAuth: bidPda(mandate, lotB), systemProgram: SystemProgram.programId })
    .instruction();
  report(`3. authorize_bid (agent): ${lotB} up to 9,000`, await send(conn, [authB], [agent], { land: true }), "OverPerLot");

  // 4. Settle the won lot: 6,000 from the vault to the merchant.
  const settle = await program.methods
    .settleLot(usdc(6_000), paymentRef(orderA))
    .accountsPartial({
      agent: agent.publicKey, mandate, bidAuth: bidPda(mandate, lotA), mint, vault,
      merchantToken, tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  const settled = await send(conn, [settle], [agent]);
  report(`4. settle_lot (agent): ${lotA} for 6,000, payment_ref = sha256(${orderA})`, settled);

  const event = await getLotSettled(conn, settled.signature);
  if (!event) throw new Error("LotSettled event not found");
  const checks = {
    mandate: event.mandate.equals(mandate),
    lotIdHash: Buffer.from(event.lotIdHash).equals(Buffer.from(lotIdHash(lotA))),
    finalAmount: event.finalAmount.eq(usdc(6_000)),
    paymentRef: Buffer.from(event.paymentRef).equals(Buffer.from(paymentRef(orderA))),
    merchant: event.merchant.equals(merchant.publicKey),
    rail: "solana" in event.rail,
  };
  console.log(`     LotSettled checks: ${JSON.stringify(checks)}`);
  if (Object.values(checks).includes(false)) throw new Error("LotSettled does not match the order");

  // 5. Audit root.
  const root = Array.from(createHash("sha256").update(`audit-${runId}`).digest());
  const audit = await program.methods.setAuditRoot(root).accountsPartial({ agent: agent.publicKey, mandate }).instruction();
  report("5. set_audit_root (agent)", await send(conn, [audit], [agent]));

  const m = await program.account.mandate.fetch(mandate);
  const merchantAfter = (await getAccount(conn, merchantToken)).amount;
  console.log(`
Mandate now: spent ${m.spent.toString()} reserved ${m.reserved.toString()} lots_won ${m.lotsWon} (base units)
Vault holds ${(await getAccount(conn, vault)).amount} base units; merchant received ${merchantAfter - merchantBefore}.
Done. Put the links above in the Superteam Earn submission.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
