import { useState } from "react";
import { demoAction } from "../api";
import type { Health, State } from "../types";
import { usd } from "../format";

export function TopBar({ health, state }: { health: Health | null; state: State | null }) {
  const modes = health?.modes ?? state?.modes;
  const llm = health?.llm ?? state?.llm;
  return (
    <header className="topbar">
      <strong className="brand">AutoBroker AI</strong>
      <span className="tagline">ხელოვნური ინტელექტი შეიძლება მოატყუონ. ჯაჭვს ვერა.</span>
      <div className="topbar-right">
        {modes && (
          <>
            {(["kb", "auction", "chain", "llm"] as const).map((k) => (
              <span key={k} className={"badge " + (modes[k] === "mock" ? "warn" : "neutral")} title={modes[k] === "mock" ? "მუშაობს სატესტო (mock) რეჟიმში" : ""}>{k}: {modes[k]}</span>
            ))}
          </>
        )}
        {llm && (
          <>
            <span className="badge neutral" title={llm.utilityModel ? "დამხმარე მოდელი: " + llm.utilityModel : ""}>მოდელი: {llm.model}</span>
            <span className="num small">LLM: {llm.calls} გამოძახება · ${llm.spentUsd.toFixed(2)} / ${llm.budgetUsd.toFixed(2)}</span>
          </>
        )}
      </div>
    </header>
  );
}

export function DemoDrawer({ state, onDone, onError }: { state: State | null; onDone: () => void; onError: (e: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const [orderId, setOrderId] = useState("");
  const [lotId, setLotId] = useState("");
  const [seconds, setSeconds] = useState(10);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onDone();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const orders = state?.orders ?? [];
  const tracked = state?.tracked ?? [];
  const oid = orderId || orders[0]?.orderId || "";
  const lid = lotId || tracked[0]?.lotId || "";

  return (
    <div className="drawer">
      <button className="drawer-toggle" onClick={() => setOpen(!open)}>
        დემო {open ? "▾" : "▸"}
      </button>
      {open && (
        <div className="drawer-body">
          <button disabled={busy} onClick={() => run(() => demoAction({ action: "reset" }))}>
            სესიის განულება
          </button>
          <button disabled={busy} onClick={() => run(() => demoAction({ action: "decline-next-payment" }))}>
            შემდეგი გადახდის უარყოფა
          </button>
          <span className="drawer-group">
            <select value={oid} onChange={(e) => setOrderId(e.target.value)}>
              {orders.length === 0 && <option value="">შეკვეთა არ არის</option>}
              {orders.map((o) => (
                <option key={o.orderId}>{o.orderId}</option>
              ))}
            </select>
            <button disabled={busy || !oid} onClick={() => run(() => demoAction({ action: "arrived-worse", orderId: oid }))}>
              მანქანა უარესი ჩამოვიდა
            </button>
          </span>
          <span className="drawer-group">
            <select value={lid} onChange={(e) => setLotId(e.target.value)}>
              {tracked.length === 0 && <option value="">ლოტი არ არის</option>}
              {tracked.map((t) => (
                <option key={t.lotId} value={t.lotId}>
                  {t.lotId}
                </option>
              ))}
            </select>
            <input type="number" min={1} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} style={{ width: 70 }} />
            <button disabled={busy || !lid} onClick={() => run(() => demoAction({ action: "end-lot", lotId: lid, seconds }))}>
              ლოტის დასრულება (წმ)
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
