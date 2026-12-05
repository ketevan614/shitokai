"""Photo damage assessment: fusion of vision observations with listing codes. No network, no real LLM."""
from __future__ import annotations

import pytest

from autobroker import assess
from autobroker.llm import LLMUnavailable
from autobroker.models import FirewallReport, Lot

NO_SIGNALS = {k: False for k in assess.SIGNALS}
PNG = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}


class FakeLLM:
    vision_model = "fake"

    def __init__(self, observation: dict | None):
        self.observation, self.calls = observation, []

    def structured(self, **kwargs):
        self.calls.append(kwargs)
        if self.observation is None:
            raise LLMUnavailable("mock")
        return self.observation


def lot(lot_id: str, damage: str, n_photos: int) -> Lot:
    return Lot(lotId=lot_id, make="Toyota", model="Camry", year=2019, engineCc=2500, fuel="petrol",
               odometerKm=90000, damagePrimary=damage, titleType="salvage", location="CA",
               currentBidUsd=100000, minIncrementUsd=25000, endsAt="2030-01-01T00:00:00Z",
               photos=[f"http://x/{lot_id}/{i}.jpg" for i in range(n_photos)])


def obs(views, findings=(), cleared=(), **signals) -> dict:
    return {"views": [{"photo": i, "view": v, "usable": True} for i, v in enumerate(views, 1)],
            "findings": list(findings), "clearedParts": list(cleared),
            "signals": {**NO_SIGNALS, **signals}, "notesKa": "ტესტი"}


def run(l: Lot, llm: FakeLLM):
    return assess.assess_damage(l, FirewallReport(), llm, fetch_image=lambda url: PNG)


@pytest.fixture(autouse=True)
def _clear_cache():
    assess._damage_cache.clear()


def test_front_end_fusion_drops_cleared_and_infers_hidden():
    llm = FakeLLM(obs(["front", "front_left", "left", "right"], cleared=["fender_l"], findings=[
        {"partCode": "front_bumper", "severity": "severe", "action": "replace", "photos": [1, 2]},
        {"partCode": "hood", "severity": "severe", "action": "replace", "photos": [1]},
        {"partCode": "headlight_l", "severity": "moderate", "action": "repair", "photos": [2]}]))
    d = run(lot("A1", "front_end", 4), llm)
    parts = {p.partCode: p for p in d.parts}
    assert "fender_l" not in parts
    assert parts["front_bumper"].origin == "photo" and parts["front_bumper"].confidence == "high"
    assert parts["headlight_l"].action == "replace"  # sanity rule: lights are never repaired
    assert parts["radiator"].origin == parts["condenser"].origin == "inferred_hidden"
    assert d.overallConfidence != "high" and d.photosUsed == 4 and d.method == "vision"
    call = llm.calls[0]
    assert call["model"] == "fake" and sum(b["type"] == "image" for b in call["content"]) == 4
    assert call["content"][0] == {"type": "text", "text": "Photo 1"}


def test_uncovered_damage_stays_low_confidence():
    d = run(lot("B1", "rear_end", 1), FakeLLM(obs(["front"])))
    assert d.coverage == 0 and d.overallConfidence == "low"
    assert set(d.uncoveredParts) == {"rear_bumper", "trunk_lid", "taillight_l", "taillight_r",
                                     "quarter_panel_l"}
    assert all(p.confidence == "low" and p.origin == "damage_code" for p in d.parts)


def test_fallback_and_flood_signal():
    d = run(lot("C1", "front_end", 2), FakeLLM(None))
    assert d.method == "damage_codes" and d.overallConfidence == "medium"
    d = assess.assess_damage(lot("C2", "front_end", 0), FirewallReport(), FakeLLM(obs([])))
    assert d.method == "damage_codes"
    d = run(lot("C3", "minor_dents", 4), FakeLLM(obs(
        ["front_left", "left", "rear_left", "front"], waterLineOrMud=True)))
    assert d.extraDamageCodes == ["flood"] and d.overallConfidence == "low"
    assert d.structuralSignals == ["water_line_or_mud"]
