"""Solver-neutral requirement evaluation shared by isolated adapter workers."""

from __future__ import annotations

import math
from typing import Any

from .models import ComparisonOperator, VerificationStatus
from .units import as_quantity, quantity_dict


def evaluate_requirement(
    requirement: dict[str, Any], metrics: dict[str, Any], evidence: list[str]
) -> dict[str, Any]:
    metric_name = requirement.get("metric")
    base = {
        "requirement_id": requirement["id"],
        "node_id": requirement["node_id"],
        "target": requirement.get("target"),
        "evidence": evidence,
    }
    if not metric_name:
        return {
            **base,
            "status": VerificationStatus.UNVERIFIED.value,
            "actual": None,
            "message": "No metric mapping; manual verification is required",
        }
    if metric_name not in metrics:
        return {
            **base,
            "status": VerificationStatus.ERROR.value,
            "actual": None,
            "message": f"Adapter did not produce metric {metric_name!r} for node {requirement['node_id']!r}",
        }
    actual = metrics[metric_name]
    try:
        actual_quantity = as_quantity(actual)
        target_quantity = as_quantity(requirement["target"])
        target_in_actual_units = target_quantity.to(actual_quantity.units)
        tolerance = requirement.get("tolerance")
        tolerance_quantity = (
            as_quantity(tolerance).to(actual_quantity.units).magnitude
            if tolerance
            else 0.0
        )
        actual_value = float(actual_quantity.magnitude)
        target_value = float(target_in_actual_units.magnitude)
        operator = ComparisonOperator(requirement.get("operator", "=="))
        if operator == ComparisonOperator.LT:
            passed = actual_value < target_value - tolerance_quantity
        elif operator == ComparisonOperator.LE:
            passed = actual_value <= target_value + tolerance_quantity
        elif operator == ComparisonOperator.GT:
            passed = actual_value > target_value + tolerance_quantity
        elif operator == ComparisonOperator.GE:
            passed = actual_value >= target_value - tolerance_quantity
        elif operator == ComparisonOperator.EQ:
            passed = math.isclose(
                actual_value, target_value, abs_tol=tolerance_quantity, rel_tol=0
            )
        else:
            passed = not math.isclose(
                actual_value, target_value, abs_tol=tolerance_quantity, rel_tol=0
            )
        status = VerificationStatus.PASS if passed else VerificationStatus.FAIL
        message = f"{metric_name}: actual {actual_value:g} {actual_quantity.units}, target {operator.value} {target_value:g} {actual_quantity.units}"
        return {
            **base,
            "status": status.value,
            "actual": quantity_dict(actual_quantity),
            "target": quantity_dict(target_in_actual_units),
            "message": message,
        }
    except Exception as exc:
        try:
            actual_value_dict: dict[str, Any] | None = quantity_dict(actual)
        except Exception:
            actual_value_dict = None
        return {
            **base,
            "status": VerificationStatus.ERROR.value,
            "actual": actual_value_dict,
            "message": f"Could not evaluate {metric_name!r}: {exc}",
        }


def summarize_status(results: list[dict[str, Any]]) -> str:
    statuses = {result["status"] for result in results}
    if VerificationStatus.ERROR.value in statuses:
        return VerificationStatus.ERROR.value
    if VerificationStatus.FAIL.value in statuses:
        return VerificationStatus.FAIL.value
    if not results or VerificationStatus.UNVERIFIED.value in statuses:
        return VerificationStatus.UNVERIFIED.value
    return VerificationStatus.PASS.value
