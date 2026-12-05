// The auction's fee table (API.md, GET /fees/quote). The bands are the knowledge base's
// auction_fee_rule seed (apps/agent/src/autobroker/kb/fixtures/kb.json), a hand-made mock
// schedule rather than real prices. Using the same table means an invoice equals the agent's own
// fee estimate. Fee = flat + bid × pct, rounded half up, as the agent computes it.
import { centsToBaseUnits, mulDiv, type FeeQuote } from "@autobroker/shared";

interface FeeBand {
  fromCents: number;
  toCents: number | null; // inclusive; null = no upper bound
  flatCents: number;
  pctBps: number;         // basis points: 250 = 2.5 %
}

export const FEE_BANDS: readonly FeeBand[] = [
  { fromCents: 0, toCents: 49_999, flatCents: 9_900, pctBps: 0 },
  { fromCents: 50_000, toCents: 149_999, flatCents: 20_000, pctBps: 200 },
  { fromCents: 150_000, toCents: 299_999, flatCents: 35_000, pctBps: 250 },
  { fromCents: 300_000, toCents: 599_999, flatCents: 50_000, pctBps: 300 },
  { fromCents: 600_000, toCents: 999_999, flatCents: 60_000, pctBps: 350 },
  { fromCents: 1_000_000, toCents: null, flatCents: 30_000, pctBps: 650 },
];

export function auctionFeeUsd(bidUsd: number): number {
  const band = FEE_BANDS.find((b) => bidUsd >= b.fromCents && (b.toCents === null || bidUsd <= b.toCents));
  if (!band) throw new RangeError(`no fee band for ${bidUsd}`);
  return band.flatCents + mulDiv(bidUsd, band.pctBps, 10_000, "nearest");
}

export function quoteFees(bidUsd: number, brokerFeeUsd: number): FeeQuote {
  const auctionFee = auctionFeeUsd(bidUsd);
  const totalUsd = bidUsd + auctionFee + brokerFeeUsd;
  return {
    bidUsd,
    auctionFeeUsd: auctionFee,
    brokerFeeUsd,
    totalUsd,
    totalBaseUnits: centsToBaseUnits(totalUsd).toString(),
  };
}
