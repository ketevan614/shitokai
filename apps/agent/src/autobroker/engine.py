"""The session engine: everything the agent can do, as plain code.

The LLM (agent.py) chooses which of these to call. Nothing here is decided by the LLM:
assessment, ranking, the policy gate, on-chain authorization, bid timing and payment are code.

Bid path (apps/auction/API.md flow B), the only way a bid leaves this service:
    quote_fees -> policy.check on the invoice total -> chain.authorize_bid -> auction.place_bid
"""
from __future__ import annotations

import asyncio
import os
import json
import time
import uuid
from pathlib import Path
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
from .intent import exclusion_hits, in_scope
from .kb.base import KnowledgeBase
from .llm import LLM
from .models import (
    Decision, LotAssessment, MandateView, Opportunity, Personality, UserIntent,
)
from .money import cents_to_usdc_units, fmt_gel, fmt_usd, usdc_units_to_cents
from .personalities import DEFAULT_ID, PersonalityStore
from .policy import ASK_CODES

ACTIVE = ("watching", "leading", "outbid")
WATCH_SCAN_SECONDS = 20  # standing order: how often the open lots are searched again
SEARCH_LIMIT = 50  # the auction's largest page
RERANK_SECONDS = 3.0  # a ranking older than this is redone before capital is allocated on it
GIVEN_UP = ("walked_away", "blocked", "needs_approval")  # not picked again automatically in the same listing
# Repair plan order: straighten the structure first, then bolt-on parts, mechanics, safety, paint last.
REPAIR_STAGES = [
    ("structure", "ძარის გეომეტრია და გასწორება", {"frame_pull", "body_straighten_heavy", "body_straighten_light"}),
    ("mechanical", "მექანიკა და დიაგნოსტიკა", {"mechanical_diag", "hybrid_battery_swap", "alignment"}),
    ("safety", "უსაფრთხოების სისტემა", {"airbag_reset", "airbag_driver", "airbag_passenger"}),
    ("paint", "შეღებვა", {"paint_panel"}),
]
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
    # Ask-codes the user approved for this listing. They cover the automatic bids up to maxBidUsd,
    # so one yes is enough and the same question is not repeated before every raise.
    approved: list[str] = []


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


def _ts(iso: str) -> float:
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


REFUND_STATUS_KA = {"under_review": "განიხილება", "approved": "დამტკიცებულია, თანხა მალე დაბრუნდება",
                    "completed": "თანხა დაბრუნებულია", "rejected": "უარყოფილია"}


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
        self._last_scan = 0.0
        self._ranked_at = 0.0
        self.ends_in: dict[str, float] = {}  # seconds each lot had left when last read from the auction
        self.read_at: dict[str, str] = {}  # the auction's clock at that read
        self.last_search: dict | None = None  # how many lots the last search saw, dropped and kept
        self.store_path: Path | None = None  # set by the API: where this session is saved

    # ------------------------------------------------------------------ basics
    def emit(self, type_: str, data: Any = None) -> None:
        event = {"seq": len(self.events), "at": _now_iso(), "type": type_, "data": data or {}}
        self.events.append(event)
        for q in list(self.subscribers):
            q.put_nowait(event)
        if type_ in ("message", "state", "bid", "won", "lost", "payment", "ask_user"):
            self.save()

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
        reg = await self.auction.register_mandate(m.address, os.getenv("AGENT_WEBHOOK_URL", "http://localhost:4100/api/webhooks/auction"), rail)
        self.log("user", "mandate.created", {"mandate": m.model_dump(mode="json"), "registration": reg.status})
        if reg.hold is not None:
            approve = getattr(self.auction, "approve_hold", None)
            if approve:  # MOCK auction: stands in for the user approving the hold on TBC's page
                approve(m.address)
            else:
                self.say(f"ბარათზე თანხის დასაბლოკად გახსენით ბმული: {reg.hold.approvalUrl}")
        # Limits changed: ceilings must be recomputed. Cars already won keep their assessment (repair plan).
        keep = {i for i, t in self.tracked.items() if t.status == "won"}
        self.assessments = {i: a for i, a in self.assessments.items() if i in keep}
        self.models = {i: m_ for i, m_ in self.models.items() if i in keep}
        self.emit("state")
        # Flow D: an invoice whose card payment was declined is paid under the new mandate.
        for row in [o for o in self.orders.values() if o.status == "awaiting_payment" and o.paymentStatus == "failed"]:
            self.say(f"ახალი მანდატი მზადაა. ვცდილობ, შეკვეთა {row.orderId} {rail}-ით გადავიხადო.")
            await self.settle(row.orderId)
        return m

    def revoke(self) -> None:
        revoke = getattr(self.chain, "revoke", None)
        if self.mandate_address and revoke:
            sig = revoke(self.mandate_address)
            self.log("user", "mandate.revoked", {"mandate": self.mandate_address}, sig)
            self.say("მანდატი გაუქმებულია. ახალ ფსონს ვეღარ დავდებ.")

    # ------------------------------------------------------------------ assess and rank
    async def assess(self, lot_id: str, refresh: bool = False) -> LotAssessment:
        if lot_id in self.assessments and not refresh:
            return self.assessments[lot_id]
        lot = await self.auction.get_lot(lot_id)
        self.ends_in[lot_id] = lot.endsInMs / 1000 if lot.status == "open" else 0.0
        self.read_at[lot_id] = lot.serverTime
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

    async def _current(self, lot_id: str) -> LotAssessment:
        """The assessment at the lot's price and closing time as they are now. A cached one goes
        stale when the price moves and when the auction lists the same lot id again after it
        closed unsold; a car already won keeps the assessment it was bought on."""
        a = self.assessments.get(lot_id)
        won = lot_id in self.tracked and self.tracked[lot_id].status == "won"
        if a is None or won:
            return a if a is not None else await self.assess(lot_id)
        d = await self.auction.get_lot(lot_id)
        if (d.currentBidUsd, d.endsAt, d.status) != (a.lot.currentBidUsd, a.lot.endsAt, a.lot.status):
            return await self.assess(lot_id, refresh=True)
        self.ends_in[lot_id] = d.endsInMs / 1000 if d.status == "open" else 0.0
        self.read_at[lot_id] = d.serverTime
        return a

    def _relisted(self, t: Tracked) -> bool:
        """The listing this row followed has ended and the lot is open again: a new auction."""
        a = self.assessments.get(t.lotId)
        return bool(a and a.lot.status == "open" and t.endsAt and self.read_at.get(t.lotId)
                    and _ts(t.endsAt) < _ts(self.read_at[t.lotId]))

    def _history(self, a: LotAssessment) -> list[int]:
        return getattr(self.auction, "final_price_history", lambda make, model: [])(a.lot.make, a.lot.model)

    def _score(self, lot_id: str) -> Opportunity:
        a = self.assessments[lot_id]
        opp = strategy.score_lot(a, self.models[lot_id], self.personality_for(lot_id),
                                 self.intent or UserIntent(), self.mandate(), self._history(a))
        left = self.ends_in.get(lot_id)
        ours = lot_id in self.tracked and self.tracked[lot_id].status in ACTIVE
        if opp.score > 0 and not ours and left is not None and left < strategy.MIN_SECONDS_TO_ACT:
            # Closing before a bid could be authorized and placed: not a candidate any more.
            opp = opp.model_copy(update={"score": -1.0, "reasons": [*opp.reasons, "ENDS_TOO_SOON"]})
        return opp

    def _body_type(self, lot) -> str:
        return getattr(self.kb.resolve_model(lot.make, lot.model), "bodyType", "") or ""

    def _matches_intent(self, lot) -> bool:
        i = self.intent
        return (in_scope(lot, i, self._body_type(lot) if i and i.bodyTypes else None)
                and not exclusion_hits(lot, i))

    async def find_opportunities(self, limit: int = 20) -> list[Opportunity]:
        """Search inside the user's scope, assess every lot, rank by risk-adjusted expected value.

        Year and a single fuel are filtered by the auction, so the one page it returns (soonest
        to close first) is spent on lots that can match. Exclusions that the public listing
        already shows drop a lot here, before any photo or seller text is read."""
        i = self.intent
        found = await self.auction.search_lots(
            status="open", limit=SEARCH_LIMIT, year_from=i.yearFrom if i else None, year_to=i.yearTo if i else None,
            fuel=i.fuels[0] if i and len(i.fuels) == 1 else None)
        scoped = [l for l in found if in_scope(l, i, self._body_type(l) if i and i.bodyTypes else None)]
        lots = [l for l in scoped if not exclusion_hits(l, i)]
        for lot in lots:
            try:
                await self.assess(lot.lotId, refresh=True)
            except AuctionError:
                continue
        ranked = strategy.rank([self._score(l.lotId) for l in lots if l.lotId in self.assessments])
        self.last_search = {"lotsSeen": len(found), "pageFull": len(found) >= SEARCH_LIMIT,
                            "outsideRequest": len(found) - len(scoped), "excludedByUser": len(scoped) - len(lots),
                            "candidates": sum(1 for o in ranked if o.score > 0 and not o.blocked)}
        self.opportunities = ranked[:limit]
        self._ranked_at = time.monotonic()
        self.emit("state")
        return self.opportunities

    async def rank_lots(self, lot_ids: list[str]) -> list[Opportunity]:
        for lot_id in lot_ids:
            await self._current(lot_id)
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
                    "explanationKa": "ჯერ მანდატი უნდა შექმნათ: მის გარეშე ფსონს ვერ დავდებ."}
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
        t.approved = sorted(set(t.approved) | set(approved))
        self.log("agent", "bid.placed", {"lotId": lot_id, "bidUsd": bid_usd, "bidId": bid.bidId,
                                         "personality": t.personalityId})
        self.emit("bid", {"lotId": lot_id, "amountUsd": bid_usd})
        return {**gate, "bidId": bid.bidId, "status": bid.status}

    def _tracked(self, lot_id: str, restart: bool = False) -> Tracked:
        """The row for a lot we follow. A row whose listing is over (lost), or any finished row
        when a new chase starts, is replaced: old bids and outbid counts belong to the old run."""
        old = self.tracked.get(lot_id)
        if old and (old.status == "lost" or (restart and old.status not in (*ACTIVE, "won"))):
            del self.tracked[lot_id]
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
            if not self.opportunities or time.monotonic() - self._ranked_at > RERANK_SECONDS:
                await self.find_opportunities()  # prices move and lots close: never allocate on an old ranking
            active = {i for i, t in self.tracked.items() if t.status in ACTIVE}
            skip = {i for i, t in self.tracked.items() if t.status in GIVEN_UP and not self._relisted(t)}
            lot_ids = strategy.allocate(self.opportunities, mandate=self.mandate(), personality=self.personality,
                                        intent=self.intent or UserIntent(), active_lot_ids=active,
                                        ends_in=self.ends_in, skip=skip)
        results = []
        for lot_id in lot_ids:
            a = await self._current(lot_id)
            cap = strategy.personality_cap(a, self.models[lot_id], self.personality_for(lot_id), self.mandate(),
                                           self._auth_units(lot_id))
            if "OVER_PER_LOT" in approved:  # the user co-signed: only the economics cap the bid now
                cap = max(cap, int(a.safeCeilingUsd * self.personality_for(lot_id).params.maxBidFractionOfCeiling)
                          // a.lot.minIncrementUsd * a.lot.minIncrementUsd)
            t = self._tracked(lot_id, restart=True)
            t.currentBidUsd, t.endsAt = a.lot.currentBidUsd, a.lot.endsAt
            t.maxBidUsd = cap
            t.approved = sorted(approved)
            if a.lot.status != "open" or self.ends_in.get(lot_id, 1.0) <= 0:
                # Closed since it was ranked: reserve nothing on-chain for an auction that is over.
                t.status, t.lastReason = "lost", "LOT_CLOSED"
                results.append({"lotId": lot_id, "verdict": "deny", "reasons": ["LOT_CLOSED"]})
                continue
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
            await self._watch()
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
            if not t.ourBidUsd and t.status == "watching":  # closed before we ever bid: no event will come
                t.status, t.lastReason = "lost", "CLOSED_BEFORE_BID"
                await self._refill()
            return  # otherwise the lot.won / lot.lost event decides the outcome
        t.status = "leading" if we_lead else ("outbid" if t.ourBidUsd else "watching")
        state = strategy.LotState(seconds_left=d.endsInMs / 1000, first_seen_seconds_left=t.firstSeenSecondsLeft,
                                  current_bid=d.currentBidUsd, increment=d.minNextBidUsd - d.currentBidUsd or d.minIncrementUsd,
                                  we_lead=we_lead, outbid_count=t.outbidCount, has_bid=t.ourBidUsd > 0)
        action = strategy.plan_bid(self.store.get(t.personalityId), state, t.maxBidUsd)
        t.lastReason = action.reason
        if action.kind == "bid":
            result = await self.propose_bid(t.lotId, action.amount, frozenset(t.approved), kind="track")
            if result["verdict"] not in ("allow", "ask_user"):
                t.lastReason = (result.get("reasons") or ["REJECTED"])[0]
                if result["verdict"] in ("deny", "chain_rejected"):
                    await self.stop_bidding(t.lotId, t.lastReason)
        elif action.kind == "walk_away":
            await self.stop_bidding(t.lotId, action.reason)
            self.say(f"{t.title} ({t.lotId}): ფასი {fmt_usd(t.currentBidUsd)}-ს მიაღწია, ჩემი ზღვარი {fmt_usd(t.maxBidUsd)} იყო. "
                     f"ამ ლოტზე უარს ვამბობ, რომ მოგება არ დაიკარგოს.")
            await self._refill()

    async def _watch(self) -> None:
        """Standing order: keep searching for lots that fit the request and bid when one does."""
        if not (self.auto and self.intent and self.intent.horizon == "watch" and self.mandate_address):
            return
        if time.time() - self._last_scan < WATCH_SCAN_SECONDS:
            return
        self._last_scan = time.time()
        m = self.mandate()
        if m.revoked or m.lotsWon >= min(m.maxLots, self.intent.quantity):
            self.auto = False
            return
        before = {i for i, t in self.tracked.items() if t.status in ACTIVE}
        await self.find_opportunities()
        await self.start_bidding()
        for lot_id in {i for i, t in self.tracked.items() if t.status in ACTIVE} - before:
            t = self.tracked[lot_id]
            self.say(f"ვიპოვე შესაფერისი ლოტი: {t.title} ({lot_id}). ვიწყებ ფსონების დადებას {fmt_usd(t.maxBidUsd)}-მდე.")

    async def _refill(self) -> None:
        if self.auto and self.pending is None and self.mandate_address:
            m = self.mandate()
            if not m.revoked and m.lotsWon < m.maxLots:
                self._ranked_at = 0.0  # search and rank again: the next best lot is the best one still open
                await self.start_bidding()

    # ------------------------------------------------------------------ auction events
    async def handle_event(self, event: AuctionEvent) -> None:
        """Events are hints (API.md section 6): de-duplicated, then state is re-read."""
        data, lot_id = event.data, event.data.get("lotId")
        # The same fact can arrive twice with different ids (a webhook and the polling fallback):
        # an outcome of one bid, a payment result or a refund is handled once.
        fact = {"bid.outbid": "bidId", "lot.won": "bidId", "lot.lost": "bidId", "payment.succeeded": "orderId",
                "refund.completed": "refundId"}.get(event.type)
        fact_key = f"{event.type}:{data[fact]}" if fact and data.get(fact) else None
        if event.id in self._seen_events or (fact_key and fact_key in self._seen_events):
            return
        self._seen_events.add(event.id)
        if fact_key:
            self._seen_events.add(fact_key)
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
            t.authorizedUsd = 0
            if t.status != "walked_away":  # we left on purpose: keep that and its reason on screen
                t.status, t.lastReason = "lost", data.get("reason", "OUTBID")
            self.emit("lost", {"lotId": lot_id})
            self.say(f"{t.title} ({lot_id}) სხვამ მოიგო {fmt_usd(data.get('finalPriceUsd', 0))}-ად. მანდატზე დარეზერვებული თანხა გათავისუფლდა.")
            await self._refill()
        elif event.type in ("payment.succeeded", "payment.failed", "refund.completed", "refund.rejected",
                            "dispute.resolved", "delivery.updated"):
            await self._order_event(event)
        elif event.type == "mandate.ready":
            self.say("ბარათზე თანხა დაბლოკილია. მანდატი აქტიურია და ფსონების დადება შემიძლია.")
        elif event.type == "mandate.hold_required":
            self.say(f"შემდეგი ფსონისთვის ბარათზე თანხა თავიდან უნდა დაიბლოკოს. გახსენით ბმული: {data.get('approvalUrl', '')}")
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
        if self._auth_units(o.lotId) == 0 and o.payment.failureCode == "CARD_DECLINED":
            # Paying again after a decline (same or another mandate): a fresh authorization for
            # exactly the invoice. The chain applies the mandate's limits; a rejection is final.
            try:
                sig = self.chain.authorize_bid(self.mandate_address, o.lotId, amount)
                self.log("chain", "authorize_bid", {"lotId": o.lotId, "amountBaseUnits": str(amount), "retry": True}, sig)
            except ChainError as e:
                self.log("chain", "authorize_bid.rejected", {"orderId": order_id, "error": e.code})
                self.say(f"ამ მანდატით გადახდა შეუძლებელია: ბლოკჩეინმა ავტორიზაცია უარყო ({e.code}).")
                return {"paid": False, "reason": e.code}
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
        self.say(f"მოვიგე {t.title if t else o.lotId}! საბოლოო (ჩაქუჩის) ფასი {fmt_usd(inv.hammerUsd)}, ინვოისი საკომისიოების ჩათვლით {fmt_usd(inv.totalUsd)}. "
                 f"გადახდა გაგზავნილია, ტრანზაქცია: {sig}")
        plan = self.repair_plan(o.lotId)
        if plan and plan["steps"]:
            self.say(f"რემონტის გეგმა მზადაა: {len(plan['steps'])} ეტაპი, სულ დაახლოებით "
                     f"{fmt_gel(plan['totalRangeGel']['low'])} – {fmt_gel(plan['totalRangeGel']['high'])}. მკითხეთ და დეტალურად გაჩვენებთ.")
        self.emit("payment", {"orderId": order_id})
        return {"paid": True, "txSig": sig}

    def repair_plan(self, lot_id: str) -> dict | None:
        """The repair as ordered stages with price ranges, straight from the cost lines."""
        a = self.assessments.get(lot_id)
        if a is None:
            return None
        lines = a.cost.repairLines
        used: set[int] = set()
        steps = []

        def add(key: str, title: str, picked: list) -> None:
            if picked:
                steps.append({"stage": key, "titleKa": title,
                              "items": [{"code": l.code, "kind": l.kind, "action": l.action, "lowGel": l.lowTetri,
                                         "midGel": l.midTetri, "highGel": l.highTetri, "kbRecords": l.n,
                                         "priceMissing": l.n == 0, "estimated": l.estimated} for l in picked],
                              "subtotalMidGel": sum(l.midTetri for l in picked)})

        def take(codes: set[str]) -> list:
            picked = [l for i, l in enumerate(lines) if i not in used and l.code in codes]
            used.update(i for i, l in enumerate(lines) if l.code in codes)
            return picked

        structure, mechanical, safety, paint = (take(codes) for _, _, codes in REPAIR_STAGES)
        parts = [l for i, l in enumerate(lines) if i not in used and l.kind == "part"]
        other = [l for i, l in enumerate(lines) if i not in used and l.kind != "part"]
        add("structure", REPAIR_STAGES[0][1], structure)
        add("parts", "ნაწილების შეძენა და მონტაჟი", parts)
        add("mechanical", REPAIR_STAGES[1][1], mechanical + other)
        add("safety", REPAIR_STAGES[2][1], safety)
        add("paint", REPAIR_STAGES[3][1], paint)
        return {"lotId": lot_id, "title": f"{a.lot.year} {a.lot.make} {a.lot.model}", "steps": steps,
                "totalRangeGel": a.cost.repairRangeGel.model_dump(), "budgetWithReserveGel": a.cost.repairGel,
                "confidence": a.damage.overallConfidence, "notSeenInPhotos": a.damage.uncoveredParts,
                "signals": a.damage.structuralSignals,
                "checkFirst": [n for n in a.cost.notes if n.startswith(("PART_PRICE_MISSING", "UNPRICEABLE_DAMAGE"))]}

    async def retry_payment(self, order_id: str) -> dict:
        """Pay an invoice whose card payment was declined, under the current mandate."""
        row = await self._refresh_order(order_id)
        if row.status != "awaiting_payment":
            return {"paid": False, "reason": f"ORDER_{row.status.upper()}"}
        m = self.mandate()
        if m is None or m.revoked or m.lotsWon >= m.maxLots:
            return {"paid": False, "reason": "NEEDS_NEW_MANDATE",
                    "explanationKa": "ამ მანდატით ხელახლა გადახდა ვერ მოხერხდება. შექმენით ახალი მანდატი (მაგალითად, Solana-ზე) "
                                     "და გადახდას ავტომატურად გავიმეორებ, სანამ ინვოისის ვადა გავა."}
        return await self.settle(order_id)

    async def open_dispute(self, order_id: str, reason: str, note: str) -> dict:
        self._bind()
        evidence = [Evidence(kind="audit_hash", value=self.audit.head_hash()), Evidence(kind="note", value=note[:500])]
        try:
            d = await self.auction.open_dispute(order_id, reason, evidence, note=note[:500])
        except AuctionError as e:
            self.log("auction", "dispute.rejected", {"orderId": order_id, "error": e.code})
            return {"ok": False, "error": e.code}
        self.log("agent", "dispute.opened", {"orderId": order_id, "disputeId": d.disputeId, "reason": reason})
        return {"ok": True, "disputeId": d.disputeId, "status": d.status}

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
            self.say(f"თანხა დაბრუნებულია: {fmt_usd(event.data.get('amountUsd', 0))} (შეკვეთა {order_id}). მანდატზე დახარჯული თანხა შემცირდა.")
        elif event.type == "refund.rejected":
            self.say(f"აუქციონმა თანხის დაბრუნებაზე უარი თქვა (შეკვეთა {order_id}). შემიძლია დავა გავხსნა, თუ გსურთ.")
        elif event.type == "dispute.resolved":
            self.say(f"დავა განხილულია (შეკვეთა {order_id}). შედეგი შეკვეთის გვერდზე ჩანს.")
        elif event.type == "delivery.updated":
            new_damage = (event.data.get("conditionReport") or {}).get("newDamage") or []
            if new_damage and row.status == "paid":
                await self.request_refund(order_id, "WORSE_THAN_DESCRIBED",
                                          f"მიწოდებისას აღმოჩნდა დაზიანება, რომელიც აღწერაში არ იყო მითითებული: {', '.join(new_damage)}",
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
        self.say(f"შეკვეთა {order_id}: ავტომობილი აღწერილზე უარეს მდგომარეობაში ჩამოვიდა. მტკიცებულებები წარვადგინე და თანხის დაბრუნება მოვითხოვე ({REFUND_STATUS_KA.get(refund.status, refund.status)}).")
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
        a = self.assessments.get(a.lot.lotId, a)  # the caller may hold the one from before a refresh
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

    def save(self) -> None:
        """Session snapshot on disk, so a restart keeps the chat, the request and the tracked lots."""
        if self.store_path is None:
            return
        data = {"userId": self.user_id, "personalityId": self.personality_id, "mandateAddress": self.mandate_address,
                "intent": self.intent.model_dump() if self.intent else None, "auto": self.auto,
                "lotPersonality": self.lot_personality, "messages": self.messages[-200:],
                "tracked": [t.model_dump() for t in self.tracked.values()],
                "orders": [o.model_dump() for o in self.orders.values()]}
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        self.store_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def restore(self) -> bool:
        if self.store_path is None or not self.store_path.exists():
            return False
        data = json.loads(self.store_path.read_text(encoding="utf-8"))
        self.personality_id = data.get("personalityId") or DEFAULT_ID
        self.intent = UserIntent.model_validate(data["intent"]) if data.get("intent") else None
        self.lot_personality = data.get("lotPersonality") or {}
        self.messages = data.get("messages") or []
        self.orders = {o["orderId"]: OrderRow.model_validate(o) for o in data.get("orders") or []}
        try:  # the mock chain and mock auction do not survive a restart; a real mandate does
            self.chain.get_mandate(data.get("mandateAddress") or "")
            self.mandate_address = data["mandateAddress"]
            self.tracked = {t["lotId"]: Tracked.model_validate(t) for t in data.get("tracked") or []}
            self.auto = bool(data.get("auto"))
        except Exception:
            self.mandate_address = None
        return True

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
