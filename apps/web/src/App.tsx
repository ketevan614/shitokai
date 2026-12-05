import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import type { ChatMessage, Health, State } from "./types";
import { Chat, type ActivityLine } from "./components/Chat";
import { MandatePanel, PersonalityPanel } from "./components/Left";
import { RightTabs } from "./components/Right";
import { DemoDrawer, TopBar } from "./components/TopBar";
import { toolActivity } from "./labels";

const SESSION_KEY = "autobroker.sessionId";
const DOWN_MSG = "აგენტის სერვისი მიუწვდომელია (პორტი 4100)";

export default function App() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [down, setDown] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [extras, setExtras] = useState<ChatMessage[]>([]);
  const [activity, setActivity] = useState<ActivityLine[]>([]);
  const [railHint, setRailHint] = useState<{ rail: "solana" | "tbc"; n: number } | null>(null);
  const [outbox, setOutbox] = useState<{ n: number; text: string } | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const actId = useRef(0);
  const downRef = useRef(false);
  downRef.current = down;
  const sidRef = useRef<string | null>(null);

  const onError = useCallback((e: unknown) => {
    if (e instanceof api.ApiError && e.unreachable) {
      setDown(true);
      return;
    }
    setToast(e instanceof Error ? e.message : String(e));
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  // Session bootstrap; retried every 5 s while the backend is down.
  const boot = useCallback(async () => {
    try {
      // ?session=<id> opens a session started elsewhere (the Desk UI links here with its own).
      let id = new URLSearchParams(window.location.search).get("session") || localStorage.getItem(SESSION_KEY);
      let st: State | null = null;
      if (id) {
        try {
          st = await api.getState(id);
        } catch (e) {
          // Only a 404 means the saved session is gone; anything else (backend down, 5xx) keeps it.
          if (!(e instanceof api.ApiError && e.status === 404)) throw e;
          id = null;
        }
      }
      if (!id || !st) {
        id = (await api.createSession()).sessionId;
        localStorage.setItem(SESSION_KEY, id);
        st = await api.getState(id);
      }
      sidRef.current = id;
      setSessionId(id);
      setState(st);
      setDown(false);
      api.getHealth().then(setHealth).catch(() => {});
    } catch (e) {
      onError(e);
    }
  }, [onError]);

  useEffect(() => {
    boot();
  }, [boot]);

  useEffect(() => {
    if (!down) return;
    const t = setInterval(boot, 5000);
    return () => clearInterval(t);
  }, [down, boot]);

  const refresh = useCallback(async () => {
    const id = sidRef.current;
    if (!id) return;
    try {
      setState(await api.getState(id));
      setDown(false);
      api.getHealth().then(setHealth).catch(() => {});
    } catch (e) {
      if (e instanceof api.ApiError && e.status === 404) {
        // Session vanished (demo reset): start a fresh one.
        localStorage.removeItem(SESSION_KEY);
        setExtras([]);
        await boot();
        return;
      }
      onError(e);
    }
  }, [onError, boot]);

  // Health refresh (LLM spend).
  useEffect(() => {
    if (!sessionId) return;
    const t = setInterval(() => api.getHealth().then((h) => { setHealth(h); if (downRef.current) refresh(); }).catch(onError), 8000);
    return () => clearInterval(t);
  }, [sessionId, onError, refresh]);

  // Server-sent events: refetch state (debounced) and surface tool/message events.
  useEffect(() => {
    if (!sessionId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = api.subscribeEvents(sessionId, (ev) => {
      if (ev.type === "tool") {
        const name = ev.data?.name ?? ev.data?.tool ?? "";
        const id = ++actId.current;
        setActivity((a) => [...a.slice(-2), { id, text: toolActivity(name) }]);
        setTimeout(() => setActivity((a) => a.filter((x) => x.id !== id)), 15000);
      } else if (ev.type === "message" && typeof ev.data?.text === "string") {
        setExtras((x) => [...x, { role: "assistant", text: ev.data.text, at: ev.at }]);
      }
      clearTimeout(timer);
      timer = setTimeout(refresh, 300);
    });
    return () => {
      unsub();
      clearTimeout(timer);
    };
  }, [sessionId, refresh]);

  const onState = useCallback((s: State) => setState(s), []);
  const onReply = useCallback((text: string) => setExtras((x) => [...x, { role: "assistant", text, at: new Date().toISOString() }]), []);

  const onDemoDone = async () => {
    setExtras([]);
    setActivity([]);
    await refresh();
  };

  return (
    <div className="app">
      <TopBar health={health} state={state} />
      {api.MOCK && <div className="banner info">დემო რეჟიმი (?mock=1): მონაცემები სატესტოა.</div>}
      {state?.intent?.horizon === "watch" && (
        <div className="banner info">მუდმივი დავალება: აგენტი აგრძელებს ძიებას და დადებს ფსონს, როცა შესაფერისი ლოტი გამოჩნდება.</div>
      )}
      {down && <div className="banner error" role="alert">{DOWN_MSG}</div>}
      <main className="layout">
        {sessionId ? (
          <>
            <div className="col left">
              <MandatePanel state={state} sessionId={sessionId} onState={onState} onError={onError} railHint={railHint} />
              <PersonalityPanel state={state} sessionId={sessionId} onState={onState} onError={onError} />
            </div>
            <div className="col mid">
              <Chat state={state} sessionId={sessionId} extras={extras} activity={activity} onState={onState} onReply={onReply} onError={onError} outbox={outbox} onBusy={setChatBusy} />
            </div>
            <div className="col right">
              <RightTabs state={state} sessionId={sessionId} onError={onError} onState={onState} chatBusy={chatBusy}
                onChat={(text) => setOutbox({ n: Date.now(), text })} onNeedMandate={() => setRailHint({ rail: "solana", n: Date.now() })} />
            </div>
          </>
        ) : (
          <p className="empty wide">{down ? "ველოდებით აგენტის სერვისს…" : "იტვირთება…"}</p>
        )}
      </main>
      <DemoDrawer state={state} onDone={onDemoDone} onError={onError} />
      {toast && (
        <div className="toast" role="status" onClick={() => setToast(null)}>{toast}</div>
      )}
    </div>
  );
}
