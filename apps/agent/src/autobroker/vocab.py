"""Fixed vocabularies (brief 6.8). Mirror of packages/shared/vocab.ts; keep the two in step."""
from __future__ import annotations

PART_CODES = [
    "front_bumper", "rear_bumper", "hood", "fender_l", "fender_r", "headlight_l", "headlight_r",
    "radiator", "condenser", "radiator_support", "airbag_driver", "airbag_passenger", "windshield",
    "door_fl", "door_fr", "door_rl", "door_rr", "trunk_lid", "taillight_l", "taillight_r",
    "quarter_panel_l", "quarter_panel_r", "hybrid_battery", "wheel", "suspension_front",
    "suspension_rear",
]
JOB_CODES = [
    "paint_panel", "body_straighten_light", "body_straighten_heavy", "frame_pull", "airbag_reset",
    "mechanical_diag", "alignment", "hybrid_battery_swap",
]
DAMAGE_CODES = [
    "front_end", "rear_end", "side_left", "side_right", "rollover", "hail", "flood", "fire",
    "mechanical", "minor_dents", "vandalism",
]
FUELS = ["petrol", "diesel", "hybrid", "electric"]

# Panels that need paint after replace or repair.
PAINTED_PARTS = {
    "front_bumper", "rear_bumper", "hood", "fender_l", "fender_r", "door_fl", "door_fr",
    "door_rl", "door_rr", "trunk_lid", "quarter_panel_l", "quarter_panel_r",
}
# Welded panels: never bolted on, so "replace" means heavy body work instead of a part swap.
WELDED_PARTS = {"quarter_panel_l", "quarter_panel_r", "radiator_support"}

# Default parts per damage code as (part, action). Vision assessment refines this.
DAMAGE_TO_PARTS: dict[str, list[tuple[str, str]]] = {
    "front_end": [("front_bumper", "replace"), ("hood", "replace"), ("headlight_l", "replace"),
                  ("headlight_r", "replace"), ("radiator", "replace"), ("condenser", "replace"),
                  ("radiator_support", "repair"), ("fender_l", "repair")],
    "rear_end": [("rear_bumper", "replace"), ("trunk_lid", "replace"), ("taillight_l", "replace"),
                 ("taillight_r", "replace"), ("quarter_panel_l", "repair")],
    "side_left": [("door_fl", "replace"), ("door_rl", "repair"), ("fender_l", "replace"),
                  ("quarter_panel_l", "repair")],
    "side_right": [("door_fr", "replace"), ("door_rr", "repair"), ("fender_r", "replace"),
                   ("quarter_panel_r", "repair")],
    "rollover": [("hood", "replace"), ("windshield", "replace"), ("door_fl", "replace"),
                 ("door_fr", "replace"), ("fender_l", "replace"), ("fender_r", "replace"),
                 ("trunk_lid", "repair"), ("quarter_panel_l", "repair"), ("quarter_panel_r", "repair")],
    "hail": [("hood", "paint"), ("trunk_lid", "paint"), ("fender_l", "paint"), ("fender_r", "paint")],
    "minor_dents": [("door_fl", "paint"), ("fender_l", "paint")],
    "vandalism": [("windshield", "replace"), ("door_fl", "paint"), ("hood", "paint")],
    "mechanical": [],
    "flood": [],
    "fire": [],
}
# Extra jobs a damage code always brings.
DAMAGE_TO_JOBS: dict[str, list[str]] = {
    "front_end": ["alignment"],
    "rear_end": [],
    "side_left": ["alignment"],
    "side_right": ["alignment"],
    "rollover": ["frame_pull", "alignment"],
    "mechanical": ["mechanical_diag"],
    "flood": ["mechanical_diag"],
    "fire": ["mechanical_diag"],
}
# Damage that cannot be priced from a parts list. Cost confidence drops to "low".
UNPRICEABLE_DAMAGE = {"flood", "fire", "mechanical"}

# Georgian (and common Latin) words for parts, used to resolve free text to PART_CODES.
# Keys are already normalized (see normalize.py): lowercase Latin transliteration.
PART_SYNONYMS: dict[str, list[str]] = {
    "front_bumper": ["tsina bamperi", "bamperi tsina", "front bumper", "wina bamperi"],
    "rear_bumper": ["ukana bamperi", "bamperi ukana", "rear bumper"],
    "hood": ["kapoti", "hood", "kaputi", "bonnet"],
    "fender_l": ["marcxena frta", "martskhena prta", "left fender", "krilo martskhena", "left wing"],
    "fender_r": ["marjvena prta", "right fender", "krilo marjvena", "right wing"],
    "headlight_l": ["martskhena pari", "left headlight", "pari tsina martskhena", "left head lamp", "left front light"],
    "headlight_r": ["marjvena pari", "right headlight", "pari tsina marjvena", "right head lamp", "right front light"],
    "radiator": ["radiatori", "radiator", "tsqlis radiatori"],
    "condenser": ["kondentsioneris radiatori", "condenser", "kondensatori", "ac condenser", "air conditioning condenser"],
    "radiator_support": ["televizori", "radiator support", "tsina paneli"],
    "airbag_driver": ["mdzgholis airbagi", "sachis airbagi", "driver airbag", "usaprtkhoebis baligi", "steering wheel airbag"],
    "airbag_passenger": ["mgzavris airbagi", "passenger airbag", "torpedos airbagi"],
    "windshield": ["saqare mina", "tsina mina", "windshield", "lobovoi", "windscreen", "front glass"],
    "door_fl": ["tsina martskhena kari", "front left door", "driver door", "driver side front door"],
    "door_fr": ["tsina marjvena kari", "front right door", "passenger side front door"],
    "door_rl": ["ukana martskhena kari", "rear left door"],
    "door_rr": ["ukana marjvena kari", "rear right door"],
    "trunk_lid": ["sabargulis kari", "bagazhniki", "trunk lid", "sabarguli", "boot lid", "tailgate"],
    "taillight_l": ["ukana martskhena pari", "left taillight", "stopi martskhena", "left tail lamp", "left rear light"],
    "taillight_r": ["ukana marjvena pari", "right taillight", "stopi marjvena", "right tail lamp", "right rear light"],
    "quarter_panel_l": ["ukana martskhena prta", "left quarter panel"],
    "quarter_panel_r": ["ukana marjvena prta", "right quarter panel"],
    "hybrid_battery": ["hibridis batarea", "hibridis akumulatori", "hybrid battery", "batarea"],
    "wheel": ["diski", "borbali", "wheel", "saburavi"],
    "suspension_front": ["tsina savali natsili", "tsina amortizatori", "front suspension", "front shock absorber", "front strut"],
    "suspension_rear": ["ukana savali natsili", "ukana amortizatori", "rear suspension", "rear shock absorber", "rear strut"],
}

CONFIDENCE_ORDER = {"low": 0, "medium": 1, "high": 2}
