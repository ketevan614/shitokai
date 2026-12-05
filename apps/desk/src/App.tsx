import { useEffect, useMemo, useRef, useState } from "react";
import {
  BUILTIN_AGENTS, loadCustomAgents, saveCustomAgents, newCustomAgent,
  type Agent, type AgentStats, type BidderGraphic,
} from "./data/agents";
import { INITIAL_PRIORITY, LOTS, type Lot } from "./data/lots";
import { Bidder } from "./components/Bidder";
import { CarArt } from "./components/CarArt";
import {
  IconChat, IconCatalogue, IconClose, IconSend, IconCheck,
} from "./components/icons";

type Page = "chat" | "lots";
type LotsTab = "candidates" | "catalogue";

// The seed data is priced in USD (Copart/IAA model) but the Georgian user
// thinks in GEL.  Convert at render time with a single rate so the whole UI
// speaks one currency.
const USD_GEL_RATE = 2.72;
const toGEL = (usd: number) => Math.round(usd * USD_GEL_RATE);
const fmtGEL = (n: number) => `${n.toLocaleString()} ₾`;
const fmtGELfromUSD = (usd: number) => fmtGEL(toGEL(usd));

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
};

export default function App() {
  const [page, setPage] = useState<Page>("chat");
  const [lotsTab, setLotsTab] = useState<LotsTab>("candidates");

  // Agents: built-ins + user-created customs loaded from localStorage.
  const [customs, setCustoms] = useState<Agent[]>(() => loadCustomAgents());
  const agents = useMemo(() => [...BUILTIN_AGENTS, ...customs], [customs]);
  const [selectedId, setSelectedId] = useState<string>(BUILTIN_AGENTS[0].id);
  const agent = agents.find((a) => a.id === selectedId) ?? BUILTIN_AGENTS[0];

  const [candidates, setCandidates] = useState<string[]>(INITIAL_PRIORITY);
  const [picker, setPicker] = useState<"closed" | "pick" | "create">("closed");

  // Mandate: editable settings the user controls. All values in GEL.
  const [mandateTotal, setMandateTotal] = useState<number>(55000);
  const [maxPerLot, setMaxPerLot] = useState<number>(16000);
  const mandateUsed = useMemo(() => {
    // Sum of our-bids (converted to GEL) across candidates with placed bids.
    return candidates.reduce((sum, id) => {
      const lot = LOTS.find((l) => l.id === id); if (!lot) return sum;
      const v = verdictFor(lot, agent);
      return sum + (v.hasBid ? toGEL(v.ourBid) : 0);
    }, 0);
  }, [candidates, agent]);

  function addCandidate(id: string) { setCandidates((p) => p.includes(id) ? p : [...p, id]); }
  function removeCandidate(id: string) { setCandidates((p) => p.filter((x) => x !== id)); }
  function saveCustom(a: Agent) {
    const next = [...customs, a];
    setCustoms(next); saveCustomAgents(next); setSelectedId(a.id); setPicker("closed");
  }

  const mandateProps = {
    total: mandateTotal, used: mandateUsed, maxPerLot,
    onTotalChange: setMandateTotal, onMaxChange: setMaxPerLot,
  };

  return (
    <div className="app">
      <Rail page={page} setPage={setPage} />
      <main className="main">
        {page === "chat" && (
          <ChatPage
            agent={agent}
            mandate={mandateProps}
            onOpenPicker={() => setPicker("pick")}
          />
        )}
        {page === "lots" && (
          <LotsPage
            tab={lotsTab} setTab={setLotsTab}
            agent={agent}
            mandate={mandateProps}
            candidates={candidates}
            onAdd={addCandidate} onRemove={removeCandidate}
          />
        )}
      </main>

      {picker !== "closed" && (
        <PickerOverlay
          mode={picker}
          agents={agents}
          selectedId={selectedId}
          onClose={() => setPicker("closed")}
          onPick={(id) => { setSelectedId(id); setPicker("closed"); }}
          onGotoCreate={() => setPicker("create")}
          onSaveCustom={saveCustom}
        />
      )}
    </div>
  );
}

interface MandateProps {
  total: number; used: number; maxPerLot: number;
  onTotalChange: (v: number) => void; onMaxChange: (v: number) => void;
}

/* ================================ rail ================================ */

function Rail({ page, setPage }: { page: Page; setPage: (p: Page) => void }) {
  return (
    <aside className="rail" aria-label="Primary">
      <div className="brand" title="AutoBroker">a</div>
      <button className="rail-btn" aria-current={page === "chat"} onClick={() => setPage("chat")} title={T.chat}><IconChat /></button>
      <button className="rail-btn" aria-current={page === "lots"} onClick={() => setPage("lots")} title={T.lots}><IconCatalogue /></button>
      <div className="rail-spacer" />
      <div className="avatar-me" title="ქეთი">კ</div>
    </aside>
  );
}

/* ============================ mandate chip ============================ */
// Interactive: click to edit the total and the per-lot cap.  The usage number
// is derived from the agent's currently placed bids.

function MandateChip({ mandate }: { mandate: MandateProps }) {
  const [open, setOpen] = useState(false);
  const pct = mandate.total > 0 ? Math.min(100, Math.round((mandate.used / mandate.total) * 100)) : 0;
  const C = 2 * Math.PI * 14;
  const dash = (pct / 100) * C;
  const free = Math.max(0, mandate.total - mandate.used);

  return (
    <div className="mandate-wrap">
      <button className="mandate" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <div className="meter">
          <svg viewBox="0 0 36 36">
            <circle cx="18" cy="18" r="14" className="track" />
            <circle cx="18" cy="18" r="14" className="bar" strokeDasharray={`${dash} ${C - dash}`} />
          </svg>
          <span className="pct">{pct}%</span>
        </div>
        <div className="amount">
          <span className="k">{T.mandate}</span>
          <span className="v">{fmtGEL(mandate.used)}<small>/ {fmtGEL(mandate.total)}</small></span>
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
            <div className="pop-row">
              <label>{T.mandateTotal}</label>
              <div className="dollar-input">
                <input
                  type="number" min={0} step={1000} value={mandate.total}
                  onChange={(e) => mandate.onTotalChange(Math.max(0, +e.target.value))}
                />
                <span>₾</span>
              </div>
            </div>
            <div className="pop-row">
              <label>{T.maxPerLot}</label>
              <div className="dollar-input">
                <input
                  type="number" min={0} step={500} value={mandate.maxPerLot}
                  onChange={(e) => mandate.onMaxChange(Math.max(0, +e.target.value))}
                />
                <span>₾</span>
              </div>
            </div>
            <div className="pop-stats">
              <div><span className="k">{T.mandateUsed}</span><span className="v">{fmtGEL(mandate.used)}</span></div>
              <div><span className="k">{T.mandateFree}</span><span className="v">{fmtGEL(free)}</span></div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ================================ CHAT ================================ */

type ChatBlock = { who: "user" | "agent"; text: string; at: string; lot?: Lot };

function timeNow() { const d = new Date(); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }

function greetFor(a: Agent): ChatBlock[] {
  return [{
    who: "agent", at: "ახლა",
    text: `${a.name} ვარ. ${a.tagline} რომელი ლოტი ვნახოთ?`,
  }];
}

function ChatPage({ agent, mandate, onOpenPicker }: { agent: Agent; mandate: MandateProps; onOpenPicker: () => void }) {
  const [blocks, setBlocks] = useState<ChatBlock[]>(() => greetFor(agent));
  const [text, setText] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setBlocks(greetFor(agent)); }, [agent.id]);
  useEffect(() => { scrollRef.current?.scrollIntoView({ behavior: "smooth" }); }, [blocks]);

  function send() {
    const body = text.trim(); if (!body) return;
    const at = timeNow();
    setBlocks((b) => [
      ...b,
      { who: "user", text: body, at },
      { who: "agent", at, text: autoReply(agent, body) },
    ]);
    setText("");
  }

  return (
    <div className="page chat-page">
      <header className="page-head">
        <AgentBadge agent={agent} onChange={onOpenPicker} />
        <MandateChip mandate={mandate} />
      </header>

      <div className="chat-wrap">
        <div className="chat-rail">
          {blocks.map((m, i) => (
            <div key={i} className={"msg " + m.who}>
              {m.who === "agent"
                ? <div className="msg-avatar"><Bidder id={agent.bidder} size={36} /></div>
                : <div className="me-dot">კ</div>}
              <div className="who">
                {m.who === "agent" && (
                  <div className="who-line">
                    <strong>{agent.name}</strong>
                    <span className="role-tag">{agent.role}</span>
                    <span className="time">{m.at}</span>
                  </div>
                )}
                <div className="text">{m.text}</div>
              </div>
            </div>
          ))}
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
            <button
              className="send-fab"
              onClick={send}
              disabled={!text.trim()}
              aria-label={T.send}
              title={T.send}
            >
              <IconSend />
            </button>
          </div>
          <div className="composer-hint"><kbd>Enter</kbd> გასაგზავნად · <kbd>Shift</kbd>+<kbd>Enter</kbd> ახალი ხაზისთვის</div>
        </div>
      </div>
    </div>
  );
}

function autoReply(a: Agent, body: string): string {
  if (/ფსონი|ბიდი|ვიყიდო|აუქციონ/i.test(body))
    return `ჩართული ვარ. ${a.tagline} კანდიდატებში ნახე რას ვმუშაობ ახლა.`;
  if (/ფასი|ღირს|შეკეთ/i.test(body))
    return "ვანგარიშობ. 14,000 ლარიანი ლოტი საქართველოში ხშირად 22,000-დან 28,000 ლარად გადაიყიდება. ეს ითვლის გადასახადს, ტრანსპორტს და შეკეთებას.";
  return `მივიღე. ${a.name} სტრატეგიით ვანგარიშებ.`;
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
              <div className="char-name" data-tip={a.tagline} tabIndex={0}>{a.name}</div>
              <div className="char-role">{a.role}</div>
            </div>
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
          <div className="form-actions">
            <button className="btn-ghost" onClick={onCancel}>{T.cancel}</button>
            <button className="btn-primary" disabled={!canSave} onClick={() => onSave(newCustomAgent(name.trim(), bidder, stats))}>{T.save}</button>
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
  tab, setTab, agent, mandate, candidates, onAdd, onRemove,
}: {
  tab: LotsTab; setTab: (t: LotsTab) => void;
  agent: Agent;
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
            {T.catalogue} <span className="count">{LOTS.length}</span>
          </button>
        </div>
        <MandateChip mandate={mandate} />
      </header>

      {tab === "candidates"
        ? <CandidatesList agent={agent} candidates={candidates} onRemove={onRemove} />
        : <Catalogue candidates={candidates} onAdd={onAdd} onRemove={onRemove} />}
    </div>
  );
}

/* --------------------------- candidates list --------------------------- */
// What the AI is considering.  Some lots the AI has placed a bid on, others it
// is still watching.  Each row shows the AI's judgement, current bid, our bid
// if any, the ceiling the AI will go to, and the time remaining.

type LotStatus = "leading" | "bidding" | "outbid" | "watching" | "ended";

const STATUS_PILL: Record<LotStatus, string> = {
  leading:  T.status.leading,
  bidding:  T.status.bidding,
  outbid:   T.status.outbid,
  watching: T.status.watching,
  ended:    T.status.ended,
};

interface Verdict {
  status: LotStatus;
  hasBid: boolean;
  ourBid: number;
  ceiling: number;
  judgement: string;
}

// Full reasoning block, shown when the user expands a candidate row.  Numbers
// are rough estimates so the user can see how the AI arrived at its ceiling.
export interface Reasoning {
  why: string;
  repairGEL: number;
  logisticsGEL: number;
  purchaseGEL: number;
  totalCostGEL: number;
  marketSellGEL: number;
  marginGEL: number;
  marginPct: number;
  risks: string;
}

const USD_TO_GEL = 2.72;
const REPAIR_GEL: Record<Lot["damage"], number> = {
  minor:      1200,
  rear:       2400,
  side_l:     2800,
  side_r:     2800,
  front:      4200,
  hail:       1800,
  rollover:   9500,
  mechanical: 5200,
};
const MARKET_GEL: Record<Lot["body"], number> = {
  sedan:     26000,
  hatchback: 24000,
  suv:       34000,
};
const DAMAGE_RISK: Record<Lot["damage"], string> = {
  minor:      "დაბალი რისკი. მცირე ხარჯი, სწრაფი გადაყიდვა.",
  rear:       "დაბალი რისკი. უკანა ბამპერის რემონტი ჩვეულებრივია.",
  side_l:     "საშუალო რისკი. კარის მექანიზმი შესამოწმებელია.",
  side_r:     "საშუალო რისკი. კარის მექანიზმი შესამოწმებელია.",
  front:      "საშუალო რისკი. თუ შასი დაზიანებულია, შეკეთება უფრო ძვირია.",
  hail:       "მინიმალური რისკი. კოსმეტიკური სამუშაო, შეუმჩნეველი თუ კარგად აღდგა.",
  rollover:   "მაღალი რისკი. შასი და სახურავი სერიოზულად შესამოწმებელია.",
  mechanical: "მაღალი რისკი. პრობლემის ნამდვილი მასშტაბი დიაგნოსტიკამდე უცნობია.",
};
const AGENT_WHY: Record<BidderGraphic, string> = {
  sniper:       "ვიცდი ბოლო წამებამდე. მეტოქეების უმრავლესობა ადრე წყდება. ჩემი ფსონი ბოლო 10 წამში შევა.",
  aggressive:   "ადრე ვაწვები, რომ მეტოქემ იცოდეს, რომ ფასს ავწევთ. ბევრი ფსონით ლოტი ხშირად ჩვენი რჩება.",
  conservative: "მხოლოდ იმ შემთხვევაში ვდებ ფსონს, თუ მარჟა მკაფიოა. ჭერს აუცილებლად დავიცავ.",
  proxy:        "ეს ლოტი ერთი ვარიანტია ბევრიდან. პატარა ფსონით ვიკავებ ადგილს, ვუყურებ რამდენიმე სხვას პარალელურად.",
  strategist:   "ფასების ისტორიული მონაცემები მიუთითებს, რომ ეს მოდელი ამ წელს სტაბილურად იყიდება საქართველოში.",
  custom:       "შენი აწყობილი აგრესიით, მოთმინებით და რისკით ვმუშაობ. პარამეტრების ცვლილება შედეგს ცვლის.",
};

export function reasoningFor(lot: Lot, agent: Agent, verdict: Verdict): Reasoning {
  const purchaseGEL  = Math.round(verdict.ceiling * USD_TO_GEL);
  const logisticsGEL = Math.round(verdict.ceiling * USD_TO_GEL * 0.28);
  const repairGEL    = REPAIR_GEL[lot.damage];
  const totalCostGEL = purchaseGEL + logisticsGEL + repairGEL;
  const marketSellGEL = MARKET_GEL[lot.body] - (lot.year < 2018 ? 4000 : 0);
  const marginGEL = marketSellGEL - totalCostGEL;
  const marginPct = Math.max(0, Math.round((marginGEL / totalCostGEL) * 100));
  const why = `${AGENT_WHY[agent.bidder]} ${lot.year} წლის ${lot.make} ${lot.model}, ${(lot.km / 1000).toFixed(0)} ათასი კმ-ით, ${lot.damageLabel.toLowerCase()}, შეფასებული საცალო ფასი ${marketSellGEL.toLocaleString()} ლარი.`;
  return {
    why,
    repairGEL, logisticsGEL, purchaseGEL, totalCostGEL,
    marketSellGEL, marginGEL, marginPct,
    risks: DAMAGE_RISK[lot.damage],
  };
}

function hash(s: string): number {
  let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h);
}

const DAMAGE_NOTE: Record<Lot["damage"], string> = {
  front:      "ფრონტ რემონტი. ბაზრის ფასის ქვემოთ.",
  rear:       "უკანა ბამპერი. მარტივი შეკეთება.",
  side_l:     "მარცხენა მხარე. საშუალო ღირებულება.",
  side_r:     "მარჯვენა მხარე. საშუალო ღირებულება.",
  rollover:   "გადაბრუნებული. რისკია, მაგრამ ფასი ძალიან დაბალია.",
  hail:       "სეტყვა. კოსმეტიკური. მაღალი მარჟა.",
  mechanical: "მექანიკური პრობლემა. შემოწმება სჭირდება.",
  minor:      "მცირე დაზიანება. სწრაფი გადასაყიდი.",
};

const AGENT_NOTE: Record<BidderGraphic, string> = {
  sniper:       "ბოლო წამებზე შევდივარ.",
  aggressive:   "ადრე ვაწვები, რომ მეტოქე დატოვოს.",
  conservative: "მხოლოდ თუ მარჟა საიმედოა.",
  proxy:        "პარალელურად სხვა ლოტებზეც ვმუშაობ.",
  strategist:   "მონაცემები შევამოწმე. აზრი აქვს.",
  custom:       "შენი აწყობილი წესებით ვმუშაობ.",
};

export function verdictFor(lot: Lot, agent: Agent): Verdict {
  const h = hash(lot.id + agent.id);
  const hasBid = (h % 3) !== 0;   // ~2/3 of candidates have a bid placed

  // Ceiling: what the AI would pay, driven by risk and the rival ceiling.
  // Never below the current market plus a small buffer.
  const base = Math.round(lot.ceiling * (0.78 + agent.stats.risk * 0.06));
  const ceiling = Math.max(base, Math.round(lot.bid * 1.12));

  let status: LotStatus = "watching";
  let ourBid = 0;
  if (lot.endsInSec <= 0) {
    status = "ended";
  } else if (hasBid) {
    const r = (h >> 3) % 4;
    if (r === 0 && agent.stats.aggression >= 3) {
      status = "leading";
      ourBid = lot.bid;                                   // we are the top bidder
    } else if (r === 1) {
      status = "outbid";
      ourBid = Math.max(0, lot.bid - lot.minIncrement * 2); // we had the top, someone passed us
    } else {
      status = "bidding";
      ourBid = lot.bid;                                   // currently matching the market
    }
  }

  const judgement = `${DAMAGE_NOTE[lot.damage]} ${AGENT_NOTE[agent.bidder]}`;
  return { status, hasBid, ourBid, ceiling, judgement };
}

function CandidatesList({ agent, candidates, onRemove }: {
  agent: Agent; candidates: string[]; onRemove: (id: string) => void;
}) {
  const rank: Record<LotStatus, number> = { leading: 0, bidding: 1, outbid: 2, watching: 3, ended: 4 };
  const rows = candidates
    .map((id) => LOTS.find((l) => l.id === id))
    .filter((x): x is Lot => !!x)
    .map((lot) => ({ lot, v: verdictFor(lot, agent) }))
    .sort((a, b) => rank[a.v.status] - rank[b.v.status]);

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
        <p className="hint">კატალოგიდან ჩამოიტანე ან დააჭირე პლუსს.</p>
      </div>
    );
  }

  return (
    <div className="candidates-list">
      {rows.map(({ lot, v }, i) => {
        const isOpen = expanded.has(lot.id);
        const working = v.status === "leading" || v.status === "bidding";
        return (
          <article
            key={lot.id}
            className={"cand-row" + (isOpen ? " open" : "") + (working ? " working" : "")}
            style={{ animationDelay: `${i * 40}ms` }}
          >
            <div className="cand-main">
              <div className="cand-rank">{String(i + 1).padStart(2, "0")}</div>
              <div className="cand-art">
                {lot.photo
                  ? <img src={lot.photo} alt={`${lot.make} ${lot.model}`} />
                  : <CarArt body={bodyKey(lot)} width={140} height={100} />}
                <div className={"cand-worker" + (working ? " is-working" : "")} title={`${agent.name} ${T.thinks}`}>
                  <Bidder id={agent.bidder} size={44} />
                </div>
              </div>

              <div className="cand-info">
                <div className="cand-title">
                  <strong>{lot.make} {lot.model}</strong>
                  <span className="yr">{lot.year}</span>
                  <span className={"worker-status s-" + v.status}>{STATUS_PILL[v.status]}</span>
                </div>
                <div className="cand-meta">
                  {lot.damageLabel} · {(lot.km / 1000).toFixed(0)}k კმ · {lot.location}
                </div>
                <div className="cand-verdict">
                  <div className="verdict-text">
                    <strong>{agent.name}</strong> {T.thinks}: {v.judgement}
                  </div>
                </div>
              </div>

              <div className="cand-money">
                <div className="money-row">
                  <span className="k">{T.bidMarket}</span>
                  <span className="v">{fmtGELfromUSD(lot.bid)}</span>
                </div>
                <div className="money-row">
                  <span className="k">{T.bidOurs}</span>
                  <span className={"v " + (v.hasBid ? "" : "muted")}>
                    {v.hasBid ? fmtGELfromUSD(v.ourBid) : T.bidNone}
                  </span>
                </div>
                <div className="money-row">
                  <span className="k">{T.bidCeiling}</span>
                  <span className="v soft">{fmtGELfromUSD(v.ceiling)}</span>
                </div>
              </div>

              <div className="cand-time">
                <div className="time-num">{lot.endsLabel}</div>
                <div className="time-lbl">{T.timeLeft}</div>
              </div>

              <div className="cand-actions">
                <button
                  className={"chev-btn" + (isOpen ? " open" : "")}
                  title={isOpen ? "დახურვა" : "ვრცლად"}
                  onClick={() => toggle(lot.id)}
                >
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 5l4 4 4-4"/>
                  </svg>
                </button>
                <button className="icon-btn-x" title={T.remove} onClick={() => onRemove(lot.id)}><IconClose /></button>
              </div>
            </div>

            {isOpen && <ReasoningPanel lot={lot} agent={agent} verdict={v} />}
          </article>
        );
      })}
    </div>
  );
}

function ReasoningPanel({ lot, agent, verdict }: { lot: Lot; agent: Agent; verdict: Verdict }) {
  const r = reasoningFor(lot, agent, verdict);
  return (
    <div className="reasoning">
      <div className="reasoning-col">
        <div className="reasoning-head">რატომ ეს ლოტი</div>
        <p className="reasoning-text">{r.why}</p>

        <div className="reasoning-head small">რისკი</div>
        <p className="reasoning-text soft">{r.risks}</p>

        {lot.sellerDescription && (
          <>
            <div className="reasoning-head small">გამყიდველის აღწერა</div>
            <p className="reasoning-text soft">{lot.sellerDescription}</p>
          </>
        )}
      </div>

      <div className="reasoning-col">
        <div className="reasoning-head">ხარჯები ლარში</div>
        <div className="cost-table">
          <div className="cost-row"><span>ყიდვა მაქსიმუმზე</span><span>{r.purchaseGEL.toLocaleString()} ₾</span></div>
          <div className="cost-row"><span>ტრანსპორტი და განბაჟება</span><span>{r.logisticsGEL.toLocaleString()} ₾</span></div>
          <div className="cost-row"><span>სავარაუდო შეკეთება</span><span>{r.repairGEL.toLocaleString()} ₾</span></div>
          <div className="cost-row total"><span>ჯამი</span><span>{r.totalCostGEL.toLocaleString()} ₾</span></div>
        </div>

        <div className="reasoning-head">შედეგი</div>
        <div className="result-grid">
          <div><span className="k">საცალო ფასი</span><span className="v">{r.marketSellGEL.toLocaleString()} ₾</span></div>
          <div><span className="k">მოგება</span><span className="v accent">{r.marginGEL.toLocaleString()} ₾</span></div>
          <div><span className="k">მარჟა</span><span className="v accent">{r.marginPct}%</span></div>
        </div>
      </div>
    </div>
  );
}

function bodyKey(l: Lot): "Sedan" | "SUV" | "Hatchback" {
  return l.body === "sedan" ? "Sedan" : l.body === "suv" ? "SUV" : "Hatchback";
}

/* ----------------------------- catalogue ----------------------------- */

const PAGE_SIZE = 6;

function Catalogue({ candidates, onAdd, onRemove }: {
  candidates: string[]; onAdd: (id: string) => void; onRemove: (id: string) => void;
}) {
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(LOTS.length / PAGE_SIZE));
  const pageLots = LOTS.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  return (
    <div className="catalogue-wrap">
      <div className="cat-list">
        {pageLots.map((l) => {
          const isIn = candidates.includes(l.id);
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
                <div className="bid-num">{fmtGELfromUSD(l.bid)}</div>
                <div className="bid-lbl">{T.bidMarket}</div>
                <div className="cat-time">{l.endsLabel}</div>
              </div>
              <button
                className={"cat-add" + (isIn ? " on" : "")}
                title={isIn ? T.inBids : T.addToBids}
                onClick={() => (isIn ? onRemove(l.id) : onAdd(l.id))}
              >
                {isIn
                  ? <IconCheck />
                  : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M8 3v10M3 8h10"/></svg>}
                <span>{isIn ? T.inBids : T.addToBids}</span>
              </button>
            </article>
          );
        })}
      </div>
      <nav className="pager">
        <button className="pager-btn" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>‹ {T.prev}</button>
        <span className="pager-info">{T.page} <strong>{page + 1}</strong> / {pageCount}</span>
        <button className="pager-btn" disabled={page >= pageCount - 1} onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}>{T.next} ›</button>
      </nav>
    </div>
  );
}
