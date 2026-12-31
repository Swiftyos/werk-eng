"""Tier C virtual/outsourced vendor trade-offs and deterministic part-splitting."""

from __future__ import annotations

import math
from itertools import permutations
from typing import Any

from ..units import as_quantity
from ..workshop import FabricationCapability, OwnershipKind


def _envelope_mm(capability: FabricationCapability) -> tuple[float, float, float]:
    return (
        float(as_quantity(capability.envelope.x).to("mm").magnitude),
        float(as_quantity(capability.envelope.y).to("mm").magnitude),
        float(as_quantity(capability.envelope.z).to("mm").magnitude),
    )


def _orientations(
    dims: tuple[float, float, float], can_reorient_xy: bool, can_reorient_z: bool
) -> list[tuple[float, float, float]]:
    x, y, z = dims
    candidates: list[tuple[float, float, float]] = [(x, y, z)]
    if can_reorient_z and can_reorient_xy:
        for perm in permutations((x, y, z)):
            if perm not in candidates:
                candidates.append((perm[0], perm[1], perm[2]))
    elif can_reorient_xy and (y, x, z) not in candidates:
        candidates.append((y, x, z))
    return candidates


def compute_part_split_plan(
    dims_mm: tuple[float, float, float],
    envelope_mm: tuple[float, float, float],
    *,
    can_reorient_xy: bool = True,
    can_reorient_z: bool = True,
    joint_margin_mm: float = 0.0,
) -> dict[str, Any]:
    """Check whether a part fits a machine envelope or compute a minimal axis-aligned split plan."""
    usable = tuple(max(1e-6, env - joint_margin_mm) for env in envelope_mm)
    best: dict[str, Any] | None = None
    for oriented in _orientations(dims_mm, can_reorient_xy, can_reorient_z):
        fits = all(
            dim <= env + 1e-9 for dim, env in zip(oriented, envelope_mm, strict=True)
        )
        if fits:
            return {
                "fits_single_piece": True,
                "needs_split": False,
                "oriented_dims_mm": [round(v, 3) for v in oriented],
                "envelope_mm": [round(v, 3) for v in envelope_mm],
                "pieces": 1,
                "splits_by_axis": {"x": 1, "y": 1, "z": 1},
                "split_axes": [],
                "joint_count": 0,
            }
        counts = tuple(
            max(1, math.ceil(dim / limit))
            for dim, limit in zip(oriented, usable, strict=True)
        )
        pieces = counts[0] * counts[1] * counts[2]
        split_axes = [
            axis
            for axis, count in zip(("x", "y", "z"), counts, strict=True)
            if count > 1
        ]
        candidate: dict[str, Any] = {
            "fits_single_piece": False,
            "needs_split": True,
            "oriented_dims_mm": [round(v, 3) for v in oriented],
            "envelope_mm": [round(v, 3) for v in envelope_mm],
            "pieces": pieces,
            "splits_by_axis": {"x": counts[0], "y": counts[1], "z": counts[2]},
            "split_axes": split_axes,
            "joint_count": max(0, pieces - 1),
        }
        if best is None or (candidate["pieces"], len(candidate["split_axes"])) < (
            best["pieces"],
            len(best["split_axes"]),
        ):
            best = candidate
    assert best is not None
    return best


def _estimate_cost(
    capability: FabricationCapability,
    volume_cm3: float | None,
    area_cm2: float | None,
    quantity: int,
) -> dict[str, Any] | None:
    econ = capability.economics
    if econ is None:
        return None
    billable_qty = max(quantity, econ.min_order_qty)
    vol = volume_cm3 if volume_cm3 is not None else 0.0
    area = area_cm2 if area_cm2 is not None else 0.0
    unit_cost = econ.cost_per_part + econ.cost_per_cm3 * vol + econ.cost_per_cm2 * area
    total_cost = econ.setup_cost + unit_cost * billable_qty
    lead_days = float(as_quantity(econ.lead_time).to("day").magnitude)
    return {
        "currency": econ.currency,
        "billable_qty": billable_qty,
        "unit_cost": round(total_cost / billable_qty, 2),
        "total_cost": round(total_cost, 2),
        "lead_time_days": round(lead_days, 3),
        "min_order_qty": econ.min_order_qty,
    }


def evaluate_fabrication_options(
    node_spec: dict[str, Any],
    capabilities: list[FabricationCapability],
    *,
    quantity: int = 1,
) -> dict[str, Any]:
    """Evaluate a part against every in-house and Tier C outsourced fabrication capability."""
    dims_mm = node_spec.get("dims_mm")
    volume_cm3 = node_spec.get("volume_cm3")
    area_cm2 = node_spec.get("area_cm2")
    material = node_spec.get("material")
    preferred_process = node_spec.get("process")
    min_wall_mm = node_spec.get("min_wall_mm")
    min_hole_mm = node_spec.get("min_hole_mm")
    min_feature_mm = node_spec.get("min_feature_mm")
    required_tolerance_mm = node_spec.get("tolerance_mm")
    max_overhang_deg = node_spec.get("overhang_deg")

    options: list[dict[str, Any]] = []
    for cap in capabilities:
        if preferred_process and cap.process != preferred_process:
            continue
        issues: list[str] = []
        warnings: list[str] = []

        if material and cap.supported_materials:
            supported_norm = {m.lower() for m in cap.supported_materials}
            if str(material).lower() not in supported_norm:
                issues.append(
                    f"Material {material!r} not in supported_materials ({', '.join(cap.supported_materials)})"
                )

        split_plan = None
        if dims_mm is not None:
            env = _envelope_mm(cap)
            split_plan = compute_part_split_plan(
                dims_mm,
                env,
                can_reorient_xy=cap.can_reorient_xy,
                can_reorient_z=cap.can_reorient_z,
            )
            if split_plan["needs_split"]:
                if cap.ownership == OwnershipKind.OUTSOURCED:
                    issues.append(
                        f"Exceeds vendor envelope {split_plan['envelope_mm']} mm (part {split_plan['oriented_dims_mm']} mm)"
                    )
                else:
                    warnings.append(
                        f"Exceeds build envelope {split_plan['envelope_mm']} mm; requires {split_plan['pieces']}-piece split along {', '.join(split_plan['split_axes'])}"
                    )

        if min_wall_mm is not None and cap.min_wall_thickness is not None:
            cap_wall = float(as_quantity(cap.min_wall_thickness).to("mm").magnitude)
            if min_wall_mm + 1e-9 < cap_wall:
                issues.append(
                    f"Wall thickness {min_wall_mm:g} mm is below machine minimum {cap_wall:g} mm"
                )

        if min_hole_mm is not None and cap.min_hole_diameter is not None:
            cap_hole = float(as_quantity(cap.min_hole_diameter).to("mm").magnitude)
            if min_hole_mm + 1e-9 < cap_hole:
                issues.append(
                    f"Hole diameter {min_hole_mm:g} mm is below machine minimum {cap_hole:g} mm"
                )

        if min_feature_mm is not None and cap.min_feature_size is not None:
            cap_feat = float(as_quantity(cap.min_feature_size).to("mm").magnitude)
            if min_feature_mm + 1e-9 < cap_feat:
                issues.append(
                    f"Feature size {min_feature_mm:g} mm is below machine minimum {cap_feat:g} mm"
                )

        if required_tolerance_mm is not None and cap.tolerance is not None:
            cap_tol = float(as_quantity(cap.tolerance).to("mm").magnitude)
            if cap_tol > required_tolerance_mm + 1e-9:
                issues.append(
                    f"Machine tolerance +/-{cap_tol:g} mm cannot meet required +/-{required_tolerance_mm:g} mm"
                )

        if max_overhang_deg is not None and cap.max_overhang_angle is not None:
            cap_overhang = float(
                as_quantity(cap.max_overhang_angle).to("deg").magnitude
            )
            if max_overhang_deg > cap_overhang + 1e-9:
                warnings.append(
                    f"Overhang {max_overhang_deg:g} deg exceeds unsupported limit {cap_overhang:g} deg; supports required"
                )

        feasible = len(issues) == 0
        single_piece = feasible and (
            split_plan is None or split_plan["fits_single_piece"]
        )
        economics = _estimate_cost(cap, volume_cm3, area_cm2, quantity)
        options.append(
            {
                "machine_id": cap.id,
                "label": cap.label or cap.id,
                "process": cap.process,
                "ownership": cap.ownership.value,
                "tier": cap.tier.value,
                "feasible": feasible,
                "fits_single_piece": single_piece,
                "split_plan": split_plan,
                "economics": economics,
                "issues": issues,
                "warnings": warnings,
            }
        )

    in_house_single = [
        o for o in options if o["ownership"] == "in_house" and o["fits_single_piece"]
    ]
    in_house_split = [
        o
        for o in options
        if o["ownership"] == "in_house" and o["feasible"] and not o["fits_single_piece"]
    ]
    outsourced_viable = [
        o for o in options if o["ownership"] == "outsourced" and o["feasible"]
    ]

    if in_house_single:
        recommendation = {
            "strategy": "in_house",
            "machine_id": in_house_single[0]["machine_id"],
            "reason": "Fits in-house envelope and meets all numeric DFM constraints in a single piece.",
        }
    elif outsourced_viable and in_house_split:
        cheapest_vendor = min(
            outsourced_viable,
            key=lambda item: (
                item["economics"]["total_cost"] if item["economics"] else float("inf"),
                item["economics"]["lead_time_days"]
                if item["economics"]
                else float("inf"),
            ),
        )
        recommendation = {
            "strategy": "trade_off_split_or_outsource",
            "in_house_machine_id": in_house_split[0]["machine_id"],
            "in_house_pieces": in_house_split[0]["split_plan"]["pieces"],
            "split_plan": in_house_split[0]["split_plan"],
            "outsourced_machine_id": cheapest_vendor["machine_id"],
            "outsourced_economics": cheapest_vendor["economics"],
            "reason": "In-house fabrication requires part splitting; Tier C outsourced vendor can produce a single piece.",
        }
    elif outsourced_viable:
        cheapest_vendor = min(
            outsourced_viable,
            key=lambda item: (
                item["economics"]["total_cost"] if item["economics"] else float("inf"),
                item["economics"]["lead_time_days"]
                if item["economics"]
                else float("inf"),
            ),
        )
        recommendation = {
            "strategy": "outsource_tier_c",
            "machine_id": cheapest_vendor["machine_id"],
            "outsourced_economics": cheapest_vendor["economics"],
            "reason": "Not feasible in-house under current workshop profile; Tier C vendor satisfies numeric DFM.",
        }
    elif in_house_split:
        recommendation = {
            "strategy": "in_house_split",
            "machine_id": in_house_split[0]["machine_id"],
            "pieces": in_house_split[0]["split_plan"]["pieces"],
            "split_plan": in_house_split[0]["split_plan"],
            "reason": "Feasible in-house by splitting across the machine build envelope.",
        }
    else:
        recommendation = {
            "strategy": "unfeasible",
            "reason": "No in-house machine or Tier C vendor in the active workshop satisfies all numeric DFM constraints.",
        }

    return {
        "options": options,
        "make_vs_buy": recommendation,
    }
