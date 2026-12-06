// Client for the agent API (apps/agent, port 4100, proxied by Vite as /api).
import type {
  DraftInput, Lot as ApiLot, MandateInput, Personality, RepairPlan, RetryResult, ServerEvent, State,
} from "./types";

const BASE = "/api";

export class ApiError extends Error {
  constructor(public code: string, message: string, public status = 0) { super(message); }
}

async function http<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("UNREACHABLE", "აგენტის სერვისი მიუწვდომელია (პორტი 4100)");
  }
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    // The Vite proxy answers 5xx (and sometimes 404 with Content-Length: 0) when
    // the agent is down; the real API always sends a JSON { error } envelope.
    if (!json?.error && (res.status >= 500 || (res.status === 404 && !text))) {
      throw new ApiError("UNREACHABLE", "აგენტის სერვისი მიუწვდომელია (პორტი 4100)", res.status);
    }
    throw new ApiError(json?.error?.code ?? "HTTP_" + res.status, json?.error?.message ?? `შეცდომა ${res.status}`, res.status);
  }
  return json as T;
}

type WithState = { state: State };

export const createSession = () => http<{ sessionId: string }>("POST", "/sessions");
export const getState = (id: string) => http<State>("GET", `/sessions/${id}/state`);
export const getLots = () => http<ApiLot[]>("GET", "/lots");
export const sendChat = (id: string, message: string) => http<WithState & { reply: string }>("POST", `/sessions/${id}/chat`, { message });
export const answerAsk = (id: string, askId: string, choice: "approve" | "decline") =>
  http<WithState & { reply: string }>("POST", `/sessions/${id}/answer`, { askId, choice });
export const createMandate = (id: string, input: MandateInput) => http<WithState>("POST", `/sessions/${id}/mandate`, input);
export const revokeMandate = (id: string) => http<WithState>("POST", `/sessions/${id}/mandate/revoke`);
export const selectPersonality = (id: string, personalityId: string) => http<WithState>("POST", `/sessions/${id}/personality`, { personalityId });
export const listPersonalities = () => http<Personality[]>("GET", "/personalities");
export const draftPersonality = (input: DraftInput) => http<Personality>("POST", "/personalities/draft", input);
export const savePersonality = (personality: Personality) => http<Personality>("POST", "/personalities", { personality });
export const assessLot = (id: string, lotId: string) => http<WithState>("POST", `/sessions/${id}/lots/${lotId}/assess`);
export const trackLot = (id: string, lotId: string) => http<WithState & { result: { verdict: string; reasons?: string[]; explanationKa?: string } }>("POST", `/sessions/${id}/lots/${lotId}/track`);
export const stopLot = (id: string, lotId: string) => http<WithState>("POST", `/sessions/${id}/lots/${lotId}/stop`);
export const getRepairPlan = (id: string, lotId: string) => http<RepairPlan>("GET", `/sessions/${id}/repair-plan/${lotId}`);
export const retryPayment = (id: string, orderId: string) => http<WithState & { result: RetryResult }>("POST", `/sessions/${id}/orders/${orderId}/retry-payment`);

/** Server-sent events of one session. Returns an unsubscribe function. */
export function subscribeEvents(id: string, onEvent: (e: ServerEvent) => void): () => void {
  const es = new EventSource(`${BASE}/sessions/${id}/events`);
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch { /* ignore a malformed event */ } };
  return () => es.close();
}
