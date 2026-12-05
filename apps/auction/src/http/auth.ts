// The signing checks of API.md §2, in order, stopping at the first failure. One middleware for
// REST (and later MCP). It runs on the raw body bytes, before any JSON parsing.
import type { Request, RequestHandler } from "express";
import { AuctionError } from "../errors.js";
import { signedString, verifySigned } from "../signing.js";
import { isMandateActive, type Chain, type MandateInfo } from "../chain/types.js";

const TIMESTAMP_WINDOW_MS = 60_000;
const NONCE_TTL_MS = 120_000;
const MANDATE_CACHE_MS = 5_000;

/** Nonces seen per agent key in the last 120 s, in memory. */
export class NonceStore {
  private seen = new Map<string, number>(); // `${agent}:${nonce}` -> expiry
  private lastPrune = 0;

  /** Records the nonce. False when this key already used it within the TTL. */
  use(agent: string, nonce: string, now: number): boolean {
    if (now - this.lastPrune > 10_000) {
      for (const [k, expiry] of this.seen) if (expiry <= now) this.seen.delete(k);
      this.lastPrune = now;
    }
    const k = `${agent}:${nonce.toLowerCase()}`;
    const expiry = this.seen.get(k);
    if (expiry !== undefined && expiry > now) return false;
    this.seen.set(k, now + NONCE_TTL_MS);
    return true;
  }
}

/** Mandate reads: fresh when asked (place_bid, pay_order), otherwise cached for up to 5 s. */
export class MandateReader {
  private cache = new Map<string, { atMs: number; value: MandateInfo | null }>();

  constructor(private readonly chain: Chain, private readonly clock: () => number) {}

  async get(address: string, fresh: boolean): Promise<MandateInfo | null> {
    const now = this.clock();
    const hit = this.cache.get(address);
    if (!fresh && hit && now - hit.atMs < MANDATE_CACHE_MS) return hit.value;
    const value = await this.chain.getMandate(address);
    if (this.cache.size > 5_000) this.cache.clear();
    this.cache.set(address, { atMs: now, value });
    return value;
  }
}

export interface AuthDeps {
  clock: () => number;
  nonces: NonceStore;
  mandates: MandateReader;
  merchant: string;
}

/** One per process, shared by REST and MCP, so a nonce used on one is used on both. */
export function createAuthDeps(chain: Chain, clock: () => number = Date.now): AuthDeps {
  return { clock, nonces: new NonceStore(), mandates: new MandateReader(chain, clock), merchant: chain.merchant };
}

/** What a handler gets: the verified agent key and, with X-Mandate, its checked Mandate account. */
export interface Verified {
  agentKey: string;
  mandate: MandateInfo | null;
}

export interface SignedRoute {
  mandate: "optional" | "required";
  /** Read the mandate from chain now instead of the 5 s cache (place_bid, pay_order). */
  fresh?: boolean;
}

const header = (req: Request, name: string) => {
  const v = req.get(name)?.trim();
  return v ? v : undefined;
};

export async function verifyRequest(req: Request, route: SignedRoute, deps: AuthDeps): Promise<Verified> {
  const agentKey = header(req, "X-Agent-Key");
  const timestamp = header(req, "X-Timestamp");
  const nonce = header(req, "X-Nonce");
  const signature = header(req, "X-Signature");
  const mandate = header(req, "X-Mandate");

  // 1. all required headers present
  const missing = Object.entries({ "X-Agent-Key": agentKey, "X-Timestamp": timestamp, "X-Nonce": nonce, "X-Signature": signature })
    .filter(([, v]) => v === undefined).map(([k]) => k);
  if (route.mandate === "required" && !mandate) missing.push("X-Mandate");
  if (missing.length) {
    throw new AuctionError("SIGNATURE_MISSING", `missing headers: ${missing.join(", ")}`, { headers: missing });
  }
  // 2. timestamp within ±60 s
  const now = deps.clock();
  if (!/^\d{1,16}$/.test(timestamp!) || Math.abs(now - Number(timestamp)) > TIMESTAMP_WINDOW_MS) {
    throw new AuctionError("REQUEST_EXPIRED", "X-Timestamp must be unix milliseconds within 60 s of the server's clock",
      { serverTime: new Date(now).toISOString() });
  }
  // 3. signature valid for X-Agent-Key over the seven lines
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const message = signedString(req.method, req.originalUrl, mandate, timestamp!, nonce!, raw);
  if (!/^[0-9a-fA-F]{32}$/.test(nonce!) || !verifySigned(agentKey!, message, signature!)) {
    throw new AuctionError("SIGNATURE_INVALID", "the signature does not match the request (signed string: API.md §2)");
  }
  // 4. nonce not used by this key in the last 120 s
  if (!deps.nonces.use(agentKey!, nonce!, now)) {
    throw new AuctionError("NONCE_REUSED", "this nonce was already used; sign every attempt again");
  }
  if (!mandate) return { agentKey: agentKey!, mandate: null };

  // 5-7. the Mandate account names this agent and this merchant, and is active
  const m = await deps.mandates.get(mandate, route.fresh === true);
  if (!m) throw new AuctionError("MANDATE_NOT_FOUND", `${mandate} is not a mandate of the program`);
  if (m.agent !== agentKey) throw new AuctionError("AGENT_NOT_IN_MANDATE", "the mandate names a different agent key");
  if (m.merchant !== deps.merchant) throw new AuctionError("WRONG_MERCHANT", "the mandate names a different merchant");
  if (!isMandateActive(m, now)) throw new AuctionError("MANDATE_INACTIVE", m.revoked ? "the mandate is revoked" : "the mandate has expired");
  // 8 (body or path mandate = X-Mandate) and 9 (ownership) are checked by the service.
  return { agentKey: agentKey!, mandate: m };
}

export function signed(route: SignedRoute, deps: AuthDeps): RequestHandler {
  return async (req, res, next) => {
    res.locals.verified = await verifyRequest(req, route, deps);
    next();
  };
}
