"""Money helpers (PROJECT_BRIEF §6.4). Mirror of packages/shared/src/money.ts.

Integers only: USD as cents, GEL as tetri, test USDC as base units (6 decimals).
"""
import re
from dataclasses import dataclass
from typing import Literal

Rounding = Literal["up", "down", "nearest"]  # up = ceil, down = floor, nearest = half up

BASE_UNITS_PER_CENT = 10_000  # 1 cent = 10,000 test-USDC base units
_FX_SCALE = 10_000            # FX rates are kept to 4 decimals: 2.71 -> 27100
_MAX_SAFE = 2**53 - 1         # same bound as JavaScript, so both sides accept the same amounts


def _check(name: str, n: int) -> None:
    if isinstance(n, bool) or not isinstance(n, int) or n < 0 or n > _MAX_SAFE:
        raise ValueError(f"{name} must be a non-negative safe integer, got {n!r}")


def mul_div(a: int, b: int, d: int, rounding: Rounding) -> int:
    """floor/ceil/half-up of a * b / d, for non-negative integers, exact."""
    _check("a", a); _check("b", b); _check("d", d)
    if d == 0:
        raise ValueError("d must be > 0")
    q, r = divmod(a * b, d)
    if r and (rounding == "up" or (rounding == "nearest" and 2 * r >= d)):
        q += 1
    if q > _MAX_SAFE:
        raise ValueError("result is not a safe integer")
    return q


def cents_to_base_units(cents: int) -> int:
    _check("cents", cents)
    return cents * BASE_UNITS_PER_CENT


def base_units_to_cents(units: int) -> int:
    """Exact conversion; raises if the amount is not a whole number of cents."""
    if units < 0:
        raise ValueError("units must be >= 0")
    if units % BASE_UNITS_PER_CENT:
        raise ValueError(f"{units} is not a whole cent")
    return units // BASE_UNITS_PER_CENT


@dataclass(frozen=True)
class FxRate:
    """A USD->GEL rate kept as an integer with 4 decimals (e4 = rate * 10,000)."""
    e4: int


_RATE = re.compile(r"^([0-9]+)(?:\.([0-9]+))?$")


def fx_rate(value: str | float | int) -> FxRate:
    """Parses "2.71" (or 2.71) into an FxRate, half up at the 4th decimal. Plain decimals only."""
    text = str(value).strip()
    m = _RATE.match(text)
    if not m:
        raise ValueError(f"not a plain decimal rate: {text}")
    frac = (m.group(2) or "").ljust(5, "0")
    e4 = int(m.group(1)) * _FX_SCALE + int(frac[:4])
    if int(frac[4]) >= 5:
        e4 += 1
    if e4 <= 0:
        raise ValueError("rate must be > 0")
    return FxRate(e4)


def usd_cents_to_tetri(cents: int, fx: FxRate, rounding: Rounding = "up") -> int:
    """tetri = cents * rate. Costs round up by default."""
    return mul_div(cents, fx.e4, _FX_SCALE, rounding)


def tetri_to_usd_cents(tetri: int, fx: FxRate, rounding: Rounding = "down") -> int:
    """cents = tetri / rate. Budgets round down by default."""
    return mul_div(tetri, _FX_SCALE, fx.e4, rounding)


_AMOUNT = re.compile(r"^([0-9]{1,3}(?:([.,])[0-9]{3}(?:\2[0-9]{3})*)?|[0-9]+)(?:([.,])([0-9]{1,2}))?$")


def parse_minor_units(text: str) -> int:
    """Parses "1,234.56", "1 234,56" or "20000" into minor units (cents or tetri)."""
    t = re.sub(r"[\s ]", "", text)
    m = _AMOUNT.match(t)
    if not m or (m.group(2) and m.group(3) and m.group(2) == m.group(3)):
        raise ValueError(f"not an amount: {text}")
    whole = int(re.sub(r"[.,]", "", m.group(1)))
    frac = int((m.group(4) or "").ljust(2, "0"))
    out = whole * 100 + frac
    if out > _MAX_SAFE:
        raise ValueError("amount too large")
    return out


def format_usd(cents: int) -> str:
    """"$1,234.56" """
    _check("cents", cents)
    return f"${cents // 100:,}.{cents % 100:02d}"


def format_gel(tetri: int) -> str:
    """Georgian style: "27 500,00 ₾" (non-breaking spaces)."""
    _check("tetri", tetri)
    whole = f"{tetri // 100:,}".replace(",", " ")
    return f"{whole},{tetri % 100:02d} ₾"
