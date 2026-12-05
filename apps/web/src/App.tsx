import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import type { ChatMessage, Health, State } from "./types";
import { Chat, type ActivityLine } from "./components/Chat";
import { MandatePanel, PersonalityPanel } from "./components/Left";
import { RightTabs } from "./components/Right";
import { DemoDrawer, TopBar } from "./components/TopBar";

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
  const actId = useRef(0);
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
      let id = sessionStorage.getItem(SESSION_KEY);
      let st: State | null = null;
      if (id) {
        try {
          st = await api.getState(id);
        } catch (e) {
          if (e instanceof api.ApiError && e.unreachable) throw e;
          id = null; // stale session id: create a new one
        }
      }
      if (!id || !st) {
        id = (await api.createSession()).sessionId;
        sessionStorage.setItem(SESSION_KEY, id);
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

  // Health refresh (LLM spend).
  useEffect(() => {
    if (!sessionId) return;
    const t = setInterval(() => api.getHealth().then(setHealth).catch(() => {}), 20000);
    return () => clearInterval(t);
  }, [sessionId]);

  const refresh = useCallback(async () => {
    const id = sidRef.current;
    if (!id) return;
    try {
      setState(await api.getState(id));
      setDown(false);
      api.getHealth().then(setHealth).catch(() => {});
    } catch (e) {
      onError(e);
    }
  }, [onError]);

  // Server-sent events: refetch state (debounced) and surface tool/message events.
  useEffect(() => {
    if (!sessionId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = api.subscribeEvents(sessionId, (ev) => {
      if (ev.type === "tool") {
        const name = ev.data?.name ?? ev.data?.tool ?? "";
        const id = ++actId.current;
        setActivity((a) => [...a.slice(-2), { id, text: `ინსტრუმენტი: ${name}` }]);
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
      {down && <div className="banner error" role="alert">{DOWN_MSG}</div>}
      <main className="layout">
        {sessionId ? (
          <>
            <div className="col left">
              <MandatePanel state={state} sessionId={sessionId} onState={onState} onError={onError} />
              <PersonalityPanel state={state} sessionId={sessionId} onState={onState} onError={onError} />
            </div>
            <div className="col mid">
              <Chat state={state} sessionId={sessionId} extras={extras} activity={activity} onState={onState} onReply={onReply} onError={onError} />
            </div>
            <div className="col right">
              <RightTabs state={state} sessionId={sessionId} onError={onError} />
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
