"""Unit handling shared by validation and solver adapters."""

from __future__ import annotations

import math
from typing import Any

import pint

ureg = pint.UnitRegistry()
ureg.define("count = [] = count")


def normalize_unit(unit: str) -> str:
    """Accept the familiar caret notation in YAML as well as Pint notation."""
    return unit.strip().replace("^", "**")


def validate_unit(unit: str) -> str:
    normalized = normalize_unit(unit)
    if not normalized:
        raise ValueError(
            "Unit must not be empty (expected a Pint unit such as 'mm', 'm', 'deg', 'kg', or 'N*m')"
        )
    try:
        ureg.parse_units(normalized)
    except (pint.errors.PintError, ValueError) as exc:
        raise ValueError(
            f"Unknown unit {unit!r}: {exc} "
            "(expected a Pint unit such as 'mm', 'm', 'deg', 'kg', 'N*m', or 'm/s^2')"
        ) from exc
    return normalized


def validate_unit_dimension(unit: str, expected_unit: str, label: str = "unit") -> str:
    normalized = validate_unit(unit)
    expected = validate_unit(expected_unit)
    try:
        ureg.Quantity(1.0, normalized).to(expected)
    except pint.errors.PintError as exc:
        raise ValueError(
            f"{label} {unit!r} is not dimensionally compatible with {expected_unit!r}"
        ) from exc
    return normalized


def _finite_float(raw: Any) -> float:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"Quantity value must be a finite number, got {raw!r}")
    number = float(raw)
    if not math.isfinite(number):
        raise ValueError(f"Quantity value must be finite, got {raw!r}")
    return number


def as_quantity(value: Any) -> pint.Quantity:
    """Convert a schema quantity or a numeric count to a Pint quantity."""
    if isinstance(value, pint.Quantity):
        _finite_float(value.magnitude)
        return value
    if hasattr(value, "value") and hasattr(value, "unit"):
        return ureg.Quantity(_finite_float(value.value), validate_unit(str(value.unit)))
    if isinstance(value, dict) and "value" in value and "unit" in value:
        return ureg.Quantity(
            _finite_float(value["value"]), validate_unit(str(value["unit"]))
        )
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return ureg.Quantity(_finite_float(value), "count")
    raise ValueError(
        f"Expected a quantity like {{'value': 10, 'unit': 'mm'}} or a finite number, got {value!r}"
    )


def quantity_dict(value: Any) -> dict[str, Any]:
    quantity = as_quantity(value)
    return {"value": float(quantity.magnitude), "unit": str(quantity.units)}


def convertible(value: Any, target: Any) -> bool:
    try:
        left = as_quantity(value)
        right = as_quantity(target)
        left.to(right.units)
        return True
    except (ValueError, pint.errors.PintError):
        return False
