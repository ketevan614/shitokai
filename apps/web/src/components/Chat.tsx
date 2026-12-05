import { useEffect, useRef, useState, type ReactNode } from "react";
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
  outbox: { n: number; text: string } | null;
  onBusy: (b: boolean) => void;
}

const SUGGESTIONS = ["მიპოვე Prius 20,000 ლარამდე", "მაქსიმალური მოგება მომიტანე", "15,000 ლარი მაქვს, რა არის საუკეთესო?"];

export function Chat({ state, sessionId, extras, activity, onState, onReply, onError, outbox, onBusy }: Props) {
  const [input, setInput] = useState("");
  const [optState, setOptimistic] = useState<{ text: string; base: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  const [waited, setWaited] = useState(0);
  useEffect(() => {
    onBusy(busy);
    if (!busy) { setWaited(0); return; }
    const t = setInterval(() => setWaited((w) => w + 1), 1000);
    return () => clearInterval(t);
  }, [busy]);
  const lastOutbox = useRef(0);
  useEffect(() => {
    if (outbox && outbox.n !== lastOutbox.current) {
      lastOutbox.current = outbox.n;
      send(outbox.text);
    }
  }, [outbox]);

  const messages = state?.messages ?? [];
  // The server may already list our message (state refresh during a long reply): don't show it twice.
  const optimistic = optState && !messages.slice(optState.base).some((m) => m.role === "user" && m.text === optState.text) ? optState.text : null;
  const known = new Set(messages.map((m) => m.text));
  const shownExtras = extras.filter((e) => !known.has(e.text));

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, shownExtras.length, optimistic, busy, activity.length, state?.pending?.askId]);

  const send = async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setInput("");
    setOptimistic({ text: t, base: state?.messages.length ?? 0 });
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
          <>
            <div className="bubble assistant typing" aria-label="typing"><i /><i /><i /></div>
            <div className="waiting">აგენტი მუშაობს… {waited} წმ{waited > 8 ? " (პასუხს შეიძლება 20-40 წამი დასჭირდეს)" : ""}</div>
          </>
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

/** Minimal markdown for model replies: **bold**, `code`, "- " bullets, "#" headings, blank-line paragraphs. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((p, i) =>
    p.startsWith("**") && p.endsWith("**") && p.length > 4 ? <b key={i}>{p.slice(2, -2)}</b>
      : p.startsWith("`") && p.endsWith("`") && p.length > 2 ? <code key={i} className="mono">{p.slice(1, -1)}</code> : p);
}

function Md({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let items: string[] = [];
  const flush = () => {
    if (items.length) out.push(<ul key={"u" + out.length}>{items.map((x, i) => <li key={i}>{inline(x)}</li>)}</ul>);
    items = [];
  };
  text.split("\n").forEach((line) => {
    const b = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (b) { items.push(b[1]); return; }
    flush();
    const h = line.match(/^#{1,4}\s+(.*)$/);
    if (h) out.push(<p key={"h" + out.length}><b>{inline(h[1])}</b></p>);
    else if (line.trim()) out.push(<p key={"p" + out.length}>{inline(line)}</p>);
  });
  flush();
  return <>{out}</>;
}

function Bubble({ m }: { m: ChatMessage }) {
  return <div className={"bubble " + m.role}>{m.role === "assistant" ? <Md text={m.text} /> : m.text}</div>;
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
