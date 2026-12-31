"""Versioned contracts for the recursive engineering spine and solver runs.

The models deliberately contain no product-specific fields. Product knowledge lives in
project-owned source scripts and parameter values.
"""

from __future__ import annotations

import math
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any, Literal, TypeAlias

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from typing_extensions import TypeAliasType

from .units import convertible, validate_unit, validate_unit_dimension

PATH_SAFE_ID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_-]*$"


class ContractModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class NodeKind(StrEnum):
    PART = "part"
    ASSEMBLY = "assembly"
    SYSTEM = "system"
    WORKCELL = "workcell"
    LINE = "line"
    PLANT = "plant"


class PortKind(StrEnum):
    MECHANICAL = "mechanical"
    THERMAL = "thermal"
    ELECTRICAL = "electrical"
    FLUID = "fluid"
    RF = "rf"
    MATERIAL_FLOW = "material_flow"


class PortDirection(StrEnum):
    INPUT = "input"
    OUTPUT = "output"
    BIDIRECTIONAL = "bidirectional"


class VerificationStatus(StrEnum):
    UNVERIFIED = "unverified"
    PASS = "pass"
    FAIL = "fail"
    STALE = "stale"
    ERROR = "error"


class RunStatus(StrEnum):
    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"


class RunType(StrEnum):
    BUILD = "build"
    SOLVER = "solver"
    OPTIMIZATION = "optimization"
    MEASUREMENT = "measurement"
    HARDWARE = "hardware"


class ComparisonOperator(StrEnum):
    LT = "<"
    LE = "<="
    GT = ">"
    GE = ">="
    EQ = "=="
    NE = "!="


class Quantity(ContractModel):
    value: float = Field(allow_inf_nan=False)
    unit: str = Field(min_length=1)

    @field_validator("unit")
    @classmethod
    def unit_must_be_known(cls, value: str) -> str:
        return validate_unit(value)


Scalar: TypeAlias = str | int | float | bool | None
ParameterValue = TypeAliasType(
    "ParameterValue",
    "Quantity | Scalar | list[ParameterValue] | dict[str, ParameterValue]",
)


class Direction(ContractModel):
    x: float = Field(default=0.0, allow_inf_nan=False)
    y: float = Field(default=0.0, allow_inf_nan=False)
    z: float = Field(default=1.0, allow_inf_nan=False)

    def is_zero(self) -> bool:
        return (self.x * self.x + self.y * self.y + self.z * self.z) == 0.0


class Vector3(ContractModel):
    x: Quantity
    y: Quantity
    z: Quantity

    @field_validator("x", "y", "z")
    @classmethod
    def component_must_be_length(cls, value: Quantity) -> Quantity:
        validate_unit_dimension(value.unit, "m", label="Vector3 component unit")
        return value


class Rotation(ContractModel):
    axis: Direction = Field(default_factory=Direction)
    angle: Quantity = Field(default_factory=lambda: Quantity(value=0, unit="deg"))

    @field_validator("axis")
    @classmethod
    def axis_must_be_nonzero(cls, value: Direction) -> Direction:
        if value.is_zero():
            raise ValueError("rotation axis must be non-zero")
        return value

    @field_validator("angle")
    @classmethod
    def angle_must_be_angular(cls, value: Quantity) -> Quantity:
        validate_unit_dimension(value.unit, "rad", label="rotation angle unit")
        return value


class Transform(ContractModel):
    translation: Vector3 | None = None
    rotation: Rotation | None = None
    scale: float = Field(default=1.0, allow_inf_nan=False)

    @field_validator("scale")
    @classmethod
    def scale_must_be_positive(cls, value: float) -> float:
        if not math.isfinite(value) or value <= 0:
            raise ValueError("scale must be positive")
        return value


class Interface(ContractModel):
    standard: str = Field(min_length=1)
    definition: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("standard")
    @classmethod
    def standard_must_not_be_blank(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("interface standard must not be blank")
        return stripped


class Port(ContractModel):
    id: str = Field(min_length=1, pattern=PATH_SAFE_ID_PATTERN)
    kind: PortKind
    direction: PortDirection = PortDirection.BIDIRECTIONAL
    interface: Interface | None = None
    position: Vector3 | None = None
    normal: Direction | None = None
    description: str | None = None

    @field_validator("normal")
    @classmethod
    def normal_must_be_nonzero(cls, value: Direction | None) -> Direction | None:
        if value is not None and value.is_zero():
            raise ValueError("port normal must be non-zero")
        return value


class Endpoint(ContractModel):
    node: str = Field(min_length=1)
    port: str = Field(min_length=1)


class Connection(ContractModel):
    id: str = Field(min_length=1, pattern=PATH_SAFE_ID_PATTERN)
    source: Endpoint
    target: Endpoint
    kind: PortKind
    metadata: dict[str, Any] = Field(default_factory=dict)


class Source(ContractModel):
    script: str = Field(min_length=1)
    entrypoint: str = "build"
    language: Literal["python"] = "python"
    length_unit: str = "mm"
    timeout_seconds: float = Field(default=120, gt=0, allow_inf_nan=False)
    args: dict[str, Any] = Field(default_factory=dict)

    @field_validator("script")
    @classmethod
    def script_is_relative(cls, value: str) -> str:
        parts = value.split("/")
        if (
            "\\" in value
            or "\x00" in value
            or value.startswith("/")
            or ".." in parts
            or any(not part for part in parts)
            or ":" in parts[0]
        ):
            raise ValueError("script must be a safe project-relative path")
        return value

    @field_validator("length_unit")
    @classmethod
    def length_unit_must_be_known(cls, value: str) -> str:
        return validate_unit_dimension(value, "m", label="length_unit")


class Verification(ContractModel):
    status: VerificationStatus = VerificationStatus.UNVERIFIED
    evidence: list[str] = Field(default_factory=list)
    last_run_id: str | None = None


class Requirement(ContractModel):
    id: str = Field(min_length=1, pattern=PATH_SAFE_ID_PATTERN)
    description: str = Field(min_length=1)
    category: Literal[
        "dimensional", "performance", "interface", "safety", "manufacturing", "other"
    ] = "other"
    metric: str | None = None
    adapter: str | None = None
    operator: ComparisonOperator = ComparisonOperator.EQ
    target: Quantity | None = None
    tolerance: Quantity | None = None
    verification: Verification = Field(default_factory=Verification)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def metric_has_a_target(self) -> Requirement:
        if self.metric is not None and self.target is None:
            raise ValueError(f"Requirement {self.id!r} has a metric but no target")
        if self.tolerance is not None:
            if self.target is None:
                raise ValueError(
                    f"Requirement {self.id!r} has a tolerance but no target"
                )
            if self.tolerance.value < 0:
                raise ValueError(
                    f"Requirement {self.id!r} tolerance must be non-negative"
                )
            if not convertible(self.tolerance, self.target):
                raise ValueError(
                    f"Requirement {self.id!r} tolerance unit {self.tolerance.unit!r} "
                    f"is not compatible with target unit {self.target.unit!r}"
                )
        return self


class Variant(ContractModel):
    id: str = Field(min_length=1, pattern=PATH_SAFE_ID_PATTERN)
    description: str | None = None
    parameter_overrides: dict[str, ParameterValue] = Field(default_factory=dict)


class Node(ContractModel):
    id: str = Field(min_length=1, pattern=PATH_SAFE_ID_PATTERN)
    kind: NodeKind
    description: str | None = None
    parameters: dict[str, ParameterValue] = Field(default_factory=dict)
    ports: list[Port] = Field(default_factory=list)
    connections: list[Connection] = Field(default_factory=list)
    source: Source | None = None
    transform: Transform = Field(default_factory=Transform)
    variants: list[Variant] = Field(default_factory=list)
    active_variant: str | None = None
    requirements: list[Requirement] = Field(default_factory=list)
    verification: Verification = Field(default_factory=Verification)
    children: list[Node] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def active_variant_exists(self) -> Node:
        if self.active_variant is not None and self.active_variant not in {
            v.id for v in self.variants
        }:
            raise ValueError(f"Unknown active variant {self.active_variant!r}")
        return self


class Project(ContractModel):
    name: str = Field(min_length=1)
    description: str | None = None
    default_length_unit: str = "mm"
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("default_length_unit")
    @classmethod
    def default_unit_must_be_known(cls, value: str) -> str:
        return validate_unit_dimension(value, "m", label="default_length_unit")


class Spine(ContractModel):
    schema_version: Literal[1] = 1
    project: Project
    root: Node
    metadata: dict[str, Any] = Field(default_factory=dict)


class Artifact(ContractModel):
    path: str
    sha256: str
    media_type: str
    role: str


class RequirementResult(ContractModel):
    requirement_id: str
    node_id: str
    status: VerificationStatus
    actual: Quantity | None = None
    target: Quantity | None = None
    message: str
    evidence: list[str] = Field(default_factory=list)


class SolverRun(ContractModel):
    schema_version: Literal[1] = 1
    run_id: str
    run_type: RunType
    adapter: str
    adapter_version: str
    status: RunStatus
    verification_status: VerificationStatus = VerificationStatus.UNVERIFIED
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    started_at: datetime | None = None
    finished_at: datetime | None = None
    project: str
    spine_sha256: str
    workshop_sha256: str | None = None
    source_hashes: dict[str, str] = Field(default_factory=dict)
    command: list[str] = Field(default_factory=list)
    inputs: list[Artifact] = Field(default_factory=list)
    outputs: list[Artifact] = Field(default_factory=list)
    metrics: dict[str, Quantity] = Field(default_factory=dict)
    requirement_results: list[RequirementResult] = Field(default_factory=list)
    error: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class ValidationIssue(ContractModel):
    path: str
    message: str
    severity: Literal["error", "warning"] = "error"


class ValidationReport(ContractModel):
    valid: bool
    node_count: int
    spine_sha256: str
    issues: list[ValidationIssue] = Field(default_factory=list)


Node.model_rebuild()
Requirement.model_rebuild()
Spine.model_rebuild()
SolverRun.model_rebuild()
