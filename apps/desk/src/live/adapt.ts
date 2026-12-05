// Turns the agent API's shapes into the ones the Desk screens were designed around.
import { DAMAGE_MAP, FUEL_MAP, LOTS, STOCK_PHOTOS, bodyOf, humanizeEnds, sellerDescriptionFor, type Lot } from "../data/lots";
import type { AgentStats } from "../data/agents";
import type { Lot as ApiLot, LotAssessment, PersonalityParams, State } from "./types";

/** Time left as the row shows it: mm:ss inside the last hour, coarser before that. */
export function endsLabel(sec: number): string {
  if (sec <= 0) return "დასრულდა";
  if (sec >= 3600) return humanizeEnds(sec);
  return `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
}

/** A live auction lot in the Desk's shape. The seller's text and the photo come from the Desk's
 *  own cleaned-up copy (data/lots.ts): the agent API never returns the seller's free text. */
export function toDeskLot(l: ApiLot, now: number): Lot {
  const known = LOTS.find((x) => x.id === l.lotId);
  const fuel = FUEL_MAP[l.fuel.toLowerCase()] ?? FUEL_MAP.petrol;
  const dmg = DAMAGE_MAP[l.damagePrimary] ?? DAMAGE_MAP.minor_dents;
  const body = bodyOf(l.model);
  const sec = Math.max(0, Math.round((Date.parse(l.endsAt) - now) / 1000));
  return {
    id: l.lotId, make: l.make, model: l.model, year: l.year,
    fuel: fuel.ka, fuelKey: fuel.key, km: l.odometerKm,
    body: body.key, bodyLabel: body.ka, damage: dmg.key, damageLabel: dmg.ka,
    bid: Math.round(l.currentBidUsd / 100), ceiling: known?.ceiling ?? 0,
    minIncrement: Math.round(l.minIncrementUsd / 100),
    endsInSec: l.status === "open" ? sec : 0, endsLabel: endsLabel(l.status === "open" ? sec : 0),
    location: l.location, sellerDescription: sellerDescriptionFor(l.lotId),
    photo: known?.photo ?? l.photos[0] ?? STOCK_PHOTOS[`${l.make} ${l.model}`] ?? null,
    titleType: l.titleType === "clean" ? "clean" : "salvage",
  };
}

/** USD to GEL as the agent itself converts: taken from an assessment when there is one. */
export function fxOf(state: State | null): number {
  const a: LotAssessment | undefined = state ? Object.values(state.assessments)[0] : undefined;
  if (a) {
    const c = a.cost;
    const usd = c.bidUsd + c.auctionFeeUsd + c.usTransportUsd + c.oceanFreightUsd;
    const gel = c.totalGel - c.customsGel - c.repairGel - c.serviceFeeGel;
    if (usd > 0 && gel > 0) return gel / usd;
  }
  return Number(state?.mandate?.fxUsdGel) || 2.72;
}

/** The three sliders of a custom strategy as the bidding parameters the agent runs on. */
export function paramsFromStats(s: AgentStats): PersonalityParams {
  const last = s.patience >= 4, jump = s.aggression >= 4;
  return {
    maxBidFractionOfCeiling: Math.min(1, 0.6 + s.risk * 0.08),
    entryTiming: last ? "last_seconds" : s.patience >= 2 ? "mid" : "early",
    lastSecondsWindow: last ? 15 : null,
    incrementStyle: jump ? "jump" : "minimum",
    jumpFraction: jump ? 0.3 : null,
    minMarginGel: (500 + (5 - s.risk) * 700) * 100,
    minConfidence: s.risk >= 4 ? "low" : s.risk >= 2 ? "medium" : "high",
    maxConcurrentLots: Math.max(1, s.aggression),
    walkAwayAfterOutbids: s.patience >= 4 ? 0 : 3 + s.patience * 2,
  };
}
