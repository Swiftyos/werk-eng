"""Pluggable 3-tier hardware, instrument, and virtual-vendor adapter contracts.

Tier A: Direct automated control / read-back (SCPI, Serial/Modbus PSU, logic analyzer CLI,
        slicer CLI / printer queue). Physical actuation requires explicit human approval
        and validated safety limits before any transport call.
Tier B: Human-in-the-loop guided checks (structured measurement travelers & reading ingest).
Tier C: Virtual / outsourced fabrication vendors (DFM, lead-time, and cost models).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from pydantic import Field

from ..models import Artifact, ContractModel, Quantity, RequirementResult
from ..units import as_quantity
from ..workshop import (
    EquipmentControl,
    FabricationCapability,
    HardwareTier,
    InstrumentCapability,
    SafetyLimits,
    WorkshopProfile,
)


class HardwareError(RuntimeError):
    """Base error for hardware/instrument adapter failures."""


class HardwareApprovalError(HardwareError):
    """Raised when physical hardware actuation lacks explicit human approval."""


class HardwareSafetyError(HardwareError):
    """Raised when requested parameters exceed configured safety limits."""


class HumanApproval(ContractModel):
    approved: bool
    approver: str = Field(min_length=1)
    reason: str = Field(min_length=1)
    approved_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


@dataclass
class HardwareExecutionContext:
    project_dir: Path
    run_dir: Path
    workshop: WorkshopProfile
    workshop_sha256: str
    equipment: InstrumentCapability | FabricationCapability
    operation: str
    parameters: dict[str, Any] = field(default_factory=dict)
    approval: HumanApproval | None = None


@dataclass
class HardwareDriverResult:
    actuates_hardware: bool
    metrics: dict[str, Quantity] = field(default_factory=dict)
    requirement_results: list[RequirementResult] = field(default_factory=list)
    artifacts: list[Artifact] = field(default_factory=list)
    inputs: list[Artifact] = field(default_factory=list)
    command: list[str] = field(default_factory=list)
    raw_response: dict[str, Any] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)


class HardwareDriver(Protocol):
    name: str
    version: str
    tier: HardwareTier
    supported_kinds: tuple[str, ...]

    def is_actuating(
        self, operation: str, equipment: InstrumentCapability | FabricationCapability
    ) -> bool:
        """Return True when the operation energizes, heats, moves, or starts physical equipment."""

    def execute(self, context: HardwareExecutionContext) -> HardwareDriverResult:
        """Execute read-back or approved/safety-checked actuation with provenance artifacts."""


class HardwareDriverRegistry:
    def __init__(self) -> None:
        self._drivers: dict[str, HardwareDriver] = {}

    def register(self, driver: HardwareDriver) -> None:
        self._drivers[driver.name] = driver

    def get(self, name: str) -> HardwareDriver:
        try:
            return self._drivers[name]
        except KeyError as exc:
            raise HardwareError(
                f"Unknown hardware driver {name!r}; available: {', '.join(sorted(self._drivers))}"
            ) from exc

    def names(self) -> list[str]:
        return sorted(self._drivers)

    def describe(self) -> list[dict[str, Any]]:
        return [
            {
                "name": driver.name,
                "version": driver.version,
                "tier": driver.tier.value,
                "supported_kinds": list(driver.supported_kinds),
            }
            for _, driver in sorted(self._drivers.items())
        ]


def _compare_limit(
    requested: Any, limit: Quantity | None, label: str, unit: str
) -> float | None:
    if requested is None:
        return None
    try:
        req_qty = as_quantity(requested)
        req_val = float(req_qty.to(unit).magnitude)
    except Exception as exc:
        raise HardwareSafetyError(
            f"Invalid {label!r} parameter {requested!r}; expected a quantity "
            f"convertible to {unit!r}: {exc}"
        ) from exc
    if req_val < 0:
        raise HardwareSafetyError(
            f"Requested {label} ({req_val} {unit}) must be non-negative"
        )
    if limit is not None:
        try:
            max_val = float(as_quantity(limit).to(unit).magnitude)
        except Exception as exc:
            raise HardwareSafetyError(
                f"Invalid safety limit for {label!r} ({limit!r}); expected unit "
                f"convertible to {unit!r}: {exc}"
            ) from exc
        if req_val > max_val + 1e-12:
            raise HardwareSafetyError(
                f"Requested {label} ({req_val:g} {unit}) exceeds safety limit ({max_val:g} {unit})"
            )
    return req_val


def validate_safety_limits(
    limits: SafetyLimits | None,
    parameters: dict[str, Any],
    endpoint: str | None = None,
    *,
    equipment_id: str | None = None,
) -> None:
    """Validate requested actuation parameters against explicit SafetyLimits using Pint units."""
    eq_ctx = f" for equipment {equipment_id!r}" if equipment_id else ""
    if limits is None:
        raise HardwareSafetyError(
            f"Physical hardware actuation{eq_ctx} requires explicit safety_limits "
            "(configure workshop.yaml control.safety_limits)."
        )
    if (
        endpoint
        and limits.allowed_endpoints
        and endpoint not in limits.allowed_endpoints
    ):
        allowed = ", ".join(repr(ep) for ep in limits.allowed_endpoints)
        raise HardwareSafetyError(
            f"Endpoint {endpoint!r}{eq_ctx} is not in allowed_endpoints [{allowed}] "
            "(configure workshop.yaml control.safety_limits.allowed_endpoints)."
        )
    if limits.require_interlock and not bool(
        parameters.get("interlock_confirmed", False)
    ):
        raise HardwareSafetyError(
            f"Safety interlock confirmation (interlock_confirmed=true) is required{eq_ctx} "
            "(workshop.yaml control.safety_limits.require_interlock=true)."
        )

    voltage_v = _compare_limit(
        parameters.get("voltage"), limits.max_voltage, "voltage", "V"
    )
    current_a = _compare_limit(
        parameters.get("current"), limits.max_current, "current", "A"
    )
    _compare_limit(parameters.get("power"), limits.max_power, "power", "W")
    _compare_limit(
        parameters.get("temperature"), limits.max_temperature, "temperature", "degC"
    )
    _compare_limit(
        parameters.get("nozzle_temperature"),
        limits.max_temperature,
        "nozzle_temperature",
        "degC",
    )
    _compare_limit(
        parameters.get("bed_temperature"),
        limits.max_temperature,
        "bed_temperature",
        "degC",
    )
    _compare_limit(parameters.get("force"), limits.max_force, "force", "N")
    _compare_limit(parameters.get("duration"), limits.max_duration, "duration", "s")

    if voltage_v is not None and current_a is not None and limits.max_power is not None:
        implied_w = voltage_v * current_a
        try:
            max_w = float(as_quantity(limits.max_power).to("W").magnitude)
        except Exception as exc:
            raise HardwareSafetyError(
                f"Invalid safety limit for 'power' ({limits.max_power!r}); expected unit "
                f"convertible to 'W': {exc}"
            ) from exc
        if implied_w > max_w + 1e-9:
            raise HardwareSafetyError(
                f"Implied power ({implied_w:g} W = {voltage_v:g} V * {current_a:g} A) "
                f"exceeds safety limit ({max_w:g} W){eq_ctx}"
            )


def enforce_actuation_guard(
    control: EquipmentControl | None,
    actuates_hardware: bool,
    parameters: dict[str, Any],
    approval: HumanApproval | None,
    *,
    equipment_id: str | None = None,
) -> None:
    """Fail closed before any physical actuation: verify control policy, safety limits, and approval."""
    if not actuates_hardware:
        return
    eq_ctx = f" for equipment {equipment_id!r}" if equipment_id else ""
    if control is None:
        raise HardwareSafetyError(
            f"Physical actuation{eq_ctx} requires equipment control configuration "
            "(configure workshop.yaml control.*)."
        )
    if not control.requires_human_approval:
        raise HardwareApprovalError(
            f"Physical actuation{eq_ctx} is forbidden unless requires_human_approval=true "
            "(configure workshop.yaml control.requires_human_approval)."
        )
    if approval is None or not approval.approved:
        raise HardwareApprovalError(
            f"Physical hardware actuation{eq_ctx} requires explicit human approval "
            "(approved=true, approver, reason)."
        )
    validate_safety_limits(
        control.safety_limits,
        parameters,
        endpoint=control.endpoint,
        equipment_id=equipment_id,
    )
