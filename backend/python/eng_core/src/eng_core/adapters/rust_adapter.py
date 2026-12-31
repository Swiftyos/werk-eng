"""Optional, evidence-gated Aura-Lab Rust execution behind public adapters.

The router in this module never changes a public adapter name, domain, version, or
build requirement.  'engine=downstream' (and 'auto' without enabled evidence
and a hash-matched available binary) uses the wrapped adapter.  Rust is native-only; the existing 'backend' option
continues to control downstream execution and is deliberately not a Rust Docker
fallback.

Evidence contract (schema version 2)
------------------------------------
'rust/evidence/<functional-adapter>/<capability>.json' is strict JSON with
no unknown or duplicate fields.  Its required identity and run links are::

    {
      "schema_version": 2,
      "adapter": "cfd",
      "capability": "lbm_wind_tunnel",
      "baseline_adapter": "cfd",
      "candidate_version": "0.1.0",
      "downstream_version": "<content fingerprint>",
      "case_sha256": "<64 hex>",
      "source_sha256": "<64 hex>",
      "binary_sha256": "<64 hex>",
      "baseline_run": {"path": "baseline.json", "sha256": "<64 hex>"},
      "candidate_run": {"path": "candidate.json", "sha256": "<64 hex>"},
      "correctness_metric": "max_relative_error",
      "comparisons": [{
        "metric": "runtime_seconds",
        "candidate": 1.0,
        "baseline": 2.0,
        "direction": "lower",
        "candidate_max": 1.5,
        "max_ratio_to_baseline": 0.75
      }]
    }

Evidence paths, manifests, and bundled SolverRun records use exact functional
public adapter names.  Both hash-pinned runs and all of
their referenced artifacts must be present in the bundle.  They must describe
the same canonical case, parameters, inputs, spine and downstream backend.
Real service runs may hash raw 'spine.yaml'; a hash-pinned 'spine-source'
artifact then proves that those bytes parse to the canonical case spine.

Every requirement assigned to the executed adapter must have passing,
artifact-backed evidence that recomputes from the recorded metrics.  Geometry
requirements use the metrics for their own node.  The correctness metric must
be linked to a passing requirement, and at least one separate comparison must
show strictly better candidate performance.  Every comparison must satisfy its
direction and all supplied absolute and ratio thresholds.

'case_sha256' covers the canonical 'case.json' provenance artifact; the Rust
CLI's smaller 'input.json' remains capability/parameters/spine only.
'source_sha256' covers declared Rust sources, workspace Cargo files, the
lockfile and capability manifests.  'binary_sha256' pins the exact executable;
readiness, staging and execution all verify it.  Use
:func:`compute_rust_source_sha256` and the staged binary hash when recording a
comparison.

Rust process output (independent of evidence schema v2) is a JSON object with a required non-empty 'metrics'
mapping of typed '{"value": number, "unit": string}' quantities and an
optional 'artifacts' list and 'metadata' object.  Artifact entries are run-relative path strings or
objects with 'path' and optional 'media_type'/'role'.  'schema_version'
is optional but, when present, must be 1.  Requirements are evaluated locally
against the public downstream adapter name, never a Rust crate name.
"""

from __future__ import annotations

import hashlib
import inspect
import json
import math
import mimetypes
import os
import re
import shutil
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal, TypedDict

import yaml
from pydantic import ValidationError

from ..models import Artifact, Quantity, SolverRun, Spine
from ..spine import dump_spine, sha256_bytes, sha256_file, source_scripts
from ..verification import evaluate_requirement
from .base import (
    AdapterContext,
    AdapterError,
    AdapterResult,
    SolverAdapter,
    external_source_hashes_for,
    source_paths_for,
)
from .runtime import (
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    evaluate_adapter_requirements,
    make_artifact,
    provenance_metadata,
    requirement_matches_adapter,
)

RUST_SCHEMA_VERSION = 1
EVIDENCE_SCHEMA_VERSION = 2
_ROUTER_KEYS = frozenset({"engine", "rust_capability", "record_rust_evidence"})
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")

ReadinessStatus = Literal[
    "missing", "not_ready", "disabled", "evidence_invalid", "stale", "enabled"
]

# Published as data as well as enforced by the dependency-free validator below.
# JSON Schema cannot express finite-number or cross-field checks; those are
# enforced explicitly and covered by tests.
EVIDENCE_JSON_SCHEMA: dict[str, Any] = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "title": "Eng-bench Rust comparative evidence",
    "type": "object",
    "additionalProperties": False,
    "required": [
        "schema_version",
        "adapter",
        "capability",
        "baseline_adapter",
        "candidate_version",
        "downstream_version",
        "case_sha256",
        "source_sha256",
        "binary_sha256",
        "baseline_run",
        "candidate_run",
        "correctness_metric",
        "comparisons",
    ],
    "properties": {
        "schema_version": {"const": EVIDENCE_SCHEMA_VERSION},
        "adapter": {"type": "string", "minLength": 1},
        "capability": {"type": "string", "minLength": 1},
        "baseline_adapter": {"type": "string", "minLength": 1},
        "candidate_version": {"type": "string", "minLength": 1},
        "downstream_version": {"type": "string", "minLength": 1},
        "case_sha256": {"type": "string", "pattern": "^[0-9a-fA-F]{64}$"},
        "source_sha256": {"type": "string", "pattern": "^[0-9a-fA-F]{64}$"},
        "binary_sha256": {"type": "string", "pattern": "^[0-9a-fA-F]{64}$"},
        "baseline_run": {
            "type": "object",
            "additionalProperties": False,
            "required": ["path", "sha256"],
            "properties": {
                "path": {"type": "string", "minLength": 1},
                "sha256": {"type": "string", "pattern": "^[0-9a-fA-F]{64}$"},
            },
        },
        "candidate_run": {
            "type": "object",
            "additionalProperties": False,
            "required": ["path", "sha256"],
            "properties": {
                "path": {"type": "string", "minLength": 1},
                "sha256": {"type": "string", "pattern": "^[0-9a-fA-F]{64}$"},
            },
        },
        "correctness_metric": {"type": "string", "minLength": 1},
        "comparisons": {
            "type": "array",
            "minItems": 1,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["metric", "candidate", "baseline", "direction"],
                "properties": {
                    "metric": {"type": "string", "minLength": 1},
                    "candidate": {"type": "number"},
                    "baseline": {"type": "number"},
                    "direction": {"enum": ["lower", "higher"]},
                    "candidate_max": {"type": "number"},
                    "candidate_min": {"type": "number"},
                    "max_ratio_to_baseline": {"type": "number"},
                    "min_ratio_to_baseline": {"type": "number"},
                },
            },
        },
    },
}


class EvidenceValidationError(ValueError):
    """Evidence is malformed, mismatched, stale, or not comparatively better."""

    def __init__(self, message: str, *, stale: bool = False) -> None:
        super().__init__(message)
        self.stale = stale


def _object_without_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON number {value!r}")


def _strict_json_bytes(raw: bytes) -> Any:
    return json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=_object_without_duplicates,
        parse_constant=_reject_json_constant,
    )


def _strict_json(path: Path) -> Any:
    return _strict_json_bytes(path.read_bytes())


def _exact_keys(
    value: Any, required: set[str], optional: set[str], where: str
) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError(f"{where} must be an object")
    keys = set(value)
    missing = required - keys
    unknown = keys - required - optional
    if missing:
        raise ValueError(f"{where} missing fields: {', '.join(sorted(missing))}")
    if unknown:
        raise ValueError(f"{where} unknown fields: {', '.join(sorted(unknown))}")
    return value


def _nonempty_string(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where} must be a non-empty string")
    return value


def _finite_number(value: Any, where: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{where} must be a number")
    try:
        result = float(value)
    except OverflowError as exc:
        raise ValueError(f"{where} must be finite") from exc
    if not math.isfinite(result):
        raise ValueError(f"{where} must be finite")
    return result


def _sha256_string(value: Any, where: str) -> str:
    text = _nonempty_string(value, where)
    if not _SHA256_RE.fullmatch(text):
        raise ValueError(f"{where} must contain exactly 64 hexadecimal characters")
    return text.lower()


@dataclass(frozen=True)
class RustCapability:
    name: str
    status: Literal["not_ready", "candidate"]
    baseline_adapter: str
    auto: bool
    description: str


@dataclass(frozen=True)
class RustManifest:
    schema_version: int
    adapter: str
    crate: str
    binary: str
    version: str
    status: Literal["not_ready", "candidate"]
    not_ready_reason: str
    capabilities: tuple[RustCapability, ...]
    path: Path

    def capability(self, name: str) -> RustCapability | None:
        return next((item for item in self.capabilities if item.name == name), None)

    @property
    def auto_capability(self) -> RustCapability | None:
        return next((item for item in self.capabilities if item.auto), None)

    @property
    def auto_capabilities(self) -> tuple[RustCapability, ...]:
        return tuple(item for item in self.capabilities if item.auto)


@dataclass(frozen=True)
class RustEvidence:
    schema_version: int
    adapter: str
    capability: str
    baseline_adapter: str
    candidate_version: str
    downstream_version: str
    case_sha256: str
    source_sha256: str
    binary_sha256: str
    comparisons: tuple[dict[str, Any], ...]
    path: Path
    sha256: str


class _ReadinessCommon(TypedDict):
    manifest_status: str
    capability_status: str
    candidate_version: str
    downstream_version: str
    binary: str
    evidence_path: Path


class _ReadinessDetails(_ReadinessCommon):
    case_sha256: str
    source_sha256: str
    evidence_sha256: str
    evidence_binary_sha256: str
    case_check: str
    evidence: RustEvidence


@dataclass(frozen=True)
class RustReadiness:
    adapter: str
    capability: str
    status: ReadinessStatus
    reason: str
    manifest_status: str = "missing"
    capability_status: str = "missing"
    candidate_version: str | None = None
    downstream_version: str | None = None
    case_sha256: str | None = None
    source_sha256: str | None = None
    evidence_sha256: str | None = None
    evidence_path: Path | None = None
    binary: str | None = None
    binary_path: str | None = None
    evidence_binary_sha256: str | None = None
    binary_sha256: str | None = None
    binary_hash_match: bool | None = None
    binary_available: bool = False
    case_check: str = "not_evaluated"
    evidence: RustEvidence | None = field(default=None, repr=False, compare=False)

    @property
    def enabled(self) -> bool:
        return self.status == "enabled"

    def to_dict(self) -> dict[str, Any]:
        return {
            "adapter": self.adapter,
            "capability": self.capability,
            "status": self.status,
            "readiness": "candidate/disabled"
            if self.status == "disabled"
            else self.status,
            "enabled": self.enabled,
            "reason": self.reason,
            "manifest_status": self.manifest_status,
            "capability_status": self.capability_status,
            "candidate_version": self.candidate_version,
            "downstream_version": self.downstream_version,
            "case_sha256": self.case_sha256,
            "case_check": self.case_check,
            "source_sha256": self.source_sha256,
            "evidence_sha256": self.evidence_sha256,
            "evidence_path": str(self.evidence_path) if self.evidence_path else None,
            "binary": self.binary,
            "binary_path": self.binary_path,
            "evidence_binary_sha256": self.evidence_binary_sha256,
            "binary_sha256": self.binary_sha256,
            "binary_hash_match": self.binary_hash_match,
            "binary_available": self.binary_available,
        }


def _parse_manifest(path: Path) -> RustManifest:
    raw = _exact_keys(
        _strict_json(path),
        {
            "schema_version",
            "adapter",
            "crate",
            "binary",
            "version",
            "status",
            "not_ready_reason",
            "capabilities",
        },
        set(),
        "manifest",
    )
    if (
        isinstance(raw["schema_version"], bool)
        or raw["schema_version"] != RUST_SCHEMA_VERSION
    ):
        raise ValueError("manifest schema_version must be 1")
    adapter = _nonempty_string(raw["adapter"], "manifest.adapter")
    if adapter != path.parent.name:
        raise ValueError(
            f"manifest.adapter {adapter!r} does not match directory {path.parent.name!r}"
        )
    crate = _nonempty_string(raw["crate"], "manifest.crate")
    binary = _nonempty_string(raw["binary"], "manifest.binary")
    if not _NAME_RE.fullmatch(binary):
        raise ValueError("manifest.binary must be a plain binary name")
    version = _nonempty_string(raw["version"], "manifest.version")
    status = raw["status"]
    if status not in ("not_ready", "candidate"):
        raise ValueError("manifest.status must be 'not_ready' or 'candidate'")
    reason = raw["not_ready_reason"]
    if reason is None:
        reason = ""
    if not isinstance(reason, str):
        raise ValueError("manifest.not_ready_reason must be a string or null")
    raw_capabilities = raw["capabilities"]
    if not isinstance(raw_capabilities, list):
        raise ValueError("manifest.capabilities must be an array")
    capabilities: list[RustCapability] = []
    names: set[str] = set()
    for index, item in enumerate(raw_capabilities):
        where = f"manifest.capabilities[{index}]"
        cap_raw = _exact_keys(
            item,
            {"name", "status", "baseline_adapter", "auto", "description"},
            set(),
            where,
        )
        name = _nonempty_string(cap_raw["name"], f"{where}.name")
        if not _NAME_RE.fullmatch(name):
            raise ValueError(f"{where}.name is not a safe capability name")
        if name in names:
            raise ValueError(f"duplicate capability {name!r}")
        names.add(name)
        cap_status = cap_raw["status"]
        if cap_status not in ("not_ready", "candidate"):
            raise ValueError(f"{where}.status must be 'not_ready' or 'candidate'")
        baseline = _nonempty_string(
            cap_raw["baseline_adapter"], f"{where}.baseline_adapter"
        )
        if baseline != adapter:
            raise ValueError(
                f"{where}.baseline_adapter must equal the public adapter {adapter!r}"
            )
        if not isinstance(cap_raw["auto"], bool):
            raise ValueError(f"{where}.auto must be boolean")
        description = _nonempty_string(cap_raw["description"], f"{where}.description")
        capabilities.append(
            RustCapability(name, cap_status, baseline, cap_raw["auto"], description)
        )
    return RustManifest(
        RUST_SCHEMA_VERSION,
        adapter,
        crate,
        binary,
        version,
        status,
        reason,
        tuple(capabilities),
        path,
    )


def _source_files(rust_dir: Path, adapter: str) -> Iterable[Path]:
    """Yield only adapter/shared inputs that can affect the Rust executable."""
    roots = [
        rust_dir / "adapters" / adapter,
        rust_dir / "shared",
        rust_dir / "crates",
        rust_dir / "src",
    ]
    files: list[Path] = []
    for root in roots:
        if not root.is_dir():
            continue
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            rel = path.relative_to(rust_dir)
            if "target" in rel.parts or "evidence" in rel.parts:
                continue
            files.append(path)
    for name in ("Cargo.toml", "Cargo.lock"):
        path = rust_dir / name
        if path.is_file():
            files.append(path)
    return sorted(set(files), key=lambda p: p.relative_to(rust_dir).as_posix())


def compute_rust_source_sha256(rust_dir: str | Path, adapter: str) -> str:
    """Hash adapter/shared source, capability manifest, and Cargo files deterministically.

    A missing Cargo.lock is an error: evidence must pin the complete resolved
    dependency graph rather than a hash that silently omits it.
    """
    if not _NAME_RE.fullmatch(adapter):
        raise ValueError(f"Invalid public adapter name {adapter!r}")
    root = Path(rust_dir)
    lock = root / "Cargo.lock"
    if not lock.is_file():
        raise EvidenceValidationError(f"Rust Cargo.lock is missing: {lock}", stale=True)
    digest = hashlib.sha256()
    found_source = False
    for path in _source_files(root, adapter):
        rel = path.relative_to(root).as_posix()
        found_source = True
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    if not found_source:
        raise EvidenceValidationError(
            f"No Rust source or Cargo files found for {adapter!r} under {root}",
            stale=True,
        )
    return digest.hexdigest()


def canonical_case_bytes(
    capability: str,
    parameters: dict[str, Any],
    spine: Spine,
    *,
    case_inputs: dict[str, Any] | None = None,
) -> bytes:
    """Return deterministic input.json bytes pinned by comparative evidence.

    Case inputs contain hashes of generative scripts and build artifacts. The
    public router always supplies them so script edits cannot reuse evidence.
    """
    payload = {
        "capability": capability,
        # Host build provenance is not solver case input and changes every run.
        "parameters": {k: v for k, v in parameters.items() if k != "build_run_id"},
        "spine": spine.model_dump(mode="json", exclude_none=True),
    }
    if case_inputs:
        payload["case_inputs"] = case_inputs
    return json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def compute_case_sha256(
    capability: str,
    parameters: dict[str, Any],
    spine: Spine,
    *,
    case_inputs: dict[str, Any] | None = None,
) -> str:
    return hashlib.sha256(
        canonical_case_bytes(capability, parameters, spine, case_inputs=case_inputs)
    ).hexdigest()


def _canonical_requirements(
    spine: dict[str, Any],
) -> dict[tuple[str, str], dict[str, Any]]:
    """Index canonical requirements by node and requirement ID."""
    indexed: dict[tuple[str, str], dict[str, Any]] = {}

    def visit(node: Any) -> None:
        if not isinstance(node, dict) or not isinstance(node.get("id"), str):
            raise ValueError("canonical spine contains an invalid node")
        requirements = node.get("requirements", [])
        children = node.get("children", [])
        if not isinstance(requirements, list) or not isinstance(children, list):
            raise ValueError("canonical spine requirements and children must be arrays")
        for requirement in requirements:
            if not isinstance(requirement, dict) or not isinstance(
                requirement.get("id"), str
            ):
                raise ValueError("canonical spine contains an invalid requirement")
            key = (node["id"], requirement["id"])
            if key in indexed:
                raise ValueError(f"duplicate canonical requirement {key}")
            indexed[key] = requirement
        for child in children:
            visit(child)

    visit(spine.get("root"))
    return indexed


def _load_evidence_run(
    raw: Any, *, evidence_path: Path, label: str, case_hash: str
) -> tuple[SolverRun, dict[str, Any]]:
    """Load a run, its exact canonical case, and requirement evidence."""
    where = f"evidence.{label}_run"
    item = _exact_keys(raw, {"path", "sha256"}, set(), where)
    relative = _nonempty_string(item["path"], f"{where}.path")
    expected_hash = _sha256_string(item["sha256"], f"{where}.sha256")
    if (
        Path(relative).is_absolute()
        or "\\" in relative
        or "\n" in relative
        or "\r" in relative
    ):
        raise ValueError(f"{where}.path must be a safe relative JSON path")
    runs_root = (evidence_path.parent / "runs").resolve()
    run_path = (runs_root / relative).resolve()
    try:
        run_path.relative_to(runs_root)
    except ValueError as exc:
        raise ValueError(f"{where}.path escapes the evidence runs directory") from exc
    if run_path == runs_root or run_path.suffix != ".json" or not run_path.is_file():
        raise ValueError(f"{where}.path does not identify a bundled JSON run record")
    raw_bytes = run_path.read_bytes()
    actual_hash = hashlib.sha256(raw_bytes).hexdigest()
    if actual_hash != expected_hash.lower():
        raise ValueError(f"{where} SHA-256 does not match {run_path}")
    try:
        run = SolverRun.model_validate(_strict_json_bytes(raw_bytes))
    except ValidationError as exc:
        raise ValueError(f"{where} is not a valid SolverRun: {exc}") from exc

    bundle_root = (runs_root / "bundle").resolve()

    def artifact_bytes(artifact: Artifact) -> bytes:
        artifact_path = artifact.path
        if (
            not artifact_path
            or Path(artifact_path).is_absolute()
            or "\\" in artifact_path
            or "\n" in artifact_path
            or "\r" in artifact_path
        ):
            raise ValueError(f"{where} has an unsafe artifact path")
        resolved = (bundle_root / artifact_path).resolve()
        try:
            resolved.relative_to(bundle_root)
        except ValueError as exc:
            raise ValueError(f"{where} artifact escapes the evidence bundle") from exc
        expected_artifact_hash = _sha256_string(
            artifact.sha256, f"{where}.artifacts.{artifact_path}.sha256"
        )
        if (
            not resolved.is_file()
            or sha256_file(resolved) != expected_artifact_hash.lower()
        ):
            raise ValueError(
                f"{where} artifact is missing or hash-mismatched: {artifact_path}"
            )
        return resolved.read_bytes()

    case_artifacts = [
        artifact
        for artifact in run.inputs
        if artifact.role in ("comparison-case", "rust-case")
    ]
    if len(case_artifacts) != 1:
        raise ValueError(f"{where} must contain exactly one canonical case artifact")
    case_bytes = artifact_bytes(case_artifacts[0])
    if hashlib.sha256(case_bytes).hexdigest() != case_hash:
        raise ValueError(
            f"{where} canonical case bytes do not match evidence.case_sha256"
        )
    canonical = _strict_json_bytes(case_bytes)
    canonical = _exact_keys(
        canonical,
        {"capability", "parameters", "spine"},
        {"case_inputs"},
        f"{where}.canonical_case",
    )
    if not isinstance(canonical["parameters"], dict) or not isinstance(
        canonical["spine"], dict
    ):
        raise ValueError(f"{where}.canonical_case has invalid parameters or spine")
    canonical_bytes = json.dumps(
        canonical,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    if canonical_bytes != case_bytes:
        raise ValueError(f"{where}.canonical_case is not in canonical JSON form")
    try:
        canonical_spine = Spine.model_validate(canonical["spine"])
    except ValidationError as exc:
        raise ValueError(f"{where}.canonical_case has an invalid spine: {exc}") from exc
    canonical_spine_hash = sha256_bytes(dump_spine(canonical_spine).encode("utf-8"))
    spine_artifacts = [
        artifact for artifact in run.inputs if artifact.role == "spine-source"
    ]
    if len(spine_artifacts) > 1:
        raise ValueError(f"{where} must contain at most one raw spine artifact")
    if run.spine_sha256 != canonical_spine_hash and len(spine_artifacts) != 1:
        raise ValueError(
            f"{where}.spine_sha256 requires its hash-pinned raw spine artifact"
        )
    if spine_artifacts:
        raw_spine = artifact_bytes(spine_artifacts[0])
        try:
            recorded_spine = Spine.model_validate(yaml.safe_load(raw_spine))
        except (yaml.YAMLError, ValidationError) as exc:
            raise ValueError(
                f"{where} has an invalid raw spine artifact: {exc}"
            ) from exc
        if recorded_spine.model_dump(
            mode="json", exclude_none=True
        ) != canonical_spine.model_dump(mode="json", exclude_none=True):
            raise ValueError(f"{where} raw spine differs from its canonical case spine")
        if run.spine_sha256 not in {canonical_spine_hash, sha256_bytes(raw_spine)}:
            raise ValueError(
                f"{where}.spine_sha256 matches neither raw nor canonical spine"
            )
    recorded_parameters = run.metadata.get("case_parameters")
    recorded_inputs = run.metadata.get("case_inputs")
    if not isinstance(recorded_parameters, dict) or not isinstance(
        recorded_inputs, dict
    ):
        raise ValueError(f"{where} has incomplete canonical case metadata")
    if {
        key: value
        for key, value in recorded_parameters.items()
        if key != "build_run_id"
    } != canonical["parameters"]:
        raise ValueError(f"{where} parameters differ from its canonical case")
    if recorded_inputs != canonical.get("case_inputs", {}):
        raise ValueError(f"{where} case inputs differ from its canonical case")
    if canonical["capability"] != run.metadata.get("capability"):
        raise ValueError(f"{where} capability differs from its canonical case")

    if not run.requirement_results or run.verification_status.value != "pass":
        raise ValueError(f"{where} must have passing artifact-backed requirements")
    artifacts_by_path = {
        artifact.path: artifact for artifact in [*run.inputs, *run.outputs]
    }
    canonical_requirements = _canonical_requirements(canonical["spine"])
    expected_requirements = {
        key: requirement
        for key, requirement in canonical_requirements.items()
        if requirement_matches_adapter(requirement, run.adapter)
    }
    recorded_keys: list[tuple[str, str]] = []
    for requirement in run.requirement_results:
        key = (requirement.node_id, requirement.requirement_id)
        recorded_keys.append(key)
        if (
            requirement.status.value != "pass"
            or requirement.actual is None
            or requirement.target is None
            or not requirement.evidence
        ):
            raise ValueError(f"{where} has a requirement without passing evidence")
        canonical_requirement = canonical_requirements.get(key)
        if canonical_requirement is None:
            raise ValueError(f"{where} requirement is absent from the canonical spine")
        if not requirement_matches_adapter(canonical_requirement, run.adapter):
            raise ValueError(
                f"{where} requirement adapter differs from the executed adapter"
            )
        metric = canonical_requirement.get("metric")
        if not isinstance(metric, str) or not metric:
            raise ValueError(f"{where} requirement has no canonical metric")
        if run.adapter == "geometry_check":
            node_metrics = run.metadata.get("node_metrics")
            if not isinstance(node_metrics, dict):
                raise ValueError(f"{where} geometry run has no node metric evidence")
            metric_values = node_metrics.get(requirement.node_id)
            if not isinstance(metric_values, dict):
                raise ValueError(
                    f"{where} requirement node {requirement.node_id!r} has no metrics"
                )
            raw_quantity = metric_values.get(metric)
            try:
                metric_quantity = Quantity.model_validate(raw_quantity)
            except ValidationError as exc:
                raise ValueError(
                    f"{where} requirement metric is absent or invalid for its node: {exc}"
                ) from exc
        else:
            run_metric = run.metrics.get(metric)
            if run_metric is None:
                raise ValueError(
                    f"{where} requirement metric is absent from run metrics"
                )
            metric_quantity = run_metric
        row = {**canonical_requirement, "node_id": requirement.node_id}
        evaluated = evaluate_requirement(
            row,
            {metric: metric_quantity.model_dump(mode="json")},
            requirement.evidence,
        )
        if evaluated.get("status") != "pass":
            raise ValueError(f"{where} requirement does not recompute as passing")
        for field_name in ("actual", "target"):
            recorded = getattr(requirement, field_name)
            if recorded is None or evaluated.get(field_name) != recorded.model_dump(
                mode="json"
            ):
                raise ValueError(
                    f"{where} requirement {field_name} differs from canonical evaluation"
                )
        for requirement_evidence_path in requirement.evidence:
            artifact = artifacts_by_path.get(requirement_evidence_path)
            if artifact is None:
                raise ValueError(
                    f"{where} requirement evidence is not a recorded artifact"
                )
            artifact_bytes(artifact)
    if len(recorded_keys) != len(set(recorded_keys)):
        raise ValueError(f"{where} contains duplicate requirement results")
    missing = set(expected_requirements) - set(recorded_keys)
    unexpected = set(recorded_keys) - set(expected_requirements)
    if missing or unexpected:
        raise ValueError(
            f"{where} requirement coverage differs from the canonical spine: "
            f"missing={sorted(missing)}, unexpected={sorted(unexpected)}"
        )
    return run, canonical


def _validate_comparison(raw: Any, index: int) -> dict[str, Any]:
    where = f"evidence.comparisons[{index}]"
    required = {"metric", "candidate", "baseline", "direction"}
    optional = {
        "candidate_max",
        "candidate_min",
        "max_ratio_to_baseline",
        "min_ratio_to_baseline",
    }
    item = _exact_keys(raw, required, optional, where)
    _nonempty_string(item["metric"], f"{where}.metric")
    candidate = _finite_number(item["candidate"], f"{where}.candidate")
    baseline = _finite_number(item["baseline"], f"{where}.baseline")
    direction = item["direction"]
    if direction not in ("lower", "higher"):
        raise ValueError(f"{where}.direction must be 'lower' or 'higher'")
    better = candidate < baseline if direction == "lower" else candidate > baseline
    if not better:
        raise ValueError(
            f"{where} candidate {candidate} is not strictly better than baseline {baseline} ({direction})"
        )
    for key in sorted(optional & set(item)):
        threshold = _finite_number(item[key], f"{where}.{key}")
        if key == "candidate_max" and candidate > threshold:
            raise ValueError(f"{where} candidate exceeds candidate_max {threshold}")
        if key == "candidate_min" and candidate < threshold:
            raise ValueError(f"{where} candidate is below candidate_min {threshold}")
        if key in ("max_ratio_to_baseline", "min_ratio_to_baseline"):
            if baseline == 0:
                raise ValueError(
                    f"{where} ratio threshold is undefined for a zero baseline"
                )
            ratio = candidate / baseline
            if not math.isfinite(ratio):
                raise ValueError(f"{where} candidate/baseline ratio is not finite")
            if key == "max_ratio_to_baseline" and ratio > threshold:
                raise ValueError(f"{where} ratio {ratio} exceeds maximum {threshold}")
            if key == "min_ratio_to_baseline" and ratio < threshold:
                raise ValueError(f"{where} ratio {ratio} is below minimum {threshold}")
    return dict(item)


def validate_evidence(
    raw: Any,
    *,
    path: Path,
    evidence_sha256: str,
    manifest: RustManifest,
    capability: RustCapability,
    downstream_version: str,
    current_source_sha256: str | None = None,
    expected_case_sha256: str | None = None,
) -> RustEvidence:
    """Validate all evidence cross-fields and comparative thresholds, closed."""
    try:
        item = _exact_keys(
            raw,
            {
                "schema_version",
                "adapter",
                "capability",
                "baseline_adapter",
                "candidate_version",
                "downstream_version",
                "case_sha256",
                "source_sha256",
                "binary_sha256",
                "baseline_run",
                "candidate_run",
                "correctness_metric",
                "comparisons",
            },
            set(),
            "evidence",
        )
        if (
            isinstance(item["schema_version"], bool)
            or item["schema_version"] != EVIDENCE_SCHEMA_VERSION
        ):
            raise ValueError(
                f"evidence.schema_version must be {EVIDENCE_SCHEMA_VERSION}"
            )
        expected_strings = {
            "adapter": manifest.adapter,
            "capability": capability.name,
            "baseline_adapter": capability.baseline_adapter,
            "candidate_version": manifest.version,
            "downstream_version": downstream_version,
        }
        for key, expected in expected_strings.items():
            actual = _nonempty_string(item[key], f"evidence.{key}")
            if actual != expected:
                raise ValueError(
                    f"evidence.{key} {actual!r} does not match required {expected!r}"
                )
        case_hash = _sha256_string(item["case_sha256"], "evidence.case_sha256")
        source_hash = _sha256_string(item["source_sha256"], "evidence.source_sha256")
        binary_hash = _sha256_string(item["binary_sha256"], "evidence.binary_sha256")
        correctness_metric = _nonempty_string(
            item["correctness_metric"], "evidence.correctness_metric"
        )
        if (
            current_source_sha256 is not None
            and source_hash != current_source_sha256.lower()
        ):
            raise EvidenceValidationError(
                f"Rust source is stale: evidence {source_hash} != current {current_source_sha256}",
                stale=True,
            )
        if (
            expected_case_sha256 is not None
            and case_hash != expected_case_sha256.lower()
        ):
            raise ValueError(
                f"evidence.case_sha256 {case_hash} does not match current case {expected_case_sha256}"
            )
        baseline_run, baseline_canonical = _load_evidence_run(
            item["baseline_run"],
            evidence_path=path,
            label="baseline",
            case_hash=case_hash,
        )
        candidate_run, candidate_canonical = _load_evidence_run(
            item["candidate_run"],
            evidence_path=path,
            label="candidate",
            case_hash=case_hash,
        )
        for label, run, engine, adapter in (
            ("baseline", baseline_run, "downstream", capability.baseline_adapter),
            ("candidate", candidate_run, "rust", manifest.adapter),
        ):
            where = f"evidence.{label}_run"
            if run.status.value != "succeeded" or not run.command:
                raise ValueError(f"{where} must be a successful executed SolverRun")
            if run.adapter != adapter:
                raise ValueError(
                    f"{where}.adapter does not match the comparison adapter"
                )
            expected_metadata = {
                "engine": engine,
                "capability": capability.name,
                "case_sha256": case_hash,
                "source_sha256": source_hash,
                "downstream_version": downstream_version,
            }
            if label == "candidate":
                expected_metadata.update(
                    binary_sha256=binary_hash, candidate_version=manifest.version
                )
            for key, expected in expected_metadata.items():
                if run.metadata.get(key) != expected:
                    raise ValueError(
                        f"{where}.metadata.{key} does not match the evidence"
                    )
        if (
            baseline_run.spine_sha256 != candidate_run.spine_sha256
            or baseline_canonical["spine"] != candidate_canonical["spine"]
        ):
            raise ValueError("evidence runs must use the same spine")
        baseline_requirement_keys = {
            (item.node_id, item.requirement_id)
            for item in baseline_run.requirement_results
        }
        candidate_requirement_keys = {
            (item.node_id, item.requirement_id)
            for item in candidate_run.requirement_results
        }
        if baseline_requirement_keys != candidate_requirement_keys:
            raise ValueError("evidence runs have different requirement coverage")
        baseline_parameters = baseline_run.metadata.get("case_parameters")
        candidate_parameters = candidate_run.metadata.get("case_parameters")
        if not isinstance(baseline_parameters, dict) or not isinstance(
            candidate_parameters, dict
        ):
            raise ValueError("evidence runs have different case_parameters")
        if {k: v for k, v in baseline_parameters.items() if k != "build_run_id"} != {
            k: v for k, v in candidate_parameters.items() if k != "build_run_id"
        }:
            raise ValueError("evidence runs have different case_parameters")
        baseline_inputs = baseline_run.metadata.get("case_inputs")
        if not isinstance(
            baseline_inputs, dict
        ) or baseline_inputs != candidate_run.metadata.get("case_inputs"):
            raise ValueError("evidence runs have different case_inputs")
        baseline_backend = baseline_run.metadata.get("downstream_backend")
        if (
            not isinstance(baseline_backend, str)
            or not baseline_backend
            or baseline_backend != candidate_run.metadata.get("downstream_backend")
        ):
            raise ValueError("evidence runs have different downstream_backend")

        raw_comparisons = item["comparisons"]
        if not isinstance(raw_comparisons, list) or not raw_comparisons:
            raise ValueError("evidence.comparisons must be a non-empty array")
        comparisons = tuple(
            _validate_comparison(value, i) for i, value in enumerate(raw_comparisons)
        )
        metric_names = [comparison["metric"] for comparison in comparisons]
        if correctness_metric not in metric_names:
            raise ValueError("evidence.correctness_metric must have a comparison")
        if all(name == correctness_metric for name in metric_names):
            raise ValueError(
                "evidence requires a performance comparison besides correctness"
            )
        for index, comparison in enumerate(comparisons):
            units: set[str] = set()
            for label, run, side in (
                ("baseline", baseline_run, "baseline"),
                ("candidate", candidate_run, "candidate"),
            ):
                quantity = run.metrics.get(comparison["metric"])
                if quantity is None:
                    raise ValueError(
                        f"evidence.comparisons[{index}].metric is absent from {label} run metrics"
                    )
                actual_value = _finite_number(
                    quantity.value,
                    f"evidence.{label}_run.metrics.{comparison['metric']}.value",
                )
                if actual_value != comparison[side]:
                    raise ValueError(
                        f"evidence.comparisons[{index}].{side} does not match the {label} run metric"
                    )
                units.add(quantity.unit)
            if len(units) != 1:
                raise ValueError(
                    f"evidence.comparisons[{index}] metric units differ between runs"
                )
        for label, run, canonical in (
            ("baseline", baseline_run, baseline_canonical),
            ("candidate", candidate_run, candidate_canonical),
        ):
            correctness = run.metrics[correctness_metric]
            canonical_requirements = _canonical_requirements(canonical["spine"])
            expected_value = _finite_number(
                correctness.value, f"evidence.{label}_run.correctness.value"
            )
            linked = any(
                canonical_requirements.get(
                    (requirement.node_id, requirement.requirement_id), {}
                ).get("metric")
                == correctness_metric
                and requirement.actual is not None
                and requirement.actual.unit == correctness.unit
                and _finite_number(requirement.actual.value, "requirement.actual.value")
                == expected_value
                for requirement in run.requirement_results
            )
            if not linked:
                raise ValueError(
                    f"evidence.correctness_metric is not linked to a passing {label} requirement"
                )
        return RustEvidence(
            EVIDENCE_SCHEMA_VERSION,
            manifest.adapter,
            capability.name,
            capability.baseline_adapter,
            manifest.version,
            downstream_version,
            case_hash,
            source_hash,
            binary_hash,
            comparisons,
            path,
            evidence_sha256,
        )
    except EvidenceValidationError:
        raise
    except (ValueError, TypeError, KeyError) as exc:
        raise EvidenceValidationError(str(exc)) from exc


def _default_rust_dir() -> Path:
    configured = os.environ.get("ENGBENCH_RUST_DIR")
    if configured:
        return Path(configured).expanduser().resolve()
    # adapters -> eng_core -> src -> eng_core distribution -> python -> repo
    return Path(__file__).resolve().parents[5] / "rust"


def _locate_rust_binary(
    rust_dir: Path,
    binary: str,
    which: Callable[[str], str | None] = shutil.which,
) -> str | None:
    for profile in ("release", "debug"):
        candidate = rust_dir / "target" / profile / binary
        if candidate.is_file():
            return str(candidate.resolve())
    return which(binary)


class RustCapabilityCatalog:
    """Load manifests without making the optional Rust checkout mandatory."""

    def __init__(self, rust_dir: str | Path | None = None) -> None:
        self.rust_dir = (
            Path(rust_dir).expanduser().resolve()
            if rust_dir is not None
            else _default_rust_dir()
        )
        self._manifests: dict[str, RustManifest] = {}
        self._issues: dict[str, str] = {}
        self._load()

    def _load(self) -> None:
        if not self.rust_dir.is_dir():
            return
        manifest_root = self.rust_dir / "adapters"
        if not manifest_root.is_dir():
            return
        for path in sorted(manifest_root.glob("*/capability.json")):
            try:
                manifest = _parse_manifest(path)
            except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
                self._issues[path.parent.name] = f"Invalid Rust manifest {path}: {exc}"
                continue
            self._manifests[manifest.adapter] = manifest

    def manifest(self, adapter: str) -> RustManifest | None:
        return self._manifests.get(adapter)

    def issue(self, adapter: str) -> str:
        if adapter in self._issues:
            return self._issues[adapter]
        path = self.rust_dir / "adapters" / adapter / "capability.json"
        if not self.rust_dir.is_dir():
            return f"Optional Rust checkout not found at {self.rust_dir}; downstream-only. Set ENGBENCH_RUST_DIR or install the checkout."
        return f"Rust capability manifest not found at {path}; downstream-only. Add the adapter manifest and comparative evidence to enable Rust."

    def adapter_names(self) -> list[str]:
        return sorted(set(self._manifests) | set(self._issues))

    def readiness(
        self,
        adapter: str,
        capability_name: str,
        downstream_version: str,
        *,
        expected_case_sha256: str | None = None,
        binary_locator: Callable[[str], str | None] | None = None,
    ) -> RustReadiness:
        if not _NAME_RE.fullmatch(adapter) or not _NAME_RE.fullmatch(capability_name):
            return RustReadiness(
                adapter,
                capability_name,
                "missing",
                "Invalid adapter or capability name; expected a plain name without path separators.",
            )
        manifest = self.manifest(adapter)
        evidence_path = self.rust_dir / "evidence" / adapter / f"{capability_name}.json"
        if manifest is None:
            return RustReadiness(
                adapter,
                capability_name,
                "missing",
                self.issue(adapter),
                evidence_path=evidence_path,
            )
        capability = manifest.capability(capability_name)
        if capability is None:
            return RustReadiness(
                adapter,
                capability_name,
                "missing",
                f"Capability {capability_name!r} is absent from {manifest.path}; choose a declared capability.",
                manifest_status=manifest.status,
                candidate_version=manifest.version,
                downstream_version=downstream_version,
                binary=manifest.binary,
                evidence_path=evidence_path,
            )
        common: _ReadinessCommon = {
            "manifest_status": manifest.status,
            "capability_status": capability.status,
            "candidate_version": manifest.version,
            "downstream_version": downstream_version,
            "binary": manifest.binary,
            "evidence_path": evidence_path,
        }
        # Readiness is capability-specific: an adapter can have one candidate
        # while its other capabilities keep the manifest at not_ready.
        if capability.status != "candidate":
            reason = capability.description
            if manifest.not_ready_reason:
                reason = f"{reason} {manifest.not_ready_reason}"
            return RustReadiness(
                adapter,
                capability_name,
                "not_ready",
                f"Rust capability is not_ready: {reason}",
                **common,
            )
        if not evidence_path.is_file():
            return RustReadiness(
                adapter,
                capability_name,
                "disabled",
                f"Candidate is disabled: comparative evidence is missing at {evidence_path}.",
                **common,
            )
        current_source: str | None = None
        try:
            raw_bytes = evidence_path.read_bytes()
            evidence_hash = hashlib.sha256(raw_bytes).hexdigest()
            raw = _strict_json_bytes(raw_bytes)
            # Validate structure, versions, case, and every comparison before
            # classifying source currency, so malformed evidence stays invalid.
            evidence = validate_evidence(
                raw,
                path=evidence_path,
                evidence_sha256=evidence_hash,
                manifest=manifest,
                capability=capability,
                downstream_version=downstream_version,
                expected_case_sha256=expected_case_sha256,
            )
            current_source = compute_rust_source_sha256(self.rust_dir, adapter)
            if evidence.source_sha256 != current_source:
                raise EvidenceValidationError(
                    f"Rust source is stale: evidence {evidence.source_sha256} != current {current_source}",
                    stale=True,
                )
        except EvidenceValidationError as exc:
            status: ReadinessStatus = "stale" if exc.stale else "evidence_invalid"
            return RustReadiness(
                adapter,
                capability_name,
                status,
                str(exc),
                source_sha256=current_source,
                **common,
            )
        except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
            return RustReadiness(
                adapter,
                capability_name,
                "evidence_invalid",
                f"Invalid Rust evidence {evidence_path}: {exc}",
                **common,
            )
        details: _ReadinessDetails = {
            "case_sha256": evidence.case_sha256,
            "source_sha256": evidence.source_sha256,
            "evidence_sha256": evidence.sha256,
            "evidence_binary_sha256": evidence.binary_sha256,
            "case_check": "matched"
            if expected_case_sha256 is not None
            else "deferred_to_run",
            "evidence": evidence,
            **common,
        }
        locator = binary_locator or (
            lambda name: _locate_rust_binary(self.rust_dir, name)
        )
        binary_path: str | None = None
        try:
            binary_path = locator(manifest.binary)
            if binary_path is None or not Path(binary_path).is_file():
                return RustReadiness(
                    adapter,
                    capability_name,
                    "enabled",
                    "Evidence is valid and current, but the pinned Rust binary is missing; "
                    "execution is unavailable and no binary hash match is claimed.",
                    binary_path=binary_path,
                    binary_available=False,
                    binary_hash_match=None,
                    **details,
                )
            actual_binary_hash = sha256_file(Path(binary_path))
        except OSError as exc:
            return RustReadiness(
                adapter,
                capability_name,
                "evidence_invalid",
                f"Could not hash Rust binary for {adapter}/{capability_name}: {exc}",
                binary_path=binary_path,
                binary_available=False,
                binary_hash_match=None,
                **details,
            )
        if actual_binary_hash != evidence.binary_sha256:
            return RustReadiness(
                adapter,
                capability_name,
                "stale",
                f"Rust binary is stale for {adapter}/{capability_name}: evidence "
                f"binary_sha256 {evidence.binary_sha256} != actual {actual_binary_hash}. "
                "Rebuild the pinned executable or record new comparative evidence.",
                binary_path=binary_path,
                binary_sha256=actual_binary_hash,
                binary_available=True,
                binary_hash_match=False,
                **details,
            )
        return RustReadiness(
            adapter,
            capability_name,
            "enabled",
            "Candidate evidence is valid and current; every comparison passes and "
            "the executable binary_sha256 matches.",
            binary_path=binary_path,
            binary_sha256=actual_binary_hash,
            binary_available=True,
            binary_hash_match=True,
            **details,
        )

    def probe(self, adapter: str, downstream_version: str) -> list[RustReadiness]:
        manifest = self.manifest(adapter)
        if manifest is None:
            return [self.readiness(adapter, "unknown", downstream_version)]
        if not manifest.capabilities:
            status: ReadinessStatus = (
                "not_ready" if manifest.status == "not_ready" else "disabled"
            )
            return [
                RustReadiness(
                    adapter,
                    "(none)",
                    status,
                    manifest.not_ready_reason
                    or "Manifest declares no Rust capabilities.",
                    manifest_status=manifest.status,
                    capability_status="none",
                    candidate_version=manifest.version,
                    downstream_version=downstream_version,
                    binary=manifest.binary,
                )
            ]
        return [
            self.readiness(adapter, capability.name, downstream_version)
            for capability in manifest.capabilities
        ]


@dataclass(frozen=True)
class _RustSelection:
    context: AdapterContext
    manifest: RustManifest
    capability: RustCapability
    readiness: RustReadiness
    case_sha256: str
    case_inputs: dict[str, Any]


class RustExecutor:
    """Execute one enabled capability with deterministic input and provenance."""

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def _spec(
        self, manifest: RustManifest, domain: str, timeout: float
    ) -> ExecutionSpec:
        return ExecutionSpec(
            adapter=manifest.adapter,
            domain=domain,
            native_paths=(
                str(self._rust_dir(manifest) / "target" / "release" / manifest.binary),
                str(self._rust_dir(manifest) / "target" / "debug" / manifest.binary),
            ),
            native_binaries=(manifest.binary,),
            version_args=("--version",),
            install_hint=(
                f"Build {manifest.crate} with Cargo, or place {manifest.binary} on PATH. "
                "Rust execution requires valid current comparative evidence."
            ),
            timeout_seconds=timeout,
        )

    def _rust_dir(self, manifest: RustManifest) -> Path:
        # manifest.path = <rust>/adapters/<adapter>/capability.json
        return manifest.path.parent.parent.parent

    def execute(
        self,
        *,
        context: AdapterContext,
        manifest: RustManifest,
        capability: RustCapability,
        readiness: RustReadiness,
        case_sha256: str,
        case_inputs: dict[str, Any],
        domain: str,
    ) -> AdapterResult:
        if not readiness.enabled or readiness.evidence is None:
            raise AdapterError(
                f"Rust capability {capability.name!r} is not enabled: {readiness.reason}"
            )
        config = adapter_config(context.spine, manifest.adapter, context.parameters)
        try:
            timeout = float(config.get("timeout_seconds", 120.0))
        except (TypeError, ValueError) as exc:
            raise AdapterError(
                "Rust timeout_seconds must be a positive finite number"
            ) from exc
        if not math.isfinite(timeout) or timeout <= 0:
            raise AdapterError("Rust timeout_seconds must be a positive finite number")
        spec = self._spec(manifest, domain, timeout)
        binary = self.runtime.find_native_binary(spec)
        if not binary:
            raise AdapterError(
                f"Rust binary {manifest.binary!r} for enabled capability {capability.name!r} was not found "
                f"in rust/target/release, rust/target/debug, or PATH; no downstream fallback was attempted."
            )
        binary_path = Path(binary).resolve()
        if not binary_path.is_file():
            raise AdapterError(f"Rust binary is not a file: {binary_path}")
        binary_sha256 = sha256_file(binary_path)
        if binary_sha256 != readiness.evidence.binary_sha256:
            raise AdapterError(
                f"Rust binary SHA-256 mismatch for {manifest.adapter}/{capability.name}: "
                f"evidence pins {readiness.evidence.binary_sha256}, selected binary is "
                f"{binary_sha256}. Refusing to stage or execute a stale or replaced binary."
            )

        try:
            case_bytes = canonical_case_bytes(
                capability.name,
                context.parameters,
                context.spine,
                case_inputs=case_inputs,
            )
            # Keep the established solver CLI shape. Full provenance lives in
            # case.json; input.json remains capability/parameters/spine only.
            input_bytes = canonical_case_bytes(
                capability.name, context.parameters, context.spine
            )
        except (ValueError, TypeError) as exc:
            raise AdapterError(f"Rust input is not deterministic JSON: {exc}") from exc
        actual_case_hash = hashlib.sha256(case_bytes).hexdigest()
        if (
            actual_case_hash != case_sha256
            or readiness.evidence.case_sha256 != actual_case_hash
        ):
            raise AdapterError(
                "Rust evidence case hash changed before execution; refusing to run"
            )
        try:
            spine_bytes = (context.project_dir / "spine.yaml").read_bytes()
        except OSError as exc:
            raise AdapterError(f"Rust spine source could not be read: {exc}") from exc
        context.run_dir.mkdir(parents=True, exist_ok=True)
        self.runtime.stage_files(
            context.run_dir,
            {
                "input.json": input_bytes,
                "case.json": case_bytes,
                "spine-source.yaml": spine_bytes,
            },
        )
        input_path = context.run_dir / "input.json"
        case_path = context.run_dir / "case.json"
        spine_path = context.run_dir / "spine-source.yaml"
        output_path = context.run_dir / "output.json"
        if output_path.exists():
            output_path.unlink()

        # Execute an immutable-by-convention run-local copy of the exact bytes
        # just verified. A second release/debug/PATH lookup cannot select a
        # different executable after readiness and hashing have completed.
        staged_binary = context.run_dir / f".{manifest.binary}.exec"
        if staged_binary.exists():
            staged_binary.unlink()
        shutil.copy2(binary_path, staged_binary)
        if sha256_file(staged_binary) != binary_sha256:
            raise AdapterError("Staged Rust binary hash mismatch; refusing to execute")
        execution_spec = replace(
            spec, native_paths=(str(staged_binary.resolve()),), native_binaries=()
        )
        args = [
            "run",
            "--capability",
            capability.name,
            "--input",
            "input.json",
            "--output",
            "output.json",
        ]
        try:
            outcome = self.runtime.execute(
                execution_spec,
                args,
                run_dir=context.run_dir,
                work_dir=context.run_dir,
                backend="native",
                timeout_seconds=timeout,
                input_hash=actual_case_hash,
            )
        except Exception as exc:
            raise AdapterError(
                f"Rust executor could not start {staged_binary}: {exc}"
            ) from exc
        if sha256_file(staged_binary) != binary_sha256:
            raise AdapterError(
                "Rust binary changed during execution; result is not trustworthy"
            )
        if not outcome.available:
            raise AdapterError(
                outcome.unavailable_reason
                or f"Rust binary {manifest.binary!r} is unavailable"
            )
        if not outcome.succeeded:
            detail = (
                outcome.stderr.strip()
                or outcome.stdout.strip()
                or "no diagnostic output"
            )
            raise AdapterError(
                f"Rust capability {capability.name!r} failed with return code {outcome.returncode}: {detail}"
            )
        if not output_path.is_file():
            raise AdapterError(
                f"Rust capability {capability.name!r} succeeded without writing output.json"
            )
        result = self._parse_output(
            context, manifest, capability, readiness, outcome, output_path
        )
        input_artifact = make_artifact(
            input_path, context.project_dir, "rust-input", "application/json"
        )
        case_artifact = make_artifact(
            case_path, context.project_dir, "rust-case", "application/json"
        )
        spine_artifact = make_artifact(
            spine_path, context.project_dir, "spine-source", "application/yaml"
        )
        extra = {
            **result.metadata,
            "engine": "rust",
            "capability": capability.name,
            "readiness": readiness.status,
            "readiness_detail": readiness.to_dict(),
            "evidence_sha256": readiness.evidence.sha256,
            "source_sha256": readiness.evidence.source_sha256,
            "case_sha256": actual_case_hash,
            "case_inputs": case_inputs,
            "case_parameters": dict(context.parameters),
            "case_workshop_path": str(context.workshop_path)
            if context.workshop_path
            else None,
            "case_workshop_sha256": context.workshop_sha256,
            "candidate_version": manifest.version,
            "downstream_backend": config.get("backend", "auto"),
            "binary_sha256": binary_sha256,
            "binary_path": str(binary_path),
            "executed_binary_path": self._log_path(staged_binary, context),
            "rust_version": manifest.version,
            "downstream_version": readiness.downstream_version,
            "returncode": outcome.returncode,
            "stdout_path": self._log_path(outcome.stdout_path, context),
            "stderr_path": self._log_path(outcome.stderr_path, context),
        }
        result.inputs = [input_artifact, case_artifact, spine_artifact, *result.inputs]
        result.metadata = provenance_metadata(
            outcome, result.metadata.get("verification_status", "unverified"), extra
        )
        result.command = outcome.command
        return result

    def _log_path(self, path: Path | None, context: AdapterContext) -> str | None:
        if path is None:
            return None
        try:
            return path.resolve().relative_to(context.project_dir.resolve()).as_posix()
        except ValueError:
            return str(path)

    def _parse_output(
        self,
        context: AdapterContext,
        manifest: RustManifest,
        capability: RustCapability,
        readiness: RustReadiness,
        outcome: ExecutionOutcome,
        output_path: Path,
    ) -> AdapterResult:
        try:
            raw = _strict_json(output_path)
            if not isinstance(raw, dict):
                raise ValueError("output must be a JSON object")
            unknown = set(raw) - {"schema_version", "metrics", "artifacts", "metadata"}
            if unknown:
                raise ValueError(f"output unknown fields: {', '.join(sorted(unknown))}")
            if "schema_version" in raw and (
                isinstance(raw["schema_version"], bool) or raw["schema_version"] != 1
            ):
                raise ValueError("output.schema_version must be 1")
            raw_metrics = raw.get("metrics")
            if not isinstance(raw_metrics, dict) or not raw_metrics:
                raise ValueError("output.metrics must be a non-empty object")
            metrics: dict[str, Quantity] = {}
            for name, value in raw_metrics.items():
                if not isinstance(name, str) or not name:
                    raise ValueError("metric names must be non-empty strings")
                if not isinstance(value, dict):
                    raise ValueError(
                        f"output.metrics.{name} must be a typed Quantity object"
                    )
                _finite_number(value.get("value"), f"output.metrics.{name}.value")
                quantity = Quantity.model_validate(value)
                metrics[name] = quantity
            raw_metadata = raw.get("metadata", {})
            if not isinstance(raw_metadata, dict):
                raise ValueError("output.metadata must be an object")
            raw_artifacts = raw.get("artifacts", [])
            if not isinstance(raw_artifacts, list):
                raise ValueError("output.artifacts must be an array")
            run_root = context.run_dir.resolve()
            artifacts = []
            seen: set[str] = set()
            for index, item in enumerate(raw_artifacts):
                if isinstance(item, str):
                    item = {"path": item}
                if not isinstance(item, dict):
                    raise ValueError(
                        f"output.artifacts[{index}] must be a path or object"
                    )
                unknown_artifact = set(item) - {"path", "media_type", "role"}
                if unknown_artifact:
                    raise ValueError(
                        f"output.artifacts[{index}] unknown fields: {sorted(unknown_artifact)}"
                    )
                rel = _nonempty_string(
                    item.get("path"), f"output.artifacts[{index}].path"
                )
                rel_path = Path(rel)
                if rel_path.is_absolute() or ".." in rel_path.parts:
                    raise ValueError(
                        f"artifact path must be run-relative without '..': {rel!r}"
                    )
                path = (context.run_dir / rel_path).resolve()
                path.relative_to(run_root)
                if not path.is_file():
                    raise ValueError(f"artifact file does not exist: {rel}")
                normalized = path.relative_to(run_root).as_posix()
                if normalized in seen:
                    raise ValueError(f"duplicate artifact path: {normalized}")
                seen.add(normalized)
                media_type = (
                    item.get("media_type")
                    or mimetypes.guess_type(path.name)[0]
                    or "application/octet-stream"
                )
                role = item.get("role") or "rust-artifact"
                artifacts.append(
                    make_artifact(
                        path,
                        context.project_dir,
                        _nonempty_string(role, "artifact.role"),
                        _nonempty_string(media_type, "artifact.media_type"),
                    )
                )
            report = make_artifact(
                output_path, context.project_dir, "solver-report", "application/json"
            )
            artifacts = [report, *(a for a in artifacts if a.path != report.path)]
            results, status = evaluate_adapter_requirements(
                context.spine, manifest.adapter, metrics, [report.path]
            )
            return AdapterResult(
                metrics=metrics,
                requirement_results=results,
                artifacts=artifacts,
                metadata={"verification_status": status, "rust_output": raw_metadata},
                command=outcome.command,
            )
        except AdapterError:
            raise
        except (
            OSError,
            ValueError,
            TypeError,
            KeyError,
            ValidationError,
            json.JSONDecodeError,
        ) as exc:
            raise AdapterError(f"Malformed Rust output {output_path}: {exc}") from exc


class RustAdapterRouter:
    """SolverAdapter wrapper enforcing engine selection on every direct run."""

    def __init__(
        self,
        downstream: SolverAdapter,
        *,
        catalog: RustCapabilityCatalog | None = None,
        rust_dir: str | Path | None = None,
        executor: RustExecutor | None = None,
    ) -> None:
        if catalog is not None and rust_dir is not None:
            raise ValueError("Pass either catalog or rust_dir, not both")
        self.downstream = downstream
        self.name = downstream.name
        self.implementation_name = getattr(
            downstream, "implementation_name", downstream.name
        )
        self.domain = downstream.domain
        self.version = downstream.version
        self.requires_build = downstream.requires_build
        self.catalog = catalog or RustCapabilityCatalog(rust_dir)
        self.executor = executor or RustExecutor()

    def _raw_config(self, parameters: dict[str, Any]) -> dict[str, Any]:
        config: dict[str, Any] = {}
        nested = parameters.get(self.name)
        if isinstance(nested, dict):
            config.update(nested)
        config.update(
            {key: value for key, value in parameters.items() if key != self.name}
        )
        return config

    def _engine_and_capability(self, config: dict[str, Any]) -> tuple[str, str | None]:
        raw_engine = config.get("engine", "auto")
        engine = str(raw_engine).strip().lower()
        if engine not in ("auto", "downstream", "rust"):
            raise AdapterError(
                f"Unsupported engine {raw_engine!r}; expected 'auto', 'downstream', or 'rust'"
            )
        if engine == "downstream":
            return engine, None
        raw_capability = config.get("rust_capability")
        try:
            if raw_capability is None:
                capability = None
            else:
                capability = _nonempty_string(raw_capability, "rust_capability")
                if not _NAME_RE.fullmatch(capability):
                    raise ValueError("rust_capability must be a plain capability name")
        except ValueError as exc:
            raise AdapterError(str(exc)) from exc
        return engine, capability

    def _clean_context(self, context: AdapterContext) -> AdapterContext:
        # Shallow-copy containers so downstream-only calls preserve arbitrary
        # Python parameter values instead of requiring deepcopy or JSON support.
        parameters = dict(context.parameters)
        for key in _ROUTER_KEYS:
            parameters.pop(key, None)
        nested = parameters.get(self.name)
        if isinstance(nested, dict):
            nested = dict(nested)
            for key in _ROUTER_KEYS:
                nested.pop(key, None)
            parameters[self.name] = nested
        spine = context.spine.model_copy(deep=True)
        for metadata in (spine.metadata, spine.root.metadata):
            nested_metadata = metadata.get(self.name)
            if isinstance(nested_metadata, dict):
                for key in _ROUTER_KEYS:
                    nested_metadata.pop(key, None)
        return replace(context, parameters=parameters, spine=spine)

    def _downstream_probe(self, backend: str = "auto") -> dict[str, Any]:
        probe_fn = getattr(self.downstream, "probe_availability", None)
        if callable(probe_fn):
            status = probe_fn(backend=backend)
            probe = status.to_dict() if hasattr(status, "to_dict") else dict(status)
        else:
            probe = {
                "adapter": self.name,
                "domain": self.domain,
                "available": True,
                "backend": "native",
                "binary_or_package": "eng-core",
                "version": self.version,
                "docker_image": None,
                "install_hint": "Built into eng-core.",
            }
        probe["adapter"] = self.name
        probe["downstream_adapter"] = self.implementation_name
        return probe

    def downstream_fingerprint(
        self,
        config: dict[str, Any] | None = None,
        *,
        probe: dict[str, Any] | None = None,
    ) -> str:
        """Pin public adapter code and the probed downstream tool identity."""
        config = config or {}
        backend = str(config.get("backend", "auto"))
        probe = probe or self._downstream_probe(backend)
        if probe.get("backend") == "docker" and not probe.get("docker_digest"):
            raise AdapterError(
                f"Downstream Docker digest for {self.name!r} is unavailable; "
                "comparative evidence cannot be validated against a mutable image tag"
            )
        if probe.get("content_path") and not probe.get("content_sha256"):
            raise AdapterError(
                f"Downstream content hash for {self.name!r} is unavailable; "
                "comparative evidence cannot be validated against an unverified tool"
            )
        # Conservatively pin all headless-core Python code, including workers,
        # geometry construction, and service code that can affect baselines.
        package_root = Path(inspect.getfile(ExecutionRuntime)).resolve().parent.parent
        source_hashes: dict[str, str] = {}
        for source_path in sorted(package_root.rglob("*.py")):
            if source_path.is_file():
                relative = source_path.relative_to(package_root).as_posix()
                source_hashes[relative] = sha256_file(source_path)
        payload = {
            "adapter_version": self.version,
            "probe": probe,
            "source_sha256": source_hashes,
        }
        try:
            encoded = json.dumps(
                payload,
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=False,
                allow_nan=False,
            ).encode("utf-8")
        except (ValueError, TypeError) as exc:
            raise AdapterError(
                f"Downstream probe for {self.name!r} is not deterministic JSON: {exc}"
            ) from exc
        digest = hashlib.sha256(encoded).hexdigest()
        return f"{self.version}+sha256:{digest}"

    def _case_inputs(self, context: AdapterContext) -> dict[str, Any]:
        """Hash source, parameter, and build files that define the case."""
        project_root = context.project_dir.resolve()

        def input_file(
            raw: str, *, allow_external: bool = False
        ) -> tuple[str, Path] | None:
            if not raw or len(raw) > 4096 or "\n" in raw or "\r" in raw:
                return None
            candidate = Path(raw).expanduser()
            if not candidate.is_absolute():
                candidate = project_root / candidate
            candidate = candidate.resolve()
            try:
                normalized = candidate.relative_to(project_root).as_posix()
            except ValueError:
                if not allow_external:
                    return None
                normalized = f"external:{candidate}"
            return (normalized, candidate) if candidate.is_file() else None

        relatives = {relative for _, relative in source_scripts(context.spine)}
        relatives.update(
            source_paths_for(
                self.downstream, context.spine, context.project_dir, context.parameters
            )
        )
        sources: dict[str, str] = {}
        for relative in sorted(relatives):
            found = input_file(relative)
            if found is not None:
                normalized, path = found
                sources[normalized] = sha256_file(path)

        parameter_files: list[dict[str, str]] = []

        def visit_parameter(value: Any, path: str) -> None:
            if isinstance(value, dict):
                for key, item in value.items():
                    visit_parameter(item, f"{path}.{key}")
            elif isinstance(value, (list, tuple)):
                for index, item in enumerate(value):
                    visit_parameter(item, f"{path}[{index}]")
            elif isinstance(value, str):
                found = input_file(value, allow_external=True)
                if found is not None:
                    normalized, file_path = found
                    parameter_files.append(
                        {
                            "parameter": path,
                            "path": normalized,
                            "sha256": sha256_file(file_path),
                        }
                    )

        visit_parameter(context.parameters, "parameters")
        if context.workshop_path is not None:
            visit_parameter(str(context.workshop_path), "workshop_path")

        build_artifacts: dict[str, str] = {}

        def visit_build(build: Any) -> None:
            if build is None:
                return
            step_path = getattr(build, "step_path", None)
            if step_path is not None:
                found = input_file(str(step_path))
                if found is not None:
                    normalized, path = found
                    node_id = getattr(getattr(build, "node", None), "id", None)
                    if node_id:
                        # Artifact run directories are deliberately excluded:
                        # identical rebuilds must produce the same case hash.
                        normalized = f"step/{node_id}.step"
                    else:
                        parts = normalized.split("/")
                        if len(parts) >= 3 and parts[0] == "artifacts":
                            normalized = "/".join([parts[0], *parts[2:]])
                    build_artifacts[normalized] = sha256_file(path)
            for child in getattr(build, "children", []):
                visit_build(child)

        visit_build(context.build)

        result: dict[str, Any] = {}
        if sources:
            result["sources"] = sources
        if parameter_files:
            result["parameter_files"] = parameter_files
        if context.workshop_sha256:
            result["workshop_sha256"] = context.workshop_sha256
        if build_artifacts:
            result["build_artifacts"] = build_artifacts
        return result

    def case_inputs(self, context: AdapterContext) -> dict[str, Any]:
        """Public helper for recording evidence for the same canonical case."""
        return self._case_inputs(self._clean_context(context))

    def _select(
        self, context: AdapterContext, config: dict[str, Any], *, check_case: bool
    ) -> _RustSelection | None:
        engine, requested = self._engine_and_capability(config)
        if engine == "downstream":
            return None
        manifest = self.catalog.manifest(self.name)
        if requested is not None:
            names = [requested]
        elif manifest is not None:
            names = [item.name for item in manifest.auto_capabilities]
        else:
            names = []
        if engine == "rust" and len(names) > 1:
            raise AdapterError(
                f"engine='rust' for {self.name!r} is ambiguous with multiple auto capabilities; "
                "set rust_capability explicitly. No Rust process was executed."
            )
        if engine == "rust" and not names:
            raise AdapterError(
                f"engine='rust' for {self.name!r} requires rust_capability or one manifest capability marked auto=true; "
                "no Rust process was executed and no downstream fallback occurred."
            )

        clean: AdapterContext | None = None
        for name in names:
            capability = manifest.capability(name) if manifest is not None else None
            evidence_path = (
                self.catalog.rust_dir / "evidence" / self.name / f"{name}.json"
            )
            # Avoid probing tools or serializing arbitrary downstream parameters
            # unless a candidate actually has evidence to validate.
            if (
                capability is None
                or capability.status != "candidate"
                or not evidence_path.is_file()
            ):
                readiness = self.catalog.readiness(self.name, name, self.version)
                if engine == "rust":
                    raise AdapterError(
                        f"Rust engine disabled for {self.name}/{name}: {readiness.status}: {readiness.reason} "
                        "No Rust process was executed and no downstream fallback occurred."
                    )
                continue

            if clean is None:
                clean = self._clean_context(context)
            try:
                downstream_version = self.downstream_fingerprint(config)
                case_inputs = self._case_inputs(clean) if check_case else {}
                case_hash = (
                    compute_case_sha256(
                        name, clean.parameters, clean.spine, case_inputs=case_inputs
                    )
                    if check_case
                    else None
                )
            except AdapterError:
                if engine == "rust":
                    raise
                continue
            except (OSError, ValueError, TypeError) as exc:
                if engine == "rust":
                    raise AdapterError(
                        f"Rust case for {self.name}/{name} is not deterministic: {exc}"
                    ) from exc
                # Auto remains a transparent downstream default for values the
                # downstream adapter accepts but canonical JSON cannot represent.
                continue

            readiness = self.catalog.readiness(
                self.name, name, downstream_version, expected_case_sha256=case_hash
            )
            if readiness.enabled and (
                engine == "rust"
                or (readiness.binary_available and readiness.binary_hash_match)
            ):
                assert manifest is not None and clean is not None
                selected_capability = manifest.capability(name)
                assert (
                    selected_capability is not None and readiness.evidence is not None
                )
                return _RustSelection(
                    clean,
                    manifest,
                    selected_capability,
                    readiness,
                    case_hash or readiness.case_sha256 or "",
                    case_inputs,
                )
            if engine == "rust":
                raise AdapterError(
                    f"Rust engine disabled for {self.name}/{name}: {readiness.status}: {readiness.reason} "
                    "No Rust process was executed and no downstream fallback occurred."
                )
        # Auto is intentionally fail-closed to the existing downstream default.
        return None

    def _run_downstream(
        self, context: AdapterContext, config: dict[str, Any]
    ) -> AdapterResult:
        """Run downstream and optionally record a comparison-ready canonical case."""
        clean = self._clean_context(context)
        requested = config.get("rust_capability")
        recording: dict[str, Any] | None = None
        if config.get("record_rust_evidence") is True and isinstance(requested, str):
            try:
                manifest = self.catalog.manifest(self.name)
                capability = (
                    manifest.capability(requested) if manifest is not None else None
                )
                if capability is not None and capability.status == "candidate":
                    # Snapshot all executed-input identity before downstream starts.
                    case_inputs = self._case_inputs(clean)
                    case_bytes = canonical_case_bytes(
                        requested,
                        clean.parameters,
                        clean.spine,
                        case_inputs=case_inputs,
                    )
                    spine_bytes = (clean.project_dir / "spine.yaml").read_bytes()
                    recording = {
                        "requested": requested,
                        "case_bytes": case_bytes,
                        "case_hash": hashlib.sha256(case_bytes).hexdigest(),
                        "case_inputs": case_inputs,
                        "spine_hash": hashlib.sha256(spine_bytes).hexdigest(),
                        "source_sha256": compute_rust_source_sha256(
                            self.catalog.rust_dir, self.name
                        ),
                        "downstream_version": self.downstream_fingerprint(config),
                    }
                    evidence_dir = clean.run_dir / ".engbench-rust-evidence" / requested
                    evidence_dir.mkdir(parents=True, exist_ok=True)
                    recording["case_path"] = evidence_dir / "case.json"
                    recording["spine_path"] = evidence_dir / "spine-source.yaml"
                    recording["case_path"].write_bytes(case_bytes)
                    recording["spine_path"].write_bytes(spine_bytes)
            except (AdapterError, OSError, ValueError, TypeError):
                recording = None
        result = self.downstream.run(clean)
        if recording is None:
            return result
        try:
            requested = recording["requested"]
            case_artifact = make_artifact(
                recording["case_path"],
                clean.project_dir,
                "comparison-case",
                "application/json",
            )
            spine_artifact = make_artifact(
                recording["spine_path"],
                clean.project_dir,
                "spine-source",
                "application/yaml",
            )
            if case_artifact.sha256 != recording["case_hash"]:
                raise OSError("downstream changed the staged comparison case")
            if spine_artifact.sha256 != recording["spine_hash"]:
                raise OSError("downstream changed the staged raw spine")
            metadata = {
                **result.metadata,
                "engine": "downstream",
                "capability": requested,
                "case_sha256": recording["case_hash"],
                "case_inputs": recording["case_inputs"],
                "case_parameters": dict(clean.parameters),
                "case_workshop_path": str(clean.workshop_path)
                if clean.workshop_path
                else None,
                "case_workshop_sha256": clean.workshop_sha256,
                "source_sha256": recording["source_sha256"],
                "downstream_version": recording["downstream_version"],
                "downstream_backend": config.get("backend", "auto"),
            }
            inputs = [*result.inputs, case_artifact, spine_artifact]
            # Publish provenance only after every fallible recording step succeeds.
            result.metadata = metadata
            result.inputs = inputs
        except (AdapterError, OSError, ValueError, TypeError):
            pass
        return result

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        selection = self._select(context, config, check_case=True)
        if selection is None:
            return self._run_downstream(context, config)
        try:
            return self.executor.execute(
                context=selection.context,
                manifest=selection.manifest,
                capability=selection.capability,
                readiness=selection.readiness,
                case_sha256=selection.case_sha256,
                case_inputs=selection.case_inputs,
                domain=self.domain,
            )
        except Exception as exc:
            evidence = selection.readiness.evidence
            assert evidence is not None
            provenance = {
                "engine": "rust",
                "capability": selection.capability.name,
                "attempt_status": "failed",
                "error": str(exc),
                "case_sha256": selection.case_sha256,
                "case_inputs": selection.case_inputs,
                "case_parameters": dict(selection.context.parameters),
                "case_workshop_path": (
                    str(selection.context.workshop_path)
                    if selection.context.workshop_path
                    else None
                ),
                "case_workshop_sha256": selection.context.workshop_sha256,
                "source_sha256": evidence.source_sha256,
                "evidence_sha256": evidence.sha256,
                "binary_sha256": evidence.binary_sha256,
                "candidate_version": selection.manifest.version,
                "downstream_version": selection.readiness.downstream_version,
                "downstream_backend": config.get("backend", "auto"),
            }
            try:
                exc.__dict__["rust_provenance"] = provenance
            except Exception:
                pass
            raise

    def preflight(
        self,
        *,
        parameters: dict[str, Any] | None = None,
        spine: Spine | None = None,
        project_dir: str | Path | None = None,
    ) -> None:
        """Reject explicitly disabled Rust before EngineeringService builds.

        The validated spine supplies metadata-based selection. Case hashes that
        depend on build artifacts are checked again in run after the build.
        """
        params = dict(parameters or {})
        spine = spine or Spine.model_validate(
            {
                "schema_version": 1,
                "project": {"name": "rust-preflight"},
                "root": {"id": "root", "kind": "system"},
            }
        )
        downstream_preflight = getattr(self.downstream, "preflight", None)
        if callable(downstream_preflight):
            downstream_preflight(
                parameters=params, spine=spine, project_dir=project_dir
            )
        config = adapter_config(spine, self.name, params)
        engine, _ = self._engine_and_capability(config)
        if engine != "rust":
            return
        project = Path(project_dir) if project_dir is not None else Path.cwd()
        context = AdapterContext(
            project_dir=project, run_dir=project, spine=spine, parameters=params
        )
        self._select(context, config, check_case=False)

    def probe_availability(self, backend: str = "auto") -> dict[str, Any]:
        probe = self._downstream_probe(backend)
        probe["adapter"] = self.name
        probe["downstream_adapter"] = self.implementation_name
        fingerprint_error: str | None = None
        try:
            downstream_version = self.downstream_fingerprint(
                {"backend": backend}, probe=probe
            )
        except (AdapterError, OSError, ValueError, TypeError) as exc:
            downstream_version = self.version
            fingerprint_error = str(exc)
        capabilities = [
            item.to_dict() for item in self.catalog.probe(self.name, downstream_version)
        ]
        statuses = {item["status"] for item in capabilities}
        overall = next(
            (
                s
                for s in (
                    "enabled",
                    "evidence_invalid",
                    "stale",
                    "disabled",
                    "not_ready",
                    "missing",
                )
                if s in statuses
            ),
            "missing",
        )
        rust = {
            "status": overall,
            "rust_dir": str(self.catalog.rust_dir),
            "capabilities": capabilities,
            "install_hint": self.catalog.issue(self.name)
            if overall == "missing"
            else (
                "Add valid current comparative evidence under rust/evidence to enable candidate capabilities."
            ),
        }
        if fingerprint_error:
            rust["downstream_fingerprint_error"] = fingerprint_error
        probe["rust"] = rust
        probe["rust_capabilities"] = capabilities
        return probe

    def rust_provenance_issue(
        self,
        metadata: dict[str, Any],
        *,
        project_dir: str | Path | None = None,
        current_spine: Spine | None = None,
    ) -> str | None:
        """Return why a recorded Rust run is stale, or None when current."""
        if metadata.get("engine") != "rust":
            return None
        capability = metadata.get("capability")
        if not isinstance(capability, str) or not capability:
            return "Rust run has no capability provenance"
        try:
            downstream_version = self.downstream_fingerprint(
                {"backend": metadata.get("downstream_backend", "auto")}
            )
            readiness = self.catalog.readiness(
                self.name, capability, downstream_version
            )
        except (AdapterError, OSError, ValueError, TypeError) as exc:
            return f"Current Rust provenance cannot be validated: {exc}"
        if not readiness.enabled or not readiness.binary_hash_match:
            return f"Current Rust capability is not enabled with a matching binary: {readiness.reason}"
        expected = {
            "source_sha256": readiness.source_sha256,
            "evidence_sha256": readiness.evidence_sha256,
            "binary_sha256": readiness.binary_sha256,
            "downstream_version": downstream_version,
            "case_sha256": readiness.case_sha256,
        }
        for key, current in expected.items():
            if metadata.get(key) != current:
                return f"Rust run {key} differs from current provenance"
        case_inputs = metadata.get("case_inputs")
        case_parameters = metadata.get("case_parameters")
        if not isinstance(case_inputs, dict) or not isinstance(case_parameters, dict):
            return "Rust run has incomplete canonical case provenance"
        if project_dir is None:
            return None
        root = Path(project_dir).resolve()

        def recorded_file(recorded_path: str) -> Path | str:
            if recorded_path.startswith("external:"):
                return Path(recorded_path.removeprefix("external:"))
            current_path = (root / recorded_path).resolve()
            try:
                current_path.relative_to(root)
            except ValueError:
                return "Rust run has an unsafe case-input path"
            return current_path

        recorded_files: list[tuple[str, str]] = []
        sources = case_inputs.get("sources", {})
        if not isinstance(sources, dict):
            return "Rust run has invalid source provenance"
        recorded_files.extend(
            (str(path), str(digest)) for path, digest in sources.items()
        )
        parameters = case_inputs.get("parameter_files", [])
        if not isinstance(parameters, list):
            return "Rust run has invalid parameter-file provenance"
        for item in parameters:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                return "Rust run has invalid parameter-file provenance"
            recorded_files.append((item["path"], str(item.get("sha256", ""))))
        for recorded_path, recorded_hash in recorded_files:
            current_path = recorded_file(recorded_path)
            if isinstance(current_path, str):
                return current_path
            if not current_path.is_file() or sha256_file(current_path) != recorded_hash:
                return f"Rust case input changed: {recorded_path}"

        recorded_build = case_inputs.get("build_artifacts", {})
        if not isinstance(recorded_build, dict):
            return "Rust run has invalid build-artifact provenance"
        current_build: dict[str, str] = {}
        latest_root = (root / "artifacts" / "latest").resolve()
        for logical_path, recorded_hash in recorded_build.items():
            if logical_path.startswith("step/"):
                relative = logical_path.removeprefix("step/")
            elif logical_path.startswith("artifacts/"):
                relative = logical_path.removeprefix("artifacts/")
            else:
                return (
                    f"Rust run has unsupported build-artifact identity: {logical_path}"
                )
            current_path = (latest_root / relative).resolve()
            try:
                current_path.relative_to(latest_root)
            except ValueError:
                return "Rust run has an unsafe build-artifact path"
            if not current_path.is_file():
                return f"Rust current build artifact is missing: {logical_path}"
            current_hash = sha256_file(current_path)
            if current_hash != recorded_hash:
                return f"Rust build artifact changed: {logical_path}"
            current_build[logical_path] = current_hash

        if current_spine is not None:
            workshop_path = metadata.get("case_workshop_path")
            if workshop_path is not None and not isinstance(workshop_path, str):
                return "Rust run has invalid workshop provenance"
            context = AdapterContext(
                project_dir=root,
                run_dir=root,
                spine=current_spine,
                parameters=dict(case_parameters),
                workshop_path=Path(workshop_path) if workshop_path else None,
                workshop_sha256=metadata.get("case_workshop_sha256"),
            )
            try:
                clean_current = self._clean_context(context)
                current_inputs = self._case_inputs(clean_current)
                if recorded_build:
                    current_inputs["build_artifacts"] = current_build
                current_case_hash = compute_case_sha256(
                    capability,
                    clean_current.parameters,
                    clean_current.spine,
                    case_inputs=current_inputs,
                )
            except (OSError, ValueError, TypeError) as exc:
                return f"Rust current case cannot be validated: {exc}"
            if current_case_hash != metadata.get("case_sha256"):
                return "Rust canonical case differs from the current spine or inputs"
        return None

    def source_paths(
        self,
        spine: Spine,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> list[str]:
        root = Path(project_dir) if project_dir is not None else Path.cwd()
        return source_paths_for(self.downstream, spine, root, parameters)

    def external_source_hashes(
        self,
        spine: Spine,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> dict[str, str]:
        root = Path(project_dir) if project_dir is not None else Path.cwd()
        return external_source_hashes_for(self.downstream, spine, root, parameters)
