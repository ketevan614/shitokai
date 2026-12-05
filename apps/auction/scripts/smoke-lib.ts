// Shared by the devnet smoke scripts: keys, signed calls, admin calls, and the on-chain steps.
// Devnet and test tokens only.
import { resolve } from "node:path";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  BN, bidPda, explorerTx, loadKeypair, lotIdHash, mandatePda, mandateVault, send, vaultAddress, type SendResult,
} from "@autobroker/program/client";
import { DEFAULT_TEST_USDC_MINT, loadDotEnv, REPO_ROOT } from "../src/config.js";
import { loadAgentKey, signedHeaders } from "../src/signing.js";

loadDotEnv();
export const BASE = process.env.AUCTION_URL || "http://localhost:4000";
export const RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const ADMIN = process.env.AUCTION_ADMIN_TOKEN;
export const USDC = 1_000_000n;
export const WEBHOOK = "http://localhost:4100/webhooks/auction";

if (!/devnet|localhost|127\.0\.0\.1/.test(RPC)) throw new Error(`Refusing ${RPC}: devnet or localhost only.`);
if (!ADMIN) throw new Error("Set AUCTION_ADMIN_TOKEN (the same value the auction runs with) to end the lot early.");

export const user = loadKeypair(resolve(REPO_ROOT, process.env.USER_KEYPAIR_PATH || "keys/user-keypair.json"));
const agentPath = resolve(REPO_ROOT, process.env.AGENT_KEYPAIR_PATH || "keys/agent-keypair.json");
export const agent = loadKeypair(agentPath);
const agentKey = loadAgentKey(agentPath);
export const mint = new PublicKey(process.env.TEST_USDC_MINT || DEFAULT_TEST_USDC_MINT);
export const conn = new Connection(RPC, "confirmed");
export const program = mandateVault(conn);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A call signed with the agent key (API.md §2). */
export async function api(method: string, path: string, body?: unknown, mandate?: string) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const res = await fetch(BASE + path, {
    method,
    body: raw || undefined,
    headers: { ...signedHeaders(agentKey, method, path, raw, mandate), ...(raw ? { "Content-Type": "application/json" } : {}) },
  });
  return { status: res.status, json: (await res.json()) as any };
}

export async function admin(path: string, body: unknown = {}) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "X-Admin-Token": ADMIN!, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<any>;
}

export function expect(ok: boolean, what: string, got?: unknown): void {
  if (!ok) throw new Error(`${what}; got ${JSON.stringify(got)}`);
  console.log(`   ok: ${what}`);
}

export function onChain(r: SendResult): string {
  console.log(`   ${r.ok ? "ok" : `FAILED ${r.errorName ?? ""}`}  ${r.signature ? explorerTx(r.signature) : "(not landed)"}`);
  if (!r.ok) throw new Error(r.logs.join("\n"));
  return r.signature;
}

/** The auction must run on devnet; returns its merchant key. */
export async function devnetMerchant(): Promise<PublicKey> {
  const health = (await (await fetch(`${BASE}/healthz`)).json()) as any;
  if (health.chain !== "devnet") throw new Error("The auction must run with AUCTION_CHAIN_MODE=devnet.");
  return new PublicKey(health.merchant);
}

/** The lot, reseeded first if it is not fresh enough for a smoke run. */
export async function freshLot(lotId: string): Promise<any> {
  let lot = (await api("GET", `/api/lots/${lotId}`)).json;
  if (lot.status !== "open" || lot.endsInMs < 60_000 || lot.bidCount > 0) {
    await admin("/api/admin/reset");
    lot = (await api("GET", `/api/lots/${lotId}`)).json;
  }
  return lot;
}

/** create_mandate signed by the user; the Solana rail deposits totalCap into the vault. */
export async function createMandate(
  rail: "solana" | "tbc", merchant: PublicKey, totalCapUsdc: bigint, maxPerLotUsdc: bigint, maxLots: number,
): Promise<{ mandate: PublicKey; vault: PublicKey; sig: string }> {
  const mandateId = BigInt(Date.now());
  const mandate = mandatePda(user.publicKey, mandateId);
  const vault = vaultAddress(mandate, mint);
  const ix = await program.methods
    .createMandate({
      mandateId: new BN(mandateId.toString()),
      rail: rail === "solana" ? { solana: {} } : { tbc: {} },
      agent: agent.publicKey,
      merchant,
      totalCap: new BN((totalCapUsdc * USDC).toString()),
      maxPerLot: new BN((maxPerLotUsdc * USDC).toString()),
      maxLots,
      expiresAt: new BN(Math.floor(Date.now() / 1000) + 3600),
    })
    .accountsPartial({
      user: user.publicKey, mandate, mint, userToken: getAssociatedTokenAddressSync(mint, user.publicKey), vault,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .instruction();
  return { mandate, vault, sig: onChain(await send(conn, [ix], [user])) };
}

/** authorize_bid signed by the agent. */
export async function authorizeBid(mandate: PublicKey, lotId: string, amountBaseUnits: string): Promise<string> {
  const ix = await program.methods
    .authorizeBid(lotIdHash(lotId), new BN(amountBaseUnits))
    .accountsPartial({ agent: agent.publicKey, mandate, bidAuth: bidPda(mandate, lotId), systemProgram: SystemProgram.programId })
    .instruction();
  return onChain(await send(conn, [ix], [agent]));
}

/** settle_lot signed by the agent, for the invoice (Solana rail: vault -> merchant; card rail: no tokens). */
export async function settleLot(mandate: PublicKey, vault: PublicKey, lotId: string, invoice: any): Promise<string> {
  const ix = await program.methods
    .settleLot(new BN(invoice.totalBaseUnits), Array.from(Buffer.from(invoice.paymentRef, "hex")))
    .accountsPartial({
      agent: agent.publicKey, mandate, bidAuth: bidPda(mandate, lotId), mint, vault,
      merchantToken: new PublicKey(invoice.merchantTokenAccount), tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return onChain(await send(conn, [ix], [agent]));
}

/** Ends the lot 2 s from now (admin) and waits for the bid to be decided. */
export async function endAndWait(lotId: string, bid: any, mandate: string): Promise<any> {
  await admin(`/api/admin/lots/${lotId}/end-in`, { seconds: 2 });
  for (let i = 0; i < 30 && bid.status === "leading"; i++) {
    await sleep(1000);
    bid = (await api("GET", `/api/bids/${bid.bidId}`, undefined, mandate)).json;
  }
  return bid;
}

/** pay_order, retried while the transaction is not confirmed yet. */
export async function payOrder(orderId: string, txSig: string, mandate: string) {
  let res = await api("POST", `/api/orders/${orderId}/pay`, { txSig }, mandate);
  for (let i = 0; i < 10 && res.json.error?.code === "PAYMENT_TX_NOT_FOUND"; i++) {
    await sleep(2000);
    res = await api("POST", `/api/orders/${orderId}/pay`, { txSig }, mandate);
  }
  return res;
}

/**
 * The user approves the card hold on its payment page (the TBC emulator's by default), pressing the
 * test card that works. The auction hears of it by TBC's callback, so this waits for "active".
 */
export async function approveHold(approvalUrl: string, mandate: string): Promise<any> {
  const res = await fetch(approvalUrl, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "action=approve",
  });
  expect(res.ok, `payment page ${new URL(approvalUrl).pathname}: approved with the test card`, res.status);
  let reg: any;
  for (let i = 0; i < 50; i++) {
    reg = (await api("GET", `/api/mandates/${mandate}`, undefined, mandate)).json;
    if (reg.status === "active") break;
    await sleep(200);
  }
  expect(reg.status === "active", "registration active (mandate.ready)", reg);
  return reg;
}
