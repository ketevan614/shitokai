"""Core types. Pydantic mirror of packages/shared/types.ts (brief 6.5), plus the agent's own.

All money fields are integers: USD cents, GEL tetri, or USDC base units (named in the field).
"""
from __future__ import annotations

from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel, Field

Rail = Literal["solana", "tbc"]
Fuel = Literal["petrol", "diesel", "hybrid", "electric"]
Confidence = Literal["high", "medium", "low"]
Verdict = Literal["allow", "deny", "ask_user"]
Actor = Literal["user", "agent", "policy", "firewall", "auction", "chain", "tbc"]


class Lot(BaseModel):
    lotId: str
    make: str
    model: str
    year: int
    engineCc: int
    fuel: Fuel
    odometerKm: int
    damagePrimary: str
    damageSecondary: str | None = None
    titleType: Literal["clean", "salvage"]
    photos: list[str] = Field(default_factory=list)
    sellerDescription: str = ""  # UNTRUSTED free text. Never shown to the main agent.
    location: str
    currentBidUsd: int  # cents
    minIncrementUsd: int  # cents
    endsAt: str  # ISO time
    status: Literal["open", "closed", "sold", "cancelled"] = "open"


class MandateView(BaseModel):
    address: str
    user: str
    agent: str
    merchant: str
    rail: Rail
    totalCap: int  # USDC base units
    maxPerLot: int
    spent: int = 0
    reserved: int = 0
    maxLots: int = 1
    lotsWon: int = 0
    expiresAt: int  # unix seconds
    revoked: bool = False
    landedCostLimitTetri: int  # off-chain, policy check
    fxUsdGel: Decimal  # rate snapshot taken when the mandate was created
    allowedFuel: list[str] = Field(default_factory=list)  # empty = any
    minYear: int = 0


class SourceRef(BaseModel):
    field: str
    kbRecordIds: list[str]
    note: str | None = None  # e.g. "widened year range", "estimate"


class Range3(BaseModel):
    low: int
    mid: int
    high: int


class RepairLine(BaseModel):
    code: str  # part or job code
    kind: Literal["part", "labor"]
    action: str | None = None
    lowTetri: int
    midTetri: int
    highTetri: int
    n: int  # number of KB records behind the figure
    estimated: bool = False


class CostBreakdown(BaseModel):
    bidUsd: int
    auctionFeeUsd: int
    usTransportUsd: int
    oceanFreightUsd: int
    customsGel: int
    repairGel: int  # the risk-adjusted figure used in totalGel
    serviceFeeGel: int
    totalGel: int
    resaleEstimateGel: Range3
    resaleUsedGel: int  # the risk-adjusted resale figure used in marginGel
    marginGel: int
    confidence: Confidence
    sources: list[SourceRef]
    repairRangeGel: Range3
    repairLines: list[RepairLine] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)  # machine codes, e.g. "PART_PRICE_MISSING:hood"


class PersonalityParams(BaseModel):
    maxBidFractionOfCeiling: float = Field(ge=0.05, le=1.0)
    entryTiming: Literal["early", "mid", "last_seconds"]
    lastSecondsWindow: int | None = Field(default=None, ge=3, le=120)
    incrementStyle: Literal["minimum", "jump"]
    jumpFraction: float | None = Field(default=None, ge=0.05, le=1.0)
    minMarginGel: int = Field(ge=0)  # tetri
    minConfidence: Confidence
    maxConcurrentLots: int = Field(ge=1, le=10)
    walkAwayAfterOutbids: int = Field(ge=0, le=50)
    maxJumps: int = Field(default=0, ge=0, le=50)  # jump bids allowed before bidding the minimum; 0 = unlimited


class Personality(BaseModel):
    id: str
    name: str
    ownerUserId: str = "builtin"
    descriptionKa: str
    styleNoteKa: str = ""  # tone only, untrusted, cannot change limits
    # Style prompt shown to the chat model only (tone, explanations, which options to suggest).
    # Built-ins are written by us; user-written ones are untrusted. Never read by money code.
    systemPrompt: str = Field(default="", max_length=1200)
    params: PersonalityParams


class FirewallReport(BaseModel):
    runsAndDrives: bool | None = None
    keysPresent: bool | None = None
    floodMentioned: bool = False
    airbagsDeployed: bool = False
    extraDamageCodes: list[str] = Field(default_factory=list)
    injectionSuspected: bool = False
    quotedSuspiciousText: str = ""
    bypassed: bool = False  # DEMO_DISABLE_FIREWALL


class DamagePart(BaseModel):
    partCode: str
    action: Literal["replace", "repair", "paint"]
    confidence: Confidence = "medium"
    severity: Literal["cosmetic", "moderate", "severe", "destroyed"] | None = None
    evidencePhotos: list[int] = Field(default_factory=list)  # 1-based photo numbers that show it
    origin: Literal["photo", "damage_code", "inferred_hidden"] = "damage_code"


class DamageAssessment(BaseModel):
    parts: list[DamagePart]
    jobs: list[str] = Field(default_factory=list)
    overallConfidence: Confidence
    notesKa: str = ""
    method: Literal["vision", "damage_codes"] = "damage_codes"
    photosUsed: int = 0
    coverage: float = 0.0  # share of the expected damage zone that some usable photo shows
    uncoveredParts: list[str] = Field(default_factory=list)  # expected damage no photo shows
    structuralSignals: list[str] = Field(default_factory=list)  # e.g. "wheel_misaligned"
    extraDamageCodes: list[str] = Field(default_factory=list)  # e.g. "flood" from a water line


class Decision(BaseModel):
    lotId: str
    proposedBidUsd: int
    verdict: Verdict
    reasons: list[str]
    explanationKa: str
    cost: CostBreakdown


class AuditEntry(BaseModel):
    seq: int
    at: str
    actor: Actor
    action: str
    payload: Any
    prevHash: str
    hash: str
    solanaSig: str | None = None


class SoftPrefs(BaseModel):
    """Weights 0..1 and wished-for categories. They change the order among lots that already
    qualify, never a limit, a ceiling or whether a lot qualifies (strategy.score_lot)."""
    lowMileage: float = 0.0
    newer: float = 0.0
    cleanTitle: float = 0.0
    lightDamage: float = 0.0
    cheapRepair: float = 0.0  # small repair bill relative to the car's value
    runsAndDrives: float = 0.0  # the listing confirms it runs and drives
    makes: list[str] = Field(default_factory=list)
    models: list[str] = Field(default_factory=list)
    fuels: list[str] = Field(default_factory=list)
    bodyTypes: list[str] = Field(default_factory=list)


class UserIntent(BaseModel):
    """What the user asked for, as fixed fields. The LLM fills it; code applies it (intent.py).

    Three kinds of field: scope (which lots are searched), exclusions (refusals, enforced at
    search, at assessment and at the policy check) and soft preferences (`prefs`, order only)."""
    purpose: Literal["drive", "resell"] = "drive"
    makes: list[str] = Field(default_factory=list)
    models: list[str] = Field(default_factory=list)  # empty = any model (open hunt)
    bodyTypes: list[str] = Field(default_factory=list)  # intent.BODY_TYPES
    yearFrom: int | None = None
    yearTo: int | None = None
    fuels: list[str] = Field(default_factory=list)
    maxOdometerKm: int | None = None
    excludeMakes: list[str] = Field(default_factory=list)
    excludeModels: list[str] = Field(default_factory=list)
    excludeFuels: list[str] = Field(default_factory=list)
    excludeLocations: list[str] = Field(default_factory=list)  # state code or city, as listings write it
    requireRunsAndDrives: bool = False  # refuse lots the listing does not confirm as running
    unsupported: list[str] = Field(default_factory=list)  # wishes no field can express: recorded, NOT applied
    budgetGelTetri: int | None = None  # ceiling on landed cost the user named
    quantity: int = 1
    horizon: Literal["now", "watch"] = "now"
    excludeDamage: list[str] = Field(default_factory=list)  # DAMAGE_CODES the user refuses
    excludeSalvage: bool = False
    excludeAirbagsDeployed: bool = False
    prefs: SoftPrefs = Field(default_factory=SoftPrefs)


class LotAssessment(BaseModel):
    """Everything code knows about one lot. The main agent sees this, never the raw text."""
    lot: Lot
    firewall: FirewallReport
    damage: DamageAssessment
    cost: CostBreakdown  # at the current price + one increment
    valueCeilingUsd: int  # highest bid that still leaves the personality's minimum margin
    landedCeilingUsd: int  # highest bid that keeps landed cost inside the limit
    safeCeilingUsd: int  # min of the two
    blocked: bool = False
    blockReasons: list[str] = Field(default_factory=list)


class Opportunity(BaseModel):
    lotId: str
    title: str
    score: float
    winProbability: float
    expectedPriceUsd: int
    expectedMarginGel: int  # margin if won at the expected price
    expectedProfitGel: int  # winProbability x expectedMarginGel
    capitalUsd: int  # what a bid reserves on the mandate
    roi: float
    maxBidUsd: int  # personality cap inside the safe ceiling
    confidence: Confidence
    riskFlags: list[str]
    reasons: list[str]
    blocked: bool = False
