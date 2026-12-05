// Chain mock mode (API.md §9): mandates come from a fixture, so the agent can be built without
// devnet. Signature checks still run with the real agent key. Also used by the tests, which set
// mandates and BidAuths directly.
import { readFileSync } from "node:fs";
import type { Rail } from "@autobroker/shared";
import type { BidAuthInfo, Chain, ExpectedSettlement, MandateInfo, SettlementCheck } from "./types.js";

const key = (mandate: string, lotId: string) => `${mandate}|${lotId}`;

export class MockChain implements Chain {
  readonly mode = "mock" as const;
  readonly mandates = new Map<string, MandateInfo>();
  /** Explicit BidAuths; null = none. Without an entry the fixture rule below applies. */
  readonly bidAuths = new Map<string, BidAuthInfo | null>();
  /** Every merchant release, in order (for tests). */
  readonly releases: { mandate: string; lotId: string; sig: string }[] = [];
  /** Every merchant record_refund, in order (for tests). */
  readonly refunds: { mandate: string; amount: bigint; sig: string }[] = [];
  private seq = 0;

  constructor(
    readonly merchant: string,
    readonly merchantTokenAccount: string,
    readonly mint: string,
  ) {}

  setBidAuth(mandate: string, lotId: string, auth: BidAuthInfo | null): void {
    this.bidAuths.set(key(mandate, lotId), auth);
  }

  async getMandate(address: string): Promise<MandateInfo | null> {
    const m = this.mandates.get(address);
    return m ? { ...m } : null;
  }

  async getBidAuth(mandate: string, lotId: string): Promise<BidAuthInfo | null> {
    const k = key(mandate, lotId);
    if (this.bidAuths.has(k)) {
      const a = this.bidAuths.get(k);
      return a ? { ...a } : null;
    }
    // API.md §9: the BidAuth check passes when the amount needed is at most the mandate's maxPerLot.
    const m = this.mandates.get(mandate);
    return m ? { amount: m.maxPerLot, status: "active" } : null;
  }

  async releaseBid(mandate: string, lotId: string): Promise<string | null> {
    const auth = await this.getBidAuth(mandate, lotId);
    if (!auth || auth.status !== "active") return null;
    this.bidAuths.set(key(mandate, lotId), { ...auth, status: "released" });
    const sig = `mock_release_${++this.seq}`;
    this.releases.push({ mandate, lotId, sig });
    return sig;
  }

  async recordRefund(mandate: string, amount: bigint): Promise<string> {
    const m = this.mandates.get(mandate);
    if (m) m.spent = m.spent > amount ? m.spent - amount : 0n;
    const sig = `mock_refund_${++this.seq}`;
    this.refunds.push({ mandate, amount, sig });
    return sig;
  }

  /** API.md §9: pay_order accepts any txSig starting with mock_. */
  async checkSettlement(txSig: string, _expected: ExpectedSettlement): Promise<SettlementCheck> {
    return txSig.startsWith("mock_") ? { ok: true } : { ok: false, reason: "TX_FAILED" };
  }

  /**
   * Loads fixtures/chain.json. "$AGENT", "$MERCHANT" and "$TEST_USDC_MINT" in it are replaced by
   * the keys this process runs with, so the fixture's mandates name your own agent key.
   */
  static fromFixture(
    path: string,
    keys: { agent: string; merchant: string; merchantTokenAccount: string; mint: string },
  ): MockChain {
    const chain = new MockChain(keys.merchant, keys.merchantTokenAccount, keys.mint);
    const vars: Record<string, string> = { $AGENT: keys.agent, $MERCHANT: keys.merchant, $TEST_USDC_MINT: keys.mint };
    const sub = (v: string) => vars[v] ?? v;
    const fixture = JSON.parse(readFileSync(path, "utf8")) as { mandates: Record<string, unknown>[] };
    for (const raw of fixture.mandates) {
      const m: MandateInfo = {
        address: String(raw.address),
        user: sub(String(raw.user)),
        agent: sub(String(raw.agent)),
        merchant: sub(String(raw.merchant)),
        mint: sub(String(raw.mint)),
        rail: raw.rail as Rail,
        totalCap: BigInt(raw.totalCap as string),
        maxPerLot: BigInt(raw.maxPerLot as string),
        spent: BigInt((raw.spent as string) ?? "0"),
        reserved: BigInt((raw.reserved as string) ?? "0"),
        maxLots: Number(raw.maxLots),
        lotsWon: Number(raw.lotsWon ?? 0),
        expiresAt: Number(raw.expiresAt),
        revoked: Boolean(raw.revoked),
      };
      chain.mandates.set(m.address, m);
    }
    return chain;
  }
}
