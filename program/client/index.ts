// TypeScript client for the Mandate Vault program (web3.js 1.x, @anchor-lang/core 1.2.2).
// Used by the devnet scripts and by the auction to verify payments (apps/auction/API.md, pay_order).
//
//   import { mandateVault, mandatePda, getLotSettled } from "@autobroker/program/client";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as anchor from "@anchor-lang/core";
import { EventParser, Program } from "@anchor-lang/core";

// Node 22 does not see BN among the package's named exports when it loads the CommonJS build
// (it is defined through a getter), so take it from the default export when it is missing there.
type AnchorBN = typeof import("@anchor-lang/core").BN;
const BN: AnchorBN = (anchor as { BN?: AnchorBN }).BN ?? (anchor as unknown as { default: { BN: AnchorBN } }).default.BN;
type BN = InstanceType<AnchorBN>;
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  Connection, Keypair, PublicKey, Transaction, type TransactionInstruction,
} from "@solana/web3.js";
import idlJson from "../idl/mandate_vault.json" with { type: "json" };
import type { MandateVault } from "../idl/mandate_vault.js";

export type { MandateVault };
export { BN };
export const IDL = idlJson as MandateVault;
export const PROGRAM_ID = new PublicKey(IDL.address);
export const MANDATE_SEED = "mandate";
export const BID_SEED = "bid";

/** A program handle for building instructions, fetching accounts and decoding events. */
export function mandateVault(connection: Connection): Program<MandateVault> {
  return new Program<MandateVault>(IDL, { connection });
}

export function loadKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

// ------------------------------------------------------------------ hashes and addresses

/** sha256(utf8(lotId)); same as packages/shared lotIdHash. */
export function lotIdHash(lotId: string): number[] {
  return Array.from(createHash("sha256").update(lotId, "utf8").digest());
}

/** sha256(utf8(orderId)); same as packages/shared paymentRef. */
export function paymentRef(orderId: string): number[] {
  return Array.from(createHash("sha256").update(orderId, "utf8").digest());
}

export function mandatePda(user: PublicKey, mandateId: bigint): PublicKey {
  const id = Buffer.alloc(8);
  id.writeBigUInt64LE(mandateId);
  return PublicKey.findProgramAddressSync([Buffer.from(MANDATE_SEED), user.toBuffer(), id], PROGRAM_ID)[0];
}

export function bidPda(mandate: PublicKey, lotId: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(BID_SEED), mandate.toBuffer(), Buffer.from(lotIdHash(lotId))],
    PROGRAM_ID,
  )[0];
}

/** The vault is the mandate PDA's associated token account. */
export function vaultAddress(mandate: PublicKey, mint: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, mandate, true);
}

// ------------------------------------------------------------------ sending

export interface SendResult {
  signature: string;
  ok: boolean;
  /** Program error name from the IDL (for example "OverPerLot"), when the program rejected it. */
  errorName?: string;
  errorCode?: number;
  logs: string[];
}

/**
 * Sends and confirms. With `land: true` the transaction skips preflight so even a rejected one
 * lands on chain and has a signature you can open in Explorer (the demo's failure scenario).
 * Otherwise a rejected transaction fails in simulation and never lands.
 */
export async function send(
  connection: Connection,
  ixs: TransactionInstruction[],
  signers: Keypair[],
  opts: { land?: boolean } = {},
): Promise<SendResult> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0].publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(...signers);
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: !!opts.land });
  } catch (e) {
    const logs: string[] = (e as { logs?: string[] }).logs ?? [];
    return { signature: "", ok: false, logs, ...programError(logs) };
  }
  try {
    await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  } catch {
    // web3.js 1.x rejects with the raw error (e.g. { InstructionError: [0, { Custom: 6000 }] })
    // when the transaction had already failed by the time it checked. The result is read below.
  }
  const info = await fetchTransaction(connection, signature);
  if (!info?.meta) return { signature, ok: false, logs: [], errorName: "NotConfirmed" };
  const logs = info.meta.logMessages ?? [];
  if (!info.meta.err) return { signature, ok: true, logs };
  return { signature, ok: false, logs, ...programError(logs) };
}

/** getTransaction can return null for a moment after confirmation; retry for up to ~10 s. */
async function fetchTransaction(connection: Connection, signature: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const info = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (info) return info;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

/** Reads "Error Code: OverPerLot. Error Number: 6000." from Anchor's logs. */
function programError(logs: string[]): { errorName?: string; errorCode?: number } {
  for (const line of logs) {
    const m = /Error Code: (\w+)\. Error Number: (\d+)\./.exec(line);
    if (m) return { errorName: m[1], errorCode: Number(m[2]) };
  }
  return {};
}

// ------------------------------------------------------------------ verifying a payment

export interface LotSettled {
  mandate: PublicKey;
  lotIdHash: number[];
  finalAmount: BN;
  paymentRef: number[];
  merchant: PublicKey;
  rail: { solana: Record<string, never> } | { tbc: Record<string, never> };
}

/**
 * Finds the LotSettled event in a confirmed transaction. Returns null when the transaction is
 * missing, failed, or did not settle a lot in this program. The caller then compares every field
 * with the order (API.md, pay_order).
 */
export async function getLotSettled(connection: Connection, signature: string): Promise<LotSettled | null> {
  const info = await fetchTransaction(connection, signature);
  if (!info?.meta || info.meta.err) return null;
  return lotSettledEvents(mandateVault(connection), info.meta.logMessages ?? [])[0] ?? null;
}

/** Every LotSettled event this program emitted in a transaction's logs, in order. */
export function lotSettledEvents(program: Program<MandateVault>, logs: string[]): LotSettled[] {
  const parser = new EventParser(program.programId, program.coder);
  const out: LotSettled[] = [];
  for (const event of parser.parseLogs(logs)) {
    if (event.name === "lotSettled" || event.name === "LotSettled") out.push(event.data as unknown as LotSettled);
  }
  return out;
}

export function explorerTx(signature: string, cluster = "devnet"): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}

export function explorerAddress(address: PublicKey | string, cluster = "devnet"): string {
  return `https://explorer.solana.com/address/${address.toString()}?cluster=${cluster}`;
}
