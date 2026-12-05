// REST (API.md §4) and the admin endpoints (§9). Every /api route except /api/admin/* and
// /api/tbc/callback is signed. With the mock card rail it also serves the mock approval page.
import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { CardRailError, TbcMock, type CardPayment } from "@autobroker/payments";
import { AuctionError, invalid } from "../errors.js";
import type { AuctionService } from "../service.js";
import type { WebhookDispatcher } from "../webhooks.js";
import { createAuthDeps, signed, type AuthDeps, type Verified } from "./auth.js";

export interface AppOptions {
  service: AuctionService;
  adminToken: string | null;
  clock?: () => number;
  log?: (msg: string) => void;
  /** Shared with the MCP server (nonces, mandate cache). */
  auth?: AuthDeps;
  webhooks?: WebhookDispatcher | null;
}

const verified = (res: Response) => res.locals.verified as Verified;
const mandateOf = (res: Response) => verified(res).mandate!;

/** The JSON body, parsed after the signature was checked over the raw bytes. */
function jsonBody(req: Request): unknown {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (raw.length === 0) return undefined;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw invalid(["body"], "the body is not valid JSON");
  }
}

/** Query numbers arrive as text; anything that is not a plain number fails validation later. */
const num = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const gel = (tetri: number) => `${Math.floor(tetri / 100)}.${String(tetri % 100).padStart(2, "0")} GEL`;

/** The mock card approval page. Plainly a sandbox page: no bank name or branding, no card fields. */
function approvalPage(p: CardPayment, note = ""): string {
  const open = p.status === "created";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mock card hold (sandbox)</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}
.tag{display:inline-block;background:#fde68a;padding:.1rem .5rem;border-radius:4px;font-size:.8rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem 1rem}dt{color:#666}dd{margin:0;word-break:break-all}
button{font:inherit;padding:.5rem 1rem;margin-right:.5rem;cursor:pointer}</style></head><body>
<p><span class="tag">SANDBOX — mock card rail, no real card or money</span></p>
<h1>Approve the hold?</h1>
<p>The auction asks to hold this amount for your agent's mandate. Captures happen only when a lot is won.</p>
<dl><dt>Amount</dt><dd>${esc(gel(p.amountTetri))}</dd><dt>For</dt><dd>${esc(p.orderRef)}</dd>
<dt>Payment</dt><dd>${esc(p.payId)}</dd><dt>Status</dt><dd><b>${esc(p.status)}</b></dd></dl>
${note ? `<p>${esc(note)}</p>` : ""}
${open ? `<form method="post"><button name="action" value="approve">Approve hold</button><button name="action" value="decline">Decline (simulate the bank)</button></form>`
    : `<p><a href="${esc(p.returnUrl)}">Back</a></p>`}
</body></html>`;
}

function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

export function createApp(opts: AppOptions): express.Express {
  const { service } = opts;
  const clock = opts.clock ?? Date.now;
  const log = opts.log ?? ((msg: string) => console.error(`[auction] ${msg}`));
  const deps: AuthDeps = opts.auth ?? createAuthDeps(service.chain, clock);
  const catalog = signed({ mandate: "optional" }, deps);
  const withMandate = signed({ mandate: "required" }, deps);
  const withFreshMandate = signed({ mandate: "required", fresh: true }, deps);
  const rawBody = express.raw({ type: () => true, limit: "64kb" });

  const app = express();
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, chain: service.chain.mode, merchant: service.chain.merchant, mint: service.chain.mint });
  });

  // ---------------------------------------------------------------- admin (X-Admin-Token)
  const admin = express.Router();
  admin.use(rawBody, (req, _res, next) => {
    const token = req.get("X-Admin-Token");
    if (!opts.adminToken) throw new AuctionError("SIGNATURE_INVALID", "admin endpoints are off: set AUCTION_ADMIN_TOKEN");
    if (!token) throw new AuctionError("SIGNATURE_MISSING", "missing headers: X-Admin-Token", { headers: ["X-Admin-Token"] });
    if (!sameSecret(token, opts.adminToken)) throw new AuctionError("SIGNATURE_INVALID", "wrong X-Admin-Token");
    next();
  });
  admin.post("/reset", (_req, res) => {
    service.reset();
    res.json({ ok: true, lots: service.searchLots({}).lots.length });
  });
  admin.post("/lots/:lotId/end-in", (req, res) => {
    const b = jsonBody(req) as { seconds?: unknown } | undefined;
    res.json(service.endIn(req.params.lotId, b?.seconds));
  });
  admin.get("/events", (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    res.json({ events: service.events.slice(-limit).reverse() });
  });
  admin.get("/webhooks", (_req, res) => {
    res.json({ enabled: Boolean(opts.webhooks), deliveries: [...(opts.webhooks?.deliveries ?? [])].reverse() });
  });
  admin.post("/orders/:orderId/advance", (req, res) => {
    res.json(service.advanceDelivery(req.params.orderId, jsonBody(req)));
  });
  admin.post("/orders/:orderId/damage", (req, res) => {
    res.json(service.reportDamage(req.params.orderId, jsonBody(req)));
  });
  admin.get("/refunds", (_req, res) => {
    res.json({ refunds: service.listRefunds() });
  });
  admin.post("/refunds/:refundId/approve", (req, res) => {
    res.json(service.approveRefund(req.params.refundId));
  });
  admin.post("/refunds/:refundId/reject", (req, res) => {
    res.json(service.rejectRefund(req.params.refundId));
  });
  admin.get("/disputes", (_req, res) => {
    res.json({ disputes: service.listDisputes() });
  });
  admin.post("/disputes/:disputeId/resolve", (req, res) => {
    res.json(service.resolveDispute(req.params.disputeId));
  });
  admin.post("/tbc/decline-next", async (req, res) => {
    const rail = service.cardRail;
    if (!rail?.declineNext) {
      throw new AuctionError("TBC_UNAVAILABLE", "decline-next needs the TBC emulator or the mock (TBC_MODE=emulator or mock)");
    }
    const kind = (jsonBody(req) as { kind?: unknown } | undefined)?.kind ?? "any";
    if (kind !== "hold" && kind !== "capture" && kind !== "any") throw invalid(["kind"], "kind must be hold, capture or any");
    await rail.declineNext(kind);
    res.json({ ok: true, next: kind });
  });
  app.use("/api/admin", admin);

  // ---------------------------------------------------------------- signed API
  const api = express.Router();
  api.use(rawBody);
  api.get("/lots", catalog, (req, res) => {
    const q = req.query;
    res.json(service.searchLots({
      make: q.make, model: q.model, yearFrom: num(q.yearFrom), yearTo: num(q.yearTo), fuel: q.fuel,
      maxBidUsd: num(q.maxBidUsd), status: q.status, limit: num(q.limit), cursor: q.cursor,
    }));
  });
  api.get("/lots/:lotId", catalog, (req, res) => {
    res.json(service.getLot(req.params.lotId, verified(res).mandate?.address));
  });
  api.get("/lots/:lotId/seller-description", catalog, (req, res) => {
    res.json(service.getSellerDescription(req.params.lotId));
  });
  api.get("/fees/quote", catalog, (req, res) => {
    res.json(service.quoteFees(num(req.query.bidUsd)));
  });
  api.post("/mandates/register", withMandate, async (req, res) => {
    const { created, registration } = await service.registerMandate(mandateOf(res), jsonBody(req));
    res.status(created && registration.rail === "tbc" ? 201 : 200).json(registration);
  });
  api.get("/mandates/:address", withMandate, (req, res) => {
    res.json(service.getRegistration(mandateOf(res), req.params.address));
  });
  api.post("/bids", withFreshMandate, async (req, res) => {
    const { created, bid } = await service.placeBid(mandateOf(res), jsonBody(req));
    res.status(created ? 201 : 200).json(bid);
  });
  api.get("/bids/:bidId", withMandate, (req, res) => {
    res.json(service.getBid(mandateOf(res), req.params.bidId));
  });
  api.get("/orders/:orderId", withMandate, (req, res) => {
    res.json(service.getOrder(mandateOf(res), req.params.orderId));
  });
  api.post("/orders/:orderId/pay", withFreshMandate, async (req, res) => {
    const order = await service.payOrder(mandateOf(res), req.params.orderId, jsonBody(req));
    res.status(order.payment.status === "capturing" ? 202 : 200).json(order);
  });
  api.post("/orders/:orderId/refund", withMandate, (req, res) => {
    res.status(201).json(service.requestRefund(mandateOf(res), req.params.orderId, jsonBody(req)));
  });
  api.post("/orders/:orderId/dispute", withMandate, (req, res) => {
    res.status(201).json(service.openDispute(mandateOf(res), req.params.orderId, jsonBody(req)));
  });
  // Not signed: the bank calls it. Only the payment id is used; the status is re-fetched (API.md §4).
  api.post("/tbc/callback", async (req, res) => {
    const b = (jsonBody(req) ?? {}) as Record<string, unknown>;
    res.json(await service.cardCallback(b.PaymentId ?? b.paymentId ?? b.payId));
  });
  app.use("/api", api);

  // ---------------------------------------------------------------- mock card approval (TBC_MODE=mock)
  const cardPage = express.Router();
  cardPage.use(express.urlencoded({ extended: false, limit: "4kb" }));
  const mockRail = () => {
    const rail = service.cardRail;
    if (!(rail instanceof TbcMock)) throw new AuctionError("TBC_UNAVAILABLE", "the mock card rail is off");
    return rail;
  };
  cardPage.get("/tbc-mock/approve/:payId", async (req, res) => {
    res.type("html").send(approvalPage(await mockRail().getPayment(req.params.payId)));
  });
  cardPage.post("/tbc-mock/approve/:payId", async (req, res) => {
    const rail = mockRail();
    const { payId } = req.params;
    const action = (req.body as Record<string, unknown> | undefined)?.action;
    if (action !== "approve" && action !== "decline") throw invalid(["action"], "action must be approve or decline");
    const before = await rail.getPayment(payId);
    if (before.status === "created") {
      if (action === "decline") rail.declineNext("hold");
      await rail.approve(payId);
      await service.syncCard(payId); // the auction learns at once; the callback arrives too
    }
    const after = await rail.getPayment(payId);
    const note = after.status === "waiting_confirm" ? "Approved. Your agent can bid now."
      : after.status === "failed" ? "Declined. Your agent was told; it can register the mandate again for a new hold." : "";
    res.type("html").send(approvalPage(after, note));
  });
  cardPage.get("/tbc/return", (_req, res) => {
    res.type("html").send("<!doctype html><title>Done</title><p>Done. You can close this tab and go back to the chat.</p>");
  });
  app.use(cardPage);

  app.use("/api", (req, res) => {
    res.status(404).json({ error: { code: "VALIDATION_FAILED", message: `no endpoint ${req.method} ${req.originalUrl.split("?")[0]}` } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof CardRailError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "UNAVAILABLE" ? 503 : 409;
      res.status(status).json({ error: { code: err.code === "UNAVAILABLE" ? "TBC_UNAVAILABLE" : "VALIDATION_FAILED", message: err.message } });
      return;
    }
    if (err instanceof AuctionError) {
      res.status(err.status).json(err.toBody());
      return;
    }
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === "entity.too.large") {
      res.status(413).json(invalid(["body"], "the body is larger than 64 KB").toBody());
      return;
    }
    if (typeof e?.status === "number" && e.status >= 400 && e.status < 500) {
      res.status(400).json(invalid(["body"], e.message ?? "bad request").toBody());
      return;
    }
    log(`internal error: ${(err as Error)?.stack ?? err}`);
    res.status(500).json({ error: { code: "INTERNAL", message: "internal error" } });
  });
  return app;
}
