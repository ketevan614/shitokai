import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import { gel, usd } from "../format";
import { label } from "../labels";
import type { ChatMessage, Pending, State } from "../types";
import { Chip } from "./common";

export interface ActivityLine { id: number; text: string }

interface Props {
  state: State | null;
  sessionId: string;
  extras: ChatMessage[];
  activity: ActivityLine[];
  onState: (s: State) => void;
  onReply: (text: string) => void;
  onError: (e: unknown) => void;
}

const SUGGESTIONS = ["მიპოვე Prius 20,000 ლარამდე", "მაქსიმალური მოგება მომიტანე", "15,000 ლარი მაქვს, რა არის საუკეთესო?"];

export function Chat({ state, sessionId, extras, activity, onState, onReply, onError }: Props) {
  const [input, setInput] = useState("");
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  const messages = state?.messages ?? [];
  const known = new Set(messages.map((m) => m.text));
  const shownExtras = extras.filter((e) => !known.has(e.text));

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, shownExtras.length, optimistic, busy, activity.length, state?.pending?.askId]);

  const send = async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setInput("");
    setOptimistic(t);
    setBusy(true);
    try {
      const r = await api.sendChat(sessionId, t);
      onReply(r.reply);
      onState(r.state);
    } catch (e) {
      onError(e);
    } finally {
      setOptimistic(null);
      setBusy(false);
    }
  };

  const answer = async (p: Pending, choice: "approve" | "decline") => {
    setBusy(true);
    try {
      const r = await api.answerAsk(sessionId, p.askId, choice);
      onReply(r.reply);
      onState(r.state);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const empty = messages.length === 0 && !optimistic && shownExtras.length === 0;

  return (
    <section className="panel chat">
      <div className="panel-head"><h2>ჩატი</h2></div>
      <div className="msgs">
        {empty && (
          <div className="suggest">
            <p className="muted">დაწერეთ რა მანქანა გჭირდებათ, ან აირჩიეთ:</p>
            {SUGGESTIONS.map((s) => (
              <button key={s} className="chip-btn" disabled={busy} onClick={() => send(s)}>{s}</button>
            ))}
          </div>
        )}
        {messages.map((m, i) => (
          <Bubble key={i} m={m} />
        ))}
        {optimistic && <Bubble m={{ role: "user", text: optimistic, at: "" }} />}
        {shownExtras.map((m, i) => (
          <Bubble key={"x" + i} m={m} />
        ))}
        {activity.map((a) => (
          <div key={a.id} className="activity">{a.text}</div>
        ))}
        {busy && (
          <div className="bubble assistant typing" aria-label="typing"><i /><i /><i /></div>
        )}
        <div ref={endRef} />
      </div>

      {state?.pending && <ApprovalCard p={state.pending} busy={busy} mockChain={state.modes.chain === "mock"} onAnswer={answer} />}

      <form className="composer" onSubmit={(e) => { e.preventDefault(); send(input); }}>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="დაწერეთ შეტყობინება…" disabled={busy} />
        <button className="primary" type="submit" disabled={busy || !input.trim()}>გაგზავნა</button>
      </form>
    </section>
  );
}

function Bubble({ m }: { m: ChatMessage }) {
  return <div className={"bubble " + m.role}>{m.text}</div>;
}

function ApprovalCard({ p, busy, mockChain, onAnswer }: { p: Pending; busy: boolean; mockChain: boolean; onAnswer: (p: Pending, c: "approve" | "decline") => void }) {
  const c = p.decision?.cost;
  return (
    <div className="approval">
      <strong>{p.questionKa}</strong>
      <div className="chips">{p.reasons.map((r) => <Chip key={r} tone="warn">{label(r)}</Chip>)}</div>
      {p.decision?.explanationKa && <span className="small muted">{p.decision.explanationKa}</span>}
      {c && (
        <div className="nums">
          <div><span className="muted small">ბიდი</span><b className="num">{usd(p.decision!.proposedBidUsd)}</b></div>
          <div><span className="muted small">სრული ღირებულება</span><b className="num">{gel(c.totalGel)}</b></div>
          <div><span className="muted small">მარჟა</span><b className={"num " + (c.marginGel < 0 ? "neg" : "pos")}>{gel(c.marginGel)}</b></div>
        </div>
      )}
      {p.needsCosign && mockChain && <span className="small muted">MOCK რეჟიმში საფულის ხელმოწერა სიმულირებულია.</span>}
      <div className="row">
        <button className="primary" disabled={busy} onClick={() => onAnswer(p, "approve")}>
          {p.needsCosign ? "დადასტურება და ხელმოწერა (საფულე)" : "დადასტურება"}
        </button>
        <button disabled={busy} onClick={() => onAnswer(p, "decline")}>უარყოფა</button>
      </div>
    </div>
  );
}
