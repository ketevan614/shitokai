// The real Mandate Vault program on devnet. Reads Mandate and BidAuth accounts, sends the
// merchant's release_bid, and checks the agent's settle_lot transactions for pay_order.
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import {
  BN, bidPda, lotSettledEvents, mandateVault, PROGRAM_ID, send, vaultAddress,
} from "@autobroker/program/client";
import { AuctionError, invalid } from "../errors.js";
import {
  judgeSettlement, type BidAuthInfo, type BidAuthStatus, type Chain, type ExpectedSettlement,
  type MandateInfo, type SettlementCheck,
} from "./types.js";

type Numberish = { toString(): string };
const big = (v: Numberish) => BigInt(v.toString());
const num = (v: Numberish) => Number(v.toString());
const hex = (bytes: number[] | Uint8Array) => Buffer.from(bytes).toString("hex");
const variant = (v: object) => Object.keys(v)[0];

function toPubkey(address: string): PublicKey | null {
  try {
    return new PublicKey(address);
  } catch {
    return null;
  }
}

function unavailable(e: unknown): AuctionError {
  return new AuctionError("CHAIN_UNAVAILABLE", `devnet RPC failed: ${(e as Error)?.message ?? e}`);
}

export class DevnetChain implements Chain {
  readonly mode = "devnet" as const;
  readonly merchant: string;
  readonly merchantTokenAccount: string;
  private readonly connection: Connection;
  private readonly program: ReturnType<typeof mandateVault>;

  constructor(
    rpcUrl: string,
    private readonly merchantKey: Keypair,
    readonly mint: string,
    private readonly log: (msg: string) => void = console.warn,
  ) {
    this.connection = new Connection(rpcUrl, "confirmed");
    this.program = mandateVault(this.connection);
    this.merchant = merchantKey.publicKey.toBase58();
    this.merchantTokenAccount = getAssociatedTokenAddressSync(new PublicKey(mint), merchantKey.publicKey).toBase58();
  }

  private async programAccount(pk: PublicKey) {
    let info;
    try {
      info = await this.connection.getAccountInfo(pk, "confirmed");
    } catch (e) {
      throw unavailable(e);
    }
    return info && info.owner.equals(PROGRAM_ID) ? info : null;
  }

  async getMandate(address: string): Promise<MandateInfo | null> {
    const pk = toPubkey(address);
    const info = pk && (await this.programAccount(pk));
    if (!info) return null;
    let m;
    try {
      m = this.program.coder.accounts.decode("mandate", info.data);
    } catch {
      return null; // a program account, but not a Mandate
    }
    return {
      address,
      user: m.user.toBase58(),
      agent: m.agent.toBase58(),
      merchant: m.merchant.toBase58(),
      mint: m.mint.toBase58(),
      rail: variant(m.rail) === "tbc" ? "tbc" : "solana",
      totalCap: big(m.totalCap),
      maxPerLot: big(m.maxPerLot),
      spent: big(m.spent),
      reserved: big(m.reserved),
      maxLots: num(m.maxLots),
      lotsWon: num(m.lotsWon),
      expiresAt: num(m.expiresAt),
      revoked: Boolean(m.revoked),
    };
  }

  async getBidAuth(mandate: string, lotId: string): Promise<BidAuthInfo | null> {
    const pk = toPubkey(mandate);
    const info = pk && (await this.programAccount(bidPda(pk, lotId)));
    if (!info) return null;
    let b;
    try {
      b = this.program.coder.accounts.decode("bidAuth", info.data);
    } catch {
      return null;
    }
    return { amount: big(b.amount), status: variant(b.status) as BidAuthStatus };
  }

  async releaseBid(mandate: string, lotId: string): Promise<string | null> {
    const auth = await this.getBidAuth(mandate, lotId);
    if (!auth || auth.status !== "active") return null;
    const mandatePk = new PublicKey(mandate);
    const ix = await this.program.methods
      .releaseBid()
      .accountsPartial({ authority: this.merchantKey.publicKey, mandate: mandatePk, bidAuth: bidPda(mandatePk, lotId) })
      .instruction();
    const res = await send(this.connection, [ix], [this.merchantKey]);
    if (!res.ok) {
      this.log(`release_bid ${mandate} ${lotId} failed: ${res.errorName ?? "unknown error"}`);
      return null;
    }
    return res.signature;
  }

  async recordRefund(mandate: string, amount: bigint): Promise<string> {
    const mandatePk = new PublicKey(mandate);
    const mint = new PublicKey(this.mint);
    const ix = await this.program.methods
      .recordRefund(new BN(amount.toString()))
      .accountsPartial({
        merchant: this.merchantKey.publicKey, mandate: mandatePk, mint, vault: vaultAddress(mandatePk, mint),
        merchantToken: new PublicKey(this.merchantTokenAccount), tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    let res;
    try {
      res = await send(this.connection, [ix], [this.merchantKey]);
    } catch (e) {
      throw unavailable(e);
    }
    if (!res.ok) throw new Error(`record_refund ${mandate} failed: ${res.errorName ?? "unknown error"}`);
    return res.signature;
  }

  async checkSettlement(txSig: string, expected: ExpectedSettlement): Promise<SettlementCheck> {
    let bytes: Uint8Array | null = null;
    try {
      bytes = bs58.decode(txSig);
    } catch {
      bytes = null;
    }
    if (bytes?.length !== 64) throw invalid(["txSig"], "txSig is not a Solana transaction signature");
    let tx;
    try {
      tx = await this.connection.getTransaction(txSig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    } catch (e) {
      throw unavailable(e);
    }
    if (!tx?.meta) return { ok: false, notFound: true };
    const logs = tx.meta.logMessages ?? [];
    const failed = tx.meta.err !== null;
    const events = failed ? [] : lotSettledEvents(this.program, logs).map((e) => ({
      mandate: e.mandate.toBase58(),
      lotIdHash: hex(e.lotIdHash),
      paymentRef: hex(e.paymentRef),
      finalAmount: big(e.finalAmount),
      merchant: e.merchant.toBase58(),
    }));
    const programInvoked = logs.some((l) => l.startsWith(`Program ${PROGRAM_ID.toBase58()} invoke`));
    return judgeSettlement({ failed, programInvoked, events }, expected);
  }
}
