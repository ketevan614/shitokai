// Webhooks, auction -> agent (API.md §6). POST {webhookUrl} with the event envelope, signed with
// HMAC-SHA256(AUCTION_WEBHOOK_SECRET, timestamp + "." + rawBody). Up to 6 attempts, retried after
// 1, 2, 4, 8 and 16 s; any 2xx within 5 s counts as delivered. Events can repeat or arrive out of
// order: receivers de-duplicate on `id` and re-fetch state before acting.
import { createHmac } from "node:crypto";
import type { WebhookEvent } from "@autobroker/shared";
import type { EventRecord } from "./service.js";

export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];

/** `v1=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>`, the X-Auction-Signature value. */
export function webhookSignature(secret: string, timestamp: string, rawBody: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export interface Delivery {
  eventId: string;
  type: WebhookEvent["type"];
  mandate: string;
  url: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastError?: string;
  createdAt: string;
  deliveredAt?: string;
}

export interface WebhookOptions {
  secret: string;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

export class WebhookDispatcher {
  /** The last 200 deliveries, newest last (GET /api/admin/webhooks). */
  readonly deliveries: Delivery[] = [];
  private pending = new Set<Promise<void>>();
  private readonly delays: number[];
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: WebhookOptions) {
    this.delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.fetch = opts.fetch ?? fetch;
    this.log = opts.log ?? ((msg) => console.warn(`[webhook] ${msg}`));
  }

  /** Queues the event for its mandate's webhookUrl. Events without one are not sent. */
  send({ event, webhookUrl }: EventRecord): void {
    if (!webhookUrl) return;
    const delivery: Delivery = {
      eventId: event.id, type: event.type, mandate: event.mandate, url: webhookUrl,
      status: "pending", attempts: 0, createdAt: new Date().toISOString(),
    };
    this.deliveries.push(delivery);
    if (this.deliveries.length > 200) this.deliveries.shift();
    const p: Promise<void> = this.deliver(delivery, JSON.stringify(event)).finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /** Waits for every queued delivery to finish (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  private async deliver(d: Delivery, rawBody: string): Promise<void> {
    const attempts = this.delays.length + 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      d.attempts = attempt;
      const timestamp = Date.now().toString(); // signed again on every attempt
      try {
        const res = await this.fetch(d.url, {
          method: "POST",
          body: rawBody,
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            "Content-Type": "application/json",
            "X-Auction-Event-Id": d.eventId,
            "X-Auction-Timestamp": timestamp,
            "X-Auction-Signature": webhookSignature(this.opts.secret, timestamp, rawBody),
          },
        });
        await res.arrayBuffer().catch(() => undefined);
        if (res.status >= 200 && res.status < 300) {
          d.status = "delivered";
          d.deliveredAt = new Date().toISOString();
          delete d.lastError;
          return;
        }
        d.lastError = `HTTP ${res.status}`;
      } catch (e) {
        d.lastError = (e as Error).name === "TimeoutError" ? `no answer in ${this.timeoutMs} ms` : (e as Error).message;
      }
      if (attempt < attempts) await new Promise((r) => setTimeout(r, this.delays[attempt - 1]));
    }
    d.status = "failed";
    this.log(`${d.type} ${d.eventId} to ${d.url} failed after ${attempts} attempts: ${d.lastError}`);
  }
}
