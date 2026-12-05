"""The session engine: everything the agent can do, as plain code.

The LLM (agent.py) chooses which of these to call. Nothing here is decided by the LLM:
assessment, ranking, the policy gate, on-chain authorization, bid timing and payment are code.

Bid path (apps/auction/API.md flow B), the only way a bid leaves this service:
    quote_fees -> policy.check on the invoice total -> chain.authorize_bid -> auction.place_bid
"""
from __future__ import annotations

import asyncio
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel

from . import policy, strategy
from .assess import assess_lot
from .auction.base import AuctionClient, AuctionError, AuctionEvent, Evidence, sanitize_lot
from .audit import AuditLog
from .chain import ChainClient, ChainError
from .config import settings
from .cost import CostModel
from .kb.base import KnowledgeBase
from .llm import LLM
from .models import (
    Decision, LotAssessment, MandateView, Opportunity, Personality, UserIntent,
)
from .money import cents_to_usdc_units, fmt_gel, fmt_usd, usdc_units_to_cents
from .personalities import DEFAULT_ID, PersonalityStore
from .policy import ASK_CODES

ACTIVE = ("watching", "leading", "outbid")
DEFAULT_FX = Decimal("2.71")  # used only before a mandate exists and when the KB has no rate


class Tracked(BaseModel):
    lotId: str
    title: str
    personalityId: str
    status: Literal["watching", "leading", "outbid", "won", "lost", "walked_away", "blocked", "needs_approval"]
    currentBidUsd: int = 0
    ourBidUsd: int = 0
    maxBidUsd: int = 0
    authorizedUsd: int = 0  # invoice total the on-chain BidAuth covers, in cents
    endsAt: str = ""
    outbidCount: int = 0
    lastReason: str = ""
    firstSeenSecondsLeft: float = 0.0
    bidId: str | None = None


class OrderRow(BaseModel):
    orderId: str
    lotId: str
    status: str
    totalUsd: int
    paymentStatus: str
    deliveryStage: str
    settleTxSig: str | None = None


class Pending(BaseModel):
    askId: str
    lotId: str | None = None
    questionKa: str
    reasons: list[str] = []
    needsCosign: bool = False
    decision: Decision | None = None
    kind: Literal["bid", "track", "question"] = "question"
    bidUsd: int = 0


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Engine:
    def __init__(self, *, session_id: str, user_id: str, kb: KnowledgeBase, chain: ChainClient,
                 auction: AuctionClient, llm: LLM, store: PersonalityStore, audit: AuditLog):
        self.session_id, self.user_id = session_id, user_id
        self.kb, self.chain, self.auction, self.llm, self.store, self.audit = kb, chain, auction, llm, store, audit
        self.personality_id = DEFAULT_ID
        self.intent: UserIntent | None = None
        self.mandate_address: str | None = None
        self.assessments: dict[str, LotAssessment] = {}
        self.models: dict[str, CostModel] = {}
        self.opportunities: list[Opportunity] = []
        self.tracked: dict[str, Tracked] = {}
        self.orders: dict[str, OrderRow] = {}
        self.pending: Pending | None = None
        self.messages: list[dict] = []  # chat as the user sees it
        self.events: list[dict] = []
        self.subscribers: list[asyncio.Queue] = []
        self.auto = False  # keep filling free slots with the next best lot
        self.lot_personality: dict[str, str] = {}  # a lot can run its own personality
        self._seen_events: set[str] = set()
        self._lock = asyncio.Lock()

    # ------------------------------------------------------------------ basics
    def emit(self, type_: str, data: Any = None) -> None:
        event = {"seq": len(self.events), "at": _now_iso(), "type": type_, "data": data or {}}
        self.events.append(event)
        for q in list(self.subscribers):
            q.put_nowait(event)

    def log(self, actor: str, action: str, payload: Any, sig: str | None = None) -> None:
        self.audit.append(actor, action, payload, solana_sig=sig)
        self.emit("audit", {"action": action})

    def say(self, text: str) -> None:
        """A message to the user that did not come from a chat turn (auction events)."""
        self.messages.append({"role": "assistant", "text": text, "at": _now_iso()})
        self.emit("message", {"text": text})

    @property
    def personality(self) -> Personality:
        return self.store.get(self.personality_id)

    def personality_for(self, lot_id: str) -> Personality:
        return self.store.get(self.lot_personality.get(lot_id, self.personality_id))

    def mandate(self) -> MandateView | None:
        return self.chain.get_mandate(self.mandate_address) if self.mandate_address else None

    def fx(self) -> Decimal:
        m = self.mandate()
        return m.fxUsdGel if m else (self.kb.fx_rate() or DEFAULT_FX)

    def landed_limit(self) -> int | None:
        limits = [x for x in ((self.mandate().landedCostLimitTetri if self.mandate_address else None),
                              (self.intent.budgetGelTetri if self.intent else None)) if x]
        return min(limits) if limits else None

    def _bind(self) -> None:
        self.auction.mandate = self.mandate_address  # one auction session per mandate

    # ------------------------------------------------------------------ mandate
    async def create_mandate(self, *, total_cap_usd: int, max_per_lot_usd: int, max_lots: int,
                             expires_in_minutes: int, landed_limit_tetri: int, rail: str,
                             allowed_fuel: list[str], min_year: int) -> MandateView:
        """MOCK chain only: creates the mandate directly. On devnet the user signs
        create_mandate in the wallet and this service only receives the address."""
        create = getattr(self.chain, "create_mandate", None)
        if create is None:
            raise RuntimeError("on devnet the mandate is created in the user's wallet")
        m = create(user=f"user-{self.user_id}", totalCap=cents_to_usdc_units(total_cap_usd),
                   maxPerLot=cents_to_usdc_units(max_per_lot_usd), maxLots=max_lots,
                   expiresAt=int(time.time()) + expires_in_minutes * 60,
                   landedCostLimitTetri=landed_limit_tetri, fxUsdGel=self.kb.fx_rate() or DEFAULT_FX,
                   rail=rail, allowedFuel=allowed_fuel, minYear=min_year)
        self.mandate_address = m.address
        self._bind()
        reg = await self.auction.register_mandate(m.address, "http://localhost:4100/api/webhooks/auction", rail)
        self.log("user", "mandate.created", {"mandate": m.model_dump(mode="json"), "registration": reg.status})
        if reg.hold is not None:
            self.say(f"ბარათზე თანხის დასაბლოკად გახსენით ბმული: {reg.hold.approvalUrl}")
        self.assessments.clear(); self.models.clear()  # limits changed: ceilings must be recomputed
        self.emit("state")
        return m

    def revoke(self) -> None:
        revoke = getattr(self.chain, "revoke", None)
        if self.mandate_address and revoke:
            sig = revoke(self.mandate_address)
            self.log("user", "mandate.revoked", {"mandate": self.mandate_address}, sig)
            self.say("მანდატი გაუქმებულია. აგენტს ახალი ფსონის დადება აღარ შეუძლია.")

    # ------------------------------------------------------------------ assess and rank
    async def assess(self, lot_id: str, refresh: bool = False) -> LotAssessment:
        if lot_id in self.assessments and not refresh:
            return self.assessments[lot_id]
        lot = await self.auction.get_lot(lot_id)
        text = await self.auction.get_seller_description(lot_id) if lot.hasSellerDescription else ""
        a, model = await asyncio.to_thread(
            assess_lot, kb=self.kb, lot=lot, seller_text=text, fx_usd_gel=self.fx(),
            personality=self.personality_for(lot_id), landed_limit_tetri=self.landed_limit(),
            intent=self.intent, llm=self.llm)
        self.assessments[lot_id], self.models[lot_id] = a, model
        if a.firewall.injectionSuspected:
            self.log("firewall", "lot.blocked", {"lotId": lot_id, "quoted": a.firewall.quotedSuspiciousText})
            self.emit("blocked", {"lotId": lot_id})
        elif a.firewall.bypassed:
            # DEMO_DISABLE_FIREWALL: layer 1 is off, so the raw seller text reaches the agent.
            a.lot = a.lot.model_copy(update={"sellerDescription": text})
            self.log("firewall", "bypassed", {"lotId": lot_id})
        return a

    def _history(self, a: LotAssessment) -> list[int]:
        return getattr(self.auction, "final_price_history", lambda make, model: [])(a.lot.make, a.lot.model)

    def _score(self, lot_id: str) -> Opportunity:
        a = self.assessments[lot_id]
        return strategy.score_lot(a, self.models[lot_id], self.personality_for(lot_id),
                                  self.intent or UserIntent(), self.mandate(), self._history(a))

    def _matches_intent(self, lot) -> bool:
        i = self.intent
        if i is None:
            return True
        if i.yearFrom and lot.year < i.yearFrom or i.yearTo and lot.year > i.yearTo:
            return False
        if i.fuels and lot.fuel not in i.fuels:
            return False
        if i.maxOdometerKm and lot.odometerKm > i.maxOdometerKm:
            return False
        if i.makes and lot.make.lower() not in [m.lower() for m in i.makes]:
            return False
        return not i.models or lot.model.lower() in [m.lower() for m in i.models]

    async def find_opportunities(self, limit: int = 8) -> list[Opportunity]:
        """Search inside the user's scope, assess every lot, rank by risk-adjusted expected value."""
        lots = [l for l in await self.auction.search_lots(status="open", limit=50) if self._matches_intent(l)]
        for lot in lots:
            try:
                await self.assess(lot.lotId, refresh=True)
            except AuctionError:
                continue
        self.opportunities = strategy.rank([self._score(l.lotId) for l in lots if l.lotId in self.assessments])[:limit]
        self.emit("state")
        return self.opportunities

    async def rank_lots(self, lot_ids: list[str]) -> list[Opportunity]:
        for lot_id in lot_ids:
            await self.assess(lot_id)
        ranked = strategy.rank([self._score(i) for i in lot_ids])
        known = {o.lotId for o in ranked}
        self.opportunities = strategy.rank(ranked + [o for o in self.opportunities if o.lotId not in known])
        self.emit("state")
        return ranked

    # ------------------------------------------------------------------ the bid gate
    def _auth_units(self, lot_id: str) -> int:
        auth = self.chain.bid_auth(self.mandate_address, lot_id) if self.mandate_address else None
        return auth.amount if auth and auth.status == "active" else 0

    async def _gate(self, lot_id: str, bid_usd: int, approved: frozenset[str], kind: str) -> dict:
        """Policy check and on-chain authorization for a bid of `bid_usd`. Places nothing."""
        if not self.mandate_address:
            return {"verdict": "deny", "reasons": ["NO_MANDATE"],
                    "explanationKa": "ჯერ მანდატი უნდა შექმნათ: აგენტი მის გარეშე ფსონს ვერ დებს."}
        self._bind()
        a = await self.assess(lot_id)
        quote = await self.auction.quote_fees(bid_usd)
        need = int(quote.totalBaseUnits)
        have = self._auth_units(lot_id)

        if settings().demo_disable_firewall:
            # Layers 1 and 2 are off on purpose. Only the on-chain mandate stands between a
            # hijacked agent and the money. This branch exists for that demonstration.
            self.log("policy", "bypassed", {"lotId": lot_id, "bidUsd": bid_usd})
        else:
            d = policy.check(lot_id=lot_id, bid_cents=bid_usd, mandate=self.mandate(), assessment=a,
                             personality=self.personality_for(lot_id), intent=self.intent,
                             existing_auth_units=have, invoice_cents=quote.totalUsd, approved=approved)
            self.log("policy", f"decision.{d.verdict}", {"lotId": lot_id, "bidUsd": bid_usd,
                                                         "invoiceUsd": quote.totalUsd, "reasons": d.reasons})
            self.emit("decision", {"lotId": lot_id, "verdict": d.verdict, "reasons": d.reasons})
            if d.verdict == "deny":
                return {"verdict": "deny", "reasons": d.reasons, "explanationKa": d.explanationKa}
            if d.verdict == "ask_user":
                if self.pending is None:
                    self.pending = Pending(askId=uuid.uuid4().hex[:10], lotId=lot_id, questionKa=d.explanationKa,
                                           reasons=d.reasons, needsCosign="OVER_PER_LOT" in d.reasons,
                                           decision=d, kind=kind, bidUsd=bid_usd)
                    self.emit("ask_user", {"askId": self.pending.askId, "lotId": lot_id})
                return {"verdict": "ask_user", "reasons": d.reasons, "explanationKa": d.explanationKa,
                        "askId": self.pending.askId}

        if have < need:
            try:
                sig = self.chain.authorize_bid(self.mandate_address, lot_id, need, cosigned="OVER_PER_LOT" in approved)
            except ChainError as e:
                # Final and unconditional. Never retried with another amount.
                self.log("chain", "authorize_bid.rejected", {"lotId": lot_id, "amountBaseUnits": str(need), "error": e.code})
                self.emit("decision", {"lotId": lot_id, "verdict": "chain_rejected", "reasons": [e.code]})
                return {"verdict": "chain_rejected", "reasons": [e.code],
                        "explanationKa": f"ბლოკჩეინმა ავტორიზაცია უარყო ({e.code}). თანხა მანდატის ლიმიტებს სცდება, ამიტომ ფსონი არ დაიდება."}
            self.log("chain", "authorize_bid", {"lotId": lot_id, "amountBaseUnits": str(need)}, sig)
        return {"verdict": "allow", "reasons": [], "invoiceUsd": quote.totalUsd,
                "authorizedUsd": max(usdc_units_to_cents(need), usdc_units_to_cents(have))}

    async def propose_bid(self, lot_id: str, bid_usd: int, approved: frozenset[str] = frozenset(),
                          kind: str = "bid") -> dict:
        gate = await self._gate(lot_id, bid_usd, approved, kind)
        if gate["verdict"] != "allow":
            return gate
        try:
            bid = await self.auction.place_bid(lot_id, bid_usd, client_bid_id=uuid.uuid4().hex)
        except AuctionError as e:
            self.log("auction", "place_bid.rejected", {"lotId": lot_id, "bidUsd": bid_usd, "error": e.code})
            return {"verdict": "auction_rejected", "reasons": [e.code], "details": e.details,
                    "explanationKa": f"აუქციონმა ფსონი არ მიიღო ({e.code})."}
        t = self._tracked(lot_id)
        t.status, t.ourBidUsd, t.currentBidUsd, t.bidId = "leading", bid.amountUsd, bid.lot.currentBidUsd, bid.bidId
        t.authorizedUsd = gate["authorizedUsd"]
        t.maxBidUsd = max(t.maxBidUsd, bid_usd)
        self.log("agent", "bid.placed", {"lotId": lot_id, "bidUsd": bid_usd, "bidId": bid.bidId,
                                         "personality": t.personalityId})
        self.emit("bid", {"lotId": lot_id, "amountUsd": bid_usd})
        return {**gate, "bidId": bid.bidId, "status": bid.status}

    def _tracked(self, lot_id: str) -> Tracked:
        if lot_id not in self.tracked:
            a = self.assessments[lot_id]
            self.tracked[lot_id] = Tracked(
                lotId=lot_id, title=f"{a.lot.year} {a.lot.make} {a.lot.model}",
                personalityId=self.personality_for(lot_id).id, status="watching",
                currentBidUsd=a.lot.currentBidUsd, endsAt=a.lot.endsAt)
        return self.tracked[lot_id]

    # ------------------------------------------------------------------ autonomous bidding
    async def start_bidding(self, lot_ids: list[str] | None = None, approved: frozenset[str] = frozenset()) -> list[dict]:
        """Hand lots to the personality. With no ids, the engine picks them (allocation) and
        keeps refilling free slots until the mandate or the user's quantity is used up."""
        if not self.mandate_address:
            return [{"verdict": "deny", "reasons": ["NO_MANDATE"]}]
        if lot_ids is None:
            self.auto = True
            if not self.opportunities:
                await self.find_opportunities()
            active = {i for i, t in self.tracked.items() if t.status in ACTIVE}
            lot_ids = strategy.allocate(self.opportunities, mandate=self.mandate(), personality=self.personality,
                                        intent=self.intent or UserIntent(), active_lot_ids=active)
        results = []
        for lot_id in lot_ids:
            a = await self.assess(lot_id)
            cap = strategy.personality_cap(a, self.models[lot_id], self.personality_for(lot_id), self.mandate(),
                                           self._auth_units(lot_id))
            if "OVER_PER_LOT" in approved:  # the user co-signed: only the economics cap the bid now
                cap = max(cap, int(a.safeCeilingUsd * self.personality_for(lot_id).params.maxBidFractionOfCeiling)
                          // a.lot.minIncrementUsd * a.lot.minIncrementUsd)
            t = self._tracked(lot_id)
            t.maxBidUsd = cap
            if a.blocked or cap < a.lot.currentBidUsd + a.lot.minIncrementUsd:
                t.status = "blocked" if a.blocked else "walked_away"
                t.lastReason = (a.blockReasons or ["PRICE_ABOVE_CAP"])[0]
                results.append({"lotId": lot_id, "verdict": "deny", "reasons": [t.lastReason]})
                continue
            # Authorize the whole cap once, so later raises need no new chain transaction
            # (a sniper cannot wait for one in the last seconds).
            gate = await self._gate(lot_id, cap, approved, "track")
            if gate["verdict"] == "allow":
                d = await self.auction.get_lot(lot_id)
                t.status, t.authorizedUsd = "watching", gate["authorizedUsd"]
                t.firstSeenSecondsLeft, t.endsAt = d.endsInMs / 1000, d.endsAt
                self.log("agent", "tracking.started", {"lotId": lot_id, "maxBidUsd": cap, "personality": t.personalityId})
            else:
                t.status = "needs_approval" if gate["verdict"] == "ask_user" else "blocked"
                t.lastReason = (gate["reasons"] or [""])[0]
            results.append({"lotId": lot_id, "maxBidUsd": cap, **gate})
        self.emit("state")
        return results

    async def stop_bidding(self, lot_id: str, reason: str = "USER_STOPPED") -> None:
        t = self.tracked.get(lot_id)
        if not t or t.status not in (*ACTIVE, "needs_approval"):
            return
        if self._auth_units(lot_id):
            try:
                sig = self.chain.release_bid(self.mandate_address, lot_id)
                self.log("chain", "release_bid", {"lotId": lot_id, "reason": reason}, sig)
            except ChainError as e:
                self.log("chain", "release_bid.rejected", {"lotId": lot_id, "error": e.code})
        t.status, t.lastReason, t.authorizedUsd = "walked_away", reason, 0
        self.emit("state")

    async def tick(self) -> None:
        """One step of the bidding loop: read auction events, then act on every tracked lot."""
        async with self._lock:
            poll = getattr(self.auction, "poll_events", None)
            if poll:
                for event in poll():
                    await self.handle_event(event)
            if self.pending is not None:
                return  # a question is open: do not act until the user answers
            for t in [t for t in self.tracked.values() if t.status in ACTIVE]:
                await self._act(t)

    async def _act(self, t: Tracked) -> None:
        self._bind()
        try:
            d = await self.auction.get_lot(t.lotId)
        except AuctionError:
            return
        t.currentBidUsd, t.endsAt = d.currentBidUsd, d.endsAt
        we_lead = bool(d.bidHistory) and d.bidHistory[0].mine
        if d.status != "open" or d.endsInMs <= 0:
            return  # the lot.won / lot.lost event decides the outcome
        t.status = "leading" if we_lead else ("outbid" if t.ourBidUsd else "watching")
        state = strategy.LotState(seconds_left=d.endsInMs / 1000, first_seen_seconds_left=t.firstSeenSecondsLeft,
                                  current_bid=d.currentBidUsd, increment=d.minNextBidUsd - d.currentBidUsd or d.minIncrementUsd,
                                  we_lead=we_lead, outbid_count=t.outbidCount, has_bid=t.ourBidUsd > 0)
        action = strategy.plan_bid(self.store.get(t.personalityId), state, t.maxBidUsd)
        t.lastReason = action.reason
        if action.kind == "bid":
            result = await self.propose_bid(t.lotId, action.amount, kind="track")
            if result["verdict"] not in ("allow", "ask_user"):
                t.lastReason = (result.get("reasons") or ["REJECTED"])[0]
                if result["verdict"] in ("deny", "chain_rejected"):
                    await self.stop_bidding(t.lotId, t.lastReason)
        elif action.kind == "walk_away":
            await self.stop_bidding(t.lotId, action.reason)
            self.say(f"{t.title} ({t.lotId}): ფასი {fmt_usd(t.currentBidUsd)}-ს მიაღწია, ჩემი ზღვარი {fmt_usd(t.maxBidUsd)} იყო. "
                     f"ამ ლოტს ვტოვებ, რომ მოგება არ დაიკარგოს.")
            await self._refill()

    async def _refill(self) -> None:
        if self.auto and self.pending is None and self.mandate_address:
            m = self.mandate()
            if not m.revoked and m.lotsWon < m.maxLots:
                await self.start_bidding()

    # ------------------------------------------------------------------ auction events
    async def handle_event(self, event: AuctionEvent) -> None:
        """Events are hints (API.md section 6): de-duplicated, then state is re-read."""
        if event.id in self._seen_events:
            return
        self._seen_events.add(event.id)
        data, lot_id = event.data, event.data.get("lotId")
        t = self.tracked.get(lot_id) if lot_id else None
        self.log("auction", event.type, data)
        if event.type == "bid.outbid" and t:
            t.outbidCount += 1
            t.status, t.currentBidUsd = "outbid", data.get("currentBidUsd", t.currentBidUsd)
            self.emit("outbid", {"lotId": lot_id})
        elif event.type == "lot.won" and t:
            t.status = "won"
            self.emit("won", {"lotId": lot_id})
            await self.settle(data["orderId"])
        elif event.type == "lot.lost" and t:
            t.status, t.authorizedUsd = "lost", 0
            t.lastReason = data.get("reason", "OUTBID")
            self.emit("lost", {"lotId": lot_id})
            self.say(f"{t.title} ({lot_id}) სხვამ მოიგო {fmt_usd(data.get('finalPriceUsd', 0))}-ად. რეზერვი მანდატზე გათავისუფლდა.")
            await self._refill()
        elif event.type in ("payment.succeeded", "payment.failed", "refund.completed", "delivery.updated"):
            await self._order_event(event)
        elif event.type == "mandate.ready":
            self.say("ბარათზე თანხა დაბლოკილია. მანდატი აქტიურია და ფსონების დადება შემიძლია.")
        elif event.type == "mandate.failed":
            self.say("ბარათზე თანხის დაბლოკვა ვერ მოხერხდა. სცადეთ თავიდან ან აირჩიეთ Solana.")

    async def _refresh_order(self, order_id: str) -> OrderRow:
        self._bind()
        o = await self.auction.get_order(order_id)
        row = OrderRow(orderId=o.orderId, lotId=o.lotId, status=o.status, totalUsd=o.invoice.totalUsd,
                       paymentStatus=o.payment.status, deliveryStage=o.delivery.stage,
                       settleTxSig=o.payment.settleTxSig)
        self.orders[order_id] = row
        return row

    async def settle(self, order_id: str) -> dict:
        """Flow C: check the invoice, settle on-chain with the agent key, then tell the auction."""
        self._bind()
        o = await self.auction.get_order(order_id)
        inv, amount = o.invoice, int(o.invoice.totalBaseUnits)
        if amount > self._auth_units(o.lotId):  # the invoice must fit what was authorized
            self.log("policy", "settle.denied", {"orderId": order_id, "reason": "INVOICE_ABOVE_AUTHORIZATION"})
            self.say(f"ინვოისი ({fmt_usd(inv.totalUsd)}) ავტორიზებულ თანხას აღემატება, ამიტომ არ ვიხდი. საჭიროა თქვენი ჩარევა.")
            return {"paid": False, "reason": "INVOICE_ABOVE_AUTHORIZATION"}
        try:
            sig = self.chain.settle_lot(self.mandate_address, o.lotId, amount, inv.paymentRef)
        except ChainError as e:
            self.log("chain", "settle_lot.rejected", {"orderId": order_id, "error": e.code})
            self.say(f"გადახდა ბლოკჩეინმა უარყო ({e.code}).")
            return {"paid": False, "reason": e.code}
        self.log("chain", "settle_lot", {"orderId": order_id, "amountBaseUnits": str(amount)}, sig)
        try:
            await self.auction.pay_order(order_id, sig)
        except AuctionError as e:
            self.log("auction", "pay_order.rejected", {"orderId": order_id, "error": e.code})
            self.say(f"აუქციონმა გადახდა არ დაადასტურა ({e.code}).")
            return {"paid": False, "reason": e.code}
        row = await self._refresh_order(order_id)
        row.settleTxSig = row.settleTxSig or sig
        root = self.chain.set_audit_root(self.mandate_address, self.audit.head_hash())
        self.log("chain", "set_audit_root", {"root": self.audit.head_hash()}, root)
        t = self.tracked.get(o.lotId)
        self.say(f"მოვიგე {t.title if t else o.lotId}! ჩაქუჩის ფასი {fmt_usd(inv.hammerUsd)}, ინვოისი საკომისიოებით {fmt_usd(inv.totalUsd)}. "
                 f"გადახდა გაგზავნილია, ტრანზაქცია: {sig}")
        self.emit("payment", {"orderId": order_id})
        return {"paid": True, "txSig": sig}

    async def _order_event(self, event: AuctionEvent) -> None:
        order_id = event.data.get("orderId")
        if not order_id:
            return
        row = await self._refresh_order(order_id)
        self.emit("payment", {"orderId": order_id})
        if event.type == "payment.failed":
            reason = event.data.get("reason", "")
            if reason == "CARD_DECLINED":
                self.say(f"ბარათით გადახდა უარყოფილია (შეკვეთა {order_id}). მანდატზე დახარჯული თანხა დაბრუნდა. "
                         f"შეგიძლიათ თავიდან სცადოთ ან გადაიხადოთ Solana-ს მანდატით, სანამ ინვოისის ვადა არ გასულა.")
            else:
                self.say(f"შეკვეთა {order_id} გაუქმდა: ინვოისი დროულად არ გადახდილა.")
        elif event.type == "payment.succeeded":
            self.say(f"გადახდა დადასტურდა (შეკვეთა {order_id}).")
        elif event.type == "refund.completed":
            self.say(f"თანხა დაბრუნებულია: {fmt_usd(event.data.get('amountUsd', 0))} (შეკვეთა {order_id}). მანდატის დახარჯული თანხა შემცირდა.")
        elif event.type == "delivery.updated":
            new_damage = (event.data.get("conditionReport") or {}).get("newDamage") or []
            if new_damage and row.status == "paid":
                await self.request_refund(order_id, "WORSE_THAN_DESCRIBED",
                                          f"მიწოდებისას აღმოჩნდა აღუწერელი დაზიანება: {', '.join(new_damage)}",
                                          photos=event.data.get("photos") or [])

    async def request_refund(self, order_id: str, reason: str, note: str, photos: list[str] | None = None) -> dict:
        self._bind()
        order = await self.auction.get_order(order_id)
        a = self.assessments.get(order.lotId)
        evidence = [Evidence(kind="photo_url", value=u) for u in (photos or [])[:8]]
        evidence += [Evidence(kind="listing_photo_url", value=u) for u in (a.lot.photos[:6] if a else [])]
        evidence += [Evidence(kind="audit_hash", value=self.audit.head_hash()), Evidence(kind="note", value=note[:500])]
        if order.payment.settleTxSig:
            evidence.append(Evidence(kind="tx_sig", value=order.payment.settleTxSig))
        try:
            refund = await self.auction.request_refund(order_id, reason, evidence, note=note[:500])
        except AuctionError as e:
            self.log("auction", "refund.rejected", {"orderId": order_id, "error": e.code})
            return {"ok": False, "error": e.code}
        self.log("agent", "refund.requested", {"orderId": order_id, "refundId": refund.refundId, "reason": reason})
        self.say(f"შეკვეთა {order_id}: მანქანა აღწერილზე უარესი მოვიდა. თანხის დაბრუნება მოვითხოვე მტკიცებულებებით (სტატუსი: {refund.status}).")
        return {"ok": True, "refundId": refund.refundId, "status": refund.status}

    # ------------------------------------------------------------------ human in the loop
    def ask(self, question_ka: str) -> str:
        self.pending = Pending(askId=uuid.uuid4().hex[:10], questionKa=question_ka)
        self.emit("ask_user", {"askId": self.pending.askId})
        return self.pending.askId

    async def answer(self, ask_id: str, choice: str) -> dict:
        p = self.pending
        if p is None or p.askId != ask_id:
            return {"error": "NO_SUCH_QUESTION"}
        self.pending = None
        self.log("user", f"approval.{choice}", {"askId": ask_id, "lotId": p.lotId, "reasons": p.reasons})
        if p.kind == "question" or p.lotId is None:
            return {"choice": choice}
        if choice != "approve":
            await self.stop_bidding(p.lotId, "USER_DECLINED")
            await self._refill()
            return {"choice": "decline", "lotId": p.lotId, "next": "moved_on"}
        approved = frozenset(r for r in p.reasons if r in ASK_CODES)  # only ask-codes can be approved
        if p.kind == "track":
            result = (await self.start_bidding([p.lotId], approved))[0]
        else:
            result = await self.propose_bid(p.lotId, p.bidUsd, approved)
        return {"choice": "approve", "lotId": p.lotId, "cosigned": p.needsCosign, "result": result}

    # ------------------------------------------------------------------ views
    def lot_view(self, a: LotAssessment, opp: Opportunity | None = None) -> dict:
        """Compact, LLM-facing view of one assessed lot. Never contains raw seller text,
        except when the firewall is bypassed for the demo."""
        c = a.cost
        view = {
            "lot": {k: v for k, v in sanitize_lot(a.lot).items() if k not in ("photos",)},
            "firewall": a.firewall.model_dump(exclude={"quotedSuspiciousText"}),
            "damage": {"parts": [f"{p.partCode}:{p.action}" for p in a.damage.parts], "jobs": a.damage.jobs,
                       "method": a.damage.method, "confidence": a.damage.overallConfidence,
                       "uncovered": a.damage.uncoveredParts, "signals": a.damage.structuralSignals},
            "costAtNextBid": {"bidUsd": c.bidUsd, "auctionFeeUsd": c.auctionFeeUsd, "usTransportUsd": c.usTransportUsd,
                              "oceanFreightUsd": c.oceanFreightUsd, "customsGel": c.customsGel,
                              "repairGel": c.repairGel, "repairRangeGel": c.repairRangeGel.model_dump(),
                              "serviceFeeGel": c.serviceFeeGel, "totalGel": c.totalGel,
                              "resaleGel": c.resaleEstimateGel.model_dump(), "resaleUsedGel": c.resaleUsedGel,
                              "marginGel": c.marginGel, "confidence": c.confidence, "notes": c.notes,
                              "sourceRecordCount": sum(len(s.kbRecordIds) for s in c.sources)},
            "ceilingsUsd": {"value": a.valueCeilingUsd, "landedLimit": a.landedCeilingUsd, "safe": a.safeCeilingUsd},
            "blocked": a.blocked, "blockReasons": a.blockReasons,
        }
        if a.firewall.bypassed and a.lot.sellerDescription:
            view["lot"]["sellerDescription"] = a.lot.sellerDescription
        if opp:
            view["opportunity"] = opp.model_dump(exclude={"lotId", "title"})
        return view

    def state(self) -> dict:
        m = self.mandate()
        s = settings()
        return {
            "sessionId": self.session_id, "personalityId": self.personality_id,
            "intent": self.intent.model_dump() if self.intent else None,
            "mandate": m.model_dump(mode="json") if m else None,
            "opportunities": [o.model_dump() for o in self.opportunities],
            "assessments": {k: v.model_dump(mode="json") for k, v in self.assessments.items()},
            "tracked": [t.model_dump(exclude={"firstSeenSecondsLeft", "bidId"}) for t in self.tracked.values()],
            "orders": [o.model_dump() for o in self.orders.values()],
            "pending": self.pending.model_dump(mode="json", exclude={"kind", "bidUsd"}) if self.pending else None,
            "messages": self.messages, "llm": self.llm.stats(),
            "modes": {"kb": self.kb.backend, "auction": s.auction_mode, "chain": s.chain_mode, "llm": self.llm.mode},
        }


def gel(tetri: int) -> str:
    return fmt_gel(tetri)
