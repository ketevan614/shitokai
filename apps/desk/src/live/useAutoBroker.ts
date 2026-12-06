// One hook that owns the connection to the agent: the session, its state, the auction's lots,
// live updates, and every action the screens can take.
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import { label, toolActivity } from "./labels";
import type { Lot as ApiLot, MandateInput, Personality, State } from "./types";

const SESSION_KEY = "autobroker.sessionId";
const SESSIONS_KEY = "autobroker.sessions.v1";
const fromUrl = () => new URLSearchParams(window.location.search).get("session");

export interface SessionEntry {
  id: string;
  preview: string;        // first user message, truncated; "" if the chat is empty
  createdAt: string;      // ISO
  lastSeenAt: string;     // ISO
}

function readSessions(): SessionEntry[] {
  try {
    const raw = localStorage.getItem(SESSIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function writeSessions(list: SessionEntry[]) {
  try { localStorage.setItem(SESSIONS_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

function upsertSession(id: string, preview: string): SessionEntry[] {
  const now = new Date().toISOString();
  const list = readSessions();
  const i = list.findIndex((s) => s.id === id);
  if (i < 0) list.unshift({ id, preview, createdAt: now, lastSeenAt: now });
  else { list[i] = { ...list[i], preview, lastSeenAt: now }; }
  writeSessions(list);
  return list;
}

function dropSession(id: string): SessionEntry[] {
  const list = readSessions().filter((s) => s.id !== id);
  writeSessions(list);
  return list;
}

function firstUserText(st: State | null): string {
  const u = st?.messages?.find((m) => m.role === "user");
  return u ? u.text.slice(0, 80) : "";
}

export interface Live {
  ready: boolean;                 // a session exists and its state is loaded
  offline: boolean;               // the agent API cannot be reached
  sessionId: string | null;
  state: State | null;
  lots: ApiLot[];                 // open lots at the auction
  now: number;                    // ticks every second, for countdowns
  error: string | null;
  clearError: () => void;
  chatBusy: boolean;
  sending: string | null;         // the user's message while the agent is still answering
  activity: string | null;        // what the agent is doing right now, in Georgian
  busy: string | null;            // key of the action in flight ("mandate", "track:LOT-0001", ...)
  chat: (text: string) => Promise<void>;
  answer: (askId: string, choice: "approve" | "decline") => Promise<void>;
  createMandate: (input: MandateInput) => Promise<boolean>;
  revokeMandate: () => Promise<void>;
  selectPersonality: (personalityId: string) => Promise<void>;
  saveCustomPersonality: (name: string, descriptionKa: string, params: Personality["params"], systemPrompt?: string) => Promise<Personality | null>;
  assess: (lotId: string) => Promise<void>;
  assessQuiet: (lotId: string) => Promise<void>;   // the same in the background: no busy flag, no error toast
  track: (lotId: string) => Promise<void>;
  stop: (lotId: string) => Promise<void>;
  retryPayment: (orderId: string) => Promise<void>;
  sessions: SessionEntry[];
  newSession: () => Promise<void>;
  switchSession: (id: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
}

export function useAutoBroker(): Live {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [lots, setLots] = useState<ApiLot[]>([]);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const [activity, setActivity] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [sessions, setSessions] = useState<SessionEntry[]>(() => readSessions());
  const sid = useRef<string | null>(null);

  const fail = useCallback((e: unknown) => {
    if (e instanceof api.ApiError && e.code === "UNREACHABLE") { setOffline(true); return; }
    setError(e instanceof Error ? e.message : String(e));
  }, []);

  const boot = useCallback(async () => {
    try {
      let id = fromUrl() || localStorage.getItem(SESSION_KEY);
      let st: State | null = null;
      if (id) {
        try { st = await api.getState(id); } catch (e) {
          if (!(e instanceof api.ApiError && e.status === 404)) throw e; // only a 404 means the session is gone
          id = null;
        }
      }
      if (!id || !st) {
        id = (await api.createSession()).sessionId;
        st = await api.getState(id);
      }
      localStorage.setItem(SESSION_KEY, id);
      sid.current = id;
      setSessionId(id); setState(st); setOffline(false);
      setSessions(upsertSession(id, firstUserText(st)));
      api.getLots().then(setLots).catch(() => {});
    } catch (e) { fail(e); }
  }, [fail]);

  useEffect(() => { boot(); }, [boot]);
  useEffect(() => {                       // keep trying while the agent is down
    if (!offline) return;
    const t = setInterval(boot, 5000);
    return () => clearInterval(t);
  }, [offline, boot]);

  const refresh = useCallback(async () => {
    const id = sid.current; if (!id) return;
    try {
      const st = await api.getState(id);
      setState(st); setOffline(false);
      setSessions(upsertSession(id, firstUserText(st)));
    } catch (e) {
      if (e instanceof api.ApiError && e.status === 404) { localStorage.removeItem(SESSION_KEY); setSessions(dropSession(id)); await boot(); return; }
      fail(e);
    }
  }, [boot, fail]);

  // Live events: every one is a hint to re-read the state.
  useEffect(() => {
    if (!sessionId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let clear: ReturnType<typeof setTimeout> | undefined;
    const unsub = api.subscribeEvents(sessionId, (ev) => {
      if (ev.type === "tool") {
        setActivity(toolActivity(ev.data?.name ?? ev.data?.tool ?? ""));
        clearTimeout(clear); clear = setTimeout(() => setActivity(null), 15000);
      }
      clearTimeout(timer); timer = setTimeout(refresh, 300);
    });
    return () => { unsub(); clearTimeout(timer); clearTimeout(clear); };
  }, [sessionId, refresh]);

  // Auction prices and timers; the countdown itself ticks locally.
  useEffect(() => {
    if (!sessionId) return;
    const poll = setInterval(() => api.getLots().then((l) => { setLots(l); setOffline(false); }).catch(fail), 3000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [sessionId, fail]);

  /** Runs one action: marks it busy, applies the state it returns, reports its error. */
  const run = useCallback(async <T extends { state?: State }>(key: string, fn: (id: string) => Promise<T>): Promise<T | null> => {
    const id = sid.current; if (!id) return null;
    setBusy(key);
    try {
      const r = await fn(id);
      if (r && r.state) setState(r.state);
      return r;
    } catch (e) { fail(e); return null; } finally { setBusy(null); }
  }, [fail]);

  const chat = useCallback(async (text: string) => {
    const id = sid.current; const body = text.trim();
    if (!id || !body || chatBusy) return;
    setSending(body); setChatBusy(true);
    try { setState((await api.sendChat(id, body)).state); } catch (e) { fail(e); } finally { setSending(null); setChatBusy(false); setActivity(null); }
  }, [chatBusy, fail]);

  const answer = useCallback(async (askId: string, choice: "approve" | "decline") => {
    const id = sid.current; if (!id) return;
    setChatBusy(true);
    try { setState((await api.answerAsk(id, askId, choice)).state); } catch (e) { fail(e); } finally { setChatBusy(false); }
  }, [fail]);

  const switchSession = useCallback(async (id: string) => {
    if (!id || id === sid.current) return;
    try {
      const st = await api.getState(id);
      localStorage.setItem(SESSION_KEY, id);
      sid.current = id;
      setSessionId(id); setState(st);
      setSessions(upsertSession(id, firstUserText(st)));
    } catch (e) {
      if (e instanceof api.ApiError && e.status === 404) { setSessions(dropSession(id)); setError("ეს ჩატი აღარ არსებობს სერვერზე."); return; }
      fail(e);
    }
  }, [fail]);

  const newSession = useCallback(async () => {
    try {
      const id = (await api.createSession()).sessionId;
      const st = await api.getState(id);
      localStorage.setItem(SESSION_KEY, id);
      sid.current = id;
      setSessionId(id); setState(st);
      setSessions(upsertSession(id, ""));
    } catch (e) { fail(e); }
  }, [fail]);

  const deleteSession = useCallback(async (id: string) => {
    setSessions(dropSession(id));
    if (id === sid.current) {
      const remaining = readSessions()[0];
      if (remaining) await switchSession(remaining.id);
      else await newSession();
    }
  }, [switchSession, newSession]);

  return {
    ready: !!sessionId && !!state, offline, sessionId, state, lots, now, error, clearError: () => setError(null),
    chatBusy, sending, activity, busy, chat, answer,
    createMandate: async (input) => (await run("mandate", (id) => api.createMandate(id, input))) !== null,
    revokeMandate: async () => { await run("mandate", (id) => api.revokeMandate(id)); },
    selectPersonality: async (pid) => { await run("personality", (id) => api.selectPersonality(id, pid)); },
    saveCustomPersonality: async (name, descriptionKa, params, systemPrompt) => {
      setBusy("personality");
      try { return await api.savePersonality(await api.draftPersonality({ form: { name, descriptionKa, systemPrompt, params } })); }
      catch (e) { fail(e); return null; } finally { setBusy(null); }
    },
    assess: async (lotId) => { await run("lot:" + lotId, (id) => api.assessLot(id, lotId)); },
    assessQuiet: async (lotId) => {
      const id = sid.current; if (!id) return;
      try {
        const r = await api.assessLot(id, lotId);
        if (sid.current === id) setState(r.state);   // the user may have switched chats meanwhile
      } catch { /* the row keeps its manual button */ }
    },
    track: async (lotId) => {
      const r = await run("lot:" + lotId, (id) => api.trackLot(id, lotId));
      if (r && r.result.verdict === "deny") {
        const why = r.result.reasons?.[0];
        setError(r.result.explanationKa || (
          why === "PRICE_ABOVE_CAP"
            ? "აგენტმა ფსონი არ დადო: ბაზრის ფასი უკვე აღემატება მაქსიმუმს, რომელიც თქვენს ბიუჯეტსა და მოგებაში ჯდება."
            : why ? `აგენტმა ამ ლოტზე ფსონი არ დადო: ${label(why)}.` : "აგენტმა ამ ლოტზე ფსონი არ დადო."));
      }
    },
    stop: async (lotId) => { await run("lot:" + lotId, (id) => api.stopLot(id, lotId)); },
    retryPayment: async (orderId) => {
      const r = await run("order:" + orderId, (id) => api.retryPayment(id, orderId));
      if (r && !r.result.paid) setError(r.result.explanationKa || "გადახდა ვერ მოხერხდა.");
    },
    sessions, newSession, switchSession, deleteSession,
  };
}
