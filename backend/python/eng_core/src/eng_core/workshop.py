"""Portable, brand-independent workshop capability profile contracts (workshop.yaml).

A workshop profile is separate from a product spine. Swapping workshop.yaml re-evaluates
fabrication DFM, part splitting, BOM fastener/connector/wire selection, make-vs-buy
trade-offs, and verification plans against the exact same spine.yaml.
"""

from __future__ import annotations

from enum import StrEnum
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import Field, ValidationError, field_validator, model_validator

from .models import ContractModel, Quantity, ValidationIssue, Vector3
from .spine import sha256_bytes, sha256_file
from .units import as_quantity

# Standard EIA imperial passive SMD package ordering (smaller index = smaller package).
SMD_PACKAGE_ORDER: tuple[str, ...] = (
    "01005",
    "0201",
    "0402",
    "0603",
    "0805",
    "1206",
    "1210",
    "1812",
    "2010",
    "2512",
)


class HardwareTier(StrEnum):
    TIER_A = "tier_a"  # Direct automated control or instrument read-back
    TIER_B = "tier_b"  # Human-in-the-loop guided measurement or manual tool
    TIER_C = "tier_c"  # Virtual / outsourced fabrication vendor


class OwnershipKind(StrEnum):
    IN_HOUSE = "in_house"
    OUTSOURCED = "outsourced"


class QuantityRange(ContractModel):
    min: Quantity
    max: Quantity

    @model_validator(mode="after")
    def min_must_not_exceed_max(self) -> QuantityRange:
        low = as_quantity(self.min)
        high = as_quantity(self.max)
        try:
            low_in_high = low.to(high.units)
        except Exception as exc:
            raise ValueError(
                f"Incompatible range units: {self.min.unit!r} vs {self.max.unit!r}"
            ) from exc
        if float(low_in_high.magnitude) > float(high.magnitude):
            raise ValueError("Range min must not exceed max")
        return self


class Envelope2D(ContractModel):
    x: Quantity
    y: Quantity


class SafetyLimits(ContractModel):
    max_voltage: Quantity | None = None
    max_current: Quantity | None = None
    max_power: Quantity | None = None
    max_temperature: Quantity | None = None
    max_force: Quantity | None = None
    max_duration: Quantity | None = None
    require_interlock: bool = False
    allowed_endpoints: list[str] = Field(default_factory=list)
    notes: str | None = None


class EquipmentControl(ContractModel):
    driver: str = Field(min_length=1)
    transport: Literal["lan", "usb", "serial", "modbus", "cli", "manual"] = "manual"
    protocol: str | None = None
    endpoint: str | None = None
    command_template: list[str] = Field(default_factory=list)
    actuates_hardware: bool = False
    requires_human_approval: bool = False
    safety_limits: SafetyLimits | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def actuation_requires_approval_and_limits(self) -> EquipmentControl:
        if self.actuates_hardware:
            if not self.requires_human_approval:
                raise ValueError(
                    "Equipment control with actuates_hardware=true must set requires_human_approval=true"
                )
            if self.safety_limits is None:
                raise ValueError(
                    "Equipment control with actuates_hardware=true must declare explicit safety_limits"
                )
        return self


class VendorEconomics(ContractModel):
    currency: str = Field(default="USD", min_length=1)
    lead_time: Quantity
    setup_cost: float = Field(default=0.0, ge=0.0)
    cost_per_part: float = Field(default=0.0, ge=0.0)
    cost_per_cm3: float = Field(default=0.0, ge=0.0)
    cost_per_cm2: float = Field(default=0.0, ge=0.0)
    min_order_qty: int = Field(default=1, ge=1)
    dfm_notes: list[str] = Field(default_factory=list)


class FabricationCapability(ContractModel):
    id: str = Field(min_length=1)
    label: str | None = None
    process: Literal[
        "fdm",
        "sla",
        "sls",
        "cnc_mill",
        "cnc_lathe",
        "laser_cut",
        "waterjet",
        "sheet_metal",
        "pcb_fab",
        "pcba",
        "other",
    ]
    ownership: OwnershipKind = OwnershipKind.IN_HOUSE
    tier: HardwareTier = HardwareTier.TIER_B
    envelope: Vector3
    enclosed: bool = False
    abrasive_capable: bool = False
    max_nozzle_temp: Quantity | None = None
    max_bed_temp: Quantity | None = None
    max_chamber_temp: Quantity | None = None
    supported_materials: list[str] = Field(default_factory=list)
    tool_diameter: Quantity | None = None
    available_tool_diameters: list[Quantity] = Field(default_factory=list)
    min_wall_thickness: Quantity | None = None
    min_feature_size: Quantity | None = None
    min_hole_diameter: Quantity | None = None
    tolerance: Quantity | None = None
    tolerance_class: str | None = None
    max_overhang_angle: Quantity | None = None
    can_reorient_xy: bool = True
    can_reorient_z: bool = True
    control: EquipmentControl | None = None
    economics: VendorEconomics | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def outsourced_uses_tier_c(self) -> FabricationCapability:
        if (
            self.ownership == OwnershipKind.OUTSOURCED
            and self.tier != HardwareTier.TIER_C
        ):
            raise ValueError(
                f"Outsourced fabrication capability {self.id!r} must use tier='tier_c'"
            )
        return self


class ElectronicsStation(ContractModel):
    id: str = Field(min_length=1)
    kind: Literal[
        "soldering_iron",
        "hot_air",
        "reflow_hotplate",
        "fume_extractor",
        "preheater",
        "pick_and_place",
        "other",
    ]
    label: str | None = None
    max_temp: Quantity | None = None
    max_power: Quantity | None = None
    work_area: Envelope2D | None = None
    nozzle_diameters: list[Quantity] = Field(default_factory=list)
    filter_type: str | None = None
    control: EquipmentControl | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class ElectronicsCapability(ContractModel):
    reflow_hotplate_area: Envelope2D | None = None
    max_reflow_temp: Quantity | None = None
    min_smd_package: str | None = None
    min_pin_pitch: Quantity | None = None
    bga_capable: bool = False
    qfn_capable: bool = False
    hot_air_rework: bool = False
    soldering_iron: bool = False
    fume_extraction: bool = False
    fume_filter_type: str | None = None
    stations: list[ElectronicsStation] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("min_smd_package")
    @classmethod
    def smd_package_is_known(cls, value: str | None) -> str | None:
        if value is not None and value not in SMD_PACKAGE_ORDER:
            raise ValueError(
                f"Unsupported SMD package code {value!r}; expected one of {', '.join(SMD_PACKAGE_ORDER)}"
            )
        return value


class FastenerStock(ContractModel):
    thread: str = Field(min_length=1)
    nominal_diameter: Quantity
    clearance_hole: Quantity | None = None
    lengths: list[Quantity] = Field(default_factory=list)
    head_types: list[str] = Field(default_factory=list)
    drive_type: str | None = None
    material: str | None = None
    standard: str | None = None


class InsertStock(ContractModel):
    thread: str = Field(min_length=1)
    kind: Literal["heat_set", "press_fit", "helical", "other"] = "heat_set"
    nominal_diameter: Quantity
    boss_hole_diameter: Quantity | None = None
    outer_diameter: Quantity | None = None
    lengths: list[Quantity] = Field(default_factory=list)
    material: str | None = None


class WireStock(ContractModel):
    gauge_awg: int | None = None
    cross_section: Quantity
    insulation: str | None = None
    max_current: Quantity
    max_voltage: Quantity
    max_temp: Quantity | None = None


class ConnectorStock(ContractModel):
    family: str = Field(min_length=1)
    pitch: Quantity | None = None
    pin_counts: list[int] = Field(default_factory=list)
    max_current: Quantity
    max_voltage: Quantity
    wire_gauges_awg: list[int] = Field(default_factory=list)
    crimp_capable: bool = True
    metadata: dict[str, Any] = Field(default_factory=dict)


class HandToolCapability(ContractModel):
    id: str = Field(min_length=1)
    kind: Literal[
        "crimper", "hex_driver", "torque_driver", "stripper", "cutter", "other"
    ]
    label: str | None = None
    wire_gauges_awg: list[int] = Field(default_factory=list)
    connector_families: list[str] = Field(default_factory=list)
    sizes: list[Quantity] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)


class StockInventory(ContractModel):
    fasteners: list[FastenerStock] = Field(default_factory=list)
    inserts: list[InsertStock] = Field(default_factory=list)
    wires: list[WireStock] = Field(default_factory=list)
    connectors: list[ConnectorStock] = Field(default_factory=list)
    hand_tools: list[HandToolCapability] = Field(default_factory=list)


class InstrumentCapability(ContractModel):
    id: str = Field(min_length=1)
    kind: Literal[
        "oscilloscope",
        "psu",
        "logic_analyzer",
        "multimeter",
        "caliper",
        "micrometer",
        "scale",
        "thermal_camera",
        "other",
    ]
    label: str | None = None
    tier: HardwareTier = HardwareTier.TIER_B
    channels: int | None = Field(default=None, ge=1)
    adc_bits: int | None = Field(default=None, ge=1)
    bandwidth: Quantity | None = None
    sample_rate: Quantity | None = None
    protocol_decode: list[str] = Field(default_factory=list)
    voltage_range: QuantityRange | None = None
    current_range: QuantityRange | None = None
    max_power: Quantity | None = None
    programmable: bool = False
    current_limiting: bool = False
    measurement_range: QuantityRange | None = None
    resolution: Quantity | None = None
    accuracy: Quantity | None = None
    counts: int | None = Field(default=None, ge=1)
    capabilities: list[str] = Field(default_factory=list)
    control: EquipmentControl | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class WorkshopProfile(ContractModel):
    schema_version: Literal[1] = 1
    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    description: str | None = None
    fabrication: list[FabricationCapability] = Field(default_factory=list)
    electronics: ElectronicsCapability = Field(default_factory=ElectronicsCapability)
    stock: StockInventory = Field(default_factory=StockInventory)
    instruments: list[InstrumentCapability] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)


class WorkshopValidationReport(ContractModel):
    valid: bool
    workshop_id: str | None = None
    workshop_sha256: str
    fabrication_count: int = 0
    instrument_count: int = 0
    issues: list[ValidationIssue] = Field(default_factory=list)


def _check_positive_quantity(
    value: Quantity | None,
    unit: str,
    path: str,
    issues: list[ValidationIssue],
    allow_zero: bool = False,
) -> None:
    if value is None:
        return
    try:
        magnitude = float(as_quantity(value).to(unit).magnitude)
    except Exception as exc:
        issues.append(
            ValidationIssue(
                path=path, message=f"Quantity cannot convert to {unit!r}: {exc}"
            )
        )
        return
    if allow_zero and magnitude < 0:
        issues.append(
            ValidationIssue(path=path, message="Quantity must be non-negative")
        )
    elif not allow_zero and magnitude <= 0:
        issues.append(ValidationIssue(path=path, message="Quantity must be positive"))


def load_workshop(path: str | Path) -> WorkshopProfile:
    resolved = Path(path).expanduser().resolve()
    with resolved.open("r", encoding="utf-8") as stream:
        raw = yaml.safe_load(stream)
    if not isinstance(raw, dict):
        raise ValueError("workshop.yaml must contain a mapping")
    return WorkshopProfile.model_validate(raw)


def validate_workshop_profile(
    profile: WorkshopProfile, workshop_sha256: str
) -> WorkshopValidationReport:
    issues: list[ValidationIssue] = []
    seen_equipment_ids: set[str] = set()

    for fab in profile.fabrication:
        base = f"fabrication.{fab.id}"
        if fab.id in seen_equipment_ids:
            issues.append(
                ValidationIssue(path=base, message=f"Duplicate equipment id {fab.id!r}")
            )
        seen_equipment_ids.add(fab.id)
        for axis in ("x", "y", "z"):
            _check_positive_quantity(
                getattr(fab.envelope, axis), "mm", f"{base}.envelope.{axis}", issues
            )
        _check_positive_quantity(
            fab.tool_diameter, "mm", f"{base}.tool_diameter", issues
        )
        _check_positive_quantity(
            fab.min_wall_thickness, "mm", f"{base}.min_wall_thickness", issues
        )
        _check_positive_quantity(
            fab.min_feature_size, "mm", f"{base}.min_feature_size", issues
        )
        _check_positive_quantity(
            fab.min_hole_diameter, "mm", f"{base}.min_hole_diameter", issues
        )
        _check_positive_quantity(fab.tolerance, "mm", f"{base}.tolerance", issues)
        _check_positive_quantity(
            fab.max_overhang_angle,
            "deg",
            f"{base}.max_overhang_angle",
            issues,
            allow_zero=True,
        )
        if fab.tier == HardwareTier.TIER_A and fab.control is None:
            issues.append(
                ValidationIssue(
                    path=base,
                    message="Tier A fabrication capability must declare control configuration",
                )
            )
        if fab.economics is not None:
            _check_positive_quantity(
                fab.economics.lead_time,
                "hour",
                f"{base}.economics.lead_time",
                issues,
                allow_zero=True,
            )

    if profile.electronics.reflow_hotplate_area is not None:
        _check_positive_quantity(
            profile.electronics.reflow_hotplate_area.x,
            "mm",
            "electronics.reflow_hotplate_area.x",
            issues,
        )
        _check_positive_quantity(
            profile.electronics.reflow_hotplate_area.y,
            "mm",
            "electronics.reflow_hotplate_area.y",
            issues,
        )
    _check_positive_quantity(
        profile.electronics.min_pin_pitch, "mm", "electronics.min_pin_pitch", issues
    )
    _check_positive_quantity(
        profile.electronics.max_reflow_temp,
        "degC",
        "electronics.max_reflow_temp",
        issues,
    )

    seen_station_ids: set[str] = set()
    for station in profile.electronics.stations:
        base = f"electronics.stations.{station.id}"
        if station.id in seen_station_ids:
            issues.append(
                ValidationIssue(
                    path=base,
                    message=f"Duplicate electronics station id {station.id!r}",
                )
            )
        seen_station_ids.add(station.id)
        if station.work_area is not None:
            _check_positive_quantity(
                station.work_area.x, "mm", f"{base}.work_area.x", issues
            )
            _check_positive_quantity(
                station.work_area.y, "mm", f"{base}.work_area.y", issues
            )
        _check_positive_quantity(station.max_power, "W", f"{base}.max_power", issues)

    for index, fastener in enumerate(profile.stock.fasteners):
        _check_positive_quantity(
            fastener.nominal_diameter,
            "mm",
            f"stock.fasteners[{index}].nominal_diameter",
            issues,
        )
        _check_positive_quantity(
            fastener.clearance_hole,
            "mm",
            f"stock.fasteners[{index}].clearance_hole",
            issues,
        )
    for index, insert in enumerate(profile.stock.inserts):
        _check_positive_quantity(
            insert.nominal_diameter,
            "mm",
            f"stock.inserts[{index}].nominal_diameter",
            issues,
        )
        _check_positive_quantity(
            insert.boss_hole_diameter,
            "mm",
            f"stock.inserts[{index}].boss_hole_diameter",
            issues,
        )
    for index, wire in enumerate(profile.stock.wires):
        _check_positive_quantity(
            wire.cross_section, "mm**2", f"stock.wires[{index}].cross_section", issues
        )
        _check_positive_quantity(
            wire.max_current, "A", f"stock.wires[{index}].max_current", issues
        )
        _check_positive_quantity(
            wire.max_voltage, "V", f"stock.wires[{index}].max_voltage", issues
        )
    for index, connector in enumerate(profile.stock.connectors):
        _check_positive_quantity(
            connector.pitch, "mm", f"stock.connectors[{index}].pitch", issues
        )
        _check_positive_quantity(
            connector.max_current, "A", f"stock.connectors[{index}].max_current", issues
        )
        _check_positive_quantity(
            connector.max_voltage, "V", f"stock.connectors[{index}].max_voltage", issues
        )

    for instrument in profile.instruments:
        base = f"instruments.{instrument.id}"
        if instrument.id in seen_equipment_ids:
            issues.append(
                ValidationIssue(
                    path=base, message=f"Duplicate equipment id {instrument.id!r}"
                )
            )
        seen_equipment_ids.add(instrument.id)
        if instrument.tier == HardwareTier.TIER_C:
            issues.append(
                ValidationIssue(
                    path=base,
                    message="Instruments must be tier_a or tier_b (tier_c is for virtual vendors)",
                )
            )
        if instrument.tier == HardwareTier.TIER_A and instrument.control is None:
            issues.append(
                ValidationIssue(
                    path=base,
                    message="Tier A instrument must declare control configuration",
                )
            )
        _check_positive_quantity(
            instrument.bandwidth, "Hz", f"{base}.bandwidth", issues
        )
        _check_positive_quantity(
            instrument.sample_rate, "Hz", f"{base}.sample_rate", issues
        )
        _check_positive_quantity(instrument.max_power, "W", f"{base}.max_power", issues)
        if instrument.resolution is not None:
            try:
                if float(as_quantity(instrument.resolution).magnitude) <= 0:
                    issues.append(
                        ValidationIssue(
                            path=f"{base}.resolution",
                            message="Resolution must be positive",
                        )
                    )
            except Exception as exc:
                issues.append(
                    ValidationIssue(
                        path=f"{base}.resolution", message=f"Invalid resolution: {exc}"
                    )
                )

    return WorkshopValidationReport(
        valid=not any(issue.severity == "error" for issue in issues),
        workshop_id=profile.id,
        workshop_sha256=workshop_sha256,
        fabrication_count=len(profile.fabrication),
        instrument_count=len(profile.instruments),
        issues=issues,
    )


def validate_workshop(
    path: str | Path,
) -> tuple[WorkshopProfile | None, WorkshopValidationReport]:
    resolved = Path(path).expanduser().resolve()
    digest = sha256_file(resolved) if resolved.is_file() else sha256_bytes(b"")
    try:
        profile = load_workshop(resolved)
    except (OSError, ValueError, ValidationError, yaml.YAMLError) as exc:
        return None, WorkshopValidationReport(
            valid=False,
            workshop_id=None,
            workshop_sha256=digest,
            issues=[ValidationIssue(path=str(path), message=str(exc))],
        )
    return profile, validate_workshop_profile(profile, digest)


def smd_package_supported(required: str, min_capable: str | None) -> bool:
    """Return True if the workshop's min_capable SMD package can place/rework required."""
    if min_capable is None:
        return False
    if required not in SMD_PACKAGE_ORDER or min_capable not in SMD_PACKAGE_ORDER:
        return False
    return SMD_PACKAGE_ORDER.index(required) >= SMD_PACKAGE_ORDER.index(min_capable)
