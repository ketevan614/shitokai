import { useEffect, useState } from "react";
import * as api from "../api";
import { gel, pct, shortHash, timeOf, usd } from "../format";
import { label } from "../labels";
import type { AuditResult, CostBreakdown, LotAssessment, Opportunity, State } from "../types";
import { Chip, ConfBadge, Countdown, TxSig } from "./common";

type Tab = "offers" | "auction" | "audit";
const TABS: [Tab, string][] = [["offers", "შეთავაზებები"], ["auction", "აუქციონი"], ["audit", "ჟურნალი"]];

export function RightTabs({ state, sessionId, onError }: { state: State | null; sessionId: string; onError: (e: unknown) => void }) {
  const [tab, setTab] = useState<Tab>("offers");
  return (
    <section className="panel right">
      <div className="tabs" role="tablist">
        {TABS.map(([k, t]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>{t}</button>
        ))}
      </div>
      {tab === "offers" && <Offers state={state} />}
      {tab === "auction" && <Auction state={state} />}
      {tab === "audit" && <Audit state={state} sessionId={sessionId} onError={onError} />}
    </section>
  );
}

// ---------------- Offers ----------------

function Offers({ state }: { state: State | null }) {
  const opps = state?.opportunities ?? [];
  if (opps.length === 0) return <p className="empty">შეთავაზებები ჯერ არ არის. დაწერეთ ჩატში, რა მანქანას ეძებთ.</p>;
  return (
    <div className="list">
      {opps.map((o) => (
        <OfferCard key={o.lotId} o={o} a={state!.assessments[o.lotId]} />
      ))}
    </div>
  );
}

function OfferCard({ o, a }: { o: Opportunity; a?: LotAssessment }) {
  const blocked = o.blocked || !!a?.blocked;
  const reasons = a?.blockReasons?.length ? a.blockReasons : o.reasons;
  const injected = reasons.includes("INJECTION_SUSPECTED") || !!a?.firewall.injectionSuspected;
  return (
    <article className={"offer" + (blocked ? " blocked" : "")}>
      <div className="offer-head">
        <strong>{o.title}</strong>
        <span className="score num" title="ქულა">{Math.round(o.score)}</span>
      </div>
      {blocked && (
        <div className="blockline">
          {injected ? "დაბლოკილია: მანიპულაციის მცდელობა" : "დაბლოკილია" + (reasons.length ? ": " + reasons.map(label).join(", ") : "")}
        </div>
      )}
      <div className="stats">
        <Stat k="მოგების ალბათობა" v={pct(o.winProbability)} />
        <Stat k="მოსალოდნელი ფასი" v={usd(o.expectedPriceUsd)} />
        <Stat k="მოსალოდნელი მარჟა" v={gel(o.expectedMarginGel)} tone={o.expectedMarginGel < 0 ? "neg" : "pos"} />
        <Stat k="მაქს. ბიდი" v={usd(o.maxBidUsd)} />
      </div>
      <div className="chips">
        <ConfBadge c={o.confidence} />
        {o.riskFlags.map((f) => <Chip key={f} tone="warn">{label(f)}</Chip>)}
        {!blocked && o.reasons.map((r) => <Chip key={r}>{label(r)}</Chip>)}
      </div>
      {a && <CostTable cost={a.cost} />}
    </article>
  );
}

function Stat({ k, v, tone }: { k: string; v: string; tone?: "pos" | "neg" }) {
  return (
    <div className="stat"><span className="muted small">{k}</span><b className={"num " + (tone ?? "")}>{v}</b></div>
  );
}

function Src({ cost, fields }: { cost: CostBreakdown; fields: string[] }) {
  const items = cost.sources.filter((s) => fields.includes(s.field));
  if (items.length === 0) return null;
  return (
    <details className="src">
      <summary>წყარო</summary>
      <div className="pop">
        {items.map((s, i) => (
          <div key={i}>
            {s.field !== fields[0] && <div className="small muted">{label(s.field)}</div>}
            {s.kbRecordIds.map((id) => <div key={id} className="mono small">{id}</div>)}
            {s.note && <div className="small muted">{s.note}</div>}
          </div>
        ))}
      </div>
    </details>
  );
}

function CostTable({ cost }: { cost: CostBreakdown }) {
  const rows: { name: string; val: string; src?: string[]; strong?: boolean; tone?: "pos" | "neg" }[] = [
    { name: label("bidUsd"), val: usd(cost.bidUsd), src: ["bidUsd"] },
    { name: label("auctionFeeUsd"), val: usd(cost.auctionFeeUsd), src: ["auctionFeeUsd"] },
    { name: label("usTransportUsd"), val: usd(cost.usTransportUsd), src: ["usTransportUsd"] },
    { name: label("oceanFreightUsd"), val: usd(cost.oceanFreightUsd), src: ["oceanFreightUsd"] },
    { name: label("customsGel"), val: gel(cost.customsGel), src: ["customsGel"] },
    { name: label("repairGel"), val: gel(cost.repairGel), src: ["repairGel", "repairRangeGel", "repairLines"] },
    { name: label("serviceFeeGel"), val: gel(cost.serviceFeeGel), src: ["serviceFeeGel"] },
    { name: label("totalGel"), val: gel(cost.totalGel), src: ["totalGel"], strong: true },
    { name: label("resaleLow"), val: gel(cost.resaleEstimateGel.low), src: ["resaleEstimateGel"] },
    { name: label("resaleMid"), val: gel(cost.resaleEstimateGel.mid) },
    { name: label("resaleHigh"), val: gel(cost.resaleEstimateGel.high) },
    { name: label("marginGel"), val: gel(cost.marginGel), strong: true, tone: cost.marginGel < 0 ? "neg" : "pos" },
  ];
  return (
    <details className="cost">
      <summary>ხარჯების დეტალები</summary>
      <table>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name} className={r.strong ? "strong" : ""}>
              <td>{r.name}</td>
              <td className={"num r " + (r.tone ?? "")}>{r.val}</td>
              <td className="srccell">{r.src && <Src cost={cost} fields={r.src} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {cost.notes.map((n, i) => <div key={i} className="note">⚠ {label(n)}</div>)}
    </details>
  );
}

// ---------------- Auction ----------------

function Auction({ state }: { state: State | null }) {
  const tracked = state?.tracked ?? [];
  const orders = state?.orders ?? [];
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    api.listPersonalities().then((l) => setNames(Object.fromEntries(l.map((p) => [p.id, p.name])))).catch(() => {});
  }, [state?.personalityId]);

  return (
    <div className="list">
      {tracked.length === 0 && <p className="empty">აქტიური ლოტები არ არის.</p>}
      {tracked.map((t) => (
        <article key={t.lotId} className="offer">
          <div className="offer-head">
            <strong>{t.title}</strong>
            <span className={"badge st-" + t.status}>{label(t.status)}</span>
          </div>
          <div className="small muted">{names[t.personalityId] ?? t.personalityId}</div>
          <div className="stats">
            <Stat k="მიმდინარე ბიდი" v={usd(t.currentBidUsd)} />
            <Stat k="ჩვენი ბიდი" v={t.ourBidUsd ? usd(t.ourBidUsd) : "—"} />
            <Stat k="მაქს. ბიდი" v={usd(t.maxBidUsd)} />
            <div className="stat"><span className="muted small">დარჩენილი დრო</span><b><Countdown endsAt={t.endsAt} /></b></div>
          </div>
          <div className="small">
            გადაჯაჭვება: <b className="num">{t.outbidCount}</b>
            {t.lastReason && <> · <Chip>{label(t.lastReason)}</Chip></>}
          </div>
        </article>
      ))}

      <h3>შეკვეთები</h3>
      {orders.length === 0 && <p className="empty">შეკვეთები არ არის.</p>}
      {orders.map((o) => (
        <article key={o.orderId} className="offer">
          <div className="offer-head"><strong className="mono">{o.orderId}</strong><b className="num">{usd(o.totalUsd)}</b></div>
          <div className="chips">
            <Chip>გადახდა: {label(o.paymentStatus)}</Chip>
            <Chip>მიტანა: {label(o.deliveryStage)}</Chip>
          </div>
          <div className="small">ტრანზაქცია: <TxSig sig={o.settleTxSig} /></div>
        </article>
      ))}
    </div>
  );
}

// ---------------- Audit ----------------

function Audit({ state, sessionId, onError }: { state: State | null; sessionId: string; onError: (e: unknown) => void }) {
  const [data, setData] = useState<AuditResult | null>(null);
  useEffect(() => {
    api.getAudit(sessionId).then(setData).catch(onError);
  }, [sessionId, state]);

  if (!data) return <p className="empty">იტვირთება…</p>;
  return (
    <div className="list">
      <div className={"chain " + (data.ok ? "ok" : "bad")}>
        {data.ok ? "ჯაჭვი დადასტურებულია ✓" : `ჯაჭვი დარღვეულია seq ${data.badSeq}`}
        <span className="mono small"> {shortHash(data.headHash)}</span>
      </div>
      {data.entries.length === 0 && <p className="empty">ჩანაწერები არ არის.</p>}
      {[...data.entries].reverse().map((e) => (
        <article key={e.seq} className="audit-row">
          <div className="row between">
            <span><b className="num">#{e.seq}</b> <span className="badge neutral">{label(e.actor)}</span> <b>{e.action}</b></span>
            <span className="small muted num">{timeOf(e.at)}</span>
          </div>
          <details>
            <summary className="small">მონაცემები</summary>
            <pre>{JSON.stringify(e.payload, null, 2)}</pre>
          </details>
          <div className="small muted">hash <span className="mono">{shortHash(e.hash)}</span>{e.solanaSig && <> · Solana: <TxSig sig={e.solanaSig} /></>}</div>
        </article>
      ))}
    </div>
  );
}
