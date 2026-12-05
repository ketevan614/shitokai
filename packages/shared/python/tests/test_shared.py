"""Checks the Python mirror against fixtures/shared-check.json, which the TS code generates.

If this fails after a TS change: update autobroker_shared to match, then run the TS
`gen:fixture` script and these tests again.
"""
import json
from pathlib import Path

import pytest

from autobroker_shared import chain, money, types, vocab

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "fixtures" / "shared-check.json").read_text("utf-8")
)


def test_vocab_matches_ts():
    v = FIXTURE["vocab"]
    for name in ("PART_CODES", "JOB_CODES", "DAMAGE_CODES", "FUELS", "PART_CONDITIONS"):
        assert list(getattr(vocab, name)) == v[name], name
    for name in ("DAMAGE_TO_PARTS", "DAMAGE_TO_JOBS"):
        assert {k: list(x) for k, x in getattr(vocab, name).items()} == v[name], name
    assert list(types.AUCTION_ERROR_CODES) == v["AUCTION_ERROR_CODES"]
    assert list(types.WEBHOOK_TYPES) == v["WEBHOOK_TYPES"]


def test_constants_match_ts():
    c = FIXTURE["constants"]
    assert chain.USDC_DECIMALS == c["USDC_DECIMALS"]
    assert money.BASE_UNITS_PER_CENT == c["BASE_UNITS_PER_CENT"]
    assert chain.MANDATE_SEED == c["MANDATE_SEED"]
    assert chain.BID_SEED == c["BID_SEED"]


def _call(fn: str, args: list):
    if fn == "mulDiv":
        return money.mul_div(*args)
    if fn == "centsToBaseUnits":
        return str(money.cents_to_base_units(*args))
    if fn == "baseUnitsToCents":
        return money.base_units_to_cents(int(args[0]))
    if fn == "fxRate":
        return money.fx_rate(args[0]).e4
    if fn == "usdCentsToTetri":
        return money.usd_cents_to_tetri(args[0], money.fx_rate(args[1]), args[2])
    if fn == "tetriToUsdCents":
        return money.tetri_to_usd_cents(args[0], money.fx_rate(args[1]), args[2])
    if fn == "parseMinorUnits":
        return money.parse_minor_units(args[0])
    if fn == "formatUsd":
        return money.format_usd(args[0])
    if fn == "formatGel":
        return money.format_gel(args[0])
    if fn == "lotIdHashHex":
        return chain.lot_id_hash_hex(args[0])
    if fn == "paymentRefHex":
        return chain.payment_ref_hex(args[0])
    raise AssertionError(f"no Python mapping for {fn}")


CASES = FIXTURE["money"] + FIXTURE["chain"]


@pytest.mark.parametrize("case", CASES, ids=[f"{c['fn']}{c['args']}" for c in CASES])
def test_same_results_as_ts(case):
    if case["result"] == "ERROR":
        with pytest.raises(ValueError):
            _call(case["fn"], case["args"])
    else:
        assert _call(case["fn"], case["args"]) == case["result"]


SAMPLES = {k: v for k, v in FIXTURE["samples"].items() if k != "WebhookEvent"}


@pytest.mark.parametrize("name", sorted(SAMPLES))
def test_sample_round_trips(name):
    model = getattr(types, name)
    parsed = model.model_validate(SAMPLES[name])
    assert types.to_json(parsed) == SAMPLES[name]


@pytest.mark.parametrize("event", FIXTURE["samples"]["WebhookEvent"], ids=lambda e: e["type"])
def test_webhook_round_trips(event):
    parsed = types.parse_webhook(json.dumps(event))
    assert parsed.type == event["type"]
    assert types.to_json(parsed) == event


def test_untrusted_seller_text_must_be_marked():
    with pytest.raises(ValueError):
        types.SellerDescription.model_validate({"lotId": "L", "untrusted": False, "text": "x"})


def test_snake_case_in_python_camel_case_on_the_wire():
    req = types.PlaceBidRequest(lot_id="LOT-0007", amount_usd=512300)
    assert types.to_json(req) == {"lotId": "LOT-0007", "amountUsd": 512300}
    q = types.FeeQuote.model_validate(FIXTURE["samples"]["FeeQuote"])
    assert q.total_base_units == 6_063_000_000  # int in Python, string in JSON
