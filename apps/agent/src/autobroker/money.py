"""Money helpers. Integers only: USD cents, GEL tetri, test-USDC base units (6 decimals).

The FX rate is a Decimal (never a float) and is fixed when the mandate is created.
"""
from __future__ import annotations

from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal

USDC_UNITS_PER_CENT = 10_000  # 1 USDC = 100 cents = 1_000_000 base units


def cents_to_tetri(cents: int, fx_usd_gel: Decimal) -> int:
    """USD cost -> GEL. Costs round UP, as packages/shared does (usd_cents_to_tetri, mode "up")."""
    return int((Decimal(cents) * fx_usd_gel).quantize(Decimal(1), rounding=ROUND_CEILING))


def tetri_to_cents(tetri: int, fx_usd_gel: Decimal) -> int:
    """GEL budget -> USD. Budgets round DOWN, as packages/shared does (tetri_to_usd_cents, mode "down")."""
    return int((Decimal(tetri) / fx_usd_gel).quantize(Decimal(1), rounding=ROUND_FLOOR))


def cents_to_usdc_units(cents: int) -> int:
    return cents * USDC_UNITS_PER_CENT


def usdc_units_to_cents(units: int) -> int:
    return units // USDC_UNITS_PER_CENT


def fmt_gel(tetri: int) -> str:
    return f"{tetri // 100:,} ₾".replace(",", " ")


def fmt_usd(cents: int) -> str:
    return f"${cents // 100:,}"


def round_down_to(value: int, step: int) -> int:
    return value - (value % step) if step > 0 else value


def round_up_to(value: int, step: int) -> int:
    return value if step <= 0 or value % step == 0 else value + step - (value % step)
