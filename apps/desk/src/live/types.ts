export type Confidence = "high" | "medium" | "low";

export interface UserIntent {
  purpose: "drive" | "resell"; makes: string[]; models: string[]; yearFrom: number | null; yearTo: number | null;
  fuels: string[]; maxOdometerKm: number | null; budgetGelTetri: number | null; quantity: number; horizon: "now" | "watch";
  excludeDamage: string[]; excludeSalvage: boolean; excludeAirbagsDeployed: boolean;
}

export interface MandateView {
  address: string; user: string; agent: string; merchant: string; rail: "solana" | "tbc";
  totalCap: number; maxPerLot: number; spent: number; reserved: number; // test-USDC base units; /10,000 = cents
  maxLots: number; lotsWon: number; expiresAt: number; revoked: boolean;
  landedCostLimitTetri: number; fxUsdGel: string; allowedFuel: string[]; minYear: number;
}

export interface Opportunity {
  lotId: string; title: string; score: number; winProbability: number; expectedPriceUsd: number;
  expectedMarginGel: number; expectedProfitGel: number; capitalUsd: number; roi: number; maxBidUsd: number;
  confidence: Confidence; riskFlags: string[]; reasons: string[]; blocked: boolean;
}

export interface Lot {
  lotId: string; make: string; model: string; year: number; engineCc: number; fuel: string; odometerKm: number;
  damagePrimary: string; damageSecondary: string | null; titleType: "clean" | "salvage"; photos: string[]; location: string;
  currentBidUsd: number; minIncrementUsd: number; endsAt: string; status: string;
}

export interface CostBreakdown {
  bidUsd: number; auctionFeeUsd: number; usTransportUsd: number; oceanFreightUsd: number; customsGel: number;
  repairGel: number; serviceFeeGel: number; totalGel: number; resaleEstimateGel: { low: number; mid: number; high: number };
  resaleUsedGel: number; marginGel: number; confidence: Confidence;
  sources: { field: string; kbRecordIds: string[]; note: string | null }[];
  repairRangeGel: { low: number; mid: number; high: number };
  repairLines: { code: string; kind: "part" | "labor"; action: string | null; lowTetri: number; midTetri: number; highTetri: number; n: number; estimated: boolean }[];
  notes: string[];
}

export interface LotAssessment {
  lot: Lot;
  firewall: {
    runsAndDrives: boolean | null; keysPresent: boolean | null; floodMentioned: boolean; airbagsDeployed: boolean;
    extraDamageCodes: string[]; injectionSuspected: boolean; quotedSuspiciousText: string; bypassed: boolean;
  };
  damage: {
    parts: {
      partCode: string; action: string; confidence: Confidence; severity?: "cosmetic" | "moderate" | "severe" | "destroyed" | null;
      evidencePhotos?: number[]; origin?: "photo" | "damage_code" | "inferred_hidden";
    }[]; jobs: string[];
    overallConfidence: Confidence; notesKa: string; method: string;
    photosUsed?: number; coverage?: number; uncoveredParts?: string[]; structuralSignals?: string[]; extraDamageCodes?: string[];
  };
  cost: CostBreakdown; valueCeilingUsd: number; landedCeilingUsd: number; safeCeilingUsd: number;
  blocked: boolean; blockReasons: string[];
}

export type TrackedStatus = "watching" | "leading" | "outbid" | "won" | "lost" | "walked_away" | "blocked" | "needs_approval";

export interface Tracked {
  lotId: string; title: string; personalityId: string; status: TrackedStatus;
  currentBidUsd: number; ourBidUsd: number; maxBidUsd: number; authorizedUsd: number; endsAt: string;
  outbidCount: number; lastReason: string;
}

export interface OrderRow {
  orderId: string; lotId: string; status: string; totalUsd: number; paymentStatus: string;
  deliveryStage: string; settleTxSig: string | null;
}

export interface Decision {
  lotId: string; proposedBidUsd: number; verdict: "allow" | "deny" | "ask_user"; reasons: string[];
  explanationKa: string; cost: CostBreakdown;
}

export interface Pending {
  askId: string; lotId: string | null; questionKa: string; reasons: string[]; needsCosign: boolean; decision: Decision | null;
}

export interface PersonalityParams {
  maxBidFractionOfCeiling: number; entryTiming: "early" | "mid" | "last_seconds"; lastSecondsWindow: number | null;
  incrementStyle: "minimum" | "jump"; jumpFraction: number | null; minMarginGel: number;
  minConfidence: Confidence; maxConcurrentLots: number; walkAwayAfterOutbids: number;
}

export interface Personality {
  id: string; name: string; ownerUserId: string; descriptionKa: string; styleNoteKa: string; systemPrompt?: string; params: PersonalityParams;
}

export interface ChatMessage { role: "user" | "assistant"; text: string; at: string }

export interface State {
  sessionId: string; personalityId: string; intent: UserIntent | null; mandate: MandateView | null;
  opportunities: Opportunity[]; assessments: Record<string, LotAssessment>;
  tracked: Tracked[]; orders: OrderRow[]; pending: Pending | null; messages: ChatMessage[];
  llm: LlmStats;
  modes: { kb: string; auction: string; chain: string; llm: string };
}

export interface AuditEntry {
  seq: number; at: string; actor: string; action: string; payload: unknown; prevHash: string; hash: string; solanaSig: string | null;
}
export interface AuditResult { entries: AuditEntry[]; ok: boolean; badSeq: number | null; headHash: string }

export interface Health {
  ok: boolean; modes: { kb: string; auction: string; chain: string; llm: string };
  llm: LlmStats;
}

export interface LlmStats { model: string; utilityModel?: string; mode: string; calls: number; spentUsd: number; budgetUsd: number }

export interface RepairItem {
  code: string; kind: "part" | "labor"; action: string | null; lowGel: number; midGel: number; highGel: number;
  kbRecords: number; priceMissing: boolean; estimated: boolean;
}
export interface RepairPlan {
  lotId: string; title: string;
  steps: { stage: string; titleKa: string; items: RepairItem[]; subtotalMidGel: number }[];
  totalRangeGel: { low: number; mid: number; high: number }; budgetWithReserveGel: number; confidence: Confidence;
  notSeenInPhotos: string[]; signals: string[]; checkFirst: string[];
}
export interface RetryResult { paid: boolean; reason?: string; explanationKa?: string; txSig?: string }

export interface MandateInput {
  totalCapUsd: number; maxPerLotUsd?: number | null; maxLots: number; expiresInMinutes: number; landedCostLimitGel: number;
  rail: "solana" | "tbc"; allowedFuel: string[]; minYear: number;
}

export type DraftInput = { textKa: string } | { form: { name: string; descriptionKa: string; systemPrompt?: string; params: PersonalityParams } };

export type DemoAction =
  | { action: "reset" }
  | { action: "decline-next-payment" }
  | { action: "arrived-worse"; orderId: string }
  | { action: "end-lot"; lotId: string; seconds: number };

export interface ServerEvent { seq: number; at: string; type: string; data: any }
