"""Tier B human-in-the-loop measurement traveler generation and reading ingestion."""

from __future__ import annotations

import csv
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

from pydantic import Field

from ..models import (
    ComparisonOperator,
    ContractModel,
    Quantity,
    Requirement,
    RequirementResult,
    Spine,
    VerificationStatus,
)
from ..spine import walk_nodes
from ..units import as_quantity, convertible, quantity_dict
from ..verification import evaluate_requirement, summarize_status
from ..workshop import (
    HardwareTier,
    InstrumentCapability,
    QuantityRange,
    WorkshopProfile,
)


class TravelerStep(ContractModel):
    step_id: str = Field(min_length=1)
    requirement_id: str = Field(min_length=1)
    node_id: str = Field(min_length=1)
    description: str = Field(min_length=1)
    metric: str | None = None
    operator: ComparisonOperator = ComparisonOperator.EQ
    target: Quantity | None = None
    tolerance: Quantity | None = None
    expected_unit: str | None = None
    instrument_id: str | None = None
    instrument_label: str | None = None
    instrument_kind: str | None = None
    instrument_tier: HardwareTier = HardwareTier.TIER_B
    instrument_resolution: Quantity | None = None
    instrument_range: QuantityRange | None = None
    instructions: str = Field(min_length=1)
    safety_notes: str | None = None


class MeasurementTraveler(ContractModel):
    schema_version: Literal[1] = 1
    traveler_id: str = Field(min_length=1)
    project: str = Field(min_length=1)
    spine_sha256: str = Field(min_length=1)
    workshop_id: str = Field(min_length=1)
    workshop_sha256: str = Field(min_length=1)
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    steps: list[TravelerStep] = Field(default_factory=list)
    unassigned_requirements: list[dict[str, Any]] = Field(default_factory=list)


class TravelerReading(ContractModel):
    step_id: str = Field(min_length=1)
    value: Quantity | None = None
    passed_manual_check: bool | None = None
    skipped: bool = False
    notes: str | None = None
    measured_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


def _instrument_supports_requirement(
    instrument: InstrumentCapability,
    requirement: Requirement,
) -> tuple[bool, str]:
    """Check whether an instrument's numeric range, resolution, and capabilities cover a requirement."""
    metric = (requirement.metric or "").lower()
    req_meta = requirement.metadata or {}
    required_protocol = req_meta.get("protocol")
    required_channels = req_meta.get("channels")

    if required_protocol:
        supported = {p.upper() for p in instrument.protocol_decode}
        if str(required_protocol).upper() not in supported:
            return False, f"missing protocol decode {required_protocol}"

    if required_channels is not None:
        if instrument.channels is None or instrument.channels < int(required_channels):
            return False, f"needs {required_channels} channels"

    if requirement.target is None:
        if requirement.category in {"dimensional", "interface"} and instrument.kind in {
            "caliper",
            "micrometer",
        }:
            return True, "manual dimensional/interface inspection"
        return False, "no target quantity"

    target_qty = as_quantity(requirement.target)

    # Check dimensional metrology instruments.
    if convertible(target_qty, {"value": 1, "unit": "mm"}):
        if instrument.kind not in {"caliper", "micrometer"}:
            return False, "not a length metrology instrument"
        if instrument.measurement_range is not None:
            low = float(
                as_quantity(instrument.measurement_range.min).to("mm").magnitude
            )
            high = float(
                as_quantity(instrument.measurement_range.max).to("mm").magnitude
            )
            val = float(target_qty.to("mm").magnitude)
            if not (low <= val <= high):
                return (
                    False,
                    f"target {val:g} mm outside instrument range [{low:g}, {high:g}] mm",
                )
        return True, "dimensional metrology"

    # Electrical voltage / current / resistance / frequency checks.
    if convertible(target_qty, {"value": 1, "unit": "V"}):
        if instrument.kind not in {"multimeter", "oscilloscope", "psu"}:
            return False, "not a voltage instrument"
        if instrument.voltage_range is not None:
            low = float(as_quantity(instrument.voltage_range.min).to("V").magnitude)
            high = float(as_quantity(instrument.voltage_range.max).to("V").magnitude)
            val = float(target_qty.to("V").magnitude)
            if not (low <= val <= high):
                return False, f"target {val:g} V outside range [{low:g}, {high:g}] V"
        if "waveform" in metric or "ripple" in metric or required_protocol:
            if instrument.kind != "oscilloscope":
                return False, "waveform check requires oscilloscope"
        return True, "voltage measurement"

    if convertible(target_qty, {"value": 1, "unit": "A"}):
        if instrument.kind not in {"multimeter", "psu"}:
            return False, "not a current instrument"
        if instrument.current_range is not None:
            low = float(as_quantity(instrument.current_range.min).to("A").magnitude)
            high = float(as_quantity(instrument.current_range.max).to("A").magnitude)
            val = float(target_qty.to("A").magnitude)
            if not (low <= val <= high):
                return False, f"target {val:g} A outside range [{low:g}, {high:g}] A"
        return True, "current measurement"

    if convertible(target_qty, {"value": 1, "unit": "ohm"}):
        if instrument.kind != "multimeter":
            return False, "resistance requires multimeter"
        return True, "resistance measurement"

    if convertible(target_qty, {"value": 1, "unit": "Hz"}):
        if instrument.kind not in {"oscilloscope", "logic_analyzer", "multimeter"}:
            return False, "not a frequency/timing instrument"
        if instrument.bandwidth is not None:
            if float(target_qty.to("Hz").magnitude) > float(
                as_quantity(instrument.bandwidth).to("Hz").magnitude
            ):
                return False, "target frequency exceeds instrument bandwidth"
        return True, "frequency measurement"

    if convertible(target_qty, {"value": 1, "unit": "g"}):
        if instrument.kind != "scale":
            return False, "mass requires scale"
        return True, "mass measurement"

    return False, "no matching instrument kind for target units"


def select_instrument_for_requirement(
    requirement: Requirement,
    workshop: WorkshopProfile,
    *,
    prefer_tier: HardwareTier | None = None,
) -> tuple[InstrumentCapability | None, str]:
    """Select the most capable matching instrument from workshop.yaml."""
    candidates: list[tuple[int, InstrumentCapability, str]] = []
    for inst in workshop.instruments:
        ok, reason = _instrument_supports_requirement(inst, requirement)
        if not ok:
            continue
        score = 0
        if prefer_tier is not None and inst.tier == prefer_tier:
            score -= 10
        elif prefer_tier is None and inst.tier == HardwareTier.TIER_A:
            score -= 5
        if inst.resolution is not None:
            score -= 2
        candidates.append((score, inst, reason))
    if not candidates:
        return None, "no matching instrument in active workshop"
    candidates.sort(key=lambda item: (item[0], item[1].id))
    _, chosen, reason = candidates[0]
    return chosen, reason


def _discover_wiring_csv(project_dir: Path | None) -> Path | None:
    if project_dir is None or not project_dir.is_dir():
        return None
    for rel in ("wiring/wiring.csv", "wiring.csv", "electronics/wiring.csv"):
        cand = project_dir / rel
        if cand.is_file():
            return cand
    runs_dir = project_dir / "runs"
    if runs_dir.is_dir():
        candidates = sorted(runs_dir.glob("*/wiring.csv"), reverse=True)
        if candidates:
            return candidates[0]
    return None


def _wiring_traveler_steps(
    project_dir: Path | None,
    workshop: WorkshopProfile,
    start_index: int,
) -> list[TravelerStep]:
    csv_path = _discover_wiring_csv(project_dir)
    if csv_path is None:
        return []
    dmm = next(
        (inst for inst in workshop.instruments if str(inst.kind) == "multimeter"),
        None,
    )
    if dmm is None:
        return []
    steps: list[TravelerStep] = []
    idx = start_index
    rows = list(csv.DictReader(csv_path.read_text(encoding="utf-8", errors="replace").splitlines()))
    for row in rows:
        wid = str(row.get("id") or f"W{idx}").strip()
        from_pin = str(row.get("from_pin") or "").strip()
        to_pin = str(row.get("to_pin") or "").strip()
        label = str(row.get("label") or wid).strip()
        test_txt = str(row.get("test") or "").strip()
        steps.append(
            TravelerStep(
                step_id=f"S{idx:02d}",
                requirement_id=f"wiring.continuity.{wid}",
                node_id="wiring_harness",
                description=f"Verify harness continuity for {wid} ({from_pin} -> {to_pin}, {label})",
                metric="resistance",
                operator=ComparisonOperator.LE,
                target=Quantity(value=0.5, unit="ohm"),
                expected_unit="ohm",
                instrument_id=dmm.id,
                instrument_label=dmm.label or dmm.id,
                instrument_tier=dmm.tier,
                instructions=(
                    f"With power OFF, measure resistance from {from_pin} to {to_pin} "
                    f"({label}) using {dmm.label or dmm.id}; verify <= 0.5 ohm."
                ),
            )
        )
        idx += 1
        m_rail = re.search(r"rail\s+([0-9.]+)\s*V", test_txt, re.IGNORECASE)
        if m_rail:
            rail_v = float(m_rail.group(1))
            steps.append(
                TravelerStep(
                    step_id=f"S{idx:02d}",
                    requirement_id=f"wiring.rail.{wid}",
                    node_id="wiring_harness",
                    description=f"Verify power rail voltage on {wid} ({label}, {rail_v:g} V)",
                    metric="voltage",
                    operator=ComparisonOperator.EQ,
                    target=Quantity(value=rail_v, unit="V"),
                    tolerance=Quantity(value=round(rail_v * 0.05, 3), unit="V"),
                    expected_unit="V",
                    instrument_id=dmm.id,
                    instrument_label=dmm.label or dmm.id,
                    instrument_tier=dmm.tier,
                    instructions=(
                        f"With current-limited bench PSU enabled, measure DC voltage at {to_pin} "
                        f"({label}) using {dmm.label or dmm.id}; verify {rail_v:g} V +/- 5%."
                    ),
                )
            )
            idx += 1
    return steps


def generate_traveler(
    spine: Spine,
    workshop: WorkshopProfile,
    *,
    spine_sha256: str,
    workshop_sha256: str,
    node_ids: list[str] | None = None,
    project_dir: Path | None = None,
) -> MeasurementTraveler:
    """Generate a structured Tier B human-in-the-loop measurement traveler from spine + workshop."""
    allowed_nodes = set(node_ids) if node_ids else None
    traveler_id = (
        "traveler-"
        + datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        + "-"
        + uuid4().hex[:6]
    )
    steps: list[TravelerStep] = []
    unassigned: list[dict[str, Any]] = []

    step_index = 1
    for node, _ in walk_nodes(spine.root):
        if allowed_nodes is not None and node.id not in allowed_nodes:
            continue
        for req in node.requirements:
            # Skip purely virtual/simulation-only requirements unless explicitly marked for bench check.
            if req.metric in {
                "triangle_count",
                "vertex_count",
                "volume",
                "surface_area",
                "simulation.time",
                "simulation.steps",
                "simulation.finite",
            }:
                continue
            instrument, reason = select_instrument_for_requirement(
                req, workshop, prefer_tier=HardwareTier.TIER_B
            )
            if instrument is None:
                unassigned.append(
                    {
                        "node_id": node.id,
                        "requirement_id": req.id,
                        "description": req.description,
                        "reason": reason,
                    }
                )
                continue
            if req.target is not None:
                expected_unit = req.target.unit
                instructions = (
                    f"Measure {req.metric or req.id} on node '{node.id}' using {instrument.label or instrument.id} "
                    f"and record the reading in {expected_unit} (target {req.operator.value} {req.target.value:g} {expected_unit})."
                )
            else:
                expected_unit = None
                instructions = (
                    f"Perform guided bench inspection for '{req.id}' on node '{node.id}' using {instrument.label or instrument.id}: "
                    f"{req.description}"
                )
            safety_notes = None
            if (
                instrument.control
                and instrument.control.safety_limits
                and instrument.control.safety_limits.notes
            ):
                safety_notes = instrument.control.safety_limits.notes
            steps.append(
                TravelerStep(
                    step_id=f"S{step_index:02d}",
                    requirement_id=req.id,
                    node_id=node.id,
                    description=req.description,
                    metric=req.metric,
                    operator=req.operator,
                    target=req.target,
                    tolerance=req.tolerance,
                    expected_unit=expected_unit,
                    instrument_id=instrument.id,
                    instrument_label=instrument.label or instrument.id,
                    instrument_kind=instrument.kind,
                    instrument_tier=instrument.tier,
                    instrument_resolution=instrument.resolution,
                    instrument_range=instrument.measurement_range
                    or instrument.voltage_range
                    or instrument.current_range,
                    instructions=instructions,
                    safety_notes=safety_notes,
                )
            )
            step_index += 1

    if allowed_nodes is None or "wiring_harness" in allowed_nodes:
        steps.extend(_wiring_traveler_steps(project_dir, workshop, step_index))

    return MeasurementTraveler(
        traveler_id=traveler_id,
        project=spine.project.name,
        spine_sha256=spine_sha256,
        workshop_id=workshop.id,
        workshop_sha256=workshop_sha256,
        steps=steps,
        unassigned_requirements=unassigned,
    )


def evaluate_traveler_readings(
    traveler: MeasurementTraveler,
    readings: list[TravelerReading],
    workshop: WorkshopProfile | None,
    evidence_path: str,
) -> tuple[dict[str, Quantity], list[RequirementResult], dict[str, Any], list[str]]:
    """Validate user-entered readings against instrument limits and evaluate requirement provenance."""
    valid_step_ids = [step.step_id for step in traveler.steps]
    valid_step_set = set(valid_step_ids)
    by_step: dict[str, TravelerReading] = {}
    unknown_step_ids: list[str] = []
    duplicate_step_ids: list[str] = []
    for entry in readings:
        if entry.step_id not in valid_step_set:
            unknown_step_ids.append(entry.step_id)
            continue
        if entry.step_id in by_step:
            duplicate_step_ids.append(entry.step_id)
        by_step[entry.step_id] = entry

    instruments_by_id = {
        inst.id: inst for inst in (workshop.instruments if workshop else [])
    }

    metrics: dict[str, Quantity] = {}
    results: list[RequirementResult] = []
    warnings: list[str] = []
    valid_hint = ", ".join(valid_step_ids) if valid_step_ids else "(none)"
    if unknown_step_ids:
        warnings.append(
            f"Unknown traveler step_id(s): {', '.join(unknown_step_ids)}; "
            f"valid step_ids: {valid_hint}."
        )
    if duplicate_step_ids:
        deduped = list(dict.fromkeys(duplicate_step_ids))
        warnings.append(
            f"Duplicate traveler reading(s) for step_id(s): {', '.join(deduped)} "
            f"(using last reading); valid step_ids: {valid_hint}."
        )
    per_node_results: dict[str, list[RequirementResult]] = {}

    for step in traveler.steps:
        reading = by_step.get(step.step_id)
        if reading is None or reading.skipped:
            result = RequirementResult(
                requirement_id=step.requirement_id,
                node_id=step.node_id,
                status=VerificationStatus.UNVERIFIED,
                target=step.target,
                message=f"Step {step.step_id} was not recorded; requirement remains unverified",
                evidence=[evidence_path],
            )
            results.append(result)
            per_node_results.setdefault(step.node_id, []).append(result)
            continue

        if step.target is None:
            # Guided non-numeric bench inspection requires explicit operator pass/fail verdict.
            if reading.passed_manual_check is None:
                status = VerificationStatus.UNVERIFIED
                message = f"Manual check {step.step_id} recorded without explicit pass/fail verdict"
            elif reading.passed_manual_check:
                status = VerificationStatus.PASS
                message = f"Guided inspection passed ({reading.notes or 'verified by operator'})"
            else:
                status = VerificationStatus.FAIL
                message = f"Guided inspection failed ({reading.notes or 'flagged by operator'})"
            result = RequirementResult(
                requirement_id=step.requirement_id,
                node_id=step.node_id,
                status=status,
                message=message,
                evidence=[evidence_path],
            )
            results.append(result)
            per_node_results.setdefault(step.node_id, []).append(result)
            continue

        if reading.value is None:
            result = RequirementResult(
                requirement_id=step.requirement_id,
                node_id=step.node_id,
                status=VerificationStatus.ERROR,
                target=step.target,
                message=f"Step {step.step_id} requires a numeric Quantity reading",
                evidence=[evidence_path],
            )
            results.append(result)
            per_node_results.setdefault(step.node_id, []).append(result)
            continue

        # Check instrument range if known.
        instrument = instruments_by_id.get(step.instrument_id or "")
        reading_qty = as_quantity(reading.value)
        active_range = step.instrument_range
        if instrument is not None and active_range is None:
            active_range = (
                instrument.measurement_range
                or instrument.voltage_range
                or instrument.current_range
            )
        if active_range is not None and convertible(reading_qty, active_range.min):
            low = float(as_quantity(active_range.min).to(reading_qty.units).magnitude)
            high = float(as_quantity(active_range.max).to(reading_qty.units).magnitude)
            val = float(reading_qty.magnitude)
            if not (low - 1e-9 <= val <= high + 1e-9):
                result = RequirementResult(
                    requirement_id=step.requirement_id,
                    node_id=step.node_id,
                    status=VerificationStatus.ERROR,
                    actual=Quantity.model_validate(quantity_dict(reading_qty)),
                    target=step.target,
                    message=f"Reading {val:g} {reading_qty.units} is outside instrument range [{low:g}, {high:g}] {reading_qty.units}",
                    evidence=[evidence_path],
                )
                results.append(result)
                per_node_results.setdefault(step.node_id, []).append(result)
                continue

        if (
            step.instrument_resolution is not None
            and step.tolerance is not None
            and convertible(step.instrument_resolution, step.tolerance)
        ):
            res_mag = float(
                as_quantity(step.instrument_resolution)
                .to(step.tolerance.unit)
                .magnitude
            )
            tol_mag = float(as_quantity(step.tolerance).magnitude)
            if tol_mag > 0 and res_mag > tol_mag / 4.0:
                warnings.append(
                    f"Step {step.step_id}: instrument resolution ({res_mag:g} {step.tolerance.unit}) is coarse relative to tolerance ({tol_mag:g} {step.tolerance.unit})"
                )

        metric_key = step.metric or step.requirement_id
        metrics[f"{step.node_id}.{metric_key}"] = Quantity.model_validate(
            quantity_dict(reading_qty)
        )
        raw_req = {
            "id": step.requirement_id,
            "node_id": step.node_id,
            "metric": metric_key,
            "operator": step.operator.value,
            "target": step.target.model_dump(mode="json"),
            **(
                {"tolerance": step.tolerance.model_dump(mode="json")}
                if step.tolerance
                else {}
            ),
        }
        evaluated = evaluate_requirement(
            raw_req,
            {metric_key: reading.value.model_dump(mode="json")},
            [evidence_path],
        )
        result = RequirementResult.model_validate(evaluated)
        results.append(result)
        per_node_results.setdefault(step.node_id, []).append(result)

    node_verification: dict[str, Any] = {}
    for node_id, node_rows in per_node_results.items():
        node_verification[node_id] = {
            "status": summarize_status(
                [row.model_dump(mode="json") for row in node_rows]
            ),
            "evidence": sorted({path for row in node_rows for path in row.evidence}),
            "requirements": {row.requirement_id: row.status.value for row in node_rows},
        }

    return metrics, results, node_verification, warnings
