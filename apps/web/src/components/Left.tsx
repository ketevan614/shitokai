import { useEffect, useState } from "react";
import * as api from "../api";
import { baseToCents, gel, shortAddr, usd } from "../format";
import { FUELS, label } from "../labels";
import type { Confidence, MandateInput, Personality, PersonalityParams, State } from "../types";
import { Bar, Chip, Countdown, Section, useNow } from "./common";

interface Common {
  state: State | null;
  sessionId: string;
  onState: (s: State) => void;
  onError: (e: unknown) => void;
}

export function MandatePanel({ state, sessionId, onState, onError, railHint }: Common & { railHint: { rail: "solana" | "tbc"; n: number } | null }) {
  const m = state?.mandate ?? null;
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({
    total: 20000, perLot: 8000, lots: 2, minutes: 60, landed: 40000, rail: "solana" as "solana" | "tbc",
    fuel: ["petrol", "hybrid", "diesel"], minYear: 2012,
  });
  const now = useNow();

  // The payment-failed flow asks for a new Solana mandate: open the form with that rail preselected.
  useEffect(() => {
    if (!railHint) return;
    setF((x) => ({ ...x, rail: railHint.rail }));
    setEditing(true);
  }, [railHint?.n]);

  const create = async () => {
    const input: MandateInput = {
      totalCapUsd: Math.round(f.total * 100), maxPerLotUsd: Math.round(f.perLot * 100), maxLots: f.lots,
      expiresInMinutes: f.minutes, landedCostLimitGel: Math.round(f.landed * 100), rail: f.rail, allowedFuel: f.fuel, minYear: f.minYear,
    };
    setBusy(true);
    try {
      onState((await api.createMandate(sessionId, input)).state);
      setEditing(false);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const revoke = async () => {
    setBusy(true);
    try {
      onState((await api.revokeMandate(sessionId)).state);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const badge = state?.modes.chain === "mock" ? <span className="badge warn">MOCK chain</span> : null;

  if (m && !editing) {
    const total = baseToCents(m.totalCap);
    const left = m.expiresAt * 1000 - now;
    return (
      <Section title="მანდატი" right={badge}>
        <dl className="kv">
          <dt>მისამართი</dt><dd className="mono">{shortAddr(m.address)}</dd>
          <dt>არხი</dt><dd>{label(m.rail)}</dd>
          <dt>მთლიანი ლიმიტი</dt><dd className="num">{usd(total)}</dd>
          <dt>ლიმიტი ლოტზე</dt><dd className="num">{usd(baseToCents(m.maxPerLot))}</dd>
          <dt>საბოლოო ღირებულება</dt><dd className="num">{gel(m.landedCostLimitTetri)}</dd>
          <dt>საწვავი</dt><dd>{m.allowedFuel.map(label).join(", ") || "—"}</dd>
          <dt>წელი ≥</dt><dd className="num">{m.minYear}</dd>
        </dl>
        <div className="prog">
          <div className="prog-label"><span>დახარჯული</span><span className="num">{usd(baseToCents(m.spent))} / {usd(total)}</span></div>
          <Bar value={m.spent} max={m.totalCap} />
        </div>
        <div className="prog">
          <div className="prog-label"><span>დარეზერვებული</span><span className="num">{usd(baseToCents(m.reserved))} / {usd(total)}</span></div>
          <Bar value={m.reserved} max={m.totalCap} tone="warn" />
        </div>
        <div className="row between">
          <span>მოგებული ლოტები: <b className="num">{m.lotsWon} / {m.maxLots}</b></span>
          <span>{m.revoked ? <Chip tone="bad">გაუქმებულია</Chip> : left <= 0 ? <Chip tone="bad">ვადა ამოიწურა</Chip> : <>ვადა: <b><Countdown endsAt={new Date(m.expiresAt * 1000).toISOString()} /></b></>}</span>
        </div>
        {m.revoked && <div className="blockline">მანდატი გაუქმებულია. აგენტს ფსონის დადება აღარ შეუძლია.</div>}
        <div className="row">
          <button className="danger" disabled={busy || m.revoked} onClick={revoke}>მანდატის გაუქმება</button>
          <button disabled={busy} onClick={() => setEditing(true)}>ახალი მანდატი / არხის შეცვლა</button>
        </div>
      </Section>
    );
  }

  const num = (k: keyof typeof f, v: string) => setF({ ...f, [k]: Number(v) });
  return (
    <Section title="მანდატი" right={badge}>
      {m ? (
        <p className="warnline small">ახალი მანდატი ჩაანაცვლებს მოქმედს (დახარჯული თანხა და ლოტების მთვლელი ნულიდან დაიწყება). ახლა: {label(m.rail)}.</p>
      ) : (
        <p className="muted small">აგენტი დახარჯავს მხოლოდ ამ ლიმიტებში. ლიმიტებს ჯაჭვი ამოწმებს.</p>
      )}
      <div className="form-grid">
        <label>მთლიანი ლიმიტი ($)<input type="number" min={0} value={f.total} onChange={(e) => num("total", e.target.value)} /></label>
        <label>მაქს. ლოტზე ($)<input type="number" min={0} value={f.perLot} onChange={(e) => num("perLot", e.target.value)} /></label>
        <label>მაქს. ლოტები<input type="number" min={1} value={f.lots} onChange={(e) => num("lots", e.target.value)} /></label>
        <label>ვადა (წუთი)<input type="number" min={1} value={f.minutes} onChange={(e) => num("minutes", e.target.value)} /></label>
        <label>საბოლოო ღირებულება (₾)<input type="number" min={0} value={f.landed} onChange={(e) => num("landed", e.target.value)} /></label>
        <label>მინ. წელი<input type="number" min={1990} value={f.minYear} onChange={(e) => num("minYear", e.target.value)} /></label>
      </div>
      <div className="seg" role="group" aria-label="rail">
        {(["solana", "tbc"] as const).map((r) => (
          <button key={r} type="button" className={f.rail === r ? "active" : ""} onClick={() => setF({ ...f, rail: r })}>{label(r)}</button>
        ))}
      </div>
      <div className="checks">
        {FUELS.map((x) => (
          <label key={x} className="check">
            <input type="checkbox" checked={f.fuel.includes(x)} onChange={(e) => setF({ ...f, fuel: e.target.checked ? [...f.fuel, x] : f.fuel.filter((y) => y !== x) })} />
            {label(x)}
          </label>
        ))}
      </div>
      <button className="primary full" disabled={busy || f.fuel.length === 0} onClick={create}>{m ? "ახალი მანდატის შექმნა (ჩანაცვლება)" : "მანდატის შექმნა"}</button>
      {m && <button className="full" disabled={busy} onClick={() => setEditing(false)}>გაუქმება</button>}
    </Section>
  );
}

// ---------------- Personalities ----------------

function ParamChips({ p }: { p: PersonalityParams }) {
  return (
    <div className="chips">
      <Chip>ბიდი ≤ {Math.round(p.maxBidFractionOfCeiling * 100)}%</Chip>
      <Chip>{label(p.entryTiming)}{p.entryTiming === "last_seconds" && p.lastSecondsWindow ? ` ${p.lastSecondsWindow}წმ` : ""}</Chip>
      <Chip>{label(p.incrementStyle)}{p.incrementStyle === "jump" && p.jumpFraction ? ` ${Math.round(p.jumpFraction * 100)}%` : ""}</Chip>
      <Chip>მარჟა ≥ {gel(p.minMarginGel)}</Chip>
      <Chip>სანდოობა ≥ {label(p.minConfidence)}</Chip>
      <Chip>ლოტები ≤ {p.maxConcurrentLots}</Chip>
      <Chip>გასვლა {p.walkAwayAfterOutbids}-ზე</Chip>
    </div>
  );
}

const DEFAULT_PARAMS: PersonalityParams = {
  maxBidFractionOfCeiling: 0.85, entryTiming: "mid", lastSecondsWindow: null, incrementStyle: "minimum", jumpFraction: null,
  minMarginGel: 200000, minConfidence: "medium", maxConcurrentLots: 2, walkAwayAfterOutbids: 5,
};

export function PersonalityPanel({ state, sessionId, onState, onError }: Common) {
  const [list, setList] = useState<Personality[]>([]);
  const [tab, setTab] = useState<"text" | "form">("text");
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [params, setParams] = useState<PersonalityParams>(DEFAULT_PARAMS);
  const [draft, setDraft] = useState<Personality | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = () => api.listPersonalities().then(setList).catch(onError);
  useEffect(() => {
    reload();
  }, []);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const select = (id: string) => guard(async () => onState((await api.selectPersonality(sessionId, id)).state));
  const makeDraft = () =>
    guard(async () => {
      setDraft(await api.draftPersonality(tab === "text" ? { textKa: text } : { form: { name, descriptionKa: desc, params } }));
    });
  const save = () =>
    guard(async () => {
      if (!draft) return;
      const saved = await api.savePersonality(draft);
      setDraft(null);
      setText(""); setName(""); setDesc("");
      await reload();
      onState((await api.selectPersonality(sessionId, saved.id)).state);
    });

  const set = <K extends keyof PersonalityParams>(k: K, v: PersonalityParams[K]) => setParams({ ...params, [k]: v });
  const canDraft = tab === "text" ? text.trim().length > 3 : name.trim().length > 0;

  return (
    <Section title="პერსონალობა">
      <div className="cards">
        {list.map((p) => (
          <button key={p.id} className={"pcard" + (state?.personalityId === p.id ? " active" : "")} disabled={busy} onClick={() => select(p.id)}>
            <strong>{p.name}</strong>
            <span className="small muted">{p.descriptionKa}</span>
            <ParamChips p={p.params} />
          </button>
        ))}
      </div>

      <h3>ახალი სტილი</h3>
      <div className="seg">
        <button className={tab === "text" ? "active" : ""} onClick={() => { setTab("text"); setDraft(null); }}>აღწერით</button>
        <button className={tab === "form" ? "active" : ""} onClick={() => { setTab("form"); setDraft(null); }}>ფორმით</button>
      </div>

      {tab === "text" ? (
        <textarea rows={3} placeholder="აღწერეთ ქართულად, მაგ.: ბოლო წუთზე შედი და 70%-ზე მეტს არ გადაუხადო" value={text} onChange={(e) => setText(e.target.value)} />
      ) : (
        <div className="form-grid">
          <label className="span2">სახელი<input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="span2">აღწერა<input value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
          <label className="span2">მაქს. ბიდი ზღვარიდან: {Math.round(params.maxBidFractionOfCeiling * 100)}%
            <input type="range" min={0.05} max={1} step={0.01} value={params.maxBidFractionOfCeiling} onChange={(e) => set("maxBidFractionOfCeiling", Number(e.target.value))} />
          </label>
          <label>შესვლა
            <select value={params.entryTiming} onChange={(e) => { const v = e.target.value as PersonalityParams["entryTiming"]; setParams({ ...params, entryTiming: v, lastSecondsWindow: v === "last_seconds" ? params.lastSecondsWindow ?? 10 : null }); }}>
              <option value="early">{label("early")}</option><option value="mid">{label("mid")}</option><option value="last_seconds">{label("last_seconds")}</option>
            </select>
          </label>
          {params.entryTiming === "last_seconds" && (
            <label>ბოლო წამები: {params.lastSecondsWindow}
              <input type="range" min={3} max={120} step={1} value={params.lastSecondsWindow ?? 10} onChange={(e) => set("lastSecondsWindow", Number(e.target.value))} />
            </label>
          )}
          <label>ბიდის ზრდა
            <select value={params.incrementStyle} onChange={(e) => { const v = e.target.value as PersonalityParams["incrementStyle"]; setParams({ ...params, incrementStyle: v, jumpFraction: v === "jump" ? params.jumpFraction ?? 0.3 : null }); }}>
              <option value="minimum">{label("minimum")}</option><option value="jump">{label("jump")}</option>
            </select>
          </label>
          {params.incrementStyle === "jump" && (
            <label>ნახტომი: {Math.round((params.jumpFraction ?? 0.3) * 100)}%
              <input type="range" min={0.05} max={1} step={0.01} value={params.jumpFraction ?? 0.3} onChange={(e) => set("jumpFraction", Number(e.target.value))} />
            </label>
          )}
          <label>მინ. მარჟა (₾)
            <input type="number" min={0} value={Math.round(params.minMarginGel / 100)} onChange={(e) => set("minMarginGel", Math.round(Number(e.target.value) * 100))} />
          </label>
          <label>მინ. სანდოობა
            <select value={params.minConfidence} onChange={(e) => set("minConfidence", e.target.value as Confidence)}>
              <option value="low">{label("low")}</option><option value="medium">{label("medium")}</option><option value="high">{label("high")}</option>
            </select>
          </label>
          <label>პარალელური ლოტები: {params.maxConcurrentLots}
            <input type="range" min={1} max={10} step={1} value={params.maxConcurrentLots} onChange={(e) => set("maxConcurrentLots", Number(e.target.value))} />
          </label>
          <label>გასვლა გადაჯაჭვების შემდეგ: {params.walkAwayAfterOutbids}
            <input type="range" min={0} max={50} step={1} value={params.walkAwayAfterOutbids} onChange={(e) => set("walkAwayAfterOutbids", Number(e.target.value))} />
          </label>
        </div>
      )}

      {!draft && <button className="full" disabled={busy || !canDraft} onClick={makeDraft}>გარდაქმნა</button>}
      {draft && (
        <div className="draft">
          <strong>{draft.name}</strong>
          <span className="small">{draft.descriptionKa}</span>
          {draft.styleNoteKa && <span className="small muted">{draft.styleNoteKa}</span>}
          <ParamChips p={draft.params} />
          <div className="row">
            <button className="primary" disabled={busy} onClick={save}>შენახვა</button>
            <button disabled={busy} onClick={() => setDraft(null)}>გაუქმება</button>
          </div>
        </div>
      )}
    </Section>
  );
}
