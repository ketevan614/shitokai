"""Fixed vocabularies (PROJECT_BRIEF §6.8). Mirror of packages/shared/src/vocab.ts.

Change both together; tests/test_shared.py checks this file against the TS-generated fixture.
"""
from typing import Literal, get_args

PartCode = Literal[
    "front_bumper", "rear_bumper", "hood", "fender_l", "fender_r", "headlight_l", "headlight_r",
    "radiator", "condenser", "radiator_support", "airbag_driver", "airbag_passenger", "windshield",
    "door_fl", "door_fr", "door_rl", "door_rr", "trunk_lid", "taillight_l", "taillight_r",
    "quarter_panel_l", "quarter_panel_r", "hybrid_battery", "wheel", "suspension_front",
    "suspension_rear",
]
JobCode = Literal[
    "paint_panel", "body_straighten_light", "body_straighten_heavy", "frame_pull", "airbag_reset",
    "mechanical_diag", "alignment", "hybrid_battery_swap",
]
DamageCode = Literal[
    "front_end", "rear_end", "side_left", "side_right", "rollover", "hail", "flood", "fire",
    "mechanical", "minor_dents", "vandalism",
]
Fuel = Literal["petrol", "diesel", "hybrid", "electric"]
PartCondition = Literal["new", "used", "aftermarket"]

PART_CODES: tuple[str, ...] = get_args(PartCode)
JOB_CODES: tuple[str, ...] = get_args(JobCode)
DAMAGE_CODES: tuple[str, ...] = get_args(DamageCode)
FUELS: tuple[str, ...] = get_args(Fuel)
PART_CONDITIONS: tuple[str, ...] = get_args(PartCondition)

# Default parts per damage code. The agent refines this per lot with vision (brief §10.3).
DAMAGE_TO_PARTS: dict[str, tuple[str, ...]] = {
    "front_end": ("front_bumper", "hood", "headlight_l", "headlight_r", "radiator", "condenser",
                  "radiator_support", "fender_l", "fender_r"),
    "rear_end": ("rear_bumper", "trunk_lid", "taillight_l", "taillight_r", "quarter_panel_l",
                 "quarter_panel_r"),
    "side_left": ("door_fl", "door_rl", "fender_l", "quarter_panel_l"),
    "side_right": ("door_fr", "door_rr", "fender_r", "quarter_panel_r"),
    "rollover": ("windshield", "hood", "airbag_driver", "airbag_passenger", "door_fl", "door_fr",
                 "door_rl", "door_rr"),
    "hail": ("hood", "trunk_lid", "windshield"),
    "flood": (),
    "fire": (),
    "mechanical": (),
    "minor_dents": (),
    "vandalism": ("windshield",),
}

# Default repair jobs per damage code, on top of replacing the parts above.
DAMAGE_TO_JOBS: dict[str, tuple[str, ...]] = {
    "front_end": ("body_straighten_heavy", "paint_panel", "alignment", "airbag_reset"),
    "rear_end": ("body_straighten_heavy", "paint_panel"),
    "side_left": ("body_straighten_light", "paint_panel"),
    "side_right": ("body_straighten_light", "paint_panel"),
    "rollover": ("frame_pull", "body_straighten_heavy", "paint_panel", "airbag_reset", "alignment"),
    "hail": ("body_straighten_light", "paint_panel"),
    "flood": ("mechanical_diag",),
    "fire": ("mechanical_diag",),
    "mechanical": ("mechanical_diag",),
    "minor_dents": ("body_straighten_light", "paint_panel"),
    "vandalism": ("paint_panel",),
}


def is_part_code(x: str) -> bool:
    return x in PART_CODES


def is_job_code(x: str) -> bool:
    return x in JOB_CODES


def is_damage_code(x: str) -> bool:
    return x in DAMAGE_CODES
