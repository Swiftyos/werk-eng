"""Native Python + Pint tolerance stack-up, ISO 286 fits, FDM shrinkage, and heat-set boss sizing.

Product-independent, deterministic, and workshop-aware.
"""

from __future__ import annotations

import math
import re
from typing import Any

import numpy as np

from ..units import as_quantity
from ..workshop import WorkshopProfile

# Standard ISO 286-1 diameter step upper bounds in mm (exclusive lower bound from previous step).
_ISO286_STEPS_MM: tuple[float, ...] = (
    3.0,
    6.0,
    10.0,
    18.0,
    30.0,
    50.0,
    80.0,
    120.0,
    180.0,
    250.0,
    315.0,
    400.0,
    500.0,
)

# Standard ISO 286-1 IT tolerance grades in micrometers (um) per diameter step.
_ISO286_IT_UM: dict[int, tuple[float, ...]] = {
    5: (4, 5, 6, 8, 9, 11, 13, 15, 18, 20, 23, 25, 27),
    6: (6, 8, 9, 11, 13, 16, 19, 22, 25, 29, 32, 36, 40),
    7: (10, 12, 15, 18, 21, 25, 30, 35, 40, 46, 52, 57, 63),
    8: (14, 18, 22, 27, 33, 39, 46, 54, 63, 72, 81, 89, 97),
    9: (25, 30, 36, 43, 52, 62, 74, 87, 100, 115, 130, 140, 155),
    10: (40, 48, 58, 70, 84, 100, 120, 140, 160, 185, 210, 230, 250),
    11: (60, 75, 90, 110, 130, 160, 190, 220, 250, 290, 320, 360, 400),
}

# Standard ISO 286-2 shaft fundamental deviations in micrometers (um):
# For letters a..h -> upper deviation es (<= 0).
# For letters k..s -> lower deviation ei (>= 0).
# For js -> symmetric +-IT/2.
_SHAFT_ES_UM: dict[str, tuple[float, ...]] = {
    "c": (-60, -70, -80, -95, -110, -120, -140, -170, -210, -240, -280, -330, -400),
    "d": (-20, -30, -40, -50, -65, -80, -100, -120, -145, -170, -190, -210, -230),
    "e": (-14, -20, -25, -32, -40, -50, -60, -72, -85, -100, -110, -125, -135),
    "f": (-6, -10, -13, -16, -20, -25, -30, -36, -43, -50, -56, -62, -68),
    "g": (-2, -4, -5, -6, -7, -9, -10, -12, -14, -15, -17, -18, -20),
    "h": (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
}

_SHAFT_EI_UM: dict[str, tuple[float, ...]] = {
    "k": (0, 1, 1, 1, 2, 2, 2, 3, 3, 4, 4, 4, 5),
    "m": (2, 4, 6, 7, 8, 9, 11, 13, 15, 17, 20, 21, 23),
    "n": (4, 8, 10, 12, 15, 17, 20, 23, 27, 31, 34, 37, 40),
    "p": (6, 12, 15, 18, 22, 26, 32, 37, 43, 50, 56, 62, 68),
    "r": (10, 15, 19, 23, 28, 34, 41, 51, 63, 77, 94, 108, 126),
    "s": (14, 19, 23, 28, 35, 43, 53, 71, 92, 122, 150, 190, 232),
}

# Typical linear FDM shrinkage percentages by polymer family (fractional, e.g. 0.002 = 0.2%).
DEFAULT_FDM_SHRINKAGE: dict[str, float] = {
    "PLA": 0.002,
    "PETG": 0.003,
    "PETG-CF": 0.0015,
    "PA-CF": 0.004,
    "PA6-CF": 0.004,
    "PA12": 0.012,
    "ABS": 0.007,
    "ASA": 0.006,
    "TPU": 0.005,
    "PC": 0.006,
}

_ISO_CLASS_RE = re.compile(r"^([A-Za-z]{1,2})(\d{1,2})$")


def _to_mm(value: Any, default_unit: str = "mm") -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(
            as_quantity({"value": float(value), "unit": default_unit})
            .to("mm")
            .magnitude
        )
    return float(as_quantity(value).to("mm").magnitude)


def _qty_mm(value: float) -> dict[str, Any]:
    return {"value": round(float(value), 6), "unit": "mm"}


def workshop_process_tolerance_mm(
    workshop: WorkshopProfile | None, process: str | None = None
) -> float:
    """Resolve representative process tolerance (mm) from workshop.yaml."""
    if workshop is None or not workshop.fabrication:
        return 0.2
    candidates = [
        f for f in workshop.fabrication if process is None or f.process == process
    ]
    if not candidates:
        candidates = list(workshop.fabrication)
    in_house = [f for f in candidates if f.ownership.value == "in_house"]
    pool = in_house or candidates
    tols = [
        float(as_quantity(f.tolerance).to("mm").magnitude)
        for f in pool
        if f.tolerance is not None
    ]
    return min(tols) if tols else 0.2


def workshop_min_wall_mm(
    workshop: WorkshopProfile | None, process: str | None = None
) -> float:
    if workshop is None or not workshop.fabrication:
        return 0.8
    candidates = [
        f for f in workshop.fabrication if process is None or f.process == process
    ]
    if not candidates:
        candidates = list(workshop.fabrication)
    in_house = [f for f in candidates if f.ownership.value == "in_house"]
    pool = in_house or candidates
    walls = [
        float(as_quantity(f.min_wall_thickness).to("mm").magnitude)
        for f in pool
        if f.min_wall_thickness is not None
    ]
    return min(walls) if walls else 0.8


def evaluate_tolerance_stack(
    spec: dict[str, Any],
    *,
    workshop: WorkshopProfile | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run worst-case, RSS, and deterministic-seed Monte Carlo 1D tolerance stack-up.

    Returns (summary_dict, finding_dict).
    """
    stack_id = str(spec.get("id", "stack_1"))
    contributors = spec.get("contributors", [])
    if not contributors:
        raise ValueError(
            f"Tolerance stack {stack_id!r} requires at least one contributor"
        )

    default_tol_mm = workshop_process_tolerance_mm(workshop, spec.get("process"))
    seed = int(spec.get("seed", 42))
    samples = int(spec.get("samples", 10000))
    if samples < 100:
        samples = 100

    rng = np.random.default_rng(seed)
    total_mean = 0.0
    wc_half = 0.0
    rss_sq = 0.0
    mc_total = np.zeros(samples, dtype=np.float64)
    contributor_rows: list[dict[str, Any]] = []

    for idx, item in enumerate(contributors):
        cid = str(item.get("id", f"dim_{idx + 1}"))
        sign = float(item.get("sign", 1.0))
        sign = 1.0 if sign >= 0 else -1.0
        nominal_mm = _to_mm(item["nominal"])

        if "plus" in item or "minus" in item:
            plus_mm = abs(_to_mm(item.get("plus", 0.0)))
            minus_mm = abs(_to_mm(item.get("minus", 0.0)))
        elif "tolerance" in item and item["tolerance"] is not None:
            tol = abs(_to_mm(item["tolerance"]))
            plus_mm = tol
            minus_mm = tol
        else:
            plus_mm = default_tol_mm
            minus_mm = default_tol_mm

        mean_mm = nominal_mm + 0.5 * (plus_mm - minus_mm)
        half_tol_mm = 0.5 * (plus_mm + minus_mm)
        dist = str(item.get("distribution", "normal")).lower()
        sigma_divisor = float(item.get("sigma_divisor", 3.0))
        if sigma_divisor <= 0:
            sigma_divisor = 3.0

        total_mean += sign * mean_mm
        wc_half += half_tol_mm
        rss_sq += half_tol_mm**2

        if half_tol_mm == 0.0:
            draw = np.full(samples, mean_mm, dtype=np.float64)
        elif dist == "uniform":
            draw = rng.uniform(
                nominal_mm - minus_mm, nominal_mm + plus_mm, size=samples
            )
        elif dist == "triangular":
            draw = rng.triangular(
                nominal_mm - minus_mm, nominal_mm, nominal_mm + plus_mm, size=samples
            )
        else:
            draw = rng.normal(mean_mm, half_tol_mm / sigma_divisor, size=samples)

        mc_total += sign * draw
        contributor_rows.append(
            {
                "id": cid,
                "sign": int(sign),
                "nominal": _qty_mm(nominal_mm),
                "plus": _qty_mm(plus_mm),
                "minus": _qty_mm(minus_mm),
                "distribution": dist,
            }
        )

    rss_half = math.sqrt(rss_sq)
    wc_min = total_mean - wc_half
    wc_max = total_mean + wc_half
    rss_min = total_mean - rss_half
    rss_max = total_mean + rss_half

    mc_mean = float(np.mean(mc_total))
    mc_std = float(np.std(mc_total, ddof=1)) if samples > 1 else 0.0
    mc_p00135 = float(np.percentile(mc_total, 0.135))
    mc_p99865 = float(np.percentile(mc_total, 99.865))
    mc_min = float(np.min(mc_total))
    mc_max = float(np.max(mc_total))

    target_min = (
        _to_mm(spec["target_min"]) if spec.get("target_min") is not None else None
    )
    target_max = (
        _to_mm(spec["target_max"]) if spec.get("target_max") is not None else None
    )

    in_spec = np.ones(samples, dtype=bool)
    margins_wc: list[float] = []
    margins_mc: list[float] = []
    cpk_terms: list[float] = []

    if target_min is not None:
        in_spec &= mc_total >= target_min
        margins_wc.append(wc_min - target_min)
        margins_mc.append(mc_p00135 - target_min)
        if mc_std > 1e-12:
            cpk_terms.append((mc_mean - target_min) / (3.0 * mc_std))
    if target_max is not None:
        in_spec &= mc_total <= target_max
        margins_wc.append(target_max - wc_max)
        margins_mc.append(target_max - mc_p99865)
        if mc_std > 1e-12:
            cpk_terms.append((target_max - mc_mean) / (3.0 * mc_std))

    yield_pct = float(np.mean(in_spec) * 100.0)
    cpk = min(cpk_terms) if cpk_terms else None
    wc_margin = min(margins_wc) if margins_wc else 0.0
    mc_margin = min(margins_mc) if margins_mc else 0.0

    min_yield_pct = float(spec.get("min_yield_pct", 99.7))
    if target_min is None and target_max is None:
        severity = "pass"
        msg = f"Stack {stack_id}: nominal {total_mean:.3f} mm, WC +-{wc_half:.3f} mm, RSS +-{rss_half:.3f} mm."
        rec = "Specify target_min/target_max to enforce pass/fail margin."
    elif wc_margin >= 0.0:
        severity = "pass"
        msg = (
            f"Stack {stack_id} passes worst-case (WC [{wc_min:.3f}, {wc_max:.3f}] mm, "
            f"MC yield {yield_pct:.2f}%)."
        )
        rec = "No tolerance tightening required."
    elif yield_pct >= min_yield_pct and mc_margin >= 0.0:
        severity = "warn"
        msg = (
            f"Stack {stack_id} fails worst-case (margin {wc_margin:.3f} mm) "
            f"but meets statistical MC yield ({yield_pct:.2f}% >= {min_yield_pct:.2f}%)."
        )
        rec = "Tighten the largest variance contributor or verify statistical process capability."
    else:
        severity = "fail"
        msg = (
            f"Stack {stack_id} fails tolerance stack-up (WC margin {wc_margin:.3f} mm, "
            f"MC 3-sigma margin {mc_margin:.3f} mm, yield {yield_pct:.2f}%)."
        )
        rec = "Increase nominal clearance, tighten process tolerances, or switch to a tighter workshop process."

    summary = {
        "id": stack_id,
        "seed": seed,
        "samples": samples,
        "nominal": _qty_mm(total_mean),
        "worst_case": {
            "min": _qty_mm(wc_min),
            "max": _qty_mm(wc_max),
            "half_band": _qty_mm(wc_half),
        },
        "rss": {
            "min": _qty_mm(rss_min),
            "max": _qty_mm(rss_max),
            "half_band": _qty_mm(rss_half),
        },
        "monte_carlo": {
            "mean": _qty_mm(mc_mean),
            "std": _qty_mm(mc_std),
            "p00135": _qty_mm(mc_p00135),
            "p99865": _qty_mm(mc_p99865),
            "min": _qty_mm(mc_min),
            "max": _qty_mm(mc_max),
            "yield_pct": round(yield_pct, 4),
            "cpk": round(cpk, 4) if cpk is not None else None,
        },
        "target_min": _qty_mm(target_min) if target_min is not None else None,
        "target_max": _qty_mm(target_max) if target_max is not None else None,
        "contributors": contributor_rows,
    }
    finding = {
        "id": f"tolerance_stack:{stack_id}",
        "category": "tolerance_stack",
        "severity": severity,
        "node_ids": [str(n) for n in spec.get("node_ids", [])],
        "feature_id": stack_id,
        "actual": _qty_mm(wc_min if target_min is not None else mc_mean),
        "limit": _qty_mm(
            target_min
            if target_min is not None
            else (target_max if target_max is not None else 0.0)
        ),
        "margin": _qty_mm(
            wc_margin if (target_min is not None or target_max is not None) else 0.0
        ),
        "message": msg,
        "recommendation": rec,
    }
    return summary, finding


def _iso286_step_index(nominal_mm: float) -> int:
    if nominal_mm <= 0 or nominal_mm > 500.0:
        raise ValueError(
            f"ISO 286 nominal diameter must be in (0, 500] mm, got {nominal_mm} mm"
        )
    for idx, upper in enumerate(_ISO286_STEPS_MM):
        if nominal_mm <= upper:
            return idx
    return len(_ISO286_STEPS_MM) - 1


def _iso286_zone_um(
    nominal_mm: float, zone: str, *, is_hole: bool
) -> tuple[float, float, float]:
    """Return (lower_dev_um, upper_dev_um, it_band_um) for an ISO 286 hole or shaft zone."""
    match = _ISO_CLASS_RE.match(zone.strip())
    if not match:
        raise ValueError(f"Invalid ISO 286 tolerance zone {zone!r}")
    letter, grade_str = match.group(1), match.group(2)
    grade = int(grade_str)
    if grade not in _ISO286_IT_UM:
        raise ValueError(f"Unsupported ISO 286 IT grade IT{grade} (supported: 5..11)")
    step = _iso286_step_index(nominal_mm)
    it_um = float(_ISO286_IT_UM[grade][step])

    if is_hole:
        if not letter.isupper():
            raise ValueError(f"Hole ISO 286 zone must be uppercase, got {zone!r}")
        key = letter.lower()
        if key == "js":
            return -0.5 * it_um, 0.5 * it_um, it_um
        if key == "h":
            return 0.0, it_um, it_um
        if key in _SHAFT_ES_UM:
            # Hole clearance zones (C..G): EI = -es_shaft
            ei = -float(_SHAFT_ES_UM[key][step])
            return ei, ei + it_um, it_um
        if key in _SHAFT_EI_UM:
            # Hole transition/interference zones (K..S): ES = -ei_shaft (general rule)
            es = -float(_SHAFT_EI_UM[key][step])
            return es - it_um, es, it_um
        raise ValueError(f"Unsupported ISO 286 hole letter {letter!r}")
    else:
        if not letter.islower():
            raise ValueError(f"Shaft ISO 286 zone must be lowercase, got {zone!r}")
        if letter == "js":
            return -0.5 * it_um, 0.5 * it_um, it_um
        if letter in _SHAFT_ES_UM:
            es = float(_SHAFT_ES_UM[letter][step])
            return es - it_um, es, it_um
        if letter in _SHAFT_EI_UM:
            ei = float(_SHAFT_EI_UM[letter][step])
            return ei, ei + it_um, it_um
        raise ValueError(f"Unsupported ISO 286 shaft letter {letter!r}")


def evaluate_iso286_fit(
    spec: dict[str, Any],
    *,
    workshop: WorkshopProfile | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Classify an ISO 286 hole/shaft fit and check workshop capability."""
    fit_id = str(spec.get("id", "fit_1"))
    nominal_mm = _to_mm(spec["nominal"])
    hole_zone = str(spec.get("hole_class", "H7"))
    shaft_zone = str(spec.get("shaft_class", "g6"))
    expected_fit = spec.get("expected_fit")

    hole_lo_um, hole_hi_um, hole_it_um = _iso286_zone_um(
        nominal_mm, hole_zone, is_hole=True
    )
    shaft_lo_um, shaft_hi_um, shaft_it_um = _iso286_zone_um(
        nominal_mm, shaft_zone, is_hole=False
    )

    hole_min = nominal_mm + hole_lo_um / 1000.0
    hole_max = nominal_mm + hole_hi_um / 1000.0
    shaft_min = nominal_mm + shaft_lo_um / 1000.0
    shaft_max = nominal_mm + shaft_hi_um / 1000.0

    min_clearance = hole_min - shaft_max
    max_clearance = hole_max - shaft_min

    if min_clearance >= 0.0:
        fit_type = "clearance"
    elif max_clearance <= 0.0:
        fit_type = "interference"
    else:
        fit_type = "transition"

    ws_tol_mm = workshop_process_tolerance_mm(workshop, spec.get("process"))
    tightest_band_mm = min(hole_it_um, shaft_it_um) / 1000.0
    achievable = ws_tol_mm <= tightest_band_mm

    if expected_fit and str(expected_fit).lower() != fit_type:
        severity = "fail"
        msg = (
            f"ISO 286 fit {fit_id} ({nominal_mm:.2f} mm {hole_zone}/{shaft_zone}) is {fit_type}, "
            f"expected {expected_fit} (clearance [{min_clearance:.4f}, {max_clearance:.4f}] mm)."
        )
        rec = (
            f"Select an ISO 286 hole/shaft pairing that achieves a {expected_fit} fit."
        )
    elif not achievable:
        severity = "warn"
        msg = (
            f"ISO 286 fit {fit_id} ({nominal_mm:.2f} mm {hole_zone}/{shaft_zone}) is {fit_type} "
            f"([{min_clearance:.4f}, {max_clearance:.4f}] mm), but workshop tolerance "
            f"({ws_tol_mm:.3f} mm) is coarser than the IT band ({tightest_band_mm:.4f} mm)."
        )
        rec = "Ream/hone the bore, use an outsourced CNC process, or relax the ISO 286 grade."
    else:
        severity = "pass"
        msg = (
            f"ISO 286 fit {fit_id} ({nominal_mm:.2f} mm {hole_zone}/{shaft_zone}) is {fit_type} "
            f"([{min_clearance:.4f}, {max_clearance:.4f}] mm) and within workshop tolerance."
        )
        rec = "Fit class is compatible with workshop capability."

    summary = {
        "id": fit_id,
        "nominal": _qty_mm(nominal_mm),
        "hole_class": hole_zone,
        "shaft_class": shaft_zone,
        "fit_type": fit_type,
        "hole_limits": {"min": _qty_mm(hole_min), "max": _qty_mm(hole_max)},
        "shaft_limits": {"min": _qty_mm(shaft_min), "max": _qty_mm(shaft_max)},
        "min_clearance": _qty_mm(min_clearance),
        "max_clearance": _qty_mm(max_clearance),
        "workshop_tolerance": _qty_mm(ws_tol_mm),
        "workshop_achievable": achievable,
    }
    finding = {
        "id": f"iso286_fit:{fit_id}",
        "category": "iso286_fit",
        "severity": severity,
        "node_ids": [str(n) for n in spec.get("node_ids", [])],
        "feature_id": fit_id,
        "actual": _qty_mm(min_clearance),
        "limit": _qty_mm(tightest_band_mm),
        "margin": _qty_mm(tightest_band_mm - ws_tol_mm)
        if not achievable
        else _qty_mm(min_clearance),
        "message": msg,
        "recommendation": rec,
    }
    return summary, finding


def evaluate_fdm_shrinkage(
    spec: dict[str, Any],
    *,
    workshop: WorkshopProfile | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Predict FDM linear thermal shrinkage and check against tolerance."""
    feat_id = str(spec.get("id", "fdm_feature_1"))
    nominal_mm = _to_mm(spec["nominal"])
    material = str(spec.get("material", "PETG")).upper()
    if spec.get("shrinkage_pct") is not None:
        shrink_frac = float(spec["shrinkage_pct"]) / 100.0
    else:
        shrink_frac = DEFAULT_FDM_SHRINKAGE.get(material, 0.003)

    delta_mm = nominal_mm * shrink_frac
    predicted_mm = nominal_mm - delta_mm
    scale_factor = 1.0 / (1.0 - shrink_frac) if shrink_frac < 1.0 else 1.0
    tol_mm = (
        _to_mm(spec["target_tolerance"])
        if spec.get("target_tolerance") is not None
        else workshop_process_tolerance_mm(workshop, "fdm")
    )
    margin_mm = tol_mm - delta_mm

    if margin_mm >= 0.0:
        severity = "pass"
        msg = f"FDM shrinkage for {feat_id} ({material}, {nominal_mm:.2f} mm) is {delta_mm:.3f} mm <= {tol_mm:.3f} mm."
        rec = "No shrinkage compensation strictly required."
    elif delta_mm <= 2.0 * tol_mm:
        severity = "warn"
        msg = f"FDM shrinkage for {feat_id} ({material}) is {delta_mm:.3f} mm > tolerance {tol_mm:.3f} mm."
        rec = f"Apply XY/Z shrinkage compensation scale factor {scale_factor:.5f} in slicer or CAD."
    else:
        severity = "fail"
        msg = f"FDM shrinkage for {feat_id} ({material}) is {delta_mm:.3f} mm (> 2x tolerance {tol_mm:.3f} mm)."
        rec = f"Apply compensation scale {scale_factor:.5f} or switch to a lower-shrinkage fiber-filled filament."

    summary = {
        "id": feat_id,
        "material": material,
        "nominal": _qty_mm(nominal_mm),
        "shrinkage_pct": round(shrink_frac * 100.0, 4),
        "shrinkage_delta": _qty_mm(delta_mm),
        "predicted_dimension": _qty_mm(predicted_mm),
        "compensation_scale": round(scale_factor, 6),
        "tolerance": _qty_mm(tol_mm),
    }
    finding = {
        "id": f"fdm_shrinkage:{feat_id}",
        "category": "fdm_shrinkage",
        "severity": severity,
        "node_ids": [str(n) for n in spec.get("node_ids", [])],
        "feature_id": feat_id,
        "actual": _qty_mm(delta_mm),
        "limit": _qty_mm(tol_mm),
        "margin": _qty_mm(margin_mm),
        "message": msg,
        "recommendation": rec,
    }
    return summary, finding


def evaluate_heat_set_boss(
    spec: dict[str, Any],
    *,
    workshop: WorkshopProfile | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Validate heat-set threaded insert boss hole, radial wall, and depth against workshop stock."""
    boss_id = str(spec.get("id", "boss_1"))
    thread = str(spec.get("thread", "M3")).upper()
    hole_mm = _to_mm(spec["hole_diameter"])
    boss_od_mm = _to_mm(spec["boss_od"])
    depth_mm = (
        _to_mm(spec["boss_depth"]) if spec.get("boss_depth") is not None else None
    )

    ws_tol_mm = workshop_process_tolerance_mm(workshop, "fdm")
    min_wall_ws = workshop_min_wall_mm(workshop, "fdm")

    # Resolve insert geometry from workshop.stock.inserts when available.
    insert_hole_mm: float | None = None
    insert_od_mm: float | None = None
    insert_len_mm: float | None = None
    if workshop is not None:
        for ins in workshop.stock.inserts:
            if ins.kind == "heat_set" and ins.thread.upper() == thread:
                if ins.boss_hole_diameter is not None:
                    insert_hole_mm = float(
                        as_quantity(ins.boss_hole_diameter).to("mm").magnitude
                    )
                if ins.outer_diameter is not None:
                    insert_od_mm = float(
                        as_quantity(ins.outer_diameter).to("mm").magnitude
                    )
                if ins.lengths:
                    insert_len_mm = float(
                        as_quantity(ins.lengths[0]).to("mm").magnitude
                    )
                break

    # Fallback generic metric heat-set guidelines if workshop has no matching insert entry.
    fallback_inserts = {
        "M2": (3.2, 3.5, 3.0),
        "M2.5": (3.6, 4.0, 4.0),
        "M3": (4.0, 4.6, 4.0),
        "M4": (5.6, 6.3, 6.0),
        "M5": (6.4, 7.1, 6.0),
    }
    if insert_hole_mm is None or insert_od_mm is None:
        fb_h, fb_od, fb_l = fallback_inserts.get(thread, (4.0, 4.6, 4.0))
        insert_hole_mm = insert_hole_mm or fb_h
        insert_od_mm = insert_od_mm or fb_od
        insert_len_mm = insert_len_mm or fb_l

    if spec.get("insert_length") is not None:
        insert_len_mm = _to_mm(spec["insert_length"])

    radial_wall_mm = 0.5 * (boss_od_mm - hole_mm)
    min_radial_wall_mm = max(1.6, 2.0 * min_wall_ws)
    hole_err_mm = abs(hole_mm - insert_hole_mm)
    hole_margin_mm = ws_tol_mm - hole_err_mm
    wall_margin_mm = radial_wall_mm - min_radial_wall_mm
    depth_margin_mm: float | None = None
    min_depth_mm: float | None = None
    if depth_mm is not None and insert_len_mm is not None:
        min_depth_mm = insert_len_mm + 1.0
        depth_margin_mm = depth_mm - min_depth_mm

    issues: list[str] = []
    if hole_mm > insert_hole_mm + ws_tol_mm:
        issues.append(
            f"boss hole {hole_mm:.2f} mm exceeds recommended {insert_hole_mm:.2f} + {ws_tol_mm:.2f} mm (pull-out risk)"
        )
    elif hole_mm < insert_hole_mm - ws_tol_mm:
        issues.append(
            f"boss hole {hole_mm:.2f} mm is below recommended {insert_hole_mm:.2f} - {ws_tol_mm:.2f} mm (cracking risk)"
        )
    if wall_margin_mm < 0.0:
        issues.append(
            f"radial wall {radial_wall_mm:.2f} mm < required {min_radial_wall_mm:.2f} mm"
        )
    if (
        depth_margin_mm is not None
        and depth_margin_mm < 0.0
        and min_depth_mm is not None
    ):
        issues.append(
            f"boss depth {depth_mm:.2f} mm < insert length + 1.0 mm ({min_depth_mm:.2f} mm)"
        )

    worst_margin = min(
        [m for m in (hole_margin_mm, wall_margin_mm, depth_margin_mm) if m is not None]
    )
    if issues:
        severity = "fail"
        msg = f"Heat-set boss {boss_id} ({thread}): " + "; ".join(issues) + "."
        rec = (
            f"Use hole {insert_hole_mm:.2f} mm, boss OD >= {insert_hole_mm + 2.0 * min_radial_wall_mm:.2f} mm"
            + (
                f", depth >= {min_depth_mm:.2f} mm."
                if min_depth_mm is not None
                else "."
            )
        )
    elif worst_margin < 0.2:
        severity = "warn"
        msg = f"Heat-set boss {boss_id} ({thread}) passes with tight margin ({worst_margin:.3f} mm)."
        rec = "Consider adding +0.4 mm to boss OD for higher pull-out strength."
    else:
        severity = "pass"
        msg = (
            f"Heat-set boss {boss_id} ({thread}) meets hole ({hole_mm:.2f} mm), "
            f"radial wall ({radial_wall_mm:.2f} mm), and depth requirements."
        )
        rec = "Boss geometry matches workshop heat-set insert stock."

    summary = {
        "id": boss_id,
        "thread": thread,
        "hole_diameter": _qty_mm(hole_mm),
        "recommended_hole": _qty_mm(insert_hole_mm),
        "boss_od": _qty_mm(boss_od_mm),
        "radial_wall": _qty_mm(radial_wall_mm),
        "min_radial_wall": _qty_mm(min_radial_wall_mm),
        "boss_depth": _qty_mm(depth_mm) if depth_mm is not None else None,
        "min_boss_depth": _qty_mm(min_depth_mm) if min_depth_mm is not None else None,
    }
    finding = {
        "id": f"heat_set_boss:{boss_id}",
        "category": "heat_set_boss",
        "severity": severity,
        "node_ids": [str(n) for n in spec.get("node_ids", [])],
        "feature_id": boss_id,
        "actual": _qty_mm(radial_wall_mm),
        "limit": _qty_mm(min_radial_wall_mm),
        "margin": _qty_mm(worst_margin),
        "message": msg,
        "recommendation": rec,
    }
    return summary, finding
