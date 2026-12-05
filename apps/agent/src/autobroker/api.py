"""HTTP API for the web UI (port 4100). Run from apps/agent:

    uv run uvicorn autobroker.api:app --port 4100
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from contextlib import asynccontextmanager, suppress
from typing import Any, Literal

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from .agent import Agent
from .auction import AuctionError, AuctionEvent, get_auction, verify_webhook
from .auction.base import sanitize_lot
from .audit import AuditLog
from .chain import get_chain
from .config import DATA_DIR, settings
from .engine import Engine
from .chain import ChainError
from .kb import get_kb
from .llm import get_llm
from .models import Personality
from .money import fmt_usd
from .personalities import PersonalityError, PersonalityStore

log = logging.getLogger("autobroker.api")
TICK_SECONDS = 1.0
USER_ID = "demo"  # sandbox: one demo user, no accounts and no personal data


class ApiError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        self.code, self.message, self.status = code, message, status


class Runtime:
    def __init__(self) -> None:
        self.kb, self.chain, self.llm = get_kb(), get_chain(), get_llm()
        self.auction = get_auction(self.chain)
        if hasattr(self.auction, "relist"):
            self.auction.relist = True  # mock auction: keep the catalogue full during a long demo
        if getattr(self.kb.rows, "backend", "mock") != "mock":
            from .auction import mock as mock_auction
            mock_auction.FEE_SCHEDULE = lambda bid_cents: self.kb.auction_fee(bid_cents).feeCents
        self.store = PersonalityStore()
        self.agents: dict[str, Agent] = {}

    def new_session(self) -> Agent:
        sid = uuid.uuid4().hex[:12]
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        engine = Engine(session_id=sid, user_id=USER_ID, kb=self.kb, chain=self.chain, auction=self.auction,
                        llm=self.llm, store=self.store, audit=AuditLog(DATA_DIR / f"audit-{sid}.jsonl"))
        engine.store_path = DATA_DIR / f"session-{sid}.json"
        self.agents[sid] = Agent(engine)
        return self.agents[sid]

    def agent(self, sid: str) -> Agent:
        if sid not in self.agents:
            # A session saved before a restart is loaded back (chat, request, personality).
            path = DATA_DIR / f"session-{sid}.json"
            if not (sid.isalnum() and path.exists()):
                raise ApiError("NO_SUCH_SESSION", "სესია ვერ მოიძებნა", 404)
            engine = Engine(session_id=sid, user_id=USER_ID, kb=self.kb, chain=self.chain, auction=self.auction,
                            llm=self.llm, store=self.store, audit=AuditLog(DATA_DIR / f"audit-{sid}.jsonl"))
            engine.store_path = path
            engine.restore()
            self.agents[sid] = Agent(engine)
        return self.agents[sid]

    def modes(self) -> dict:
        s = settings()
        return {"kb": self.kb.backend, "auction": s.auction_mode, "chain": s.chain_mode, "llm": self.llm.mode}


rt: Runtime


async def _ticker() -> None:
    while True:
        await asyncio.sleep(TICK_SECONDS)
        poll = getattr(rt.auction, "poll_once", None)
        if poll:  # real auction: read bid and order changes, the stand-in for webhooks
            try:
                await poll()
            except Exception:
                log.exception("auction poll failed")
        for agent in list(rt.agents.values()):
            try:
                await agent.e.tick()
            except Exception:  # one bad tick must not stop bidding on the other lots
                log.exception("tick failed")


def _warm_kb() -> None:
    """Read the reference tables once in the background, so the user's first search does not wait
    for a dozen round trips to a hosted database."""
    try:
        rows = rt.kb.rows
        rows.customs_rules(); rows.shipping_rows(); rows.fee_rules(); rows.latest_fx()
        for m in rows.models():
            rows.resale_rows(m["id"])
            rows.part_rows(m["id"], "hood")
        if rt.kb.embedder is not None:
            rt.kb.embedder("Toyota Prius")  # loads the embedding model now, not on the first question
        log.info("knowledge base warmed (%s)", rt.kb.backend)
        if getattr(rt.kb.rows, "backend", "mock") != "mock":
            from .kb.index import refresh
            log.info("search index refreshed: %s", refresh(log=log.info))
    except Exception:
        log.exception("knowledge base warm-up failed; queries will load on demand")


@asynccontextmanager
async def lifespan(_: FastAPI):
    global rt
    rt = Runtime()
    task = asyncio.create_task(_ticker())
    warm = asyncio.create_task(asyncio.to_thread(_warm_kb))  # kept referenced until it finishes
    yield
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


app = FastAPI(title="AutoBroker agent", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000"], allow_methods=["*"], allow_headers=["*"])


@app.exception_handler(ApiError)
async def _api_error(_: Request, e: ApiError):
    return JSONResponse({"error": {"code": e.code, "message": e.message}}, status_code=e.status)


@app.exception_handler(AuctionError)
async def _auction_error(_: Request, e: AuctionError):
    message = "აუქციონის სერვერი არ პასუხობს. სცადეთ ხელახლა ცოტა ხანში." if e.code == "AUCTION_UNAVAILABLE" else (e.message or e.code)
    return JSONResponse({"error": {"code": e.code, "message": message}}, status_code=400)


CHAIN_MESSAGES_KA = {
    "InsufficientFunds": "სადემონსტრაციო საფულეში საკმარისი სატესტო USDC არ არის ამ ლიმიტისთვის. შეამცირეთ საერთო ლიმიტი ან აირჩიეთ ბარათის არხი.",
    "RpcUnavailable": "Solana-ს devnet ქსელი არ პასუხობს. სცადეთ ხელახლა რამდენიმე წამში.",
}


@app.exception_handler(ChainError)
async def _chain_error(_: Request, e: ChainError):
    return JSONResponse({"error": {"code": e.code, "message": f"{CHAIN_MESSAGES_KA.get(e.code, 'ბლოკჩეინმა მოთხოვნა უარყო')} ({e})"}},
                        status_code=400)


@app.exception_handler(PersonalityError)
async def _personality_error(_: Request, e: PersonalityError):
    return JSONResponse({"error": {"code": "BAD_PERSONALITY", "message": str(e)}}, status_code=400)


@app.exception_handler(Exception)
async def _unexpected(_: Request, e: Exception):
    log.exception("unhandled")
    return JSONResponse({"error": {"code": "INTERNAL", "message": type(e).__name__}}, status_code=500)


class ChatIn(BaseModel):
    message: str


class AnswerIn(BaseModel):
    askId: str
    choice: Literal["approve", "decline"]


class MandateIn(BaseModel):
    totalCapUsd: int  # cents
    maxPerLotUsd: int | None = None  # cents; omitted = the whole mandate may go on one car
    maxLots: int = 1
    expiresInMinutes: int = 60
    landedCostLimitGel: int  # tetri
    rail: Literal["solana", "tbc"] = "solana"
    allowedFuel: list[str] = []
    minYear: int = 0


class PersonalityIn(BaseModel):
    personalityId: str


class DraftIn(BaseModel):
    textKa: str | None = None
    form: dict[str, Any] | None = None
    systemPrompt: str | None = None  # optional style prompt, untrusted; cleaned and capped by the store


class SaveIn(BaseModel):
    personality: Personality


@app.get("/api/health")
async def health():
    return {"ok": True, "modes": rt.modes(), "llm": rt.llm.stats()}


@app.post("/api/sessions")
async def create_session():
    return {"sessionId": rt.new_session().e.session_id}


@app.get("/api/sessions/{sid}/state")
async def state(sid: str):
    return rt.agent(sid).e.state()


@app.post("/api/sessions/{sid}/chat")
async def chat(sid: str, body: ChatIn):
    agent = rt.agent(sid)
    if not body.message.strip():
        raise ApiError("EMPTY_MESSAGE", "შეტყობინება ცარიელია")
    reply = await agent.chat(body.message.strip()[:4000])
    return {"reply": reply, "state": agent.e.state()}


@app.post("/api/sessions/{sid}/answer")
async def answer(sid: str, body: AnswerIn):
    agent = rt.agent(sid)
    e = agent.e
    result = await e.answer(body.askId, body.choice)
    if "error" in result:
        raise ApiError(result["error"], "ეს კითხვა აღარ არის აქტუალური", 409)
    lot = result.get("lotId") or ""
    inner = result.get("result") or {}
    if body.choice == "decline":
        reply = f"გასაგებია, {lot} გამოვტოვე. ვაგრძელებ შემდეგი საუკეთესო ვარიანტით." if lot else "გასაგებია."
    elif inner.get("verdict") == "allow":
        cap = f" {fmt_usd(inner['maxBidUsd'])}-მდე" if inner.get("maxBidUsd") else ""
        reply = f"დადასტურება მიღებულია. {lot}-ზე ფსონებს ვაგრძელებ{cap}, ავტორიზაცია ბლოკჩეინზე ჩაიწერა."
    else:
        reply = (f"დაადასტურეთ, მაგრამ ფსონი ვერ დაიდო: {inner.get('explanationKa') or ', '.join(inner.get('reasons', []))}"
                 if inner else "მადლობა, პასუხი მიღებულია.")
    agent.note(f"The user chose {body.choice} for lot {lot}. Outcome: {json.dumps(inner, ensure_ascii=False, default=str)[:600]}")
    e.say(reply)
    return {"reply": reply, "state": e.state()}


@app.post("/api/sessions/{sid}/mandate")
async def create_mandate(sid: str, body: MandateIn):
    e = rt.agent(sid).e
    body.maxPerLotUsd = body.maxPerLotUsd or body.totalCapUsd
    if min(body.totalCapUsd, body.maxPerLotUsd, body.landedCostLimitGel, body.maxLots, body.expiresInMinutes) <= 0:
        raise ApiError("BAD_MANDATE", "ლიმიტები დადებითი რიცხვები უნდა იყოს")
    if body.maxPerLotUsd > body.totalCapUsd:
        raise ApiError("BAD_MANDATE", "ერთი ლოტის ლიმიტი საერთო ლიმიტს არ უნდა აღემატებოდეს")
    await e.create_mandate(total_cap_usd=body.totalCapUsd, max_per_lot_usd=body.maxPerLotUsd, max_lots=body.maxLots,
                           expires_in_minutes=body.expiresInMinutes, landed_limit_tetri=body.landedCostLimitGel,
                           rail=body.rail, allowed_fuel=body.allowedFuel, min_year=body.minYear)
    return {"state": e.state()}


@app.post("/api/sessions/{sid}/mandate/revoke")
async def revoke(sid: str):
    e = rt.agent(sid).e
    e.revoke()
    return {"state": e.state()}


@app.post("/api/sessions/{sid}/personality")
async def select_personality(sid: str, body: PersonalityIn):
    result = await rt.agent(sid).run_tool("use_personality", {"personalityId": body.personalityId, "lotId": None})
    return {"state": rt.agent(sid).e.state(), **result}


@app.get("/api/sessions/{sid}/audit")
async def audit(sid: str):
    log_ = rt.agent(sid).e.audit
    ok, bad = log_.verify()
    return {"entries": [x.model_dump(mode="json") for x in log_.entries()], "ok": ok, "badSeq": bad,
            "headHash": log_.head_hash()}


@app.get("/api/sessions/{sid}/events")
async def events(sid: str):
    e = rt.agent(sid).e
    queue: asyncio.Queue = asyncio.Queue()
    e.subscribers.append(queue)

    async def stream():
        try:
            yield ": connected\n\n"
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15)
                    yield f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            with suppress(ValueError):
                e.subscribers.remove(queue)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/personalities")
async def personalities():
    return [p.model_dump() for p in rt.store.list(USER_ID)]


@app.post("/api/personalities/draft")
async def draft_personality(body: DraftIn):
    """Returns a draft for the user to confirm. Nothing is saved here."""
    if body.form:
        p = rt.store.draft_from_form(name=str(body.form.get("name", "")),
                                     description_ka=str(body.form.get("descriptionKa", "")),
                                     raw_params=dict(body.form.get("params") or {}), user_id=USER_ID,
                                     system_prompt=str(body.systemPrompt or body.form.get("systemPrompt") or ""))
    elif body.textKa and body.textKa.strip():
        p = await asyncio.to_thread(rt.store.draft_from_text, body.textKa.strip()[:1000], USER_ID, rt.llm,
                                    str(body.systemPrompt or ""))
    else:
        raise ApiError("EMPTY_DRAFT", "აღწერეთ სტილი ან შეავსეთ ფორმა")
    return p.model_dump()


@app.post("/api/personalities")
async def save_personality(body: SaveIn):
    p = body.personality
    if not p.id or p.id in {b.id for b in rt.store.list() if b.ownerUserId == "builtin"}:
        p = p.model_copy(update={"id": f"custom-{uuid.uuid4().hex[:8]}"})
    return rt.store.save(p.model_copy(update={"ownerUserId": USER_ID})).model_dump()


@app.get("/api/sessions/{sid}/repair-plan/{lot_id}")
async def repair_plan(sid: str, lot_id: str):
    e = rt.agent(sid).e
    await e.assess(lot_id)
    return e.repair_plan(lot_id)


@app.post("/api/sessions/{sid}/orders/{order_id}/retry-payment")
async def retry_payment(sid: str, order_id: str):
    e = rt.agent(sid).e
    return {"result": await e.retry_payment(order_id), "state": e.state()}


# ---- lots picked by hand in the UI (the chat tools do the same through the model)
@app.post("/api/sessions/{sid}/lots/{lot_id}/assess")
async def assess_lot(sid: str, lot_id: str):
    """Work out the cost and margin of one lot. Places no bid and needs no mandate."""
    e = rt.agent(sid).e
    await e.assess(lot_id)
    return {"state": e.state()}


@app.post("/api/sessions/{sid}/lots/{lot_id}/track")
async def track_lot(sid: str, lot_id: str):
    """Hand one lot to the selected bidding style. Every bid still passes the policy check and the mandate."""
    e = rt.agent(sid).e
    if not e.mandate_address:
        raise ApiError("NO_MANDATE", "ფსონის დასადებად ჯერ მანდატი შექმენით")
    async with e._lock:
        result = (await e.start_bidding([lot_id]))[0]
    return {"result": result, "state": e.state()}


@app.post("/api/sessions/{sid}/lots/{lot_id}/stop")
async def stop_lot(sid: str, lot_id: str):
    e = rt.agent(sid).e
    async with e._lock:
        await e.stop_bidding(lot_id, "USER_STOPPED")
    e.emit("state")
    return {"state": e.state()}


@app.get("/api/lots")
async def lots():
    return [sanitize_lot(l) for l in await rt.auction.search_lots(status="open", limit=50)]


@app.post("/api/webhooks/auction")
async def webhook(request: Request):
    """Real auction only (the mock is polled). HMAC is checked on the raw body before parsing."""
    raw = await request.body()
    ts = request.headers.get("X-Auction-Timestamp", "")
    if not verify_webhook(raw, ts, request.headers.get("X-Auction-Signature", ""), settings().webhook_secret):
        raise ApiError("BAD_SIGNATURE", "invalid webhook signature", 401)
    event = AuctionEvent.model_validate_json(raw)
    for agent in rt.agents.values():
        if agent.e.mandate_address == event.mandate:
            async with agent.e._lock:
                await agent.e.handle_event(event)
    return {"ok": True}


# ---------------------------------------------------------------------- demo controls (mock auction only)
def _mock():
    if settings().auction_mode != "mock":
        raise ApiError("MOCK_ONLY", "ეს ღილაკი მხოლოდ სატესტო აუქციონზე მუშაობს; რეალურზე გამოიყენეთ აუქციონის ადმინისტრატორის პანელი")
    return rt.auction


@app.post("/api/demo/{action}")
async def demo(action: str, request: Request):
    body = await request.json() if await request.body() else {}
    auction = _mock()
    if action == "reset":
        auction.reset()
        rt.agents.clear()
    elif action == "decline-next-payment":
        auction.decline_next_payment = True
    elif action == "arrived-worse":
        auction.mark_arrived_worse(body["orderId"], body.get("newDamage") or ["mechanical"])
    elif action == "end-lot":
        from .auction.mock import _iso
        st = auction._lots.get(body["lotId"])
        if st is None:
            raise ApiError("LOT_NOT_FOUND", "ლოტი ვერ მოიძებნა", 404)
        st.ends_at = time.time() + float(body.get("seconds", 10))
        st.lot = st.lot.model_copy(update={"endsAt": _iso(st.ends_at)})
    else:
        raise ApiError("UNKNOWN_ACTION", action, 404)
    return {"ok": True}
