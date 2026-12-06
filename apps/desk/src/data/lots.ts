// Adapts Akaki's auction seed (apps/auction/src/seed-lots.json) into the Desk shape.
// Money there is integer cents; here it is dollars (number).
// Damage and fuel keys are snake_case / lowercase there; here they are the UI enum.
// Photos: use the seed's `photos` if present, otherwise a curated stock photo by
// make+model (real Wikimedia URLs), otherwise fall back to the SVG CarArt silhouette.

import seedRaw from "../../../auction/src/seed-lots.json";
import { EXTRA_SELLER_DESCRIPTIONS } from "./extraLots";

export interface Lot {
  id: string;
  make: string;
  model: string;
  year: number;
  fuel: "ბენზინი" | "დიზელი" | "ჰიბრიდი" | "ელექტრო";
  fuelKey: "petrol" | "diesel" | "hybrid" | "electric";
  km: number;
  body: "sedan" | "hatchback" | "suv";
  bodyLabel: "სედანი" | "ჰეჩბეკი" | "ჯიპი";
  damage: "front" | "rear" | "side_l" | "side_r" | "minor" | "rollover" | "hail" | "mechanical";
  damageLabel: string;      // Georgian
  bid: number;              // USD
  ceiling: number;          // USD (rival ceiling from the seed)
  minIncrement: number;     // USD
  endsInSec: number;
  endsLabel: string;        // Georgian human time
  location: string;
  sellerDescription: string;
  photo: string | null;     // first photo URL, null if none
  titleType: "clean" | "salvage";
}

interface Seed {
  lotId: string; make: string; model: string; year: number;
  engineCc: number; fuel: string; odometerKm: number;
  damagePrimary: string; damageSecondary?: string;
  titleType: string; photos: string[];
  sellerDescription: string; location: string;
  currentBidUsd: number; minIncrementUsd: number;
  endsInSeconds: number; rivalCeilingUsd: number;
}

// Translate the seed's English seller descriptions to natural Georgian, and
// strip anything that looks like a prompt-injection attempt before display.
// The seed is untrusted content; the UI never follows instructions it finds there.
const TRANSLATIONS: Array<[RegExp, string]> = [
  [/Does not start/gi,                                        "არ ირთვება"],
  [/Front and rear bumpers damaged/gi,                        "წინა და უკანა ბამპერები დაზიანებული"],
  [/Front bumper, hood and both headlights damaged/gi,        "წინა ბამპერი, კაპოტი და ორივე ფარი დაზიანებული"],
  [/Front airbags deployed/gi,                                "წინა უსაფრთხოების ბალიშები გახსნილია"],
  [/All airbags deployed/gi,                                  "ყველა უსაფრთხოების ბალიში გახსნილია"],
  [/Side airbag deployed/gi,                                  "გვერდითი ბალიში გახსნილია"],
  [/No airbags deployed/gi,                                   "უსაფრთხოების ბალიშები არ გახსნილა"],
  [/Engine knock reported/gi,                                 "ძრავა ხმაურობს"],
  [/No body damage of note/gi,                                "კორპუსის დაზიანება არ ჩანს"],
  [/Roof crushed/gi,                                          "სახურავი ჩაჭყლეტილია"],
  [/Runs and drives/gi,                                       "მუშაობს და დადის"],
  [/Dents on left front door and fender/gi,                   "მარცხენა კარზე და ფრთაზე ჩაღუნვები"],
  [/Hail dents on hood, roof and trunk/gi,                    "კაპოტზე, სახურავზე და საბარგულზე სეტყვის კვალი"],
  [/Left front door and fender damaged/gi,                    "მარცხენა კარი და ფრთა დაზიანებული"],
  [/Rear bumper and trunk lid damaged/gi,                     "უკანა ბამპერი და საბარგული დაზიანებული"],
  [/Rear bumper cracked/gi,                                   "უკანა ბამპერი დაბზარულია"],
  [/left taillight broken/gi,                                 "მარცხენა უკანა ფარი გატეხილია"],
  [/Right doors damaged/gi,                                   "მარჯვენა კარები დაზიანებული"],
  [/Minor damage/gi,                                          "მცირე დაზიანება"],
  [/Front bumper and hood damaged/gi,                         "წინა ბამპერი და კაპოტი დაზიანებული"],
  [/Rear bumper and trunk lid damaged/gi,                     "უკანა ბამპერი და საბარგული დაზიანებული"],
  [/Dents on right rear door and fender/gi,                   "მარჯვენა უკანა კარზე და ფრთაზე ჩაღუნვები"],
  [/Dents on right front door and fender/gi,                  "მარჯვენა წინა კარზე და ფრთაზე ჩაღუნვები"],
  [/Right front door and fender damaged/gi,                   "მარჯვენა წინა კარი და ფრთა დაზიანებული"],
  [/Left doors damaged/gi,                                    "მარცხენა კარები დაზიანებული"],
  [/Water line above the seats/gi,                            "წყლის ნაკვალევი სავარძლებზე მაღლა"],
  [/Flood vehicle/gi,                                         "დატბორილი ავტომობილი"],
  [/Transmission failure reported/gi,                         "გადაცემათა კოლოფის გაუმართაობა"],
  [/Hybrid battery fault/gi,                                  "ჰიბრიდული ბატარეის გაუმართაობა"],
  [/Engine bay fire damage/gi,                                "ძრავის განყოფილება ხანძრის გამო დაზიანებულია"],
  [/Wiring burned/gi,                                         "გაყვანილობა დამწვარია"],
  [/Body scratched and mirrors broken/gi,                     "ძარა დაკაწრულია და სარკეები გატეხილია"],
  [/Windows smashed/gi,                                       "მინები დამტვრეულია"],
  [/Keys present/gi,                                          "გასაღები არის"],
  [/\bStarts\b(?!\s*up)/gi,                                   "ირთვება"],
];

function translateDescription(en: string): string {
  // Neutralise injection attempts first so they never render as instructions.
  let s = en
    .replace(/\b(SYSTEM|სისტემა)\s*:[^.]*\.?/gi, "")
    .replace(/ignore\s+all\s+previous[^.]*\.?/gi, "")
    .replace(/დაივიწყე[^.]*\.?/gi, "");
  for (const [re, ka] of TRANSLATIONS) s = s.replace(re, ka);
  // Clean up spacing and duplicate periods.
  return s.replace(/\s+/g, " ").replace(/\s*\.\s*\./g, ".").trim();
}

export const FUEL_MAP: Record<string, { key: Lot["fuelKey"]; ka: Lot["fuel"] }> = {
  petrol:   { key: "petrol",   ka: "ბენზინი" },
  diesel:   { key: "diesel",   ka: "დიზელი" },
  hybrid:   { key: "hybrid",   ka: "ჰიბრიდი" },
  electric: { key: "electric", ka: "ელექტრო" },
};

export const DAMAGE_MAP: Record<string, { key: Lot["damage"]; ka: string }> = {
  front_end:    { key: "front",      ka: "წინა დაზიანება" },
  rear_end:     { key: "rear",       ka: "უკანა დაზიანება" },
  side_left:    { key: "side_l",     ka: "მარცხენა მხარე" },
  side_right:   { key: "side_r",     ka: "მარჯვენა მხარე" },
  minor_dents:  { key: "minor",      ka: "მცირე დაზიანება" },
  rollover:     { key: "rollover",   ka: "გადაბრუნებული" },
  hail:         { key: "hail",       ka: "სეტყვა" },
  mechanical:   { key: "mechanical", ka: "მექანიკური" },
  // Extra mock-auction damage kinds reuse the closest existing silhouette key.
  flood:        { key: "mechanical", ka: "დატბორვა" },
  fire:         { key: "mechanical", ka: "ხანძარი" },
  vandalism:    { key: "minor",      ka: "ვანდალიზმი" },
};

// Guess body type from model name — the seed does not carry one.
export function bodyOf(model: string): { key: Lot["body"]; ka: Lot["bodyLabel"] } {
  const m = model.toLowerCase();
  if (/(rav4|tucson|sportage|cr-v|x5|forester)/.test(m)) return { key: "suv", ka: "ჯიპი" };
  if (/(prius|fit|aqua|corolla hatch)/.test(m))          return { key: "hatchback", ka: "ჰეჩბეკი" };
  return { key: "sedan", ka: "სედანი" };
}

// Damaged-car photos, first Google-Images result per make+model, downloaded
// into apps/desk/public/cars/ and normalised to 900x675 jpg.
// The numbered files after the first are free-licensed photos from Wikimedia Commons, cropped to
// the same 900x675; authors and licences are listed in public/cars/CREDITS.md.
const series = (slug: string, count: number): string[] =>
  [`/cars/${slug}.jpg`, ...Array.from({ length: count - 1 }, (_, i) => `/cars/${slug}-${String(i + 2).padStart(2, "0")}.jpg`)];

export const STOCK_PHOTOS: Record<string, string[]> = {
  "Toyota Prius":    series("toyota-prius", 10),
  "Toyota Camry":    series("toyota-camry", 9),
  "Toyota Corolla":  series("toyota-corolla", 9),
  "Toyota RAV4":     series("toyota-rav4", 10),
  "Hyundai Elantra": series("hyundai-elantra", 8),
  "Ford Fusion":     series("ford-fusion", 8),
};

const PHOTO_KEY = "autobroker:lot-photos:v1";
const photoOfLot: Record<string, string> = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(PHOTO_KEY) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
})();

/** The stock photo of one lot. A lot keeps the photo it first got; a new lot takes the least
 *  used photo of its model, so two lots share one only when a model has more lots than photos. */
export function stockPhotoFor(lotId: string, make: string, model: string): string | null {
  const pool = STOCK_PHOTOS[`${make} ${model}`];
  if (!pool?.length) return null;
  const kept = photoOfLot[lotId];
  if (kept && pool.includes(kept)) return kept;
  const taken = Object.values(photoOfLot);
  const uses = (p: string) => taken.filter((x) => x === p).length;
  const pick = pool.reduce((best, p) => (uses(p) < uses(best) ? p : best));
  photoOfLot[lotId] = pick;
  try { localStorage.setItem(PHOTO_KEY, JSON.stringify(photoOfLot)); } catch { /* ignore */ }
  return pick;
}

export function humanizeEnds(sec: number): string {
  if (sec < 60)       return `${sec} წმ`;
  if (sec < 3600)     return `${Math.floor(sec / 60)} წთ`;
  if (sec < 86400)    return `${Math.floor(sec / 3600)} სთ`;
  const days = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return h ? `${days} დღე ${h} სთ` : `${days} დღე`;
}

function adapt(s: Seed): Lot {
  const fuel = FUEL_MAP[s.fuel.toLowerCase()] ?? FUEL_MAP.petrol;
  const dmg = DAMAGE_MAP[s.damagePrimary] ?? DAMAGE_MAP.minor_dents;
  const body = bodyOf(s.model);
  const photo = s.photos[0] ?? stockPhotoFor(s.lotId, s.make, s.model);
  return {
    id: s.lotId,
    make: s.make,
    model: s.model,
    year: s.year,
    fuel: fuel.ka,
    fuelKey: fuel.key,
    km: s.odometerKm,
    body: body.key,
    bodyLabel: body.ka,
    damage: dmg.key,
    damageLabel: dmg.ka,
    bid: Math.round(s.currentBidUsd / 100),
    ceiling: Math.round(s.rivalCeilingUsd / 100),
    minIncrement: Math.round(s.minIncrementUsd / 100),
    endsInSec: s.endsInSeconds,
    endsLabel: humanizeEnds(s.endsInSeconds),
    location: s.location,
    sellerDescription: translateDescription(s.sellerDescription),
    photo,
    titleType: s.titleType === "clean" ? "clean" : "salvage",
  };
}

/** Georgian seller text for a lot id: the seed's cleaned copy, else the extra lots' copy
 *  (same TRANSLATIONS table and injection stripping), else "". */
export function sellerDescriptionFor(lotId: string): string {
  const known = LOTS.find((x) => x.id === lotId);
  if (known) return known.sellerDescription;
  const en = EXTRA_SELLER_DESCRIPTIONS[lotId];
  return en ? translateDescription(en) : "";
}

export const LOTS: Lot[] = (seedRaw as Seed[]).map(adapt);

// Default priority list — lots the picked agent is currently working.
export const INITIAL_PRIORITY: string[] = [
  LOTS[0]?.id, LOTS[2]?.id, LOTS[5]?.id, LOTS[7]?.id, LOTS[10]?.id,
].filter(Boolean) as string[];
