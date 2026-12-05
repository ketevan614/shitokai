from __future__ import annotations

import json
from decimal import Decimal

import pytest

from autobroker import policy
from autobroker.audit import AuditLog
from autobroker.chain import ChainError, MockChain
from autobroker.models import (
    CostBreakdown, DamageAssessment, FirewallReport, Lot, LotAssessment, MandateView,
    Personality, PersonalityParams, Range3,
)
from autobroker.money import cents_to_usdc_units as units

NOW = 1_800_000_000


def _mandate(**over) -> MandateView:
    base = dict(
        address="M1", user="U", agent="A", merchant="X", rail="solana",
        totalCap=units(1_000_000), maxPerLot=units(500_000), expiresAt=NOW + 3600,
        landedCostLimitTetri=3_000_000, fxUsdGel=Decimal("2.70"),
    )
    return MandateView(**{**base, **over})


def _assessment(*, injection: bool = False) -> LotAssessment:
    r = Range3(low=1, mid=2, high=3)
    cost = CostBreakdown(
        bidUsd=400_000, auctionFeeUsd=0, usTransportUsd=0, oceanFreightUsd=0, customsGel=0,
        repairGel=0, serviceFeeGel=0, totalGel=0, resaleEstimateGel=r, resaleUsedGel=0,
        marginGel=0, confidence="high", sources=[], repairRangeGel=r,
    )
    lot = Lot(
        lotId="L1", make="Toyota", model="Prius", year=2018, engineCc=1800, fuel="hybrid",
        odometerKm=90_000, damagePrimary="front_end", titleType="salvage", location="NJ",
        currentBidUsd=300_000, minIncrementUsd=10_000, endsAt="2027-01-01T00:00:00Z",
    )
    return LotAssessment(
        lot=lot, firewall=FirewallReport(injectionSuspected=injection),
        damage=DamageAssessment(parts=[], overallConfidence="high"), cost=cost,
        valueCeilingUsd=2_000_000, landedCeilingUsd=2_000_000, safeCeilingUsd=2_000_000,
    )


PERSONALITY = Personality(
    id="p", name="p", descriptionKa="",
    params=PersonalityParams(
        maxBidFractionOfCeiling=0.9, entryTiming="mid", incrementStyle="minimum",
        minMarginGel=0, minConfidence="medium", maxConcurrentLots=1, walkAwayAfterOutbids=3,
    ),
)


def _check(bid_cents: int, **kw):
    args = dict(lot_id="L1", bid_cents=bid_cents, mandate=_mandate(), assessment=_assessment(),
                personality=PERSONALITY, now=NOW)
    return policy.check(**{**args, **kw})


def test_policy_verdicts():
    ok = _check(400_000)
    assert (ok.verdict, ok.reasons, ok.explanationKa) == ("allow", [], "ფსონი ლიმიტებშია.")

    ask = _check(600_000)  # above $5,000 per lot, inside the $10,000 cap
    assert ask.verdict == "ask_user" and ask.reasons == ["OVER_PER_LOT"]
    assert "$6,000" in ask.explanationKa and "$5,000" in ask.explanationKa

    over = _check(400_000, mandate=_mandate(spent=units(700_000)))
    assert over.verdict == "deny" and "OVER_TOTAL_CAP" in over.reasons
    # raising an existing authorization only counts the difference
    raised = _check(400_000, mandate=_mandate(spent=units(300_000), reserved=units(350_000)),
                    existing_auth_units=units(350_000))
    assert raised.verdict == "allow"

    hijacked = _check(400_000, assessment=_assessment(injection=True))
    assert hijacked.verdict == "deny" and hijacked.reasons == ["INJECTION_SUSPECTED"]


def test_mock_chain_enforces_the_mandate():
    chain = MockChain(now=lambda: NOW)
    chain.create_mandate(**_mandate().model_dump())

    sig = chain.authorize_bid("M1", "L1", units(400_000))
    assert sig.startswith("mock_") and chain.get_mandate("M1").reserved == units(400_000)
    chain.settle_lot("M1", "L1", units(380_000), "pay-1")
    m = chain.get_mandate("M1")
    assert (m.spent, m.reserved, m.lotsWon) == (units(380_000), 0, 1)
    assert chain.bid_auth("M1", "L1").status == "settled"

    chain2 = MockChain(now=lambda: NOW)
    chain2.create_mandate(**_mandate(maxLots=3, spent=units(700_000)).model_dump())
    before = chain2.get_mandate("M1")
    with pytest.raises(ChainError) as e:
        chain2.authorize_bid("M1", "L2", units(400_000))
    assert e.value.code == "OverTotalCap"
    with pytest.raises(ChainError) as e:  # a co-signature does not lift the total cap
        chain2.authorize_bid("M1", "L2", units(400_000), cosigned=True)
    assert e.value.code == "OverTotalCap"
    assert chain2.get_mandate("M1") == before and chain2.bid_auth("M1", "L2") is None

    chain3 = MockChain(now=lambda: NOW)
    chain3.create_mandate(**_mandate().model_dump())
    with pytest.raises(ChainError) as e:
        chain3.authorize_bid("M1", "L3", units(600_000))
    assert e.value.code == "OverPerLot" and chain3.get_mandate("M1").reserved == 0
    chain3.authorize_bid("M1", "L3", units(600_000), cosigned=True)
    assert chain3.get_mandate("M1").reserved == units(600_000)

    chain3.revoke("M1")
    with pytest.raises(ChainError) as e:
        chain3.authorize_bid("M1", "L4", units(100_000))
    assert e.value.code == "Revoked"


def test_audit_log_detects_tampering(tmp_path):
    path = tmp_path / "audit.jsonl"
    log = AuditLog(path)
    log.append("agent", "bid_proposed", {"lotId": "L1", "fx": Decimal("2.70"), "mandate": _mandate()})
    log.append("policy", "decision", {"verdict": "allow", "text": "ფსონი ლიმიტებშია."})
    log.append("chain", "authorize_bid", {"amount": 5}, solana_sig="MOCKabc")
    assert log.verify() == (True, None)

    reloaded = AuditLog(path)
    assert reloaded.verify() == (True, None) and reloaded.head_hash() == log.head_hash()

    lines = path.read_text(encoding="utf-8").splitlines()
    row = json.loads(lines[1])
    row["payload"]["verdict"] = "deny"
    lines[1] = json.dumps(row, ensure_ascii=False)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    assert AuditLog(path).verify() == (False, 1)
