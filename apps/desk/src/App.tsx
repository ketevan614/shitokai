import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BUILTIN_AGENTS, loadCustomAgents, saveCustomAgents, newCustomAgent,
  type Agent, type AgentStats, type BidderGraphic,
} from "./data/agents";
import { type Lot } from "./data/lots";
import { Bidder } from "./components/Bidder";
import { CarArt } from "./components/CarArt";
import {
  IconChat, IconCatalogue, IconClose, IconSend, IconCheck,
} from "./components/icons";
import { useAutoBroker, type Live, type SessionEntry } from "./live/useAutoBroker";
import { fxOf, paramsFromStats, toDeskLot } from "./live/adapt";
import { label } from "./live/labels";
import type { LotAssessment, MandateInput, Opportunity, OrderRow, Pending, Tracked } from "./live/types";
import "./live/live.css";

type Page = "chat" | "lots";
type LotsTab = "candidates" | "catalogue";

// Everything on screen is live: the chat, the strategies, the mandate, the lots and the bids all
// come from the agent API (apps/agent) through useAutoBroker. Auction money is USD cents there;
// the Georgian user thinks in GEL, so amounts are converted at render time with the agent's rate.
const fmtGEL = (n: number) => `${Math.round(n).toLocaleString()} ₾`;
const tetri = (t: number) => fmtGEL(t / 100);

// Rough landed-cost estimate in GEL: bid + US auction fee (15%) + ocean + Georgian customs (30%)
// + a damage-based repair reserve.  Deliberately conservative — the real quote comes from the agent;
// this exists only so the catalogue card does not look cheaper than the lot really is.
const REPAIR_GEL: Record<Lot["damage"], number> = {
  minor:      2500,
  hail:       4000,
  rear:       5000,
  side_l:     5000,
  side_r:     5000,
  front:      6000,
  mechanical: 8000,
  rollover:  14000,
};
const TRANSPORT_GEL = 4000;  // ~$1,500 ocean + inland
function estimatedLandedGel(lot: Lot, fx: number): number {
  const bidGel = lot.bid * fx;
  const beforeCustoms = bidGel * 1.15 + TRANSPORT_GEL;
  return Math.round(beforeCustoms * 1.30 + REPAIR_GEL[lot.damage]);
}

const T = {
  chat:        "ჩატი",
  lots:        "ლოტები",
  candidates:  "კანდიდატები",   // AI's picks — some bid on, some only watched
  catalogue:   "კატალოგი",
  pickAgent:   "აირჩიე სტრატეგია",
  changeAgent: "შეცვლა",
  create:      "ახალი სტრატეგია",
  save:        "შენახვა",
  cancel:      "გაუქმება",
  nameLabel:   "სახელი",
  avatarLabel: "პერსონაჟი",
  statAggr:    "აგრესია",
  statPatience:"მოთმინება",
  statRisk:    "რისკი",
  addToBids:   "კანდიდატებში დამატება",
  inBids:      "კანდიდატებშია",
  remove:      "მოცილება",
  thinks:      "ფიქრობს",
  bidMarket:   "ბაზრის ფსონი",
  landedEst:   "სრული ხარჯი (სავარაუდო)",
  landedHelp:  "მოიცავს: ყიდვას, ამერიკის აუქციონის საკომისიოს, ოკეანეს ტრანსპორტირებას, ქართულ განბაჟებას და სავარაუდო შეკეთებას.",
  bidOurs:     "ჩვენი ფსონი",
  bidNone:     "ფსონი არ არის",
  bidCeiling:  "ჩვენი მაქსიმუმი",
  timeLeft:    "დრო",
  status: {
    watching: "კანდიდატი",       // tracked, no bid placed
    bidding:  "ფსონი დადებული",   // our bid placed, not currently top
    leading:  "ლიდერობს",         // we're top
    outbid:   "გადაგვაჭარბეს",    // we were top, got outbid
    ended:    "დასრულდა",
  },
  mandate:     "მანდატი",
  mandateTotal:"ჯამური მანდატი",
  mandateUsed: "გამოყენებული",
  mandateFree: "ხელმისაწვდომი",
  maxPerLot:   "მაქს. ფსონი ლოტზე",
  close:       "დახურვა",
  send:        "გაგზავნა",
  prev:        "წინა",
  next:        "შემდეგი",
  page:        "გვერდი",
  history:     "ისტორია",
  newChat:     "ახალი ჩატი",
  emptyChat:   "ცარიელი ჩატი",
  deleteChat:  "წაშლა",
  historyEmpty:"ჯერ ჩატები არ გაქვთ",
};

/** The id a strategy has in the agent backend. */
const pidOf = (a: Agent) => a.personalityId ?? a.bidder;

const CONSIDERED_KEY = "autobroker:considered:v1";
const loadIds = (key: string): string[] => { try { const v = JSON.parse(localStorage.getItem(key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };

export default function App() {
  const live = useAutoBroker();
  const { state } = live;
  const [page, setPage] = useState<Page>("chat");
  const [lotsTab, setLotsTab] = useState<LotsTab>("candidates");

  // Strategies: the five built-in ones plus the user's own. The selected one lives in the agent.
  const [customs, setCustoms] = useState<Agent[]>(() => loadCustomAgents());
  const agents = useMemo(() => [...BUILTIN_AGENTS, ...customs], [customs]);
  const agent = agents.find((a) => pidOf(a) === state?.personalityId) ?? agents.find((a) => pidOf(a) === "proxy") ?? BUILTIN_AGENTS[0];
  const [picker, setPicker] = useState<"closed" | "pick" | "create">("closed");

  // Lots the user added by hand before there was a mandate (assessed, no bid), and lots hidden from the list.
  const [considered, setConsidered] = useState<string[]>(() => loadIds(CONSIDERED_KEY));
  const [hidden, setHidden] = useState<string[]>([]);
  useEffect(() => { try { localStorage.setItem(CONSIDERED_KEY, JSON.stringify(considered)); } catch { /* ignore */ } }, [considered]);

  const fx = fxOf(state);
  const lots = useMemo(() => live.lots.map((l) => toDeskLot(l, live.now)), [live.lots, live.now]);

  // Candidates: what the agent bids on or watches, its own picks from the chat, and the user's picks.
  const candidates = useMemo(() => {
    const ids: string[] = [];
    const add = (id: string) => { if (!ids.includes(id) && !hidden.includes(id)) ids.push(id); };
    (state?.tracked ?? []).forEach((t) => add(t.lotId));
    considered.filter((id) => state?.assessments[id]).forEach(add);
    (state?.opportunities ?? []).filter((o) => !o.blocked).slice(0, 8).forEach((o) => add(o.lotId));
    return ids;
  }, [state, considered, hidden]);

  // Every candidate is assessed without being asked, one at a time: an assessment places no bid
  // and needs no mandate. A lot is tried once per chat and agent (switching the agent clears the
  // assessments); its row keeps a manual button if that fails.
  const assessTried = useRef<Set<string>>(new Set());
  const assessing = useRef(false);
  const [assessRound, setAssessRound] = useState(0);
  useEffect(() => {
    const sid = live.sessionId;
    if (!state || !sid || assessing.current) return;
    const key = (id: string) => `${sid}:${state.personalityId}:${id}`;
    const next = candidates.find((id) => !state.assessments[id] && !assessTried.current.has(key(id))
      && live.lots.some((l) => l.lotId === id));
    if (!next) return;
    assessTried.current.add(key(next));
    assessing.current = true;
    live.assessQuiet(next).finally(() => { assessing.current = false; setAssessRound((n) => n + 1); });
  }, [state, candidates, live.sessionId, live.lots, assessRound]); // eslint-disable-line react-hooks/exhaustive-deps

  async function addCandidate(id: string) {
    setHidden((h) => h.filter((x) => x !== id));
    setConsidered((p) => (p.includes(id) ? p : [...p, id]));
    // Adding a lot starts bidding only while the request still has room for another car. Past
    // that it is assessed and waits for an explicit start on its row, which asks first.
    const { wanted, taken } = carsInPlay(state, id);
    if (state?.mandate && !state.mandate.revoked && taken < wanted) await live.track(id); else await live.assess(id);
  }
  async function removeCandidate(id: string) {
    const t = state?.tracked.find((x) => x.lotId === id);
    if (t && ACTIVE.includes(t.status)) await live.stop(id);
    setConsidered((p) => p.filter((x) => x !== id));
    setHidden((h) => (h.includes(id) ? h : [...h, id]));
  }
  async function saveCustom(a: Agent) {
    const saved = await live.saveCustomPersonality(a.name, a.tagline, paramsFromStats(a.stats), a.prompt ?? "");
    if (!saved) return;
    const next = [...customs, { ...a, personalityId: saved.id }];
    setCustoms(next); saveCustomAgents(next); setPicker("closed");
    await live.selectPersonality(saved.id);
  }

  const mandate: MandateProps = { live, fx };

  return (
    <div className="app">
      <Rail page={page} setPage={setPage} />
      <main className="main">
        {live.offline && <div className="live-banner">აგენტის სერვისი არ პასუხობს (პორტი 4100). ვცდილობ თავიდან დაკავშირებას…</div>}
        {page === "chat" && (
          <ChatPage live={live} agent={agent} agents={agents} mandate={mandate} onOpenPicker={() => setPicker("pick")} onGotoLots={() => setPage("lots")} />
        )}
        {page === "lots" && (
          <LotsPage
            tab={lotsTab} setTab={setLotsTab}
            live={live} fx={fx} lots={lots}
            agent={agent} agents={agents}
            mandate={mandate}
            candidates={candidates}
            onAdd={addCandidate} onRemove={removeCandidate}
          />
        )}
      </main>

      {picker !== "closed" && (
        <PickerOverlay
          mode={picker}
          agents={agents}
          selectedId={agent.id}
          onClose={() => setPicker("closed")}
          onPick={(id) => { const a = agents.find((x) => x.id === id); setPicker("closed"); if (a) live.selectPersonality(pidOf(a)); }}
          onGotoCreate={() => setPicker("create")}
          onSaveCustom={saveCustom}
        />
      )}

      {live.error && (
        <div className="live-toast" role="alert">
          <span>{live.error}</span>
          <button className="icon-btn-x small" onClick={live.clearError} title={T.close}><IconClose /></button>
        </div>
      )}
    </div>
  );
}

interface MandateProps { live: Live; fx: number }

/* ================================ rail ================================ */

function Rail({ page, setPage }: { page: Page; setPage: (p: Page) => void }) {
  return (
    <aside className="rail" aria-label="Primary">
      <button className="rail-btn" aria-current={page === "chat"} onClick={() => setPage("chat")} title={T.chat}><IconChat /></button>
      <button className="rail-btn" aria-current={page === "lots"} onClick={() => setPage("lots")} title={T.lots}><IconCatalogue /></button>
      <div className="rail-spacer" />
      <div className="avatar-me" title="ქეთი">კ</div>
    </aside>
  );
}

/* ============================ mandate chip ============================ */
// The mandate is the on-chain spending limit. Without one the agent cannot bid; the popover
// creates it (limits in GEL, converted to USD for the program) and can revoke it.

const DEFAULT_TOTAL_GEL = 55000;

function MandateChip({ mandate }: { mandate: MandateProps }) {
  const { live, fx } = mandate;
  const m = live.state?.mandate ?? null;
  const active = !!m && !m.revoked;
  const [open, setOpen] = useState(false);
  const [total, setTotal] = useState(DEFAULT_TOTAL_GEL);
  // Empty = no separate per-car limit: the agent may put the whole mandate on one car.
  const [perLotIn, setPerLotIn] = useState("");
  const perLot = perLotIn.trim() === "" ? total : Math.max(0, +perLotIn);
  const [rail, setRail] = useState<"tbc" | "solana">("tbc");
  const working = live.busy === "mandate";

  // Mandate amounts are test-USDC base units: 10,000 units = 1 cent.
  const gelOf = (units: number) => (units / 1_000_000) * fx;
  const totalGel = active ? gelOf(m!.totalCap) : total;
  const usedGel = active ? gelOf(m!.spent + m!.reserved) : 0;
  const perLotGel = active ? gelOf(m!.maxPerLot) : perLot;
  const pct = totalGel > 0 ? Math.min(100, Math.round((usedGel / totalGel) * 100)) : 0;
  const C = 2 * Math.PI * 14;
  const dash = (pct / 100) * C;

  async function create() {
    const input: MandateInput = {
      totalCapUsd: Math.round((total / fx) * 100), maxPerLotUsd: Math.round((perLot / fx) * 100),
      maxLots: 2, expiresInMinutes: 60, landedCostLimitGel: Math.round(perLot * 1.85) * 100,
      rail, allowedFuel: [], minYear: 0,
    };
    if (await live.createMandate(input)) setOpen(false);
  }

  return (
    <div className="mandate-wrap">
      <button className={"mandate" + (active ? "" : " none")} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <div className="meter">
          <svg viewBox="0 0 36 36">
            <circle cx="18" cy="18" r="14" className="track" />
            <circle cx="18" cy="18" r="14" className="bar" strokeDasharray={`${dash} ${C - dash}`} />
          </svg>
          <span className="pct">{active ? `${pct}%` : "+"}</span>
        </div>
        <div className="amount">
          <span className="k">{T.mandate}</span>
          {active
            ? <span className="v">{fmtGEL(usedGel)}<small>/ {fmtGEL(totalGel)}</small></span>
            : <span className="v none">{m?.revoked ? "გაუქმებულია" : "შექმენი"}</span>}
        </div>
      </button>
      {open && (
        <>
          <div className="popover-scrim" onClick={() => setOpen(false)} />
          <div className="popover">
            <div className="pop-head">
              <strong>{T.mandate}</strong>
              <button className="icon-btn-x small" onClick={() => setOpen(false)}><IconClose /></button>
            </div>
            {active ? (
              <>
                <div className="pop-stats">
                  <div><span className="k">{T.mandateTotal}</span><span className="v">{fmtGEL(totalGel)}</span></div>
                  <div><span className="k">{T.maxPerLot}</span><span className="v">{fmtGEL(perLotGel)}</span></div>
                  <div><span className="k">{T.mandateUsed}</span><span className="v">{fmtGEL(usedGel)}</span></div>
                  <div><span className="k">{T.mandateFree}</span><span className="v">{fmtGEL(Math.max(0, totalGel - usedGel))}</span></div>
                </div>
                <p className="pop-note">
                  {m!.rail === "tbc" ? "TBC ბარათი" : "Solana (სატესტო USDC)"} · ლოტები {m!.lotsWon}/{m!.maxLots} · <span className="mono">{m!.address.slice(0, 5)}…{m!.address.slice(-5)}</span>
                </p>
                <p className="pop-note">აგენტი ამ ლიმიტებს ვერ გასცდება: მათ ბლოკჩეინის პროგრამა ამოწმებს.</p>
                <button className="btn-ghost danger wide" disabled={working} onClick={() => live.revokeMandate()}>{working ? "მიმდინარეობს…" : "მანდატის გაუქმება"}</button>
              </>
            ) : (
              <>
                <div className="pop-row">
                  <label>{T.mandateTotal}</label>
                  <div className="dollar-input">
                    <input type="number" min={0} step={1000} value={total} onChange={(e) => setTotal(Math.max(0, +e.target.value))} />
                    <span>₾</span>
                  </div>
                </div>
                <div className="pop-row">
                  <label>{T.maxPerLot} <small className="opt">არასავალდებულო</small></label>
                  <div className="dollar-input">
                    <input type="number" min={0} step={500} value={perLotIn} placeholder="მთელი მანდატი" onChange={(e) => setPerLotIn(e.target.value)} />
                    <span>₾</span>
                  </div>
                </div>
                <div className="pop-row">
                  <label>გადახდის გზა</label>
                  <div className="seg-2">
                    <button className={rail === "tbc" ? "on" : ""} onClick={() => setRail("tbc")}>TBC ბარათი</button>
                    <button className={rail === "solana" ? "on" : ""} onClick={() => setRail("solana")}>Solana</button>
                  </div>
                </div>
                <p className="pop-note">
                  {rail === "solana"
                    ? "Solana: მთლიანი ლიმიტი სატესტო USDC-ით იბლოკება საფულიდან."
                    : "ბარათი: ლიმიტები ბლოკჩეინზე იწერება, თანხა ბარათზე იბლოკება."}
                </p>
                <button className="btn-primary wide" disabled={working || total <= 0 || perLot <= 0 || perLot > total} onClick={create}>
                  {working ? "იქმნება ბლოკჩეინზე…" : "მანდატის შექმნა"}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/* ================================ CHAT ================================ */

const SUGGESTIONS = ["მიპოვე Prius 20,000 ლარამდე", "მაქსიმალური მოგება მომიტანე", "15,000 ლარი მაქვს, რა არის საუკეთესო?"];

function hhmm(iso: string) { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }

/** Minimal markdown for the agent's replies: **bold**, `code`, "- " bullets, "#" headings. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((p, i) =>
    p.startsWith("**") && p.endsWith("**") && p.length > 4 ? <b key={i}>{p.slice(2, -2)}</b>
      : p.startsWith("`") && p.endsWith("`") && p.length > 2 ? <code key={i}>{p.slice(1, -1)}</code> : p);
}
function Md({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let items: string[] = [];
  const flush = () => { if (items.length) out.push(<ul key={"u" + out.length}>{items.map((x, i) => <li key={i}>{inline(x)}</li>)}</ul>); items = []; };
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

function ChatPage({ live, agent, agents, mandate, onOpenPicker, onGotoLots }: {
  live: Live; agent: Agent; agents: Agent[]; mandate: MandateProps; onOpenPicker: () => void; onGotoLots: () => void;
}) {
  const [text, setText] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const messages = live.state?.messages ?? [];
  const pending = live.state?.pending ?? null;
  // The server may already list our message while the agent is still answering: don't show it twice.
  const sending = live.sending && !(messages.length && messages[messages.length - 1].role === "user" && messages[messages.length - 1].text === live.sending) ? live.sending : null;

  // Message authorship: tag each assistant message with the personality active at the time,
  // so switching strategies later does not retroactively re-skin old replies with the new
  // agent's face. Persisted per session in localStorage.
  const authorKey = `autobroker:msg-authors:v1:${live.sessionId ?? ""}`;
  const [msgAuthors, setMsgAuthors] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem(authorKey) || "{}"); } catch { return {}; }
  });
  useEffect(() => {
    try { setMsgAuthors(JSON.parse(localStorage.getItem(authorKey) || "{}")); } catch { setMsgAuthors({}); }
  }, [authorKey]);
  useEffect(() => {
    const activePid = live.state?.personalityId ?? pidOf(agent);
    let changed = false;
    const next = { ...msgAuthors };
    for (const m of messages) {
      if (m.role === "assistant" && !next[m.at]) { next[m.at] = activePid; changed = true; }
    }
    if (changed) {
      setMsgAuthors(next);
      try { localStorage.setItem(authorKey, JSON.stringify(next)); } catch { /* ignore */ }
    }
  }, [messages, live.state?.personalityId, agent, msgAuthors, authorKey]);

  const findAgentByPid = (pid: string | undefined): Agent =>
    (pid && agents.find((a) => pidOf(a) === pid)) || agent;

  const [waited, setWaited] = useState(0);
  useEffect(() => {
    if (!live.chatBusy) { setWaited(0); return; }
    const t = setInterval(() => setWaited((w) => w + 1), 1000);
    return () => clearInterval(t);
  }, [live.chatBusy]);
  useEffect(() => { scrollRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages.length, sending, live.chatBusy, pending?.askId]);

  function send(body = text) {
    if (!body.trim() || live.chatBusy || !live.ready) return;
    setText("");
    live.chat(body);
  }

  const agentLine = (who: Agent, at: string) => (
    <div className="who-line">
      <strong>{who.name}</strong>
      <span className="role-tag">{who.role}</span>
      <span className="time">{at}</span>
    </div>
  );

  return (
    <div className="page chat-page">
      <header className="page-head">
        <AgentBadge agent={agent} onChange={onOpenPicker} />
        <div className="head-tools">
          <button className="history-btn" onClick={() => setShowHistory((v) => !v)} title={T.history}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
            <span>{T.history}</span>
          </button>
          <MandateChip mandate={mandate} />
        </div>
      </header>

      {showHistory && (
        <HistoryPanel
          sessions={live.sessions}
          current={live.sessionId}
          onOpen={async (id) => { setShowHistory(false); await live.switchSession(id); }}
          onNew={async () => { setShowHistory(false); await live.newSession(); }}
          onDelete={async (id) => { await live.deleteSession(id); }}
          onClose={() => setShowHistory(false)}
        />
      )}

      <div className="chat-wrap">
        <div className="chat-rail">
          <div className="msg agent">
            <div className="msg-avatar"><Bidder id={agent.bidder} size={36} /></div>
            <div className="who">
              {agentLine(agent, "")}
              <div className="text">{agent.name} ვარ. {agent.tagline} რა მანქანა მოვძებნო?</div>
              {messages.length === 0 && !sending && (
                <div className="suggest">
                  {SUGGESTIONS.map((s) => <button key={s} className="suggest-chip" disabled={live.chatBusy || !live.ready} onClick={() => send(s)}>{s}</button>)}
                </div>
              )}
            </div>
          </div>
          {messages.map((m, i) => {
            const who = m.role === "assistant" ? findAgentByPid(msgAuthors[m.at]) : agent;
            return (
              <div key={i} className={"msg " + (m.role === "user" ? "user" : "agent")}>
                {m.role === "assistant"
                  ? <div className="msg-avatar"><Bidder id={who.bidder} size={36} /></div>
                  : <div className="me-dot">კ</div>}
                <div className="who">
                  {m.role === "assistant" && agentLine(who, hhmm(m.at))}
                  <div className="text">{m.role === "assistant" ? <Md text={m.text} /> : m.text}</div>
                </div>
              </div>
            );
          })}
          {sending && (
            <div className="msg user"><div className="me-dot">კ</div><div className="who"><div className="text">{sending}</div></div></div>
          )}
          {live.chatBusy && (
            <div className="msg agent">
              <div className="msg-avatar"><Bidder id={agent.bidder} size={36} /></div>
              <div className="who">
                <div className="typing"><i /><i /><i /></div>
                <div className="typing-note">
                  {live.activity ?? "ვფიქრობ"}… {waited} წმ{waited > 8 ? " (პასუხს შეიძლება 20-40 წამი დასჭირდეს)" : ""}
                </div>
              </div>
            </div>
          )}
          {pending && <ApprovalCard p={pending} busy={live.chatBusy} onAnswer={(c) => live.answer(pending.askId, c)} />}
          {(live.state?.tracked.length ?? 0) > 0 && !live.chatBusy && (
            <button className="goto-lots" onClick={onGotoLots}>{T.candidates}: {live.state!.tracked.length} ლოტი →</button>
          )}
          <div ref={scrollRef} />
        </div>

        <div className="composer-area">
          <div className="composer">
            <textarea
              placeholder={`დაწერე ${agent.name}-ს`}
              value={text}
              rows={1}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
            />
            <button className="send-fab" onClick={() => send()} disabled={!text.trim() || live.chatBusy || !live.ready} aria-label={T.send} title={T.send}>
              <IconSend />
            </button>
          </div>
          <div className="composer-hint"><kbd>Enter</kbd> გასაგზავნად · <kbd>Shift</kbd>+<kbd>Enter</kbd> ახალი ხაზისთვის</div>
        </div>
      </div>
    </div>
  );
}

/** The agent stops and asks before a bid that needs the user's consent (over a limit, low confidence). */
/* ============================ history panel =========================== */

function relTime(iso: string): string {
  const d = new Date(iso).getTime();
  if (!d) return "";
  const diff = Math.max(0, (Date.now() - d) / 1000);
  if (diff < 60)     return "ახლახან";
  if (diff < 3600)   return `${Math.floor(diff / 60)} წთ-ის წინ`;
  if (diff < 86400)  return `${Math.floor(diff / 3600)} სთ-ის წინ`;
  if (diff < 604800) return `${Math.floor(diff / 86400)} დღის წინ`;
  return new Date(iso).toLocaleDateString("ka-GE");
}

function HistoryPanel({ sessions, current, onOpen, onNew, onDelete, onClose }: {
  sessions: SessionEntry[]; current: string | null;
  onOpen: (id: string) => void; onNew: () => void; onDelete: (id: string) => void; onClose: () => void;
}) {
  const sorted = [...sessions].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  return (
    <>
      <div className="history-scrim" onClick={onClose} />
      <aside className="history-panel" role="dialog" aria-label="ჩატების ისტორია">
        <header className="history-head">
          <strong>{T.history}</strong>
          <button className="icon-btn" onClick={onClose} aria-label={T.close}><IconClose /></button>
        </header>
        <button className="history-new" onClick={onNew}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M8 3v10M3 8h10"/></svg>
          <span>{T.newChat}</span>
        </button>
        {sorted.length === 0
          ? <div className="history-empty">{T.historyEmpty}</div>
          : <ul className="history-list">
              {sorted.map((s) => (
                <li key={s.id} className={"history-item" + (s.id === current ? " on" : "")}>
                  <button className="history-open" onClick={() => onOpen(s.id)} title={s.id}>
                    <div className="history-preview">{s.preview || T.emptyChat}</div>
                    <div className="history-time">{relTime(s.lastSeenAt)}</div>
                  </button>
                  <button className="history-del" onClick={() => onDelete(s.id)} aria-label={T.deleteChat} title={T.deleteChat}>
                    <IconClose />
                  </button>
                </li>
              ))}
            </ul>}
      </aside>
    </>
  );
}

function ApprovalCard({ p, busy, onAnswer }: { p: Pending; busy: boolean; onAnswer: (c: "approve" | "decline") => void }) {
  const c = p.decision?.cost;
  return (
    <div className="approval">
      <strong>{p.questionKa}</strong>
      {p.reasons.length > 0 && <div className="approval-tags">{p.reasons.map((r) => <span key={r}>{label(r)}</span>)}</div>}
      {p.decision?.explanationKa && <p>{p.decision.explanationKa}</p>}
      {c && (
        <div className="result-grid">
          <div><span className="k">სრული ღირებულება</span><span className="v">{tetri(c.totalGel)}</span></div>
          <div><span className="k">გაყიდვის ფასი</span><span className="v">{tetri(c.resaleEstimateGel.mid)}</span></div>
          <div><span className="k">მოგება</span><span className="v accent">{tetri(c.marginGel)}</span></div>
        </div>
      )}
      <div className="approval-actions">
        <button className="btn-primary" disabled={busy} onClick={() => onAnswer("approve")}>{p.needsCosign ? "დადასტურება და ხელმოწერა" : "დადასტურება"}</button>
        <button className="btn-ghost" disabled={busy} onClick={() => onAnswer("decline")}>უარყოფა</button>
      </div>
    </div>
  );
}

/* ============================ agent badge ============================ */

function AgentBadge({ agent, onChange }: { agent: Agent; onChange: () => void }) {
  return (
    <button className="agent-badge" onClick={onChange} title={T.pickAgent} aria-haspopup="dialog">
      <div className="badge-art"><Bidder id={agent.bidder} size={44} /></div>
      <div className="badge-info">
        <div className="name">{agent.name}</div>
        <div className="role">{agent.role}</div>
      </div>
      <div className="badge-chevron" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 5l4 4 4-4"/>
        </svg>
      </div>
    </button>
  );
}

/* ============================ picker overlay ============================ */

function PickerOverlay({
  mode, agents, selectedId, onClose, onPick, onGotoCreate, onSaveCustom,
}: {
  mode: "pick" | "create";
  agents: Agent[];
  selectedId: string;
  onClose: () => void;
  onPick: (id: string) => void;
  onGotoCreate: () => void;
  onSaveCustom: (a: Agent) => void;
}) {
  // Clicking the backdrop closes.
  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-sheet" onClick={(e) => e.stopPropagation()}>
        <button className="overlay-close" onClick={onClose} title="დახურვა"><IconClose /></button>
        {mode === "pick" ? (
          <AgentPickerBody
            agents={agents} selectedId={selectedId}
            onPick={onPick} onGotoCreate={onGotoCreate}
          />
        ) : (
          <CreateAgentBody onSave={onSaveCustom} onCancel={() => onClose()} />
        )}
      </div>
    </div>
  );
}

function AgentPickerBody({
  agents, selectedId, onPick, onGotoCreate,
}: {
  agents: Agent[]; selectedId: string;
  onPick: (id: string) => void; onGotoCreate: () => void;
}) {
  return (
    <>
      <header className="overlay-head">
        <h2>{T.pickAgent}</h2>
      </header>
      <div className="char-grid">
        {agents.map((a) => (
          <button key={a.id} className={"char-card" + (a.id === selectedId ? " on" : "")} onClick={() => onPick(a.id)}>
            <div className="char-art">
              {a.id === selectedId && <div className="char-selected"><IconCheck /></div>}
              <div className="char-ground" />
              <Bidder id={a.bidder} size={96} />
            </div>
            <div className="char-head">
              <div className="char-name">{a.name}</div>
              <div className="char-role">{a.role}</div>
            </div>
            <p className="char-desc">{a.tagline}</p>
            {a.styleKa && <p className="char-style">{a.styleKa}</p>}
            <StatsRow stats={a.stats} />
          </button>
        ))}
        <button className="char-card char-new" onClick={onGotoCreate}>
          <div className="char-art">
            <div className="char-plus">
              <svg width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M14 4v20M4 14h20"/></svg>
            </div>
          </div>
          <div className="char-head">
            <div className="char-name">{T.create}</div>
            <div className="char-role">ჩემი წესებით</div>
          </div>
        </button>
      </div>
    </>
  );
}

function StatsRow({ stats }: { stats: AgentStats }) {
  const rows: Array<[string, number]> = [
    [T.statAggr, stats.aggression], [T.statPatience, stats.patience], [T.statRisk, stats.risk],
  ];
  return (
    <div className="stats">
      {rows.map(([k, v]) => (
        <div key={k} className="stat">
          <span className="stat-label">{k}</span>
          <div className="pips">
            {Array.from({ length: 5 }).map((_, i) => (
              <span key={i} className={"pip" + (i < v ? " on" : "")} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function CreateAgentBody({ onSave, onCancel }: { onSave: (a: Agent) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [bidder, setBidder] = useState<BidderGraphic>("custom");
  const [stats, setStats] = useState<AgentStats>({ aggression: 3, patience: 3, risk: 3 });
  const [prompt, setPrompt] = useState("");

  const graphics: BidderGraphic[] = ["custom", "sniper", "aggressive", "conservative", "proxy", "strategist"];
  const canSave = name.trim().length > 0;

  return (
    <>
      <header className="overlay-head">
        <h2>{T.create}</h2>
        <p>აირჩიე პერსონაჟი და მოაწესრიგე სტრატეგია.</p>
      </header>
      <div className="create-grid">
        <div className="create-preview">
          <div className="char-art big">
            <div className="char-ground" />
            <Bidder id={bidder} size={140} />
          </div>
          <div className="char-name">{name.trim() || "ახალი სტრატეგია"}</div>
          <div className="char-role">ჩემი სტრატეგია</div>
          <StatsRow stats={stats} />
        </div>
        <div className="create-form">
          <div className="form-row">
            <label>{T.nameLabel}</label>
            <input
              className="text-input"
              placeholder="მაგ. ჩემი სნაიპერი"
              value={name}
              onChange={(e) => setName(e.target.value.slice(0, 24))}
            />
          </div>
          <div className="form-row">
            <label>{T.avatarLabel}</label>
            <div className="avatar-picker">
              {graphics.map((g) => (
                <button key={g} className={"ap-cell" + (g === bidder ? " on" : "")} onClick={() => setBidder(g)} title={g}>
                  <Bidder id={g} size={44} />
                </button>
              ))}
            </div>
          </div>
          <StatSlider label={T.statAggr} value={stats.aggression} onChange={(v) => setStats((s) => ({ ...s, aggression: v }))} />
          <StatSlider label={T.statPatience} value={stats.patience} onChange={(v) => setStats((s) => ({ ...s, patience: v }))} />
          <StatSlider label={T.statRisk} value={stats.risk} onChange={(v) => setStats((s) => ({ ...s, risk: v }))} />
          <div className="form-row top">
            <label>ქცევა</label>
            <textarea
              className="text-input"
              placeholder="აღწერე, როგორ უნდა იმოქმედოს და ისაუბროს აგენტმა. მაგ. ფსონს ბოლო წუთებში ვდებ და ადრე არავის ვაჩვენებ."
              value={prompt}
              maxLength={800}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>
          <p className="form-hint">არასავალდებულოა. ეს მხოლოდ სტილია: ლიმიტებს და დამტკიცებებს ვერ ცვლის.</p>
          <div className="form-actions">
            <button className="btn-ghost" onClick={onCancel}>{T.cancel}</button>
            <button className="btn-primary" disabled={!canSave} onClick={() => onSave(newCustomAgent(name.trim(), bidder, stats, prompt))}>{T.save}</button>
          </div>
        </div>
      </div>
    </>
  );
}

function StatSlider({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return (
    <div className="form-row">
      <label>{label}</label>
      <div className="slider-wrap">
        <input type="range" min={0} max={5} step={1} value={value} onChange={(e) => onChange(+e.target.value)} />
        <div className="pips">
          {Array.from({ length: 5 }).map((_, i) => <span key={i} className={"pip" + (i < value ? " on" : "")} />)}
        </div>
      </div>
    </div>
  );
}

/* ================================ LOTS ================================ */

function LotsPage({
  tab, setTab, live, fx, lots, agent, agents, mandate, candidates, onAdd, onRemove,
}: {
  tab: LotsTab; setTab: (t: LotsTab) => void;
  live: Live; fx: number; lots: Lot[];
  agent: Agent; agents: Agent[];
  mandate: MandateProps;
  candidates: string[];
  onAdd: (id: string) => void; onRemove: (id: string) => void;
}) {
  const [dropOver, setDropOver] = useState(false);
  function onDragOver(e: React.DragEvent) {
    const has = e.dataTransfer.types.includes("text/lot-id");
    if (has) { e.preventDefault(); setDropOver(true); }
  }
  function onDrop(e: React.DragEvent) {
    e.preventDefault(); setDropOver(false);
    const id = e.dataTransfer.getData("text/lot-id");
    if (id) { onAdd(id); setTab("candidates"); }
  }

  return (
    <div className="page lots-page">
      <header className="page-head">
        <div className="subtabs">
          <button
            className={"subtab" + (tab === "candidates" ? " on" : "") + (dropOver ? " drop-over" : "")}
            onClick={() => setTab("candidates")}
            onDragOver={onDragOver}
            onDragLeave={() => setDropOver(false)}
            onDrop={onDrop}
          >
            {T.candidates} <span className="count">{candidates.length}</span>
          </button>
          <button className={"subtab" + (tab === "catalogue" ? " on" : "")} onClick={() => setTab("catalogue")}>
            {T.catalogue} <span className="count">{lots.length}</span>
          </button>
        </div>
        <MandateChip mandate={mandate} />
      </header>

      {tab === "candidates"
        ? <CandidatesList live={live} fx={fx} lots={lots} agent={agent} agents={agents} candidates={candidates} onRemove={onRemove} />
        : <Catalogue live={live} fx={fx} lots={lots} candidates={candidates} onAdd={onAdd} onRemove={onRemove} />}
    </div>
  );
}

/* --------------------------- candidates list --------------------------- */
// What the agent is working on. Each row is a real lot with the agent's own numbers: the market
// bid, our bid, the highest bid the agent will place, the time left, and where the lot stands.

type LotStatus =
  | "leading" | "bidding" | "outbid" | "tracking" | "needs_approval" | "watching"
  | "won" | "lost" | "walked_away" | "blocked";

const ACTIVE: Tracked["status"][] = ["watching", "leading", "outbid"];

const STATUS_PILL: Record<LotStatus, string> = {
  leading:  T.status.leading,
  bidding:  T.status.bidding,
  outbid:   T.status.outbid,
  tracking: "ვადევნებ თვალს",      // handed to the agent, no bid placed yet
  needs_approval: "ელოდება დასტურს",
  watching: T.status.watching,       // a candidate: assessed, not handed to the agent
  won:      "მოგებულია",
  lost:     "სხვამ მოიგო",
  walked_away: "გამოვტოვე",
  blocked:  "დაბლოკილია",
};

/** Cars the request asks for, and lots already in the agent's hands (bidding, asked about, or won).
 *  The agent keeps to this count when it picks lots itself, but not when a lot is started by hand. */
function carsInPlay(state: Live["state"], exceptLotId?: string): { wanted: number; taken: number } {
  const maxLots = state?.mandate?.maxLots ?? 1;
  const wanted = Math.max(1, state?.intent ? Math.min(state.intent.quantity, maxLots) : maxLots);
  const taken = (state?.tracked ?? []).filter((t) => t.lotId !== exceptLotId
    && (ACTIVE.includes(t.status) || t.status === "needs_approval" || t.status === "won")).length;
  return { wanted, taken };
}

/** Starts bidding on one lot. When the request's car count is already covered it asks first. */
function StartButton({ live, lotId, className, text }: { live: Live; lotId: string; className: string; text: string }) {
  const [asking, setAsking] = useState(false);
  const state = live.state;
  const hasMandate = !!state?.mandate && !state.mandate.revoked;
  const busy = live.busy === "lot:" + lotId;
  const { wanted, taken } = carsInPlay(state, lotId);
  if (asking) {
    return (
      <div className="start-confirm" role="alertdialog">
        <span>
          თქვენ {wanted === 1 ? "ერთი მანქანა" : `${wanted} მანქანა`} ითხოვეთ და {taken} ლოტი უკვე ჩემთანაა: ვდებ ფსონს ან მოგებული მაქვს.
          თუ ამასაც დავიწყებ, შეიძლება ყველა მოვიგო და ყველას გადახდა მოგიწევთ.
        </span>
        <button className="btn-ghost" onClick={() => setAsking(false)}>გაუქმება</button>
        <button className="btn-primary" onClick={() => { setAsking(false); live.track(lotId); }}>მაინც დაწყება</button>
      </div>
    );
  }
  return (
    <button
      className={className}
      disabled={busy || !hasMandate}
      title={hasMandate ? "" : "ჯერ მანდატი შექმენით"}
      onClick={() => (taken >= wanted ? setAsking(true) : live.track(lotId))}
    >
      {busy ? "მიმდინარეობს…" : hasMandate ? text : "ფსონისთვის საჭიროა მანდატი"}
    </button>
  );
}

function statusOf(t: Tracked | undefined): LotStatus {
  if (!t) return "watching";
  if (t.status === "watching") return t.ourBidUsd > 0 ? "bidding" : "tracking";
  return t.status;
}

interface Row {
  id: string; lot: Lot; status: LotStatus;
  t?: Tracked; a?: LotAssessment; o?: Opportunity; order?: OrderRow;
}

const PAYMENT_KA: Record<string, string> = {
  none: "ელოდება გადახდას", verifying: "მოწმდება", capturing: "ბარათიდან იჭრება", succeeded: "გადახდილია", failed: "ვერ გადაიხადა",
};
const ORDER_KA: Record<string, string> = {
  awaiting_payment: "ელოდება გადახდას", paid: "გადახდილია", cancelled_unpaid: "გაუქმდა (არ გადახდილა)",
  partially_refunded: "ნაწილი დაბრუნდა", refunded: "თანხა დაბრუნდა",
};
const DELIVERY_KA: Record<string, string> = {
  not_started: "ჯერ არ დაწყებულა", at_yard: "აშშ-ის ეზოშია", shipped: "გზაშია", in_poti: "ფოთშია", delivered: "ჩამოვიდა",
};
const REASON_KA: Record<string, string> = {
  PRICE_ABOVE_CAP: "ფასი ჩემს მაქსიმუმს გასცდა", USER_STOPPED: "თქვენ გააჩერეთ", USER_DECLINED: "თქვენ უარი თქვით",
  OUTBID: "სხვამ მეტი გადაიხადა", BID_REJECTED_AT_CLOSE: "ფსონი დახურვისას არ ჩაითვალა",
};

/** One sentence under the title: what the agent makes of this lot right now. */
function judgementOf(r: Row): string {
  if (r.a?.blocked) return "ამ ლოტს არ ვეხები: " + r.a.blockReasons.map(label).join(", ") + ".";
  if (r.t && ["lost", "walked_away", "blocked"].includes(r.t.status) && r.t.lastReason) return (REASON_KA[r.t.lastReason] ?? label(r.t.lastReason)) + ".";
  if (r.status === "won") return "ლოტი ჩვენია." + (r.order ? ` ${ORDER_KA[r.order.status] ?? r.order.status}.` : "");
  if (r.a) return `მოსალოდნელი მოგება ${tetri(r.a.cost.marginGel)}, სანდოობა: ${label(r.a.cost.confidence).toLowerCase()}.`;
  return "ჯერ არ შემიფასებია.";
}

function CandidatesList({ live, fx, lots, agent, agents, candidates, onRemove }: {
  live: Live; fx: number; lots: Lot[]; agent: Agent; agents: Agent[]; candidates: string[]; onRemove: (id: string) => void;
}) {
  const state = live.state;
  const rank: Record<LotStatus, number> = {
    needs_approval: 0, leading: 1, bidding: 2, outbid: 3, tracking: 4, won: 5, watching: 6, lost: 7, walked_away: 8, blocked: 9,
  };
  const rows: Row[] = candidates
    .map((id): Row | null => {
      const a = state?.assessments[id];
      // A lot that has closed is no longer in the catalogue; the assessment still has it.
      const lot = lots.find((l) => l.id === id) ?? (a ? toDeskLot({ ...a.lot, status: "closed" }, live.now) : null);
      if (!lot) return null;
      const t = state?.tracked.find((x) => x.lotId === id);
      return { id, lot, a, t, status: statusOf(t), o: state?.opportunities.find((x) => x.lotId === id), order: state?.orders.find((x) => x.lotId === id) };
    })
    .filter((x): x is Row => !!x)
    .sort((x, y) => rank[x.status] - rank[y.status]);

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  function toggle(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  if (rows.length === 0) {
    return (
      <div className="empty">
        <p>კანდიდატები ჯერ არ არის.</p>
        <p className="hint">ჩატში მითხარი რა მანქანა გინდა, ან კატალოგიდან ჩამოიტანე და დააჭირე პლუსს.</p>
      </div>
    );
  }

  const gelUsd = (cents: number) => fmtGEL((cents / 100) * fx);

  return (
    <div className="candidates-list">
      {rows.map((r, i) => {
        const { lot, t } = r;
        // A lot keeps the agent it was started with, even after another one is selected for the chat.
        const who = (t && agents.find((x) => pidOf(x) === t.personalityId)) || agent;
        const isOpen = expanded.has(r.id);
        // The auction is over but its result has not reached this chat yet: no longer "leading".
        const awaiting = !!t && ACTIVE.includes(t.status) && lot.endsInSec <= 0;
        const working = !awaiting && (r.status === "leading" || r.status === "bidding" || r.status === "tracking");
        // The agent does not come back to a lot it walked away from, so a row can keep an old
        // refusal after the budget or the price changed. If the latest assessment leaves room
        // above the market, say so and offer the retry instead of the frozen maximum.
        const retryable = !!t && t.status === "walked_away" && t.lastReason === "PRICE_ABOVE_CAP"
          && !!r.a && !r.a.blocked && lot.endsInSec > 0
          && r.a.safeCeilingUsd >= (lot.bid + lot.minIncrement) * 100;
        const ceiling = retryable ? r.a!.safeCeilingUsd : (t?.maxBidUsd || r.o?.maxBidUsd || r.a?.safeCeilingUsd || 0);
        const market = t && lot.endsInSec <= 0 ? t.currentBidUsd / 100 : lot.bid;
        return (
          <article
            key={r.id}
            className={"cand-row" + (isOpen ? " open" : "") + (working ? " working" : "")}
            style={{ animationDelay: `${i * 40}ms` }}
          >
            <div className="cand-main">
              <div className="cand-rank">{String(i + 1).padStart(2, "0")}</div>
              <div className="cand-art">
                {lot.photo
                  ? <img src={lot.photo} alt={`${lot.make} ${lot.model}`} />
                  : <CarArt body={bodyKey(lot)} width={140} height={100} />}
                <div className={"cand-worker" + (working ? " is-working" : "")} title={`${who.name} ${T.thinks}`}>
                  <Bidder id={who.bidder} size={44} />
                </div>
              </div>

              <div className="cand-info">
                <div className="cand-title">
                  <strong>{lot.make} {lot.model}</strong>
                  <span className="yr">{lot.year}</span>
                  <span className={"worker-status s-" + (awaiting ? "tracking" : r.status)}>{awaiting ? "დაიხურა, შედეგს ველი" : STATUS_PILL[r.status]}</span>
                </div>
                <div className="cand-meta">
                  {lot.damageLabel} · {(lot.km / 1000).toFixed(0)}k კმ · {lot.location}
                </div>
                <div className={"cand-verdict" + (retryable ? " has-action" : "")}>
                  <div className="verdict-text">
                    <strong>{who.name}</strong> {T.thinks}: {awaiting
                      ? "აუქციონი დაიხურა, როცა ბოლო ფსონი ჩემი იყო. საბოლოო შედეგი ჯერ არ მომსვლია."
                      : retryable
                        ? "ადრე გამოვტოვე, რადგან ფასი მაშინდელ მაქსიმუმს გასცდა. პირობები შეიცვალა და ახლა ფსონის ადგილი არის."
                        : judgementOf(r)}
                  </div>
                  {retryable && <StartButton live={live} lotId={r.id} className="verdict-retry" text="თავიდან ცდა" />}
                </div>
              </div>

              <div className="cand-money">
                <div className="money-row">
                  <span className="k">{T.bidMarket}</span>
                  <span className="v">{fmtGEL(market * fx)}</span>
                </div>
                <div className="money-row">
                  <span className="k">{T.bidOurs}</span>
                  <span className={"v " + (t?.ourBidUsd ? "" : "muted")}>
                    {t?.ourBidUsd ? gelUsd(t.ourBidUsd) : T.bidNone}
                  </span>
                </div>
                <div className="money-row">
                  <span className="k">{T.bidCeiling}</span>
                  <span className="v soft">{ceiling ? (retryable ? "~" : "") + gelUsd(ceiling) : "—"}</span>
                </div>
              </div>

              <div className="cand-time">
                <div className={"time-num" + (lot.endsInSec > 0 && lot.endsInSec < 30 ? " urgent" : "")}>{lot.endsLabel}</div>
                <div className="time-lbl">{T.timeLeft}</div>
              </div>

              <div className="cand-actions">
                {!!t && ACTIVE.includes(t.status) && !awaiting && (
                  <button className="btn-stop compact" disabled={live.busy === "lot:" + r.id} onClick={() => live.stop(r.id)}>
                    <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="currentColor"/></svg>
                    <span>{live.busy === "lot:" + r.id ? "მიმდინარეობს…" : "შეჩერება"}</span>
                  </button>
                )}
                <button
                  className={"chev-btn" + (isOpen ? " open" : "")}
                  title={isOpen ? "დახურვა" : "ვრცლად"}
                  onClick={() => toggle(r.id)}
                >
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 5l4 4 4-4"/>
                  </svg>
                </button>
                <button className="icon-btn-x" title={T.remove} disabled={live.busy === "lot:" + r.id} onClick={() => onRemove(r.id)}><IconClose /></button>
              </div>
            </div>

            {isOpen && <ReasoningPanel row={r} live={live} fx={fx} />}
          </article>
        );
      })}
    </div>
  );
}

/** The agent's own working for one lot: what it saw, what every step costs, what is left. */
function ReasoningPanel({ row, live, fx }: { row: Row; live: Live; fx: number }) {
  const { lot, a, t, order } = row;
  const state = live.state;
  const hasMandate = !!state?.mandate && !state.mandate.revoked;
  const busy = live.busy === "lot:" + row.id;
  const active = !!t && ACTIVE.includes(t.status);
  const open = lot.endsInSec > 0;
  const usdGel = (cents: number) => fmtGEL((cents / 100) * fx);

  const risks: string[] = [];
  if (a) {
    if (a.firewall.injectionSuspected) risks.push("გამყიდველის აღწერაში ჩემთვის განკუთვნილი ბრძანება იყო. ტექსტი უგულებელვყავი.");
    if (a.firewall.airbagsDeployed) risks.push("უსაფრთხოების ბალიშები გახსნილია.");
    if (a.firewall.floodMentioned) risks.push("აღწერაში წყალდიდობაა ნახსენები.");
    if (a.firewall.runsAndDrives === false) risks.push("მანქანა არ მოძრაობს.");
    if (a.firewall.keysPresent === false) risks.push("გასაღები არ არის.");
    (a.damage.structuralSignals ?? []).forEach((s) => risks.push(label(s)));
    a.blockReasons.forEach((b) => risks.push(label(b)));
    risks.push(`შეფასების სანდოობა: ${label(a.cost.confidence).toLowerCase()}.`);
  }
  (row.o?.riskFlags ?? []).forEach((f) => { const x = label(f); if (!risks.includes(x)) risks.push(x); });

  return (
    <div className="reasoning">
      <div className="reasoning-col">
        <div className="reasoning-head">რა ვნახე</div>
        <p className="reasoning-text">{a?.damage.notesKa || "ეს ლოტი ჯერ არ შემიფასებია."}</p>
        {a && a.damage.parts.length > 0 && (
          <p className="reasoning-text soft">
            {a.damage.parts.map((p) => `${label(p.partCode)} (${label(p.action).toLowerCase()})`).join(", ")}
          </p>
        )}

        {risks.length > 0 && (
          <>
            <div className="reasoning-head small">რისკი</div>
            {risks.map((x, i) => <p key={i} className="reasoning-text soft">{x}</p>)}
          </>
        )}

        {lot.sellerDescription && (
          <>
            <div className="reasoning-head small">გამყიდველის აღწერა</div>
            <p className="reasoning-text soft">{lot.sellerDescription}</p>
          </>
        )}

        <div className="lot-actions">
          {!active && open && !a?.blocked && row.status !== "won" && (
            <StartButton live={live} lotId={row.id} className="btn-primary" text="ფსონების დაწყება" />
          )}
          {active && open && (
            <button className="btn-stop" disabled={busy} onClick={() => live.stop(row.id)}>
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="currentColor"/></svg>
              <span>{busy ? "მიმდინარეობს…" : "შეჩერება"}</span>
            </button>
          )}
          {!a && open && <button className="btn-ghost" disabled={busy} onClick={() => live.assess(row.id)}>{busy ? "ვაფასებ…" : "თავიდან შეფასება"}</button>}
        </div>
      </div>

      <div className="reasoning-col">
        {a ? (
          <>
            <div className="reasoning-head">ხარჯები ლარში</div>
            <div className="cost-table">
              <div className="cost-row"><span>ფსონი</span><span>{usdGel(a.cost.bidUsd)}</span></div>
              <div className="cost-row"><span>აუქციონის საკომისიო</span><span>{usdGel(a.cost.auctionFeeUsd)}</span></div>
              <div className="cost-row"><span>ტრანსპორტი (აშშ და ზღვა)</span><span>{usdGel(a.cost.usTransportUsd + a.cost.oceanFreightUsd)}</span></div>
              <div className="cost-row"><span>განბაჟება</span><span>{tetri(a.cost.customsGel)}</span></div>
              <div className="cost-row"><span>სავარაუდო შეკეთება</span><span>{tetri(a.cost.repairGel)}</span></div>
              <div className="cost-row"><span>მომსახურება</span><span>{tetri(a.cost.serviceFeeGel)}</span></div>
              <div className="cost-row total"><span>ჯამი</span><span>{tetri(a.cost.totalGel)}</span></div>
            </div>

            <div className="reasoning-head">შედეგი</div>
            <div className="result-grid">
              <div><span className="k">გაყიდვის ფასი</span><span className="v">{tetri(a.cost.resaleEstimateGel.mid)}</span></div>
              <div><span className="k">მოგება</span><span className="v accent">{tetri(a.cost.marginGel)}</span></div>
              <div><span className="k">მარჟა</span><span className="v accent">{a.cost.totalGel > 0 ? Math.round((a.cost.marginGel / a.cost.totalGel) * 100) : 0}%</span></div>
            </div>
          </>
        ) : (
          <p className="reasoning-text soft">ხარჯები გამოჩნდება შეფასების შემდეგ.</p>
        )}

        {order && (
          <>
            <div className="reasoning-head">შეკვეთა {order.orderId}</div>
            <div className="cost-table">
              <div className="cost-row"><span>ინვოისი</span><span>{usdGel(order.totalUsd)}</span></div>
              <div className="cost-row"><span>გადახდა</span><span>{PAYMENT_KA[order.paymentStatus] ?? order.paymentStatus}</span></div>
              <div className="cost-row"><span>სტატუსი</span><span>{ORDER_KA[order.status] ?? order.status}</span></div>
              <div className="cost-row"><span>მიწოდება</span><span>{DELIVERY_KA[order.deliveryStage] ?? order.deliveryStage}</span></div>
            </div>
            {order.settleTxSig && !order.settleTxSig.startsWith("mock_") && (
              <a className="tx-link" href={`https://explorer.solana.com/tx/${order.settleTxSig}?cluster=devnet`} target="_blank" rel="noreferrer">გადახდის ტრანზაქცია Solana-ზე ↗</a>
            )}
            {order.status === "awaiting_payment" && order.paymentStatus === "failed" && (
              <div className="lot-actions">
                <button className="btn-primary" disabled={live.busy === "order:" + order.orderId} onClick={() => live.retryPayment(order.orderId)}>გადახდის გამეორება</button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function bodyKey(l: Lot): "Sedan" | "SUV" | "Hatchback" {
  return l.body === "sedan" ? "Sedan" : l.body === "suv" ? "SUV" : "Hatchback";
}

/* ----------------------------- catalogue ----------------------------- */
// The open lots at the auction, with live prices and timers.

const PAGE_SIZE = 6;

function Catalogue({ live, fx, lots, candidates, onAdd, onRemove }: {
  live: Live; fx: number; lots: Lot[]; candidates: string[]; onAdd: (id: string) => void; onRemove: (id: string) => void;
}) {
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(lots.length / PAGE_SIZE));
  const shown = Math.min(page, pageCount - 1);
  const pageLots = lots.slice(shown * PAGE_SIZE, shown * PAGE_SIZE + PAGE_SIZE);

  if (lots.length === 0) {
    return <div className="empty"><p>{live.ready ? "ღია ლოტები ახლა არ არის." : "იტვირთება…"}</p></div>;
  }

  return (
    <div className="catalogue-wrap">
      <div className="cat-list">
        {pageLots.map((l) => {
          const isIn = candidates.includes(l.id);
          const busy = live.busy === "lot:" + l.id;
          return (
            <article
              key={l.id}
              className="cat-row"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData("text/lot-id", l.id);
                e.dataTransfer.effectAllowed = "copy";
                (e.currentTarget as HTMLElement).classList.add("dragging");
              }}
              onDragEnd={(e) => (e.currentTarget as HTMLElement).classList.remove("dragging")}
            >
              <div className="cat-art">
                {l.damage !== "minor" && <span className="damage-chip">{l.damageLabel}</span>}
                {l.photo
                  ? <img src={l.photo} alt={`${l.make} ${l.model}`} />
                  : <CarArt body={bodyKey(l)} width={180} height={135} />}
              </div>
              <div className="cat-info">
                <div className="cat-title">
                  <strong>{l.make} {l.model}</strong>
                  <span className="yr">{l.year}</span>
                </div>
                <div className="cat-meta">
                  {l.damageLabel} · {(l.km / 1000).toFixed(0)}k კმ · {l.fuel} · {l.bodyLabel} · {l.location}
                </div>
                <div className="cat-desc">{l.sellerDescription}</div>
              </div>
              <div className="cat-money">
                <div className="bid-num">{fmtGEL(l.bid * fx)}</div>
                <div className="bid-lbl">{T.bidMarket}</div>
                <div className="landed-num" title={T.landedHelp}>~{fmtGEL(estimatedLandedGel(l, fx))}</div>
                <div className="landed-lbl" title={T.landedHelp}>{T.landedEst}</div>
                <div className="cat-time">{l.endsLabel}</div>
              </div>
              <button
                className={"cat-add" + (isIn ? " on" : "")}
                title={isIn ? T.inBids : T.addToBids}
                disabled={busy}
                onClick={() => (isIn ? onRemove(l.id) : onAdd(l.id))}
              >
                {isIn
                  ? <IconCheck />
                  : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M8 3v10M3 8h10"/></svg>}
                <span>{busy ? "ვაფასებ…" : isIn ? T.inBids : T.addToBids}</span>
              </button>
            </article>
          );
        })}
      </div>
      <nav className="pager">
        <button className="pager-btn" disabled={shown === 0} onClick={() => setPage(Math.max(0, shown - 1))}>‹ {T.prev}</button>
        <span className="pager-info">{T.page} <strong>{shown + 1}</strong> / {pageCount}</span>
        <button className="pager-btn" disabled={shown >= pageCount - 1} onClick={() => setPage(Math.min(pageCount - 1, shown + 1))}>{T.next} ›</button>
      </nav>
    </div>
  );
}
