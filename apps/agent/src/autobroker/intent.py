"""The user's request as fixed fields. Plain code, no LLM, no I/O.

A chat instruction can become exactly three things, and nothing else:

1. Scope ("a Prius", "2018 or newer", "an SUV"): narrows which lots are searched. It is a wish,
   so naming a new one replaces the old one.
2. Exclusion ("anything but Ford", "no flood", "not from Texas"): a refusal. Applied at search,
   again at assessment and again at the policy check before any money is reserved. Exclusions
   accumulate: a follow-up instruction can add one but cannot drop one by leaving it out.
3. Soft preference ("prefer hybrids", "prefer low mileage"): changes the order among lots that
   already qualify. Never a limit, a ceiling or an eligibility rule (see strategy.score_lot).

The chat model sends a patch (set_intent); `apply_patch` validates every value against a fixed
vocabulary and merges it into the recorded intent. Omitted, null, empty, false and 0 all mean
"unchanged", so a model that fills in defaults cannot erase what the user said earlier. The only
ways to remove something are the explicit `clear` list and `reset`.
"""
from __future__ import annotations

import re
from typing import Any

from .models import FirewallReport, Lot, SoftPrefs, UserIntent
from .vocab import DAMAGE_CODES, FUELS

BODY_TYPES = ["sedan", "hatchback", "suv", "crossover", "wagon", "coupe", "pickup", "minivan", "van"]
MAX_ITEMS = 20
MAX_TEXT = 40

# tool field -> (kind, attribute, vocabulary or (min, max)). Kinds:
#   scope    list on the intent, replaced when given
#   exclude  list on the intent, added to when given
#   flag     exclusion switch, can only be turned on here
#   int      number on the intent
#   weight   0..1 on intent.prefs
#   prefer   list on intent.prefs, replaced when given
FIELDS: dict[str, tuple[str, str, Any]] = {
    "makes": ("scope", "makes", None),
    "models": ("scope", "models", None),
    "fuels": ("scope", "fuels", FUELS),
    "bodyTypes": ("scope", "bodyTypes", BODY_TYPES),
    "yearFrom": ("int", "yearFrom", (1980, 2100)),
    "yearTo": ("int", "yearTo", (1980, 2100)),
    "maxOdometerKm": ("int", "maxOdometerKm", (1, 2_000_000)),
    "budgetGel": ("int", "budgetGelTetri", (1, 10_000_000)),  # given in whole lari, stored in tetri
    "excludeMakes": ("exclude", "excludeMakes", None),
    "excludeModels": ("exclude", "excludeModels", None),
    "excludeFuels": ("exclude", "excludeFuels", FUELS),
    "excludeDamage": ("exclude", "excludeDamage", DAMAGE_CODES),
    "excludeLocations": ("exclude", "excludeLocations", None),
    "excludeSalvage": ("flag", "excludeSalvage", None),
    "excludeAirbagsDeployed": ("flag", "excludeAirbagsDeployed", None),
    "requireRunsAndDrives": ("flag", "requireRunsAndDrives", None),
    "preferLowMileage": ("weight", "lowMileage", None),
    "preferNewer": ("weight", "newer", None),
    "preferLightDamage": ("weight", "lightDamage", None),
    "preferCleanTitle": ("weight", "cleanTitle", None),
    "preferCheapRepair": ("weight", "cheapRepair", None),
    "preferRunsAndDrives": ("weight", "runsAndDrives", None),
    "preferMakes": ("prefer", "makes", None),
    "preferModels": ("prefer", "models", None),
    "preferFuels": ("prefer", "fuels", FUELS),
    "preferBodyTypes": ("prefer", "bodyTypes", BODY_TYPES),
}
CLEARABLE = [*FIELDS, "preferences", "unsupported"]
_ON_PREFS = ("weight", "prefer")


def key(text: str) -> str:
    """Comparison key for makes and models: "RAV-4", "rav 4" and "RAV4" are the same."""
    return re.sub(r"[^a-z0-9]", "", str(text).lower())


def _tokens(text: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", str(text).lower()))


def _clean_list(values: Any, vocab: list[str] | None) -> tuple[list[str], list[str]]:
    """(accepted, rejected). Free text is cut to plain short names; it is only ever compared."""
    good: list[str] = []
    bad: list[str] = []
    for v in values if isinstance(values, list) else []:
        if not isinstance(v, str):
            continue
        if vocab is not None:
            s = v.strip().lower()
            (good if s in vocab and s not in good else bad if s not in vocab else []).append(s[:MAX_TEXT])
            continue
        s = re.sub(r"[^\w .&-]", "", v).strip()[:MAX_TEXT]
        if s and key(s) and all(key(s) != key(x) for x in good):
            good.append(s)
    return good[:MAX_ITEMS], bad[:MAX_ITEMS]


def apply_patch(current: UserIntent | None, patch: dict) -> tuple[UserIntent, dict]:
    """Merge one set_intent call into the recorded intent. Returns the new intent and a report
    for the chat model: what changed, what was rejected and what contradicts an exclusion."""
    g = patch.get
    blank = UserIntent().model_dump()
    data = blank if current is None or g("reset") is True else current.model_dump()
    blank = UserIntent().model_dump()
    changed: list[str] = []
    ignored: list[str] = []

    def target(kind: str) -> dict:
        return data["prefs"] if kind in _ON_PREFS else data

    def put(name: str, kind: str, attr: str, value: Any) -> None:
        if target(kind)[attr] != value:
            target(kind)[attr] = value
            changed.append(name)

    for name in g("clear") or []:
        if name == "preferences":
            if data["prefs"] != blank["prefs"]:
                data["prefs"] = dict(blank["prefs"])
                changed.append(name)
        elif name == "unsupported":
            data["unsupported"] = []
        elif name in FIELDS:
            kind, attr, _ = FIELDS[name]
            put(name, kind, attr, (blank["prefs"] if kind in _ON_PREFS else blank)[attr])
        else:
            ignored.append(f"clear:{str(name)[:MAX_TEXT]}")

    if g("purpose") in ("drive", "resell"):
        put("purpose", "enum", "purpose", g("purpose"))
    if g("horizon") in ("now", "watch"):
        put("horizon", "enum", "horizon", g("horizon"))
    if isinstance(g("quantity"), int) and not isinstance(g("quantity"), bool) and g("quantity") >= 1:
        put("quantity", "int", "quantity", min(g("quantity"), 10))

    for name, (kind, attr, spec) in FIELDS.items():
        value = g(name)
        if value is None or value == [] or value == 0 or isinstance(value, bool) and kind != "flag":
            continue  # null, empty, false and 0 all mean "unchanged" (False == 0)
        if kind in ("scope", "exclude", "prefer"):
            good, bad = _clean_list(value, spec)
            ignored += [f"{name}:{b}" for b in bad]
            if kind == "exclude":
                have = target(kind)[attr]
                good = (have + [x for x in good if all(key(x) != key(h) for h in have)])[:MAX_ITEMS * 2]
            if good:
                put(name, kind, attr, good)
        elif kind == "flag":
            put(name, kind, attr, True)
        elif kind == "int":
            if isinstance(value, int) and spec[0] <= value <= spec[1]:
                put(name, kind, attr, value * 100 if name == "budgetGel" else value)
            else:
                ignored.append(f"{name}:{str(value)[:MAX_TEXT]}")
        elif kind == "weight":
            if isinstance(value, (int, float)) and value > 0:
                put(name, kind, attr, round(min(float(value), 1.0), 2))

    if isinstance(g("unsupported"), list) and g("unsupported"):
        data["unsupported"] = [str(s).strip()[:120] for s in g("unsupported") if str(s).strip()][:8]

    conflicts: list[str] = []
    if data["yearFrom"] and data["yearTo"] and data["yearFrom"] > data["yearTo"]:
        conflicts.append("yearFrom is after yearTo: no lot can match")
    for scope, excl in (("makes", "excludeMakes"), ("models", "excludeModels"), ("fuels", "excludeFuels")):
        both = [x for x in data[scope] if key(x) in {key(e) for e in data[excl]}]
        if both:
            conflicts.append(f"{', '.join(both)} is in {scope} and in {excl}: the exclusion wins until it is "
                             f"lifted with clear")

    intent = UserIntent.model_validate(data)
    return intent, {"intent": summary(intent), "changed": changed, "ignoredValues": ignored,
                    "conflicts": conflicts, "notApplied": intent.unsupported}


def summary(intent: UserIntent | None) -> dict:
    """What is recorded, under the same field names set_intent takes, without unset fields.
    budgetGel is in tetri here like every internal amount; agent.humanize shows it in lari."""
    if intent is None:
        return {}
    out: dict[str, Any] = {"purpose": intent.purpose, "quantity": intent.quantity, "horizon": intent.horizon}
    for name, (kind, attr, _) in FIELDS.items():
        value = getattr(intent.prefs if kind in _ON_PREFS else intent, attr)
        if value:
            out[name] = value
    if intent.unsupported:
        out["unsupported"] = intent.unsupported
    return out


def in_scope(lot: Lot, intent: UserIntent | None, body_type: str | None = None) -> bool:
    """Does the lot fall inside what the user asked to search? Scope narrows the search only."""
    i = intent
    if i is None:
        return True
    if i.yearFrom and lot.year < i.yearFrom or i.yearTo and lot.year > i.yearTo:
        return False
    if i.fuels and lot.fuel not in i.fuels:
        return False
    if i.maxOdometerKm and lot.odometerKm > i.maxOdometerKm:
        return False
    if i.makes and key(lot.make) not in {key(m) for m in i.makes}:
        return False
    if i.models and key(lot.model) not in {key(m) for m in i.models}:
        return False
    return not i.bodyTypes or (body_type or "").lower() in i.bodyTypes


def exclusion_hits(lot: Lot, intent: UserIntent | None, fw: FirewallReport | None = None,
                   extra_damage: list[str] | tuple[str, ...] = ()) -> list[str]:
    """Names of the user's exclusions this lot breaks. Without `fw` only the public listing is
    judged (the search step); with it, what the screened seller text and the photos add."""
    i = intent
    if i is None:
        return []
    hits: list[str] = []
    if key(lot.make) in {key(m) for m in i.excludeMakes}:
        hits.append("excludeMakes")
    if key(lot.model) in {key(m) for m in i.excludeModels}:
        hits.append("excludeModels")
    if lot.fuel in i.excludeFuels:
        hits.append("excludeFuels")
    place = _tokens(lot.location)
    if any(_tokens(x) and _tokens(x) <= place for x in i.excludeLocations):
        hits.append("excludeLocations")
    damage = {lot.damagePrimary, lot.damageSecondary, *extra_damage} - {None}
    if fw is not None:
        damage |= set(fw.extraDamageCodes) | ({"flood"} if fw.floodMentioned else set())
    if damage & set(i.excludeDamage):
        hits.append("excludeDamage")
    if i.excludeSalvage and lot.titleType == "salvage":
        hits.append("excludeSalvage")
    if fw is not None:
        if i.excludeAirbagsDeployed and fw.airbagsDeployed:
            hits.append("excludeAirbagsDeployed")
        if i.requireRunsAndDrives and fw.runsAndDrives is not True:
            hits.append("requireRunsAndDrives")  # not stated counts as not confirmed
    return hits


def tool_properties() -> dict:
    """JSON schema properties of set_intent, built from the same table that validates them."""
    names = {"type": "array", "items": {"type": "string"}}
    weight = {"type": "number", "description": "0..1, how much the user cares; 1 = clearly stated"}
    described = {
        "makes": "Search only these makes (English names). Replaces the earlier list.",
        "models": "Search only these models (English names). Replaces the earlier list.",
        "fuels": "Search only these fuel types.",
        "bodyTypes": "Search only these body types.",
        "yearFrom": "Oldest model year", "yearTo": "Newest model year",
        "maxOdometerKm": "Mileage ceiling in km",
        "budgetGel": "Ceiling on the full landed cost in whole lari (what the user can spend in total)",
        "excludeMakes": "Makes the user refuses ('anything but Ford'). Added to the recorded ones.",
        "excludeModels": "Models the user refuses. Added to the recorded ones.",
        "excludeFuels": "Fuel types the user refuses. Added to the recorded ones.",
        "excludeDamage": "Damage types the user refuses, e.g. flood. Added to the recorded ones.",
        "excludeLocations": "US state codes or cities to avoid, as listings write them, e.g. TX or Houston.",
        "excludeSalvage": "true = refuse salvage titles",
        "excludeAirbagsDeployed": "true = refuse cars whose airbags deployed",
        "requireRunsAndDrives": "true = refuse cars the listing does not confirm as running and driving",
        "preferMakes": "Soft: rank these makes higher", "preferModels": "Soft: rank these models higher",
        "preferFuels": "Soft: rank these fuel types higher", "preferBodyTypes": "Soft: rank these body types higher",
        "preferLowMileage": "Soft", "preferNewer": "Soft", "preferLightDamage": "Soft: cosmetic damage first",
        "preferCleanTitle": "Soft", "preferCheapRepair": "Soft: small repair bill relative to the car's value",
        "preferRunsAndDrives": "Soft: listing confirms it runs and drives",
    }
    props: dict[str, dict] = {
        "purpose": {"type": "string", "enum": ["drive", "resell"],
                    "description": "drive = the user keeps the car (hidden-damage risk weighs more); resell = profit"},
        "quantity": {"type": "integer", "description": "How many cars to buy"},
        "horizon": {"type": "string", "enum": ["now", "watch"],
                    "description": "now = choose among the lots open now; watch = standing order, keep looking"},
    }
    for name, (kind, _, spec) in FIELDS.items():
        if kind in ("scope", "exclude", "prefer"):
            props[name] = {"type": "array", "description": described[name],
                           "items": {"type": "string", **({"enum": list(spec)} if spec else {})}}
        elif kind == "flag":
            props[name] = {"type": "boolean", "description": described[name]}
        elif kind == "int":
            props[name] = {"type": "integer", "description": described[name]}
        else:
            props[name] = {**weight, "description": f"{described[name]}. {weight['description']}"}
    props["clear"] = {**names, "items": {"type": "string", "enum": CLEARABLE},
                      "description": "Fields to empty first: the only way to lift an exclusion, drop a limit or "
                                     "remove a preference. Use it when the user takes something back. "
                                     "'preferences' empties every soft preference."}
    props["reset"] = {"type": "boolean", "description": "true = the user starts a completely new request; "
                                                        "everything recorded is dropped first"}
    props["unsupported"] = {**names, "description": "Wishes the user stated that no field here can express, each as "
                                                    "a short English phrase. They are recorded as NOT applied."}
    return props


__all__ = ["BODY_TYPES", "apply_patch", "exclusion_hits", "in_scope", "summary", "tool_properties", "SoftPrefs"]
