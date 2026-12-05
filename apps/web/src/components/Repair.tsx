import { useEffect, useState } from "react";
import * as api from "../api";
import { gel } from "../format";
import { label, noteLabel } from "../labels";
import type { LotAssessment, RepairPlan } from "../types";
import { Chip, ConfBadge } from "./common";

export function RepairPlanModal({ sessionId, lotId, notes = [], onClose, onError }: { sessionId: string; lotId: string; notes?: string[]; onClose: () => void; onError: (e: unknown) => void }) {
  const [plan, setPlan] = useState<RepairPlan | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api.getRepairPlan(sessionId, lotId).then(setPlan).catch((e) => { setFailed(true); onError(e); });
  }, [sessionId, lotId]);

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="შეკეთების გეგმა" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>შეკეთების გეგმა: {plan?.title ?? lotId}</h2>
          <button onClick={onClose} aria-label="დახურვა">✕</button>
        </div>
        {!plan && <p className="empty">{failed ? "გეგმა ვერ ჩაიტვირთა." : "იტვირთება…"}</p>}
        {plan && (
          <>
            {plan.steps.length === 0 && <p className="empty">შეკეთების ეტაპები არ არის.</p>}
            {plan.steps.map((s, i) => (
              <div key={s.stage} className="stage">
                <div className="row between" style={{ marginTop: 0 }}>
                  <strong>{i + 1}. {s.titleKa}</strong>
                  <b className="num">{gel(s.subtotalMidGel)}</b>
                </div>
                <table>
                  <tbody>
                    {s.items.map((it, j) => (
                      <tr key={j}>
                        <td>
                          {label(it.code)} {it.action && <span className="muted small">({label(it.action)})</span>}
                          {it.priceMissing && <> <span className="badge bad">ფასი არ არის</span></>}
                          {it.estimated && <> <span className="badge warn">სავარაუდო</span></>}
                          {notes.includes("PART_PRICE_FROM_OTHER_MODELS:" + it.code) && <> <span className="badge warn">სხვა მოდელის ფასი</span></>}
                        </td>
                        <td className="num r">{it.priceMissing ? "—" : `${gel(it.lowGel)} – ${gel(it.highGel)}`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
            <dl className="kv">
              <dt>ჯამური დიაპაზონი</dt><dd className="num">{gel(plan.totalRangeGel.low)} – {gel(plan.totalRangeGel.high)} (საშ. {gel(plan.totalRangeGel.mid)})</dd>
              <dt>ბიუჯეტი რეზერვით</dt><dd className="num"><b>{gel(plan.budgetWithReserveGel)}</b></dd>
              <dt>სანდოობა</dt><dd><ConfBadge c={plan.confidence} /></dd>
            </dl>
            {plan.notSeenInPhotos.length > 0 && (
              <div className="warnbox">
                <strong>ფოტოებზე არ ჩანს</strong>
                <div className="chips">{plan.notSeenInPhotos.map((p) => <Chip key={p} tone="warn">{label(p)}</Chip>)}</div>
              </div>
            )}
            {plan.signals.length > 0 && (
              <div className="warnbox"><strong>სტრუქტურული ნიშნები</strong>
                <ul>{plan.signals.map((s) => <li key={s}>{label(s)}</li>)}</ul>
              </div>
            )}
            {plan.checkFirst.length > 0 && (
              <div className="warnbox"><strong>ჯერ გადაამოწმეთ</strong>
                <ul>{plan.checkFirst.map((n) => <li key={n}>{noteLabel(n)}</li>)}</ul>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function DamageDetail({ a }: { a: LotAssessment }) {
  const d = a.damage;
  const uncovered = d.uncoveredParts ?? [];
  const signals = d.structuralSignals ?? [];
  const cov = d.coverage;
  return (
    <details className="cost">
      <summary>დაზიანების დეტალები</summary>
      <div className="small" style={{ margin: "6px 0" }}>
        {cov != null && <>ფოტოებით დაფარულია: <b className="num">{Math.round(cov * 100)}%</b> · </>}
        ფოტო: <b className="num">{d.photosUsed ?? 0}</b> · <ConfBadge c={d.overallConfidence} />
      </div>
      {d.notesKa && <div className="small muted">{d.notesKa}</div>}
      <table>
        <tbody>
          {d.parts.map((p, i) => (
            <tr key={i}>
              <td>
                {label(p.partCode)} <span className="muted small">({label(p.action)})</span>
                <div className="small muted">
                  {p.origin ? label(p.origin) : ""}
                  {p.evidencePhotos && p.evidencePhotos.length > 0 && <> · ფოტო {p.evidencePhotos.map((n) => "#" + n).join(", ")}</>}
                </div>
              </td>
              <td className="r">{p.severity ? <span className={"badge " + (p.severity === "cosmetic" ? "neutral" : p.severity === "moderate" ? "warn" : "bad")}>{label(p.severity)}</span> : <span className="muted small">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(uncovered.length > 0 || signals.length > 0 || (cov != null && cov < 0.6) || (d.photosUsed ?? 0) === 0) && (
        <div className="warnbox">
          <strong>გაფრთხილება: შეფასება არასრულია</strong>
          {(d.photosUsed ?? 0) === 0 && <div className="small">ფოტოები არ გამოყენებულა, შეფასება მხოლოდ ლისტინგის კოდებზეა.</div>}
          {uncovered.length > 0 && (
            <div className="small">ფოტოებზე არ ჩანს: {uncovered.map(label).join(", ")}</div>
          )}
          {signals.length > 0 && <div className="small">სტრუქტურული ნიშნები: {signals.map(label).join(", ")}</div>}
        </div>
      )}
      {(d.extraDamageCodes ?? []).length > 0 && <div className="small muted">დამატებითი კოდები: {d.extraDamageCodes!.map(label).join(", ")}</div>}
    </details>
  );
}
