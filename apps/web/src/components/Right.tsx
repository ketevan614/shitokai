import { useEffect, useState } from "react";
import * as api from "../api";
import { gel, pct, shortHash, timeOf, usd } from "../format";
import { label, noteLabel } from "../labels";
import type { AuditResult, CostBreakdown, LotAssessment, Opportunity, State } from "../types";
import { Chip, ConfBadge, Countdown, TxSig } from "./common";
import { DamageDetail, RepairPlanModal } from "./Repair";

export interface RightProps {
  state: State | null; sessionId: string; onError: (e: unknown) => void; onState: (s: State) => void;
  onChat: (text: string) => void; onNeedMandate: () => void; chatBusy: boolean;
}

type Tab = "offers" | "auction" | "audit";
const TABS: [Tab, string][] = [["offers", "შეთავაზებები"], ["auction", "აუქციონი"], ["audit", "ჟურნალი"]];

export function RightTabs(p: RightProps) {
  const { state, sessionId, onError } = p;
  const [tab, setTab] = useState<Tab>("offers");
  const [planLot, setPlanLot] = useState<string | null>(null);
  return (
    <section className="panel right">
      <div className="tabs" role="tablist">
        {TABS.map(([k, t]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>{t}</button>
        ))}
      </div>
      {tab === "offers" && <Offers {...p} onPlan={setPlanLot} />}
      {tab === "auction" && <Auction {...p} onPlan={setPlanLot} />}
      {tab === "audit" && <Audit state={state} sessionId={sessionId} onError={onError} />}
      {planLot && <RepairPlanModal sessionId={sessionId} lotId={planLot} notes={state?.assessments[planLot]?.cost.notes} onClose={() => setPlanLot(null)} onError={onError} />}
    </section>
  );
}

// ---------------- Offers ----------------

function Offers({ state, onChat, chatBusy, onPlan }: RightProps & { onPlan: (lotId: string) => void }) {
  const opps = state?.opportunities ?? [];
  // Blocked lots (e.g. a poisoned listing) may exist only as assessments: show them too.
  const listed = new Set(opps.map((o) => o.lotId));
  const extra: Opportunity[] = Object.values(state?.assessments ?? {})
    .filter((a) => a.blocked && !listed.has(a.lot.lotId))
    .map((a) => ({
      lotId: a.lot.lotId, title: `${a.lot.year} ${a.lot.make} ${a.lot.model} (${a.lot.lotId})`, score: 0, winProbability: 0,
      expectedPriceUsd: 0, expectedMarginGel: a.cost.marginGel, expectedProfitGel: 0, capitalUsd: 0, roi: 0, maxBidUsd: 0,
      confidence: a.cost.confidence, riskFlags: [], reasons: a.blockReasons, blocked: true,
    }));
  const all = [...opps, ...extra];
  return (
    <div className="list">
      {all.length === 0 && (
        (state?.messages.length ?? 0) > 0
          ? <p className="empty">შეთავაზებები ახლა ცარიელია (პერსონალობის ან ძიების პირობების შეცვლისას სია ნულდება). სთხოვეთ აგენტს ხელახლა მოძებნოს ჩატში.</p>
          : <p className="empty">შეთავაზებები ჯერ არ არის. დაწერეთ ჩატში, რა მანქანას ეძებთ.</p>
      )}
      {all.map((o) => (
        <OfferCard key={o.lotId} o={o} a={state!.assessments[o.lotId]} busy={chatBusy}
          onBid={() => onChat(`დაიწყე ფსონები ლოტზე ${o.lotId}`)} onPlan={() => onPlan(o.lotId)} />
      ))}
    </div>
  );
}

function OfferCard({ o, a, busy, onBid, onPlan }: { o: Opportunity; a?: LotAssessment; busy: boolean; onBid: () => void; onPlan: () => void }) {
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
      {blocked && a?.firewall.quotedSuspiciousText && <div className="small muted">ლისტინგში ნაპოვნი ტექსტი: „{a.firewall.quotedSuspiciousText}“</div>}
      {!(blocked && o.maxBidUsd === 0 && o.winProbability === 0) && <div className="stats">
        <Stat k="მოგების ალბათობა" v={pct(o.winProbability)} />
        <Stat k="მოსალოდნელი ფასი" v={usd(o.expectedPriceUsd)} />
        <Stat k="მოსალოდნელი მარჟა" v={gel(o.expectedMarginGel)} tone={o.expectedMarginGel < 0 ? "neg" : "pos"} />
        <Stat k="მაქს. ბიდი" v={usd(o.maxBidUsd)} />
      </div>}
      <div className="chips">
        <ConfBadge c={o.confidence} />
        {o.riskFlags.map((f) => <Chip key={f} tone="warn">{label(f)}</Chip>)}
        {!blocked && o.reasons.map((r) => <Chip key={r}>{label(r)}</Chip>)}
      </div>
      <div className="row">
        {!blocked && <button className="primary" disabled={busy} onClick={onBid}>ფსონების დაწყება ამ ლოტზე</button>}
        {a && <button onClick={onPlan}>შეკეთების გეგმა</button>}
      </div>
      {a && <CostTable cost={a.cost} />}
      {a && <DamageDetail a={a} />}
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
  const mockFields = new Set(cost.notes.filter((n) => n.startsWith("MOCK_DATA:")).map((n) => n.split(":")[1]));
  const isMock = (src?: string[]) => !!src?.some((f) => mockFields.has(f));
  const problemNotes = cost.notes.filter((n) => !n.startsWith("MOCK_DATA:") && !n.startsWith("CONTINGENCY:"));
  const contingency = cost.notes.find((n) => n.startsWith("CONTINGENCY:"));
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
              <td>{r.name}{isMock(r.src) && <> <span className="badge warn" title="სატესტო მონაცემი">placeholder</span></>}</td>
              <td className={"num r " + (r.tone ?? "")}>{r.val}</td>
              <td className="srccell">{r.src && <Src cost={cost} fields={r.src} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {contingency && <div className="note">{noteLabel(contingency)}</div>}
      {problemNotes.map((n, i) => <div key={i} className="note">⚠ {noteLabel(n)}</div>)}
      {cost.repairLines.length > 0 && (
        <table>
          <tbody>
            {cost.repairLines.map((l, i) => (
              <tr key={i}>
                <td className="small">
                  {label(l.code)}{l.action ? ` (${label(l.action)})` : ""}
                  {l.n === 0 && <> <span className="badge bad">ფასი არ არის</span></>}
                  {l.estimated && <> <span className="badge warn">სავარაუდო</span></>}
                  {cost.notes.includes("PART_PRICE_FROM_OTHER_MODELS:" + l.code) && <> <span className="badge warn">სხვა მოდელის ფასი</span></>}
                  {isMock(["repairGel"]) && <> <span className="badge warn">placeholder</span></>}
                </td>
                <td className="num r small">{l.n === 0 ? "—" : gel(l.midTetri)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

// ---------------- Auction ----------------

function Auction({ state, sessionId, onState, onError, onNeedMandate, onPlan }: RightProps & { onPlan: (lotId: string) => void }) {
  const [retrying, setRetrying] = useState<string | null>(null);
  const [retryMsg, setRetryMsg] = useState<Record<string, string>>({});
  const retry = async (orderId: string) => {
    setRetrying(orderId);
    try {
      const r = await api.retryPayment(sessionId, orderId);
      onState(r.state);
      const res = r.result;
      const msg = res.paid ? "გადახდა წარმატებით შესრულდა." : res.explanationKa ?? res.reason ?? "გადახდა ვერ მოხერხდა.";
      setRetryMsg((m) => ({ ...m, [orderId]: (res.paid ? "✓ " : "") + msg + (res.reason === "NEEDS_NEW_MANDATE" ? "|NEW" : "") }));
      if (res.reason === "NEEDS_NEW_MANDATE") onNeedMandate();
    } catch (e) {
      onError(e);
    } finally {
      setRetrying(null);
    }
  };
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
          {t.status === "won" && <div className="row"><button onClick={() => onPlan(t.lotId)}>შეკეთების გეგმა</button></div>}
          <div className="small">
            გადაჯაჭვება: <b className="num">{t.outbidCount}</b>
            {t.lastReason && <> · <Chip>{label(t.lastReason)}</Chip></>}
          </div>
        </article>
      ))}

      <h3>შეკვეთები</h3>
      {orders.length === 0 && <p className="empty">შეკვეთები არ არის.</p>}
      {orders.map((o) => {
        const failed = o.status === "awaiting_payment" && o.paymentStatus === "failed";
        const msg = retryMsg[o.orderId]?.replace("|NEW", "");
        const needNew = retryMsg[o.orderId]?.endsWith("|NEW");
        return (
        <article key={o.orderId} className="offer">
          <div className="offer-head"><strong className="mono">{o.orderId}</strong><b className="num">{usd(o.totalUsd)}</b></div>
          <div className="chips">
            <Chip>სტატუსი: {label(o.status)}</Chip>
            <Chip tone={o.paymentStatus === "failed" ? "bad" : undefined}>გადახდა: {label(o.paymentStatus)}</Chip>
            <Chip>მიტანა: {label(o.deliveryStage)}</Chip>
          </div>
          <div className="small">ტრანზაქცია: <TxSig sig={o.settleTxSig} /></div>
          {failed && (
            <div className="failbox">
              <strong>გადახდა ვერ მოხერხდა.</strong> შეკვეთა ელოდება გადახდას.
              {msg && <div style={{ marginTop: 4 }}>{msg}</div>}
              {needNew && <div style={{ marginTop: 4 }}><b>მარცხენა პანელში შექმენით ახალი მანდატი არხით Solana</b>, გადახდა ავტომატურად შესრულდება.</div>}
              <div className="row">
                <button className="primary" disabled={retrying === o.orderId} onClick={() => retry(o.orderId)}>{retrying === o.orderId ? "ვცდილობთ…" : "გადახდის გამეორება"}</button>
                {needNew && <button onClick={onNeedMandate}>ახალი მანდატის ფორმა</button>}
              </div>
            </div>
          )}
          {!failed && msg && <div className="small">{msg}</div>}
          <div className="row"><button onClick={() => onPlan(o.lotId)}>შეკეთების გეგმა</button></div>
        </article>
        );
      })}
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
