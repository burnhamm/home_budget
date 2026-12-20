"""Currencies, minor units and conversion helpers."""

from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal

# ISO 4217 code -> number of decimal places (minor-unit exponent).
CURRENCIES: dict[str, int] = {
    "EUR": 2, "PLN": 2, "USD": 2, "GBP": 2, "CHF": 2, "CZK": 2, "SEK": 2,
    "NOK": 2, "DKK": 2, "HUF": 2, "RON": 2, "BGN": 2, "UAH": 2, "CAD": 2,
    "AUD": 2, "NZD": 2, "JPY": 0, "CNY": 2, "INR": 2, "TRY": 2, "ISK": 0,
}


def exponent(currency: str) -> int:
    return CURRENCIES[currency]


def convert(amount_minor: int, from_cur: str, to_cur: str, rate: float) -> int:
    """Convert an integer minor-unit amount using `rate` (1 from_cur = rate to_cur)."""
    major = Decimal(amount_minor).scaleb(-exponent(from_cur))
    target = (major * Decimal(str(rate))).scaleb(exponent(to_cur))
    return int(target.quantize(Decimal(1), rounding=ROUND_HALF_UP))


def find_rate(rates: dict[tuple[str, str], float], from_cur: str, to_cur: str) -> float | None:
    """Direct rate, or the inverse of the opposite pair. None if neither exists."""
    if from_cur == to_cur:
        return 1.0
    if (from_cur, to_cur) in rates:
        return rates[(from_cur, to_cur)]
    if (to_cur, from_cur) in rates:
        return 1.0 / rates[(to_cur, from_cur)]
    return None
