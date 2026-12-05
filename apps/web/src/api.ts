import type {
  AuditResult, DemoAction, DraftInput, Health, MandateInput, Personality, RepairPlan, RetryResult, ServerEvent, State,
} from "./types";
import * as mock from "./mockApi";

export const MOCK = new URLSearchParams(window.location.search).get("mock") === "1";
const BASE = "/api";

export class ApiError extends Error {
  constructor(public code: string, message: string, public status = 0) {
    super(message);
  }
  get unreachable() {
    return this.code === "UNREACHABLE";
  }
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
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    // Vite proxy answers 5xx without our error envelope when the upstream is down.
    if (!json?.error && res.status >= 500) throw new ApiError("UNREACHABLE", "აგენტის სერვისი მიუწვდომელია (პორტი 4100)", res.status);
    throw new ApiError(json?.error?.code ?? "HTTP_" + res.status, json?.error?.message ?? `შეცდომა ${res.status}`, res.status);
  }
  return json as T;
}

// ---- API functions (each switches to the mock only when ?mock=1) ----

/** GET /health */
export const getHealth = (): Promise<Health> => (MOCK ? mock.getHealth() : http("GET", "/health"));

/** POST /sessions */
export const createSession = (): Promise<{ sessionId: string }> => (MOCK ? mock.createSession() : http("POST", "/sessions"));

/** GET /sessions/{id}/state */
export const getState = (id: string): Promise<State> => (MOCK ? mock.getState(id) : http("GET", `/sessions/${id}/state`));

/** POST /sessions/{id}/chat */
export const sendChat = (id: string, message: string): Promise<{ reply: string; state: State }> =>
  MOCK ? mock.sendChat(id, message) : http("POST", `/sessions/${id}/chat`, { message });

/** POST /sessions/{id}/answer */
export const answerAsk = (id: string, askId: string, choice: "approve" | "decline"): Promise<{ reply: string; state: State }> =>
  MOCK ? mock.answerAsk(id, askId, choice) : http("POST", `/sessions/${id}/answer`, { askId, choice });

/** POST /sessions/{id}/mandate */
export const createMandate = (id: string, input: MandateInput): Promise<{ state: State }> =>
  MOCK ? mock.createMandate(id, input) : http("POST", `/sessions/${id}/mandate`, input);

/** POST /sessions/{id}/mandate/revoke */
export const revokeMandate = (id: string): Promise<{ state: State }> =>
  MOCK ? mock.revokeMandate(id) : http("POST", `/sessions/${id}/mandate/revoke`);

/** POST /sessions/{id}/personality */
export const selectPersonality = (id: string, personalityId: string): Promise<{ state: State }> =>
  MOCK ? mock.selectPersonality(id, personalityId) : http("POST", `/sessions/${id}/personality`, { personalityId });

/** GET /personalities */
export const listPersonalities = (): Promise<Personality[]> => (MOCK ? mock.listPersonalities() : http("GET", "/personalities"));

/** POST /personalities/draft */
export const draftPersonality = (input: DraftInput): Promise<Personality> =>
  MOCK ? mock.draftPersonality(input) : http("POST", "/personalities/draft", input);

/** POST /personalities */
export const savePersonality = (personality: Personality): Promise<Personality> =>
  MOCK ? mock.savePersonality(personality) : http("POST", "/personalities", { personality });

/** GET /sessions/{id}/repair-plan/{lotId} */
export const getRepairPlan = (id: string, lotId: string): Promise<RepairPlan> =>
  MOCK ? Promise.reject(new ApiError("MOCK", "დემო რეჟიმში მიუწვდომელია")) : http("GET", `/sessions/${id}/repair-plan/${lotId}`);

/** POST /sessions/{id}/orders/{orderId}/retry-payment */
export const retryPayment = (id: string, orderId: string): Promise<{ result: RetryResult; state: State }> =>
  MOCK ? Promise.reject(new ApiError("MOCK", "დემო რეჟიმში მიუწვდომელია")) : http("POST", `/sessions/${id}/orders/${orderId}/retry-payment`);

/** GET /sessions/{id}/audit */
export const getAudit = (id: string): Promise<AuditResult> => (MOCK ? mock.getAudit(id) : http("GET", `/sessions/${id}/audit`));

/** POST /demo/{action} */
export const demoAction = (a: DemoAction): Promise<unknown> => {
  if (MOCK) return mock.demoAction(a);
  const { action, ...body } = a;
  return http("POST", `/demo/${action}`, body);
};

/** GET /sessions/{id}/events (Server-Sent Events). Returns an unsubscribe function. */
export function subscribeEvents(id: string, onEvent: (e: ServerEvent) => void): () => void {
  if (MOCK) return mock.subscribeEvents(id, onEvent);
  const es = new EventSource(`${BASE}/sessions/${id}/events`);
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data));
    } catch {
      /* ignore malformed event */
    }
  };
  return () => es.close();
}
