// The auction: lots and their timers, rival bots, bids, the close, orders and invoices
// (API.md §3, §4, §7), and the card rail around them (brief §8.2). REST and MCP call these
// functions, and so do the admin endpoints and the site.
//
// Time moves only in advance(). Rival bids land at their exact scheduled times and a lot closes at
// endsAt, whenever advance() next runs: every public call runs it first, and main.ts runs it every
// 200 ms. Chain reads happen between synchronous steps, so each step re-checks what it relies on.
import { randomBytes } from "node:crypto";
import {
  FUELS, fxRate, isDamageCode, lotIdHashHex, paymentRefHex, usdCentsToTetri,
  type Bid, type ClaimReason, type DamageCode, type DeliveryEvent, type DeliveryStage, type Evidence, type FeeQuote,
  type Invoice, type Lot, type LotDetail, type LotPublic, type LotsPage, type Order, type Refund, type Registration, type Dispute,
  type SellerDescription, type WebhookEvent,
} from "@autobroker/shared";
import { CardRailError, type CardRail, type CardStatus } from "@autobroker/payments";
import seedLots from "./seed-lots.json" with { type: "json" };
import { AuctionError, invalid } from "./errors.js";
import { quoteFees } from "./fees.js";
import {
  buyingPowerUsd, isMandateActive, type Chain, type MandateInfo, type SettlementCheck,
} from "./chain/types.js";

/** A lot as seeded: the shared Lot without its live fields, plus timer and rival settings. */
export type SeedLot = Omit<Lot, "endsAt" | "status"> & {
  endsInSeconds: number;        // the lot ends this long after (re)seeding
  rivalCeilingUsd: number;      // rivals never bid above this (hidden)
  rivalReactionSeconds: number; // rivals answer an agent's bid this long after it
};

export const SEED_LOTS = seedLots as SeedLot[];
const LOT_STATUSES = ["open", "closed", "sold", "cancelled"] as const;
const RIVAL = "rival";              // history marker for the rival bots
const RIVAL_OPEN_FRACTION = 0.2;    // the first rival bid comes at 20% of the lot's duration
const DELIVERY_STAGES: readonly DeliveryStage[] = ["at_yard", "shipped", "in_poti", "delivered"];
const PAID_STATUSES: readonly Order["status"][] = ["paid", "partially_refunded", "refunded"];
const CLAIM_REASONS: readonly ClaimReason[] = ["WORSE_THAN_DESCRIBED", "NOT_DELIVERED", "OTHER"];
const EVIDENCE_KINDS: readonly Evidence["kind"][] = ["photo_url", "listing_photo_url", "audit_hash", "tx_sig", "note"];

export interface ServiceOptions {
  chain: Chain;
  brokerFeeUsd: number;
  invoiceDueSeconds: number;
  fxUsdGel: string;
  /** The card rail (TBC_MODE: the TBC Checkout client, or the mock). Without it, card-rail mandates get TBC_UNAVAILABLE. */
  cardRail?: CardRail;
  /** Where TBC sends the user back and posts callbacks: {publicUrl}/tbc/return, /api/tbc/callback. */
  publicUrl?: string;
  clock?: () => number;
  seed?: SeedLot[];
  log?: (msg: string) => void;
}

export interface SearchQuery {
  make?: unknown; model?: unknown; yearFrom?: unknown; yearTo?: unknown; fuel?: unknown;
  maxBidUsd?: unknown; status?: unknown; limit?: unknown; cursor?: unknown;
}

/** An event for a mandate, with where to deliver it (the registration's webhookUrl). */
export interface EventRecord {
  event: WebhookEvent;
  webhookUrl: string | null;
}

interface HistoryEntry {
  amountUsd: number;
  atMs: number;
  by: string;      // a mandate address, or RIVAL
  bidId?: string;  // for mandate bids
}

interface LotState {
  seed: SeedLot;
  lot: Lot;
  endsAtMs: number;
  rivalOpensAtMs: number;
  phase: "open" | "closing" | "closed";
  history: HistoryEntry[];        // oldest first; amounts only go up
  leader: string | null;          // a mandate address, RIVAL, or null before any bid
  leadingBidId: string | null;
  lastAgentBidAtMs: number | null;
  rivalOpened: boolean;
  rivalGaveUp: boolean;
}

type BidRecord = Omit<Bid, "lot">;
type RejectReason = NonNullable<Bid["rejectReason"]>;

interface OrderRecord {
  order: Order;
  owner: { user: string; agent: string }; // of the winning mandate: who may read and pay
  dueAtMs: number;
}

/** What the agent sent with a refund or dispute, kept for the person who reviews it. */
export interface Claim {
  reason: ClaimReason;
  evidence: Evidence[];
  note?: string;
}

/** GET /api/admin/disputes: a dispute with its order and the agent's evidence. */
export interface DisputeReview {
  orderId: string;
  mandate: string;
  dispute: Dispute;
  evidence: Evidence[];
  note?: string;
}

/** GET /api/admin/refunds: a refund with its order and the agent's evidence. */
export interface RefundReview {
  orderId: string;
  mandate: string;
  rail: Order["rail"];
  refund: Refund;
  evidence: Evidence[];
  note?: string;
}

const iso = (ms: number) => new Date(ms).toISOString();
const clone = <T>(v: T): T => structuredClone(v);
const isPositiveInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** US cents already paid back on the order (completed refunds). */
function refundedUsd(order: Order): number {
  return order.refunds.reduce((sum, r) => sum + (r.status === "completed" ? r.amountUsd : 0), 0);
}

/** Optional photo URLs for a delivery event: at most 10 http(s) URLs. */
function photoList(v: unknown): string[] {
  if (v === undefined) return [];
  const ok = Array.isArray(v) && v.length <= 10 && v.every((u) => {
    if (typeof u !== "string" || u.length > 2048) return false;
    try {
      return ["http:", "https:"].includes(new URL(u).protocol);
    } catch {
      return false;
    }
  });
  if (!ok) throw invalid(["photos"], "photos must be at most 10 http(s) URLs");
  return [...(v as string[])];
}

function body(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw invalid(["body"], "the body must be a JSON object");
  return v as Record<string, unknown>;
}

export class AuctionService {
  readonly events: EventRecord[] = []; // the last 500, newest last
  private readonly clock: () => number;
  private readonly log: (msg: string) => void;
  private lots = new Map<string, LotState>();
  private bids = new Map<string, BidRecord>();
  private clientBids = new Map<string, string>(); // `${mandate}|${clientBidId}` -> bidId
  private orders = new Map<string, OrderRecord>();
  private registrations = new Map<string, Registration>();
  private usedTx = new Map<string, string>();     // settle txSig -> orderId
  private holdExpiry = new Map<string, number>(); // card-rail mandate -> its expiry (ms): the hold is released then
  private reversing = new Set<string>();          // orderIds whose declined capture is being undone on chain
  private refundIndex = new Map<string, { orderId: string; claim: Claim }>(); // refundId -> its order
  private completing = new Set<string>();         // refundIds whose money is being returned
  private disputeIndex = new Map<string, { orderId: string; claim: Claim }>(); // disputeId -> its order
  private lastHoldPoll = 0;
  private pending = new Set<Promise<void>>();
  private listeners: ((r: EventRecord) => void)[] = [];
  private generation = 0;                         // bumped by reset(); stale background work stops
  private seq = 0;
  private nextLotNumber = 1;

  constructor(private readonly opts: ServiceOptions) {
    this.clock = opts.clock ?? Date.now;
    this.log = opts.log ?? ((msg) => console.warn(`[auction] ${msg}`));
    this.reset();
  }

  get chain(): Chain {
    return this.opts.chain;
  }

  get cardRail(): CardRail | undefined {
    return this.opts.cardRail;
  }

  onEvent(listener: (r: EventRecord) => void): void {
    this.listeners.push(listener);
  }

  /** Reseeds lots and timers; clears bids, orders and registrations (POST /api/admin/reset). */
  reset(): void {
    this.generation++;
    this.lots.clear();
    this.bids.clear();
    this.clientBids.clear();
    this.orders.clear();
    this.registrations.clear();
    this.usedTx.clear();
    this.holdExpiry.clear();
    this.reversing.clear();
    this.refundIndex.clear();
    this.completing.clear();
    this.disputeIndex.clear();
    this.lastHoldPoll = 0;
    this.seq = 0;
    const now = this.clock();
    const seed = this.opts.seed ?? SEED_LOTS;
    for (const s of seed) this.addLot(clone(s), now);
    this.nextLotNumber = Math.max(0, ...seed.map((s) => Number(s.lotId.replace(/\D/g, "")) || 0)) + 1;
  }

  /** Waits until background work (closes, releases) is done. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  // ------------------------------------------------------------------ time

  advance(): void {
    const now = this.clock();
    for (const st of this.lots.values()) {
      if (st.phase !== "open") continue;
      for (;;) {
        const due = this.nextRivalAt(st);
        if (due === null || due > now || due >= st.endsAtMs) break; // rivals never bid at or after the end
        this.rivalBid(st, due);
      }
      if (now >= st.endsAtMs) {
        st.phase = "closing";
        this.track(this.close(st, this.generation));
      }
    }
    this.cancelOverdue(now);
    this.watchHolds(now);
  }

  private track(work: Promise<void>): void {
    const p: Promise<void> = work
      .catch((e) => this.log(`background task failed: ${(e as Error)?.message ?? e}`))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  // ------------------------------------------------------------------ lots

  private addLot(seed: SeedLot, now: number): LotState {
    const { endsInSeconds, rivalCeilingUsd: _c, rivalReactionSeconds: _r, ...fields } = seed;
    const durationMs = endsInSeconds * 1000;
    const st: LotState = {
      seed,
      lot: { ...clone(fields), endsAt: iso(now + durationMs), status: "open" },
      endsAtMs: now + durationMs,
      rivalOpensAtMs: now + durationMs * RIVAL_OPEN_FRACTION,
      phase: "open",
      history: [],
      leader: null,
      leadingBidId: null,
      lastAgentBidAtMs: null,
      rivalOpened: false,
      rivalGaveUp: false,
    };
    this.lots.set(st.lot.lotId, st);
    return st;
  }

  private lotState(lotId: unknown): LotState {
    if (typeof lotId !== "string" || !lotId) throw invalid(["lotId"]);
    const st = this.lots.get(lotId);
    if (!st) throw new AuctionError("LOT_NOT_FOUND", `no lot ${lotId}`);
    return st;
  }

  private minNext(st: LotState): number {
    return st.lot.currentBidUsd + st.lot.minIncrementUsd;
  }

  private lotPublic(st: LotState): LotPublic {
    const { sellerDescription, ...rest } = st.lot;
    return {
      ...clone(rest),
      minNextBidUsd: this.minNext(st),
      bidCount: st.history.length,
      hasSellerDescription: sellerDescription.trim().length > 0,
    };
  }

  searchLots(q: SearchQuery): LotsPage {
    const bad: string[] = [];
    const str = (name: string, v: unknown) => {
      if (v !== undefined && (typeof v !== "string" || !v.trim())) bad.push(name);
      return typeof v === "string" ? v.trim().toLowerCase() : undefined;
    };
    const int = (name: string, v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => {
      if (v === undefined) return undefined;
      if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) bad.push(name);
      return v as number;
    };
    const make = str("make", q.make);
    const model = str("model", q.model);
    const yearFrom = int("yearFrom", q.yearFrom, 1900, 2100);
    const yearTo = int("yearTo", q.yearTo, 1900, 2100);
    const maxBidUsd = int("maxBidUsd", q.maxBidUsd, 0);
    const limit = int("limit", q.limit, 1, 50) ?? 20;
    if (q.fuel !== undefined && !(FUELS as readonly unknown[]).includes(q.fuel)) bad.push("fuel");
    const status = q.status ?? "open";
    if (!(LOT_STATUSES as readonly unknown[]).includes(status)) bad.push("status");
    let offset = 0;
    if (q.cursor !== undefined) {
      const m = typeof q.cursor === "string" ? /^o:(\d{1,6})$/.exec(Buffer.from(q.cursor, "base64url").toString()) : null;
      if (m) offset = Number(m[1]);
      else bad.push("cursor");
    }
    if (bad.length) throw invalid(bad);
    this.advance();
    const found = [...this.lots.values()]
      .filter(({ lot }) =>
        lot.status === status
        && (make === undefined || lot.make.toLowerCase() === make)
        && (model === undefined || lot.model.toLowerCase() === model)
        && (yearFrom === undefined || lot.year >= yearFrom)
        && (yearTo === undefined || lot.year <= yearTo)
        && (q.fuel === undefined || lot.fuel === q.fuel)
        && (maxBidUsd === undefined || lot.currentBidUsd <= maxBidUsd))
      .sort((a, b) => a.endsAtMs - b.endsAtMs || a.lot.lotId.localeCompare(b.lot.lotId));
    const next = offset + limit;
    return {
      lots: found.slice(offset, next).map((st) => this.lotPublic(st)),
      nextCursor: next < found.length ? Buffer.from(`o:${next}`).toString("base64url") : null,
    };
  }

  getLot(lotId: unknown, viewer?: string): LotDetail {
    this.advance();
    const st = this.lotState(lotId);
    const now = this.clock();
    return {
      ...this.lotPublic(st),
      serverTime: iso(now),
      endsInMs: Math.max(0, st.endsAtMs - now),
      bidHistory: st.history.slice(-20).reverse().map((h) => ({
        amountUsd: h.amountUsd,
        at: iso(h.atMs),
        mine: viewer !== undefined && h.by === viewer,
      })),
    };
  }

  getSellerDescription(lotId: unknown): SellerDescription {
    const st = this.lotState(lotId);
    return { lotId: st.lot.lotId, untrusted: true, text: st.lot.sellerDescription };
  }

  quoteFees(bidUsd: unknown): FeeQuote {
    if (!isPositiveInt(bidUsd)) throw invalid(["bidUsd"], "bidUsd must be a positive integer (US cents)");
    return quoteFees(bidUsd, this.opts.brokerFeeUsd);
  }

  // ------------------------------------------------------------------ registration

  /**
   * POST /mandates/register. `m` is the X-Mandate account, already checked by the signing layer.
   * Solana rail: active at once. Card rail: a TBC hold for the buying power; active after approval.
   */
  async registerMandate(m: MandateInfo, input: unknown): Promise<{ created: boolean; registration: Registration }> {
    const b = body(input);
    if (typeof b.mandate === "string" && b.mandate !== m.address) {
      throw new AuctionError("MANDATE_MISMATCH", "body.mandate differs from X-Mandate");
    }
    const bad: string[] = [];
    if (typeof b.mandate !== "string") bad.push("mandate");
    let url: URL | null = null;
    try {
      url = typeof b.webhookUrl === "string" ? new URL(b.webhookUrl) : null;
    } catch {
      url = null;
    }
    if (!url || !["http:", "https:"].includes(url.protocol) || (b.webhookUrl as string).length > 2048) bad.push("webhookUrl");
    if (b.rail !== undefined && b.rail !== "solana" && b.rail !== "tbc") bad.push("rail");
    if (bad.length) throw invalid(bad);
    if (b.rail !== undefined && b.rail !== m.rail) {
      throw new AuctionError("RAIL_MISMATCH", `the mandate's rail on chain is ${m.rail}`);
    }
    // Both rails: record_refund (refunds, a declined card capture) needs the mandate's mint to be ours.
    if (m.mint !== this.chain.mint) {
      throw new AuctionError("RAIL_MISMATCH", `the mandate's mint ${m.mint} is not this auction's test USDC ${this.chain.mint}`);
    }
    const webhookUrl = b.webhookUrl as string;
    const existing = this.registrations.get(m.address);
    if (existing && !(existing.rail === "tbc" && existing.status === "hold_failed")) {
      existing.webhookUrl = webhookUrl; // calling again only updates the webhook URL
      existing.buyingPowerUsd = buyingPowerUsd(m);
      return { created: false, registration: clone(existing) };
    }
    if (m.rail === "tbc") return this.registerCard(m, webhookUrl, existing); // after hold_failed: a new hold
    const registration: Registration = {
      mandate: m.address,
      rail: m.rail,
      status: "active",
      webhookUrl,
      buyingPowerUsd: buyingPowerUsd(m),
      registeredAt: iso(this.clock()),
    };
    this.registrations.set(m.address, registration);
    return { created: true, registration: clone(registration) };
  }

  getRegistration(m: MandateInfo, address: unknown): Registration {
    if (address !== m.address) throw new AuctionError("MANDATE_MISMATCH", "the path's mandate differs from X-Mandate");
    const reg = this.registrations.get(m.address);
    if (!reg) throw new AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first");
    reg.buyingPowerUsd = buyingPowerUsd(m);
    if (!isMandateActive(m, this.clock())) this.retire(reg);
    return clone(reg);
  }

  // ------------------------------------------------------------------ bids

  async placeBid(m: MandateInfo, input: unknown): Promise<{ created: boolean; bid: Bid }> {
    const b = body(input);
    const bad: string[] = [];
    if (typeof b.lotId !== "string" || !b.lotId) bad.push("lotId");
    if (!isPositiveInt(b.amountUsd)) bad.push("amountUsd");
    if (b.clientBidId !== undefined
        && (typeof b.clientBidId !== "string" || !b.clientBidId || b.clientBidId.length > 64)) bad.push("clientBidId");
    if (bad.length) throw invalid(bad);
    const lotId = b.lotId as string;
    const amountUsd = b.amountUsd as number;
    const clientBidId = b.clientBidId as string | undefined;

    // A repeated clientBidId returns the bid it placed, and places nothing.
    const repeated = () => {
      const id = clientBidId && this.clientBids.get(`${m.address}|${clientBidId}`);
      return id ? { created: false, bid: this.bidView(this.bids.get(id)!) } : null;
    };
    const first = repeated();
    if (first) return first;

    this.advance();
    this.checkBiddable(m.address, lotId, amountUsd);
    const auth = await this.chain.getBidAuth(m.address, lotId);
    // Bids, rival bids or the close may have happened while the chain was read: check again.
    const again = repeated();
    if (again) return again;
    this.advance();
    const st = this.checkBiddable(m.address, lotId, amountUsd);
    if (!auth || auth.status !== "active") {
      throw new AuctionError("BID_AUTH_MISSING", `no active BidAuth for ${lotId}; call authorize_bid first`,
        { lotIdHash: lotIdHashHex(lotId) });
    }
    // The BidAuth must cover the invoice total (bid + auction fee + broker fee), not just the bid.
    const required = this.quoteFees(amountUsd).totalBaseUnits;
    if (auth.amount < BigInt(required)) {
      throw new AuctionError("BID_AUTH_TOO_LOW", "the BidAuth does not cover the invoice total for this bid", {
        requiredAuthBaseUnits: required,
        authorizedBaseUnits: auth.amount.toString(),
      });
    }
    return { created: true, bid: this.applyBid(st, m.address, amountUsd, required, clientBidId) };
  }

  /** The POST /bids checks that need no chain read, in the order of API.md §4. */
  private checkBiddable(mandate: string, lotId: string, amountUsd: number): LotState {
    const st = this.lotState(lotId);
    if (st.phase !== "open" || this.clock() >= st.endsAtMs) throw new AuctionError("LOT_CLOSED", `lot ${lotId} has ended`);
    const reg = this.registrations.get(mandate);
    if (!reg) throw new AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first");
    if (reg.status !== "active") throw new AuctionError("MANDATE_NOT_READY", `the registration is ${reg.status}`);
    const minimum = this.minNext(st);
    if (amountUsd < minimum) {
      throw new AuctionError("BID_TOO_LOW", `the lowest bid accepted now is ${minimum} cents`, { minNextBidUsd: minimum });
    }
    return st;
  }

  private applyBid(st: LotState, mandate: string, amountUsd: number, required: string, clientBidId?: string): Bid {
    const now = this.clock();
    const previous = st.leader !== null && st.leader !== RIVAL ? st.leadingBidId : null;
    st.lot.currentBidUsd = amountUsd;
    // Raising your own leading bid is allowed and is not an outbid event.
    if (previous) this.markOutbid(st, previous, now, this.bids.get(previous)!.mandate !== mandate);
    const bid: BidRecord = {
      bidId: this.id("BID"),
      ...(clientBidId ? { clientBidId } : {}),
      lotId: st.lot.lotId,
      mandate,
      amountUsd,
      requiredAuthBaseUnits: required,
      status: "leading",
      placedAt: iso(now),
      updatedAt: iso(now),
    };
    this.bids.set(bid.bidId, bid);
    if (clientBidId) this.clientBids.set(`${mandate}|${clientBidId}`, bid.bidId);
    st.history.push({ amountUsd, atMs: now, by: mandate, bidId: bid.bidId });
    st.leader = mandate;
    st.leadingBidId = bid.bidId;
    st.lastAgentBidAtMs = now;
    st.rivalOpened = true;
    st.rivalGaveUp = false; // the rivals look at the new price
    return this.bidView(bid);
  }

  private markOutbid(st: LotState, bidId: string, atMs: number, notify: boolean): void {
    const bid = this.bids.get(bidId)!;
    bid.status = "outbid";
    bid.updatedAt = iso(atMs);
    if (notify) {
      this.emit("bid.outbid", bid.mandate, {
        bidId, lotId: st.lot.lotId, yourAmountUsd: bid.amountUsd, currentBidUsd: st.lot.currentBidUsd,
        minNextBidUsd: this.minNext(st), endsAt: st.lot.endsAt,
      }, atMs);
    }
  }

  getBid(m: MandateInfo, bidId: unknown): Bid {
    if (typeof bidId !== "string" || !bidId) throw invalid(["bidId"]);
    this.advance();
    const bid = this.bids.get(bidId);
    if (!bid) throw new AuctionError("BID_NOT_FOUND", `no bid ${bidId}`);
    if (bid.mandate !== m.address) throw new AuctionError("NOT_YOUR_RESOURCE", "the bid belongs to another mandate");
    return this.bidView(bid);
  }

  private bidView(bid: BidRecord): Bid {
    const st = this.lots.get(bid.lotId)!;
    return {
      ...clone(bid),
      lot: { currentBidUsd: st.lot.currentBidUsd, minNextBidUsd: this.minNext(st), endsAt: st.lot.endsAt, status: st.lot.status },
    };
  }

  // ------------------------------------------------------------------ rival bots

  /** When the rivals bid next on this lot, or null. Same rules as Luka's mock auction. */
  private nextRivalAt(st: LotState): number | null {
    if (st.rivalGaveUp) return null;
    if (st.leader === null) return st.rivalOpened ? null : st.rivalOpensAtMs;
    if (st.leader !== RIVAL && st.lastAgentBidAtMs !== null) {
      return st.lastAgentBidAtMs + st.seed.rivalReactionSeconds * 1000;
    }
    return null;
  }

  private rivalBid(st: LotState, atMs: number): void {
    st.rivalOpened = true;
    const amount = this.minNext(st);
    if (amount > st.seed.rivalCeilingUsd) {
      st.rivalGaveUp = true; // above their hidden maximum: they stop
      return;
    }
    const outbid = st.leader !== null && st.leader !== RIVAL ? st.leadingBidId : null;
    st.lot.currentBidUsd = amount;
    st.history.push({ amountUsd: amount, atMs, by: RIVAL });
    st.leader = RIVAL;
    st.leadingBidId = null;
    st.lastAgentBidAtMs = null;
    if (outbid) this.markOutbid(st, outbid, atMs, true);
  }

  // ------------------------------------------------------------------ the close

  private async close(st: LotState, gen: number): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.decideClose(st, gen);
      } catch (e) {
        if (gen !== this.generation) return;
        this.log(`closing ${st.lot.lotId} failed (${(e as Error).message}); retry ${attempt}`);
        await sleep(Math.min(2000 * attempt, 10_000));
        if (gen !== this.generation) return;
      }
    }
  }

  /**
   * The leading bid's mandate and BidAuth are read again. If either is no longer active, that bid
   * is rejected and the next bid down is tried (a rival bid always stands).
   */
  private async decideClose(st: LotState, gen: number): Promise<void> {
    const lotId = st.lot.lotId;
    const tried = new Set<string>();
    const rejected: { bid: BidRecord; reason: RejectReason }[] = [];
    let winner: { amountUsd: number; bid?: BidRecord; mandate?: MandateInfo } | null = null;
    for (let i = st.history.length - 1; i >= 0 && !winner; i--) {
      const entry = st.history[i];
      if (entry.by === RIVAL) {
        winner = { amountUsd: entry.amountUsd };
        break;
      }
      if (tried.has(entry.by)) continue; // only each mandate's highest bid counts
      tried.add(entry.by);
      const bid = this.bids.get(entry.bidId!)!;
      const m = await this.chain.getMandate(entry.by);
      let reason: RejectReason | null = null;
      if (!m || !isMandateActive(m, this.clock())) {
        reason = "MANDATE_INACTIVE_AT_CLOSE";
      } else {
        const auth = await this.chain.getBidAuth(entry.by, lotId);
        if (!auth || auth.status !== "active" || auth.amount < BigInt(bid.requiredAuthBaseUnits)) {
          reason = "BID_AUTH_INACTIVE_AT_CLOSE";
        }
      }
      if (reason) rejected.push({ bid, reason });
      else winner = { amountUsd: entry.amountUsd, bid, mandate: m! };
    }
    if (gen !== this.generation) return;
    this.finishClose(st, winner, rejected);
  }

  private finishClose(
    st: LotState,
    winner: { amountUsd: number; bid?: BidRecord; mandate?: MandateInfo } | null,
    rejected: { bid: BidRecord; reason: RejectReason }[],
  ): void {
    const now = this.clock();
    const lot = st.lot;
    st.phase = "closed";
    lot.status = winner ? "sold" : "closed"; // sold = there is a winner (a rival or an agent)
    if (winner) lot.currentBidUsd = winner.amountUsd;
    const finalPriceUsd = winner ? winner.amountUsd : null;
    const decided = new Set<string>();

    for (const { bid, reason } of rejected) {
      bid.status = "rejected";
      bid.rejectReason = reason;
      bid.updatedAt = iso(now);
      decided.add(bid.mandate);
      this.releaseThenEmit(bid.mandate, lot.lotId, "lot.lost", (releaseTxSig) => ({
        bidId: bid.bidId, lotId: lot.lotId, finalPriceUsd, reason: "BID_REJECTED_AT_CLOSE", releaseTxSig,
      }));
    }
    if (winner?.bid && winner.mandate) {
      const bid = winner.bid;
      const order = this.createOrder(bid, winner.mandate, now);
      bid.status = "won";
      bid.orderId = order.orderId;
      bid.updatedAt = iso(now);
      decided.add(bid.mandate);
      this.emit("lot.won", bid.mandate, { bidId: bid.bidId, lotId: lot.lotId, orderId: order.orderId, invoice: clone(order.invoice) });
    }
    // Everyone else who bid lost; the auction releases their BidAuths itself (API.md §7 F).
    for (let i = st.history.length - 1; i >= 0; i--) {
      const entry = st.history[i];
      if (entry.by === RIVAL || decided.has(entry.by)) continue;
      decided.add(entry.by);
      const bid = this.bids.get(entry.bidId!)!;
      bid.status = "lost";
      bid.updatedAt = iso(now);
      this.releaseThenEmit(bid.mandate, lot.lotId, "lot.lost", (releaseTxSig) => ({
        bidId: bid.bidId, lotId: lot.lotId, finalPriceUsd, reason: "OUTBID", releaseTxSig,
      }));
    }
  }

  /** Merchant-signed release_bid in the background, then the event (with releaseTxSig if any). */
  private releaseThenEmit(
    mandate: string, lotId: string, type: WebhookEvent["type"],
    data: (releaseTxSig: string | undefined) => Record<string, unknown>,
  ): void {
    const gen = this.generation;
    this.track((async () => {
      let sig: string | null = null;
      try {
        sig = await this.chain.releaseBid(mandate, lotId);
      } catch (e) {
        this.log(`release_bid ${mandate} ${lotId}: ${(e as Error).message}`);
      }
      if (gen === this.generation) this.emit(type, mandate, data(sig ?? undefined));
    })());
  }

  // ------------------------------------------------------------------ orders

  private createOrder(bid: BidRecord, m: MandateInfo, now: number): Order {
    const quote = this.quoteFees(bid.amountUsd);
    const orderId = this.id("ORD");
    const dueAtMs = now + this.opts.invoiceDueSeconds * 1000;
    const card = m.rail === "tbc";
    const invoice: Invoice = {
      hammerUsd: quote.bidUsd,
      auctionFeeUsd: quote.auctionFeeUsd,
      brokerFeeUsd: quote.brokerFeeUsd,
      totalUsd: quote.totalUsd,
      totalBaseUnits: quote.totalBaseUnits,
      ...(card ? {
        totalTetri: usdCentsToTetri(quote.totalUsd, fxRate(this.opts.fxUsdGel), "up"),
        fxUsdGel: Number(this.opts.fxUsdGel),
      } : {}),
      paymentRef: paymentRefHex(orderId),
      lotIdHash: lotIdHashHex(bid.lotId),
      merchant: this.chain.merchant,
      merchantTokenAccount: this.chain.merchantTokenAccount,
      mint: this.chain.mint,
      dueAt: iso(dueAtMs),
    };
    const order: Order = {
      orderId,
      lotId: bid.lotId,
      bidId: bid.bidId,
      mandate: m.address,
      rail: m.rail,
      status: "awaiting_payment",
      invoice,
      payment: { status: "none" },
      delivery: { stage: "not_started", history: [] },
      refunds: [],
      disputes: [],
      createdAt: iso(now),
      updatedAt: iso(now),
    };
    this.orders.set(orderId, { order, owner: { user: m.user, agent: m.agent }, dueAtMs });
    return order;
  }

  /** Unpaid at dueAt: cancelled, BidAuth released, lot relisted under a new id (API.md §7 E). */
  private cancelOverdue(now: number): void {
    for (const rec of this.orders.values()) {
      const { order } = rec;
      if (order.status !== "awaiting_payment" || now < rec.dueAtMs) continue;
      if (order.payment.status === "verifying" || order.payment.status === "capturing") continue;
      order.status = "cancelled_unpaid";
      order.payment.status = "failed";
      order.payment.failureCode = "INVOICE_OVERDUE";
      order.updatedAt = iso(now);
      const old = this.lots.get(order.lotId);
      if (old) {
        old.lot.status = "cancelled";
        const lotId = `LOT-${String(this.nextLotNumber++).padStart(4, "0")}`;
        this.addLot({ ...clone(old.seed), lotId }, now);
      }
      this.releaseThenEmit(order.mandate, order.lotId, "payment.failed", (releaseTxSig) => ({
        orderId: order.orderId, rail: order.rail, reason: "INVOICE_OVERDUE", releaseTxSig,
      }));
    }
  }

  private orderFor(m: MandateInfo, orderId: unknown): OrderRecord {
    if (typeof orderId !== "string" || !orderId) throw invalid(["orderId"]);
    const rec = this.orders.get(orderId);
    if (!rec) throw new AuctionError("ORDER_NOT_FOUND", `no order ${orderId}`);
    // Any mandate of the same user and agent may read and pay it (a rail switch, API.md §7 D).
    if (rec.owner.user !== m.user || rec.owner.agent !== m.agent) {
      throw new AuctionError("NOT_YOUR_RESOURCE", "the order belongs to another user or agent");
    }
    return rec;
  }

  getOrder(m: MandateInfo, orderId: unknown): Order {
    this.advance();
    return clone(this.orderFor(m, orderId).order);
  }

  /**
   * POST /orders/:orderId/pay with the agent's own settle_lot signature. Solana rail: paid now.
   * Card rail: the settle is verified, then the invoice is captured from the hold in the background
   * (payment.status "capturing"; REST answers 202), ending in payment.succeeded or payment.failed.
   */
  async payOrder(m: MandateInfo, orderId: unknown, input: unknown): Promise<Order> {
    const b = body(input);
    if (b.txSig !== undefined && (typeof b.txSig !== "string" || !b.txSig || b.txSig.length > 128)) throw invalid(["txSig"]);
    const txSig = b.txSig as string | undefined;
    this.advance();
    const { order } = this.orderFor(m, orderId);
    if (txSig && order.payment.settleTxSig === txSig && order.status !== "awaiting_payment") return clone(order);
    if (order.status !== "awaiting_payment") throw new AuctionError("ORDER_NOT_PAYABLE", `the order is ${order.status}`);
    if (order.payment.status === "capturing") {
      if (txSig && txSig === order.payment.settleTxSig) return clone(order); // a retry: still 202
      throw new AuctionError("ORDER_NOT_PAYABLE", "a card capture for this order is in progress");
    }
    if (!txSig) {
      throw new AuctionError("PAYMENT_REQUIRED",
        "send settle_lot with final_amount = invoice.totalBaseUnits and payment_ref = invoice.paymentRef, then call pay_order with its signature",
        { invoice: clone(order.invoice) });
    }
    const reg = this.registrations.get(m.address);
    if (!reg) throw new AuctionError("MANDATE_NOT_REGISTERED", "call register_mandate first");
    if (reg.status !== "active") throw new AuctionError("MANDATE_NOT_READY", `the registration is ${reg.status}`);
    const usedBy = this.usedTx.get(txSig);
    if (usedBy && usedBy !== order.orderId) throw new AuctionError("PAYMENT_TX_REUSED", `this txSig already paid ${usedBy}`);
    if (m.rail === "tbc") this.checkHold(reg);
    if (order.payment.status === "verifying") {
      throw new AuctionError("PAYMENT_TX_NOT_FOUND", "another payment for this order is being verified; retry in a few seconds");
    }

    const before = order.payment.status;
    order.payment.status = "verifying"; // the overdue check waits while this runs
    const gen = this.generation;
    let check: SettlementCheck;
    try {
      check = await this.chain.checkSettlement(txSig, {
        mandate: m.address,
        lotIdHash: order.invoice.lotIdHash,
        paymentRef: order.invoice.paymentRef,
        finalAmount: BigInt(order.invoice.totalBaseUnits),
        merchant: order.invoice.merchant,
      });
    } finally {
      if (order.payment.status === "verifying") order.payment.status = before;
    }
    if (gen !== this.generation) throw new AuctionError("ORDER_NOT_FOUND", `no order ${order.orderId} (the auction was reset)`);
    if (!check.ok) {
      if (check.notFound) throw new AuctionError("PAYMENT_TX_NOT_FOUND", "the transaction is not confirmed yet; retry in a few seconds");
      throw new AuctionError("PAYMENT_TX_INVALID", `the transaction does not pay this invoice: ${check.reason}`, { reason: check.reason });
    }
    // Re-check after the chain read.
    const usedNow = this.usedTx.get(txSig);
    if (usedNow && usedNow !== order.orderId) throw new AuctionError("PAYMENT_TX_REUSED", `this txSig already paid ${usedNow}`);
    if (order.status !== "awaiting_payment") {
      if (order.payment.settleTxSig === txSig) return clone(order);
      throw new AuctionError("ORDER_NOT_PAYABLE", `the order is ${order.status}`);
    }
    if (reg.status !== "active") throw new AuctionError("MANDATE_NOT_READY", `the registration is ${reg.status}`);
    if (m.rail === "tbc") this.checkHold(reg);
    const now = this.clock();
    this.usedTx.set(txSig, order.orderId);
    order.mandate = m.address; // the paying mandate may differ from the winning one
    order.rail = m.rail;
    order.updatedAt = iso(now);
    if (m.rail === "tbc") {
      const payId = reg.hold!.tbcPayId;
      if (order.invoice.totalTetri === undefined) {
        order.invoice.totalTetri = usdCentsToTetri(order.invoice.totalUsd, fxRate(this.opts.fxUsdGel), "up");
        order.invoice.fxUsdGel = Number(this.opts.fxUsdGel);
      }
      order.payment = { status: "capturing", settleTxSig: txSig, tbcPayId: payId };
      this.track(this.captureCard(this.orders.get(order.orderId)!, payId, order.invoice.totalTetri, this.generation));
      return clone(order);
    }
    const { reversalTxSig } = order.payment; // kept from an earlier declined card capture (flow D)
    order.payment = { status: "succeeded", settleTxSig: txSig, paidAt: iso(now), ...(reversalTxSig ? { reversalTxSig } : {}) };
    order.status = "paid";
    order.updatedAt = iso(now);
    this.emit("payment.succeeded", m.address, { orderId: order.orderId, rail: m.rail, settleTxSig: txSig });
    return clone(order);
  }

  // ------------------------------------------------------------------ card rail

  private card(): CardRail {
    if (!this.opts.cardRail) throw new AuctionError("TBC_UNAVAILABLE", "the card rail is off on this auction (TBC_MODE)");
    return this.opts.cardRail;
  }

  private cardError(e: unknown): unknown {
    return e instanceof CardRailError && e.code === "UNAVAILABLE" ? new AuctionError("TBC_UNAVAILABLE", e.message) : e;
  }

  private get publicUrl(): string {
    return (this.opts.publicUrl ?? "http://localhost:4000").replace(/\/$/, "");
  }

  private async registerCard(
    m: MandateInfo, webhookUrl: string, previous?: Registration,
  ): Promise<{ created: boolean; registration: Registration }> {
    const power = buyingPowerUsd(m);
    if (power <= 0) throw new AuctionError("MANDATE_INACTIVE", "the mandate has no buying power left");
    const gen = this.generation;
    const hold = await this.openHold(m.address, power);
    const now = this.registrations.get(m.address);
    if (gen !== this.generation || now !== previous) {
      this.releaseHold(hold.tbcPayId); // a second register call won the race, or the auction was reset
      if (!now) throw new AuctionError("TBC_UNAVAILABLE", "the auction was reset; register again");
      now.webhookUrl = webhookUrl;
      return { created: false, registration: clone(now) };
    }
    const registration: Registration = {
      mandate: m.address,
      rail: "tbc",
      status: "pending_hold",
      webhookUrl,
      buyingPowerUsd: power,
      hold,
      registeredAt: iso(this.clock()),
    };
    this.registrations.set(m.address, registration);
    this.holdExpiry.set(m.address, m.expiresAt * 1000);
    this.track(this.syncCard(hold.tbcPayId).then(() => undefined)); // in case it was approved already
    return { created: true, registration: clone(registration) };
  }

  /** A hold for the buying power in GEL, at the auction's rate, rounded up so any invoice fits. */
  private async openHold(mandate: string, powerUsd: number): Promise<NonNullable<Registration["hold"]>> {
    const amountTetri = usdCentsToTetri(powerUsd, fxRate(this.opts.fxUsdGel), "up");
    try {
      const { payId, approvalUrl } = await this.card().createHold(
        amountTetri, `mandate-${mandate}`, `${this.publicUrl}/tbc/return`, `${this.publicUrl}/api/tbc/callback`);
      return { tbcPayId: payId, approvalUrl, amountTetri, fxUsdGel: Number(this.opts.fxUsdGel) };
    } catch (e) {
      throw this.cardError(e);
    }
  }

  /** pay_order on the card rail needs an approved hold that no other payment has used. */
  private checkHold(reg: Registration): void {
    this.card(); // TBC_UNAVAILABLE when the card rail is off
    const payId = reg.hold?.tbcPayId;
    if (!payId) throw new AuctionError("MANDATE_NOT_READY", "the mandate has no card hold");
    const used = [...this.orders.values()].some(({ order: o }) =>
      o.payment.tbcPayId === payId && (o.payment.status === "capturing" || o.payment.status === "succeeded"));
    if (used) throw new AuctionError("MANDATE_NOT_READY", "the card hold was used by another payment; a new hold is being opened");
  }

  /** The mandate is expired or revoked: the registration is inactive and its unused hold is released. */
  private retire(reg: Registration): void {
    if (reg.status === "inactive") return;
    const wasHolding = reg.status === "pending_hold" || reg.status === "active";
    reg.status = "inactive";
    const payId = reg.hold?.tbcPayId;
    if (!payId || !wasHolding) return;
    const used = [...this.orders.values()].some(({ order: o }) =>
      o.payment.tbcPayId === payId && (o.payment.status === "capturing" || o.payment.status === "succeeded"));
    if (!used) this.releaseHold(payId);
  }

  private releaseHold(payId: string): void {
    const rail = this.opts.cardRail;
    if (!rail) return;
    this.track(rail.cancel(payId).then(() => undefined, (e) => this.log(`releasing hold ${payId}: ${(e as Error).message}`)));
  }

  /** POST /api/tbc/callback: only the payment id is used; the status is always fetched from TBC. */
  async cardCallback(payId: unknown): Promise<{ ok: boolean }> {
    if (typeof payId !== "string" || !payId || payId.length > 128) throw invalid(["PaymentId"]);
    return { ok: await this.syncCard(payId) };
  }

  /** Fetches a card payment's status and applies it to the registration or order that uses it. Idempotent. */
  async syncCard(payId: string): Promise<boolean> {
    const rail = this.opts.cardRail;
    if (!rail) return false;
    const gen = this.generation;
    let status: CardStatus;
    try {
      status = await rail.getStatus(payId);
    } catch (e) {
      if (e instanceof CardRailError && e.code === "NOT_FOUND") return false;
      throw this.cardError(e);
    }
    if (gen !== this.generation) return false;
    let known = false;
    for (const reg of this.registrations.values()) {
      if (reg.hold?.tbcPayId !== payId) continue;
      known = true;
      this.applyHoldStatus(reg, status);
    }
    for (const rec of this.orders.values()) {
      if (rec.order.payment.tbcPayId !== payId || rec.order.payment.status !== "capturing") continue;
      known = true;
      this.applyCaptureStatus(rec, status);
    }
    return known;
  }

  private applyHoldStatus(reg: Registration, status: CardStatus): void {
    if (reg.status !== "pending_hold") return;
    if (status === "waiting_confirm") {
      reg.status = "active";
      this.emit("mandate.ready", reg.mandate, { mandate: reg.mandate, rail: reg.rail, buyingPowerUsd: reg.buyingPowerUsd });
    } else if (status === "failed" || status === "expired" || status === "returned") {
      reg.status = "hold_failed";
      if (status !== "returned") {
        this.emit("mandate.failed", reg.mandate, {
          mandate: reg.mandate, rail: "tbc", reason: status === "failed" ? "HOLD_DECLINED" : "HOLD_EXPIRED",
        });
      }
    }
  }

  private async captureCard(rec: OrderRecord, payId: string, amountTetri: number, gen: number): Promise<void> {
    let status: CardStatus;
    try {
      status = await this.card().capture(payId, amountTetri);
    } catch (e) {
      // The clients only throw here when the hold is unusable or TBC cannot be reached even after
      // they looked again (TbcCheckout re-reads the payment before it gives up).
      this.log(`capture ${payId} for ${rec.order.orderId} failed: ${(e as Error).message}`);
      status = "failed";
    }
    if (gen !== this.generation || rec.order.payment.status !== "capturing") return;
    this.applyCaptureStatus(rec, status);
  }

  private applyCaptureStatus(rec: OrderRecord, status: CardStatus): void {
    const { order } = rec;
    if (order.payment.status !== "capturing") return; // the callback and the capture call both land here
    const now = this.clock();
    if (status === "succeeded") {
      order.payment.status = "succeeded";
      order.payment.paidAt = iso(now);
      order.status = "paid";
      order.updatedAt = iso(now);
      this.emit("payment.succeeded", order.mandate, {
        orderId: order.orderId, rail: "tbc", settleTxSig: order.payment.settleTxSig, tbcPayId: order.payment.tbcPayId,
      });
      // The hold is used up: not ready until a new one is approved. `hold` is absent while it opens.
      const used = this.registrations.get(order.mandate);
      if (used && used.hold?.tbcPayId === order.payment.tbcPayId && used.status === "active") {
        used.status = "pending_hold";
        delete used.hold;
      }
      this.track(this.renewHold(order.mandate, this.generation));
      return;
    }
    if (status !== "failed" && status !== "expired" && status !== "returned") return; // not decided yet
    // Declined. The hold is gone; the settle already counted the lot as spent on chain, so the
    // auction undoes that with record_refund. The order shows "capturing" until that is done, then
    // "failed" with reversalTxSig, and stays payable (another rail) until dueAt.
    if (this.reversing.has(order.orderId)) return;
    this.reversing.add(order.orderId);
    const reg = this.registrations.get(order.mandate);
    if (reg && reg.hold?.tbcPayId === order.payment.tbcPayId) reg.status = "hold_failed";
    const gen = this.generation;
    const mandate = order.mandate;
    this.track((async () => {
      let reversal: string | undefined;
      try {
        reversal = await this.chain.recordRefund(mandate, BigInt(order.invoice.totalBaseUnits));
      } catch (e) {
        this.log(`record_refund after the declined capture of ${order.orderId}: ${(e as Error).message}`);
      }
      if (gen !== this.generation) return;
      this.reversing.delete(order.orderId);
      order.payment.status = "failed";
      order.payment.failureCode = "CARD_DECLINED";
      if (reversal) order.payment.reversalTxSig = reversal;
      order.updatedAt = iso(this.clock());
      this.emit("payment.failed", mandate, {
        orderId: order.orderId, rail: "tbc", reason: "CARD_DECLINED", reversalTxSig: reversal, payableUntil: order.invoice.dueAt,
      });
    })());
  }

  /** One hold covers one capture (API.md §10): open a new one for what the mandate can still buy. */
  private async renewHold(mandate: string, gen: number): Promise<void> {
    const m = await this.chain.getMandate(mandate);
    const reg = this.registrations.get(mandate);
    if (gen !== this.generation || !reg) return;
    const power = m ? buyingPowerUsd(m) : 0;
    if (!m || !isMandateActive(m, this.clock()) || m.lotsWon >= m.maxLots || power <= 0) {
      reg.status = "inactive";
      reg.buyingPowerUsd = power;
      return;
    }
    let hold: NonNullable<Registration["hold"]>;
    try {
      hold = await this.openHold(mandate, power);
    } catch (e) {
      if (gen === this.generation) reg.status = "hold_failed"; // register_mandate again opens a new hold
      throw e;
    }
    if (gen !== this.generation) return this.releaseHold(hold.tbcPayId);
    reg.hold = hold;
    reg.buyingPowerUsd = power;
    reg.status = "pending_hold";
    await this.syncCard(hold.tbcPayId); // in case it was approved already
  }

  /**
   * At a card mandate's expiry its hold is released. Every 5 s: pending holds are re-checked with
   * TBC, and card mandates are re-read from chain so a revoke releases the hold too.
   */
  private watchHolds(now: number): void {
    if (!this.opts.cardRail) return;
    for (const reg of this.registrations.values()) {
      if (!reg.hold || (reg.status !== "pending_hold" && reg.status !== "active")) continue;
      const expiry = this.holdExpiry.get(reg.mandate);
      if (expiry !== undefined && now >= expiry) this.retire(reg);
    }
    if (now - this.lastHoldPoll < 5_000) return;
    this.lastHoldPoll = now;
    const gen = this.generation;
    for (const reg of this.registrations.values()) {
      if (reg.rail !== "tbc" || (reg.status !== "pending_hold" && reg.status !== "active")) continue;
      if (reg.status === "pending_hold" && reg.hold) this.track(this.syncCard(reg.hold.tbcPayId).then(() => undefined));
      this.track(this.chain.getMandate(reg.mandate).then((m) => {
        if (gen === this.generation && (!m || !isMandateActive(m, this.clock()))) this.retire(reg);
      }));
    }
  }

  // ------------------------------------------------------------------ refunds

  /**
   * POST /orders/:orderId/refund. Sandbox rule (API.md §4): WORSE_THAN_DESCRIBED on an order with a
   * delivery conditionReport is approved at once; anything else waits for an admin. Approved
   * refunds are paid back in the background, then refund.completed.
   */
  requestRefund(m: MandateInfo, orderId: unknown, input: unknown): Refund {
    const b = body(input);
    const claim = this.claim(b, b.amountUsd !== undefined && !isPositiveInt(b.amountUsd) ? ["amountUsd"] : []);
    this.advance();
    const rec = this.orderFor(m, orderId);
    const { order } = rec;
    if (order.status !== "paid" && order.status !== "partially_refunded") {
      throw new AuctionError("ORDER_NOT_PAID", `order ${order.orderId} is ${order.status}`);
    }
    if (order.refunds.some((r) => r.status === "under_review" || r.status === "approved")) {
      throw new AuctionError("REFUND_ALREADY_OPEN", `order ${order.orderId} already has a refund in progress`);
    }
    const left = order.invoice.totalUsd - refundedUsd(order);
    const amountUsd = (b.amountUsd as number | undefined) ?? left;
    if (amountUsd > left) throw invalid(["amountUsd"], `at most ${left} cents are left to refund on this order`);
    const now = iso(this.clock());
    const refund: Refund = { refundId: this.id("RFD"), amountUsd, reason: claim.reason, status: "under_review", createdAt: now };
    order.refunds.push(refund);
    order.updatedAt = now;
    this.refundIndex.set(refund.refundId, { orderId: order.orderId, claim });
    if (claim.reason === "WORSE_THAN_DESCRIBED" && order.delivery.history.some((e) => e.conditionReport)) {
      this.approve(rec, refund);
    }
    return clone(refund);
  }

  /** POST /api/admin/refunds/:refundId/approve. Again on an approved refund: retries paying it back. */
  approveRefund(refundId: unknown): Refund {
    const { rec, refund } = this.refundById(refundId);
    if (refund.status === "rejected") throw invalid(["refundId"], `refund ${refund.refundId} was rejected`);
    if (refund.status !== "completed") this.approve(rec, refund);
    return clone(refund);
  }

  /** POST /api/admin/refunds/:refundId/reject: only while under review. No event; get_order shows it. */
  rejectRefund(refundId: unknown): Refund {
    const { rec, refund } = this.refundById(refundId);
    if (refund.status === "approved" || refund.status === "completed") {
      throw invalid(["refundId"], `refund ${refund.refundId} is already ${refund.status}`);
    }
    if (refund.status === "under_review") {
      refund.status = "rejected";
      rec.order.updatedAt = iso(this.clock());
    }
    return clone(refund);
  }

  /** GET /api/admin/refunds: every refund, newest first, with the agent's evidence. */
  listRefunds(): RefundReview[] {
    const out: RefundReview[] = [];
    for (const [refundId, { orderId, claim }] of this.refundIndex) {
      const { order } = this.orders.get(orderId)!;
      const refund = order.refunds.find((r) => r.refundId === refundId)!;
      const { evidence, note } = clone(claim);
      out.push({ orderId, mandate: order.mandate, rail: order.rail, refund: clone(refund), evidence, ...(note !== undefined ? { note } : {}) });
    }
    return out.reverse();
  }

  private refundById(refundId: unknown): { rec: OrderRecord; refund: Refund } {
    const entry = typeof refundId === "string" ? this.refundIndex.get(refundId) : undefined;
    if (!entry) throw invalid(["refundId"], `no refund ${String(refundId)}`);
    const rec = this.orders.get(entry.orderId)!;
    return { rec, refund: rec.order.refunds.find((r) => r.refundId === refundId)! };
  }

  private approve(rec: OrderRecord, refund: Refund): void {
    refund.status = "approved";
    rec.order.updatedAt = iso(this.clock());
    this.track(this.payBack(rec, refund, this.generation));
  }

  /**
   * Card rail: refund the TBC capture first. Then, both rails, the merchant's record_refund lowers
   * `spent` (Solana rail: the test USDC goes back to the paying mandate's vault). Each step is done
   * once; after a failure the refund stays "approved" and approving it again retries.
   */
  private async payBack(rec: OrderRecord, refund: Refund, gen: number): Promise<void> {
    const { order } = rec;
    if (this.completing.has(refund.refundId)) return;
    this.completing.add(refund.refundId);
    try {
      if (order.rail === "tbc" && !refund.tbcPayId) {
        const payId = order.payment.tbcPayId;
        if (!payId) throw new Error("the card payment id is missing");
        const rail = this.card();
        const payment = await rail.getPayment(payId);
        const left = payment.capturedTetri - payment.refundedTetri;
        const last = refund.amountUsd >= order.invoice.totalUsd - refundedUsd(order);
        const rate = fxRate(order.invoice.fxUsdGel ?? this.opts.fxUsdGel);
        await rail.cancel(payId, last ? undefined : Math.min(left, usdCentsToTetri(refund.amountUsd, rate, "down")));
        refund.tbcPayId = payId;
      }
      refund.txSig ??= await this.chain.recordRefund(order.mandate, BigInt(refund.amountUsd) * 10_000n);
      if (gen !== this.generation) return;
      const now = iso(this.clock());
      refund.status = "completed";
      refund.completedAt = now;
      order.status = refundedUsd(order) >= order.invoice.totalUsd ? "refunded" : "partially_refunded";
      order.updatedAt = now;
      this.emit("refund.completed", order.mandate, {
        orderId: order.orderId, refundId: refund.refundId, amountUsd: refund.amountUsd, txSig: refund.txSig, tbcPayId: refund.tbcPayId,
      });
    } catch (e) {
      this.log(`refund ${refund.refundId}: ${(e as Error).message}; it stays approved, approve it again to retry`);
    } finally {
      this.completing.delete(refund.refundId);
    }
  }

  // ------------------------------------------------------------------ disputes

  /** POST /orders/:orderId/dispute: a file for human review on any of the user's orders. No money moves. */
  openDispute(m: MandateInfo, orderId: unknown, input: unknown): Dispute {
    const claim = this.claim(body(input));
    this.advance();
    const { order } = this.orderFor(m, orderId);
    const now = iso(this.clock());
    const dispute: Dispute = { disputeId: this.id("DSP"), reason: claim.reason, status: "open", createdAt: now };
    order.disputes.push(dispute);
    order.updatedAt = now;
    this.disputeIndex.set(dispute.disputeId, { orderId: order.orderId, claim });
    return clone(dispute);
  }

  /** POST /api/admin/disputes/:disputeId/resolve: a person has handled it. No event; get_order shows it. */
  resolveDispute(disputeId: unknown): Dispute {
    const entry = typeof disputeId === "string" ? this.disputeIndex.get(disputeId) : undefined;
    if (!entry) throw invalid(["disputeId"], `no dispute ${String(disputeId)}`);
    const { order } = this.orders.get(entry.orderId)!;
    const dispute = order.disputes.find((d) => d.disputeId === disputeId)!;
    if (dispute.status === "open") {
      dispute.status = "resolved";
      order.updatedAt = iso(this.clock());
    }
    return clone(dispute);
  }

  /** GET /api/admin/disputes: every dispute, newest first, with the agent's evidence. */
  listDisputes(): DisputeReview[] {
    const out: DisputeReview[] = [];
    for (const [disputeId, { orderId, claim }] of this.disputeIndex) {
      const { order } = this.orders.get(orderId)!;
      const dispute = order.disputes.find((d) => d.disputeId === disputeId)!;
      const { evidence, note } = clone(claim);
      out.push({ orderId, mandate: order.mandate, dispute: clone(dispute), evidence, ...(note !== undefined ? { note } : {}) });
    }
    return out.reverse();
  }

  /** reason, evidence (at most 20) and note of a refund or dispute request (API.md §3). */
  private claim(b: Record<string, unknown>, bad: string[] = []): Claim {
    if (!(CLAIM_REASONS as readonly unknown[]).includes(b.reason)) bad.push("reason");
    const ev = b.evidence;
    const okItem = (e: unknown) => {
      if (!e || typeof e !== "object" || Array.isArray(e)) return false;
      const { kind, value } = e as Record<string, unknown>;
      return (EVIDENCE_KINDS as readonly unknown[]).includes(kind) && typeof value === "string" && value.trim() !== ""
        && value.length <= (kind === "note" ? 500 : 2048);
    };
    if (!Array.isArray(ev) || ev.length > 20 || !ev.every(okItem)) bad.push("evidence");
    if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 500)) bad.push("note");
    if (bad.length) throw invalid(bad);
    return {
      reason: b.reason as ClaimReason,
      evidence: (ev as Evidence[]).map(({ kind, value }) => ({ kind, value })),
      ...(b.note !== undefined ? { note: b.note as string } : {}),
    };
  }

  // ------------------------------------------------------------------ delivery (admin-driven)

  /** POST /api/admin/orders/:orderId/advance {photos?}: the next stage, then delivery.updated. */
  advanceDelivery(orderId: unknown, input: unknown): Order {
    const b = body(input);
    const photos = photoList(b.photos);
    this.advance();
    const { order } = this.deliverable(orderId);
    const next = order.delivery.stage === "not_started" ? 0 : DELIVERY_STAGES.indexOf(order.delivery.stage) + 1;
    if (next >= DELIVERY_STAGES.length) throw invalid(["orderId"], `order ${order.orderId} is already delivered`);
    this.deliveryEvent(order, DELIVERY_STAGES[next], photos);
    return clone(order);
  }

  /**
   * POST /api/admin/orders/:orderId/damage {newDamage[], photos?}: the car arrived worse than
   * described. The order moves to "delivered" with a conditionReport (API.md §7 G starts here).
   */
  reportDamage(orderId: unknown, input: unknown): Order {
    const b = body(input);
    const photos = photoList(b.photos);
    const raw = b.newDamage;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 11 || !raw.every(isDamageCode)
        || new Set(raw).size !== raw.length) {
      throw invalid(["newDamage"], "newDamage must be a non-empty list of distinct DAMAGE_CODES");
    }
    const newDamage = raw as DamageCode[];
    this.advance();
    const { order } = this.deliverable(orderId);
    if (order.delivery.history.some((e) => e.conditionReport)) {
      throw invalid(["orderId"], `order ${order.orderId} already has a condition report`);
    }
    const lot = this.lots.get(order.lotId)?.lot;
    const listed = newDamage.filter((d) => d === lot?.damagePrimary || d === lot?.damageSecondary);
    if (listed.length) throw invalid(["newDamage"], `already in the listing: ${listed.join(", ")}`);
    this.deliveryEvent(order, "delivered", photos, { newDamage });
    return clone(order);
  }

  /** An order the admin may move: it exists and has been paid. */
  private deliverable(orderId: unknown): OrderRecord {
    if (typeof orderId !== "string" || !orderId) throw invalid(["orderId"]);
    const rec = this.orders.get(orderId);
    if (!rec) throw new AuctionError("ORDER_NOT_FOUND", `no order ${orderId}`);
    if (!PAID_STATUSES.includes(rec.order.status)) {
      throw new AuctionError("ORDER_NOT_PAID", `order ${orderId} is ${rec.order.status}; only paid orders are delivered`);
    }
    return rec;
  }

  private deliveryEvent(order: Order, stage: DeliveryStage, photos: string[], conditionReport?: { newDamage: DamageCode[] }): void {
    const at = iso(this.clock());
    const event: DeliveryEvent = { stage, at, photos, ...(conditionReport ? { conditionReport } : {}) };
    order.delivery.stage = stage;
    order.delivery.history.push(event);
    order.updatedAt = at;
    this.emit("delivery.updated", order.mandate, { orderId: order.orderId, stage, at, photos, conditionReport });
  }

  // ------------------------------------------------------------------ admin

  /** POST /api/admin/lots/:lotId/end-in {seconds}: moves an open lot's end time. */
  endIn(lotId: unknown, seconds: unknown): LotPublic {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 86_400) {
      throw invalid(["seconds"], "seconds must be a number from 0 to 86400");
    }
    this.advance();
    const st = this.lotState(lotId);
    if (st.phase !== "open") throw new AuctionError("LOT_CLOSED", `lot ${st.lot.lotId} has ended`);
    st.endsAtMs = this.clock() + Math.round(seconds * 1000);
    st.lot.endsAt = iso(st.endsAtMs);
    this.advance();
    return this.lotPublic(st);
  }

  // ------------------------------------------------------------------ helpers

  private id(prefix: string): string {
    this.seq++;
    return `${prefix}-${String(this.seq).padStart(4, "0")}${randomBytes(2).toString("hex")}`;
  }

  private emit(type: WebhookEvent["type"], mandate: string, data: Record<string, unknown>, atMs = this.clock()): void {
    const event = {
      id: `evt_${randomBytes(8).toString("hex")}`,
      type,
      createdAt: iso(atMs),
      mandate,
      data: Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)),
    } as WebhookEvent;
    const record: EventRecord = { event, webhookUrl: this.registrations.get(mandate)?.webhookUrl ?? null };
    this.events.push(record);
    if (this.events.length > 500) this.events.shift();
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch (e) {
        this.log(`event listener failed: ${(e as Error).message}`);
      }
    }
  }
}
