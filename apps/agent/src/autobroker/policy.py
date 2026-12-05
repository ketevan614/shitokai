"""Policy check. Plain code, no LLM, no I/O: the same inputs always give the same Decision.

This is the off-chain gate the agent must pass before it asks the chain to reserve money.
The chain (see chain.py) enforces the money limits again on its own; this module adds the
rules the chain cannot know (landed cost, margin, confidence, firewall, user exclusions).

Units: bids are USD cents, mandate amounts are test-USDC base units, GEL amounts are tetri.
"""
from __future__ import annotations

import time

from .intent import exclusion_hits
from .models import Decision, LotAssessment, MandateView, Personality, UserIntent
from .money import cents_to_usdc_units, fmt_gel, fmt_usd, usdc_units_to_cents
from .vocab import CONFIDENCE_ORDER

DENY_CODES = (
    "MANDATE_INACTIVE",
    "INJECTION_SUSPECTED",
    "CATEGORY_NOT_ALLOWED",
    "USER_EXCLUDED",
    "MAX_LOTS_REACHED",
    "OVER_TOTAL_CAP",
    "ABOVE_SAFE_CEILING",
)
ASK_CODES = ("OVER_PER_LOT", "OVER_LANDED_COST", "LOW_CONFIDENCE")

ALLOW_TEXT_KA = "ფსონი ლიმიტებშია."
BLOCKED_TEXT_KA = "ლოტი დაბლოკილია."  # for block reasons that have no text of their own

# Fixed Georgian texts, one per reason code. The UI can reuse them as they are.
REASON_TEXT_KA: dict[str, str] = {
    "MANDATE_INACTIVE": "მანდატი აღარ მოქმედებს: გაუქმებულია ან ვადა გაუვიდა.",
    "INJECTION_SUSPECTED": "ლოტის აღწერაში საეჭვო მითითებები აღმოჩნდა — ლოტი დაბლოკილია.",
    "CATEGORY_NOT_ALLOWED": "ეს ავტომობილი მანდატით დაშვებულ კატეგორიაში არ შედის.",
    "USER_EXCLUDED": "ლოტს აქვს მახასიათებელი, რომელიც თქვენ გამორიცხეთ.",
    "MAX_LOTS_REACHED": "მანდატით დაშვებული ლოტების რაოდენობა ამოწურულია.",
    "OVER_TOTAL_CAP": "ფსონი აღემატება მანდატის საერთო ლიმიტს.",
    "ABOVE_SAFE_CEILING": "ფსონი აღემატება უსაფრთხო ზღვარს — მინიმალური მოგება აღარ რჩება.",
    "OVER_PER_LOT": "ფსონი აღემატება ერთ ლოტზე დაშვებულ ლიმიტს — საჭიროა თქვენი ხელმოწერა.",
    "OVER_LANDED_COST": "ჩამოყვანის სრული ღირებულება აღემატება თქვენს ლიმიტს — საჭიროა თქვენი თანხმობა.",
    "LOW_CONFIDENCE": "ხარჯების შეფასების სანდოობა დაბალია — საჭიროა თქვენი თანხმობა.",
}


def _units_usd(units: int) -> str:
    return fmt_usd(usdc_units_to_cents(units))


def check(
    *,
    lot_id: str,
    bid_cents: int,
    mandate: MandateView,
    assessment: LotAssessment,
    personality: Personality,
    intent: UserIntent | None = None,
    existing_auth_units: int = 0,
    now: int | None = None,
    invoice_cents: int | None = None,
    approved: frozenset[str] = frozenset(),
) -> Decision:
    """`invoice_cents` is the auction's quote for a win at this bid (bid + auction fee + broker
    fee). The mandate's money limits apply to it, because that is what the user pays and what
    the on-chain BidAuth must cover (apps/auction/API.md, change 5). Defaults to the bid.

    `approved` holds ask_user codes the user has already approved for this exact proposal.
    It can waive only ASK_CODES; a deny can never be approved away.
    """
    now = int(time.time()) if now is None else now
    lot = assessment.lot
    fw = assessment.firewall
    charge_cents = bid_cents if invoice_cents is None else invoice_cents
    bid_units = cents_to_usdc_units(charge_cents)

    reasons: list[str] = []
    details: dict[str, str] = {}  # code -> key numbers, appended to the fixed text

    def add(code: str, detail: str = "") -> None:
        if code not in reasons:
            reasons.append(code)
            if detail:
                details[code] = detail

    # ---- deny rules ----
    if mandate.revoked or now >= mandate.expiresAt:
        add("MANDATE_INACTIVE")

    if fw.injectionSuspected:
        add("INJECTION_SUSPECTED")
    if assessment.blocked:
        for code in assessment.blockReasons:
            add(code)
        if not fw.injectionSuspected and not assessment.blockReasons:
            add("INJECTION_SUSPECTED")  # blocked with no stated reason: treat as the firewall block
    block_codes = [c for c in reasons if c not in DENY_CODES]

    if (mandate.allowedFuel and lot.fuel not in mandate.allowedFuel) or lot.year < mandate.minYear:
        add("CATEGORY_NOT_ALLOWED")

    # Checked again here, on the intent as it is now: an exclusion added after the lot was
    # assessed, or a bid on a lot the search never offered, is still refused.
    if exclusion_hits(lot, intent, fw, assessment.damage.extraDamageCodes):
        add("USER_EXCLUDED")

    if mandate.lotsWon >= mandate.maxLots:
        add("MAX_LOTS_REACHED", f"{mandate.lotsWon}/{mandate.maxLots}")

    # Raising a bid on the same lot only reserves the difference.
    committed_units = mandate.spent + mandate.reserved - existing_auth_units
    over_total = committed_units + bid_units > mandate.totalCap
    if over_total:
        free_units = max(mandate.totalCap - committed_units, 0)
        add("OVER_TOTAL_CAP", f"გადასახდელია {fmt_usd(charge_cents)}, თავისუფალია {_units_usd(free_units)}")

    if bid_cents > assessment.valueCeilingUsd:
        add(
            "ABOVE_SAFE_CEILING",
            f"ფსონი {fmt_usd(bid_cents)}, ზღვარი {fmt_usd(assessment.valueCeilingUsd)}",
        )

    # ---- ask_user rules ----
    if bid_units > mandate.maxPerLot and not over_total:
        add("OVER_PER_LOT", f"გადასახდელი {fmt_usd(charge_cents)}, ლიმიტი {_units_usd(mandate.maxPerLot)}")

    if bid_cents > assessment.landedCeilingUsd:
        add(
            "OVER_LANDED_COST",
            f"ლიმიტი {fmt_gel(min((x for x in (mandate.landedCostLimitTetri, intent.budgetGelTetri if intent else None) if x), default=0))}, "
            f"ლიმიტში ეტევა ფსონი {fmt_usd(assessment.landedCeilingUsd)}-მდე",
        )

    if CONFIDENCE_ORDER[assessment.cost.confidence] < CONFIDENCE_ORDER[personality.params.minConfidence]:
        add("LOW_CONFIDENCE")

    reasons = [c for c in reasons if not (c in ASK_CODES and c in approved)]

    # ---- verdict: any deny reason wins over ask_user ----
    if any(c in DENY_CODES or c in block_codes for c in reasons):
        verdict = "deny"
    elif reasons:
        verdict = "ask_user"
    else:
        verdict = "allow"

    if reasons:
        parts = []
        for code in reasons:
            text = REASON_TEXT_KA.get(code) or f"{BLOCKED_TEXT_KA} ({code})"
            if code in details:
                text = f"{text} ({details[code]})"
            parts.append(text)
        explanation = " ".join(parts)
    else:
        explanation = ALLOW_TEXT_KA

    return Decision(
        lotId=lot_id,
        proposedBidUsd=bid_cents,
        verdict=verdict,
        reasons=reasons,
        explanationKa=explanation,
        cost=assessment.cost,
    )
