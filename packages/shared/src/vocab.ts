// Fixed vocabularies (PROJECT_BRIEF §6.8). One list each, used by the scraper, the KB, the
// agent and the auction, so that joins work. Python mirror: python/autobroker_shared/vocab.py.
// Change both together and run `pnpm --filter @autobroker/shared gen:fixture`.

export const PART_CODES = [
  "front_bumper", "rear_bumper", "hood", "fender_l", "fender_r", "headlight_l", "headlight_r",
  "radiator", "condenser", "radiator_support", "airbag_driver", "airbag_passenger", "windshield",
  "door_fl", "door_fr", "door_rl", "door_rr", "trunk_lid", "taillight_l", "taillight_r",
  "quarter_panel_l", "quarter_panel_r", "hybrid_battery", "wheel", "suspension_front",
  "suspension_rear",
] as const;
export type PartCode = (typeof PART_CODES)[number];

export const JOB_CODES = [
  "paint_panel", "body_straighten_light", "body_straighten_heavy", "frame_pull", "airbag_reset",
  "mechanical_diag", "alignment", "hybrid_battery_swap",
] as const;
export type JobCode = (typeof JOB_CODES)[number];

export const DAMAGE_CODES = [
  "front_end", "rear_end", "side_left", "side_right", "rollover", "hail", "flood", "fire",
  "mechanical", "minor_dents", "vandalism",
] as const;
export type DamageCode = (typeof DAMAGE_CODES)[number];

export const FUELS = ["petrol", "diesel", "hybrid", "electric"] as const;
export type Fuel = (typeof FUELS)[number];

export const PART_CONDITIONS = ["new", "used", "aftermarket"] as const;
export type PartCondition = (typeof PART_CONDITIONS)[number];

/** Default parts per damage code. The agent refines this per lot with vision (brief §10.3). */
export const DAMAGE_TO_PARTS: Record<DamageCode, readonly PartCode[]> = {
  front_end: ["front_bumper", "hood", "headlight_l", "headlight_r", "radiator", "condenser",
              "radiator_support", "fender_l", "fender_r"],
  rear_end: ["rear_bumper", "trunk_lid", "taillight_l", "taillight_r", "quarter_panel_l",
             "quarter_panel_r"],
  side_left: ["door_fl", "door_rl", "fender_l", "quarter_panel_l"],
  side_right: ["door_fr", "door_rr", "fender_r", "quarter_panel_r"],
  rollover: ["windshield", "hood", "airbag_driver", "airbag_passenger", "door_fl", "door_fr",
             "door_rl", "door_rr"],
  hail: ["hood", "trunk_lid", "windshield"],
  flood: [],
  fire: [],
  mechanical: [],
  minor_dents: [],
  vandalism: ["windshield"],
};

/** Default repair jobs per damage code, on top of replacing the parts above. */
export const DAMAGE_TO_JOBS: Record<DamageCode, readonly JobCode[]> = {
  front_end: ["body_straighten_heavy", "paint_panel", "alignment", "airbag_reset"],
  rear_end: ["body_straighten_heavy", "paint_panel"],
  side_left: ["body_straighten_light", "paint_panel"],
  side_right: ["body_straighten_light", "paint_panel"],
  rollover: ["frame_pull", "body_straighten_heavy", "paint_panel", "airbag_reset", "alignment"],
  hail: ["body_straighten_light", "paint_panel"],
  flood: ["mechanical_diag"],
  fire: ["mechanical_diag"],
  mechanical: ["mechanical_diag"],
  minor_dents: ["body_straighten_light", "paint_panel"],
  vandalism: ["paint_panel"],
};

const has = <T extends string>(list: readonly T[]) => (x: string): x is T =>
  (list as readonly string[]).includes(x);
export const isPartCode = has(PART_CODES);
export const isJobCode = has(JOB_CODES);
export const isDamageCode = has(DAMAGE_CODES);
export const isFuel = has(FUELS);
