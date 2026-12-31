"""Tests for optional evidence-gated Rust capabilities behind public adapters."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
import yaml
from eng_core.adapters.base import (
    AdapterContext,
    AdapterError,
    AdapterRegistry,
    AdapterResult,
)
from eng_core.adapters.mdo_adapter import MDOAdapter
from eng_core.adapters.registry import default_registry
from eng_core.adapters.runtime import (
    AdapterAvailability,
    ExecutionRuntime,
    ResolvedBackend,
)
from eng_core.adapters.rust_adapter import (
    EVIDENCE_JSON_SCHEMA,
    RustAdapterRouter,
    RustCapability,
    RustCapabilityCatalog,
    RustExecutor,
    RustManifest,
    RustReadiness,
    canonical_case_bytes,
    compute_case_sha256,
    compute_rust_source_sha256,
)
from eng_core.models import Quantity, RunStatus, RunType, Spine
from eng_core.service import EngineeringService

PUBLIC_ADAPTERS = {
    "geometry_check",
    "robotics_sim",
    "workshop_dfm",
    "geometric_dfm",
    "feature_based_dfm",
    "fdm_dfm",
    "meshing",
    "modeling",
    "structural_analysis",
    "multiphysics",
    "cfd",
    "aerodynamics",
    "pcb_design",
    "pcb_dfm",
    "circuit_sim",
    "wiring_harness",
    "rf_network",
    "electromagnetics",
    "antenna_analysis",
    "materials",
    "standard_parts",
    "mdo",
}
RUST_ADAPTERS = {
    "geometry_check",
    "robotics_sim",
    "workshop_dfm",
    "geometric_dfm",
    "feature_based_dfm",
    "fdm_dfm",
    "meshing",
    "modeling",
    "structural_analysis",
    "multiphysics",
    "cfd",
    "aerodynamics",
    "pcb_design",
    "pcb_dfm",
    "circuit_sim",
    "rf_network",
    "electromagnetics",
    "antenna_analysis",
    "materials",
    "standard_parts",
    "mdo",
}
DFM_CAPABILITIES = {
    "geometric_dfm": "brep_dfm",
    "feature_based_dfm": "feature_recognition",
    "fdm_dfm": "slicer_dry_run",
    "pcb_dfm": "pcb_preflight",
}
OnRun = Callable[[list[str], Path], subprocess.CompletedProcess[str]]

PRODUCT_ALIASES = {
    "mujoco",
    "gmsh",
    "freecad",
    "blender",
    "calculix",
    "elmer",
    "openfoam",
    "su2",
    "kicad",
    "kibot",
    "spice",
    "openems",
    "nec2",
    "analysis_situs",
    "slicer_dfm",
}


class FakeDownstream:
    name = "meshing"
    implementation_name = "gmsh"
    domain = "meshing"
    version = "0.1.0"
    requires_build = False

    def __init__(self) -> None:
        self.calls: list[AdapterContext] = []

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return AdapterAvailability(
            adapter=self.name,
            domain=self.domain,
            available=True,
            backend="native",
            binary_or_package="fake-downstream",
            version=self.version,
            install_hint="fake",
        )

    def run(self, context: AdapterContext) -> AdapterResult:
        self.calls.append(context)
        return AdapterResult(
            metrics={"engine_used": Quantity(value=0, unit="count")},
            metadata={"verification_status": "unverified", "backend": "native"},
            command=["downstream"],
        )

    def source_paths(self, spine: Spine) -> list[str]:
        return ["scripts/downstream.py"]


class FakeExecutor(RustExecutor):
    def __init__(self, error: Exception | None = None) -> None:
        super().__init__()
        self.calls: list[dict[str, Any]] = []
        self.error = error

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
        self.calls.append(
            {
                "context": context,
                "manifest": manifest,
                "capability": capability,
                "readiness": readiness,
                "case_sha256": case_sha256,
                "case_inputs": case_inputs,
                "domain": domain,
            }
        )
        if self.error:
            raise self.error
        evidence = readiness.evidence
        return AdapterResult(
            metrics={"engine_used": Quantity(value=1, unit="count")},
            metadata={
                "verification_status": "unverified",
                "engine": "rust",
                "capability": capability.name,
                "case_sha256": case_sha256,
                "case_inputs": case_inputs,
                "case_parameters": dict(context.parameters),
                "case_workshop_path": str(context.workshop_path)
                if context.workshop_path
                else None,
                "case_workshop_sha256": context.workshop_sha256,
                "candidate_version": manifest.version,
                "source_sha256": readiness.source_sha256,
                "evidence_sha256": readiness.evidence_sha256,
                "binary_sha256": readiness.binary_sha256
                or (evidence.binary_sha256 if evidence else None),
                "downstream_version": readiness.downstream_version,
                "downstream_backend": context.parameters.get("backend", "auto"),
            },
            command=["fake-rust"],
        )


@dataclass
class Env:
    rust_dir: Path
    context: AdapterContext
    downstream: FakeDownstream
    executor: FakeExecutor
    router: RustAdapterRouter
    catalog: RustCapabilityCatalog

    @property
    def downstream_version(self) -> str:
        return self.router.downstream_fingerprint(
            {"backend": self.context.parameters.get("backend", "auto")}
        )


def _correctness_requirement() -> dict[str, Any]:
    return {
        "id": "correctness",
        "description": "Known-answer relative error",
        "metric": "max_relative_error",
        "adapter": "meshing",
        "operator": "<=",
        "target": {"value": 0.05, "unit": "dimensionless"},
    }


def _spine(requirements: list[dict[str, Any]] | None = None) -> Spine:
    return Spine.model_validate(
        {
            "schema_version": 1,
            "project": {"name": "rust-test", "default_length_unit": "mm"},
            "root": {
                "id": "root",
                "kind": "system",
                "requirements": requirements or [],
            },
        }
    )


def make_env(
    tmp_path: Path,
    *,
    adapter_id: str = "meshing",
    manifest_status: str = "candidate",
    capability_status: str = "candidate",
    auto: bool = True,
    requirements: list[dict[str, Any]] | None = None,
    with_manifest: bool = True,
) -> Env:
    if requirements is None:
        requirements = [_correctness_requirement()]
    rust_dir = tmp_path / "rust"
    adapter_dir = rust_dir / "adapters" / adapter_id
    adapter_dir.mkdir(parents=True)
    (adapter_dir / "src").mkdir()
    (adapter_dir / "src" / "lib.rs").write_text("pub fn mesh() {}\n", encoding="utf-8")
    (rust_dir / "shared").mkdir()
    (rust_dir / "shared" / "common.rs").write_text(
        "pub fn shared() {}\n", encoding="utf-8"
    )
    (rust_dir / "Cargo.toml").write_text(
        f"[workspace]\nmembers = ['adapters/{adapter_id}']\n", encoding="utf-8"
    )
    (rust_dir / "Cargo.lock").write_text("version = 4\n", encoding="utf-8")
    if with_manifest:
        package_id = adapter_id.replace("_", "-")
        manifest = {
            "schema_version": 1,
            "adapter": adapter_id,
            "crate": f"engbench-rust-{package_id}",
            "binary": f"engbench-rust-{package_id}",
            "version": "0.1.0",
            "status": manifest_status,
            "not_ready_reason": "not ready for test"
            if manifest_status == "not_ready"
            else "",
            "capabilities": [
                {
                    "name": "voxel_mesh",
                    "status": capability_status,
                    "baseline_adapter": adapter_id,
                    "auto": auto,
                    "description": "test voxel mesh",
                }
            ],
        }
        (adapter_dir / "capability.json").write_text(
            json.dumps(manifest), encoding="utf-8"
        )
    project = tmp_path / "project"
    run_dir = project / "runs" / "run"
    run_dir.mkdir(parents=True)
    spine = _spine(requirements)
    (project / "spine.yaml").write_text(
        yaml.safe_dump(
            spine.model_dump(mode="json", exclude_none=True), sort_keys=False
        ),
        encoding="utf-8",
    )
    context = AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=spine,
        parameters={"case": 7, "backend": "native"},
    )
    downstream = FakeDownstream()
    downstream.name = adapter_id
    downstream.implementation_name = "gmsh" if adapter_id == "meshing" else adapter_id
    executor = FakeExecutor()
    catalog = RustCapabilityCatalog(rust_dir)
    router = RustAdapterRouter(downstream, catalog=catalog, executor=executor)
    return Env(rust_dir, context, downstream, executor, router, catalog)


def _manifest_binary(env: Env) -> str:
    manifest = env.catalog.manifest(env.router.name)
    assert manifest is not None
    return manifest.binary


def _default_binary_pin(env: Env) -> str:
    binary_name = _manifest_binary(env)
    for profile in ("release", "debug"):
        binary = env.rust_dir / "target" / profile / binary_name
        if binary.is_file():
            return hashlib.sha256(binary.read_bytes()).hexdigest()
    # Missing binaries remain an availability condition; readiness must not
    # claim a hash match. Executor tests that use PATH provide their pin explicitly.
    return "0" * 64


def write_evidence(
    env: Env,
    *,
    comparisons: list[dict[str, Any]] | None = None,
    canonical_case: bytes | None = None,
    **updates: Any,
) -> dict[str, Any]:
    adapter_id = env.router.name
    clean = env.router._clean_context(env.context)
    if canonical_case is None:
        canonical_case = canonical_case_bytes(
            "voxel_mesh",
            clean.parameters,
            clean.spine,
            case_inputs=env.router.case_inputs(env.context),
        )
    canonical = json.loads(canonical_case)
    case_inputs = canonical.get("case_inputs", {})
    case_parameters = canonical["parameters"]
    canonical_spine = canonical["spine"]
    case_hash = hashlib.sha256(canonical_case).hexdigest()
    correctness = {
        "metric": "max_relative_error",
        "candidate": 0.01,
        "baseline": 0.02,
        "direction": "lower",
        "candidate_max": 0.05,
    }
    payload: dict[str, Any] = {
        "schema_version": 2,
        "adapter": adapter_id,
        "capability": "voxel_mesh",
        "baseline_adapter": adapter_id,
        "candidate_version": "0.1.0",
        "downstream_version": env.downstream_version,
        "case_sha256": case_hash,
        "source_sha256": compute_rust_source_sha256(env.rust_dir, adapter_id),
        "binary_sha256": _default_binary_pin(env),
        "correctness_metric": "max_relative_error",
        "comparisons": comparisons
        if comparisons is not None
        else [
            {
                "metric": "runtime_seconds",
                "candidate": 1.0,
                "baseline": 2.0,
                "direction": "lower",
            },
            correctness,
        ],
    }
    payload.update(updates)
    recorded_comparisons = payload.get("comparisons")
    if isinstance(recorded_comparisons, list) and recorded_comparisons:
        names = {
            item.get("metric")
            for item in recorded_comparisons
            if isinstance(item, dict)
        }
        if payload.get("correctness_metric") not in names:
            payload["comparisons"] = [*recorded_comparisons, correctness]

    path = env.rust_dir / "evidence" / adapter_id / "voxel_mesh.json"
    runs_dir = path.parent / "runs"
    runs_dir.mkdir(parents=True, exist_ok=True)

    def write_bundle(relative: str, content: bytes) -> str:
        destination = runs_dir / "bundle" / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return hashlib.sha256(content).hexdigest()

    def run_record(side: str) -> dict[str, Any]:
        candidate = side == "candidate"
        run_id = f"evidence-{side}"
        metrics: dict[str, Any] = {}
        for item in payload.get("comparisons", []):
            if not isinstance(item, dict) or not isinstance(item.get("metric"), str):
                continue
            metric = item["metric"]
            metrics[metric] = {
                "value": item.get(side),
                "unit": "s" if metric == "runtime_seconds" else "dimensionless",
            }

        requirement_results: list[dict[str, Any]] = []
        output_artifacts: list[dict[str, Any]] = []
        run_adapter = payload["adapter"]
        for index, requirement in enumerate(
            canonical_spine["root"].get("requirements", [])
        ):
            requirement_adapter = requirement.get("adapter", "geometry_check")
            if requirement_adapter != run_adapter:
                continue
            metric = requirement.get("metric", "max_relative_error")
            target = requirement.get("target", {"value": 0.05, "unit": "dimensionless"})
            if metric not in metrics:
                value = float(target["value"])
                operator = requirement.get("operator", "<=")
                if operator == ">" or operator == "!=":
                    value += 1.0
                elif operator == "<":
                    value -= 1.0
                metrics[metric] = {"value": value, "unit": target["unit"]}
            actual = metrics[metric]
            requirement_path = f"runs/{run_id}/requirement-{index}.json"
            requirement_bytes = json.dumps(
                {
                    "requirement_id": requirement["id"],
                    "status": "pass",
                    "actual": actual,
                    "target": target,
                }
            ).encode("utf-8")
            requirement_hash = write_bundle(requirement_path, requirement_bytes)
            output_artifacts.append(
                {
                    "path": requirement_path,
                    "sha256": requirement_hash,
                    "media_type": "application/json",
                    "role": "requirement-evidence",
                }
            )
            requirement_results.append(
                {
                    "requirement_id": requirement["id"],
                    "node_id": "root",
                    "status": "pass",
                    "actual": actual,
                    "target": target,
                    "message": "known-answer correctness check",
                    "evidence": [requirement_path],
                }
            )

        case_path = f"runs/{run_id}/case.json"
        write_bundle(case_path, canonical_case)
        spine_path = f"runs/{run_id}/spine-source.yaml"
        spine_bytes = (env.context.project_dir / "spine.yaml").read_bytes()
        spine_hash = write_bundle(spine_path, spine_bytes)
        metadata = {
            "verification_status": "pass",
            "backend": "native",
            "engine": "rust" if candidate else "downstream",
            "capability": payload["capability"],
            "case_sha256": case_hash,
            "case_inputs": case_inputs,
            "case_parameters": dict(case_parameters),
            "case_workshop_path": None,
            "case_workshop_sha256": None,
            "source_sha256": payload["source_sha256"],
            "downstream_version": payload["downstream_version"],
            "downstream_backend": case_parameters.get("backend", "auto"),
        }
        if candidate:
            metadata.update(
                binary_sha256=payload["binary_sha256"],
                candidate_version=payload["candidate_version"],
            )
        return {
            "schema_version": 1,
            "run_id": run_id,
            "run_type": "solver",
            "adapter": run_adapter,
            "adapter_version": "0.1.0",
            "status": "succeeded",
            "verification_status": "pass",
            "created_at": "2026-01-01T00:00:00Z",
            "started_at": "2026-01-01T00:00:00Z",
            "finished_at": "2026-01-01T00:00:01Z",
            "project": canonical_spine["project"]["name"],
            "spine_sha256": spine_hash,
            "source_hashes": {},
            "command": ["fake-rust" if candidate else "fake-downstream"],
            "inputs": [
                {
                    "path": case_path,
                    "sha256": case_hash,
                    "media_type": "application/json",
                    "role": "rust-case" if candidate else "comparison-case",
                },
                {
                    "path": spine_path,
                    "sha256": spine_hash,
                    "media_type": "application/yaml",
                    "role": "spine-source",
                },
            ],
            "outputs": output_artifacts,
            "metrics": metrics,
            "requirement_results": requirement_results,
            "metadata": metadata,
        }

    for side in ("baseline", "candidate"):
        raw = json.dumps(run_record(side)).encode("utf-8")
        run_path = runs_dir / f"{side}.json"
        run_path.write_bytes(raw)
        payload.setdefault(
            side + "_run",
            {
                "path": f"{side}.json",
                "sha256": hashlib.sha256(raw).hexdigest(),
            },
        )
    path.write_text(json.dumps(payload), encoding="utf-8")
    return payload


def enable(env: Env, **updates: Any) -> dict[str, Any]:
    return write_evidence(env, **updates)


def test_evidence_rejects_empty_canonical_requirement_set(tmp_path: Path) -> None:
    env = make_env(tmp_path, requirements=[])
    enable(env)
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="requirement"):
        env.router.run(env.context)
    assert env.executor.calls == []


def test_evidence_rejects_omitted_requirements_and_metric_result_mismatch(
    tmp_path: Path,
) -> None:
    requirements = [
        _correctness_requirement(),
        {
            "id": "quality_req",
            "description": "quality",
            "metric": "quality",
            "adapter": "meshing",
            "operator": ">=",
            "target": {"value": 0.8, "unit": "dimensionless"},
        },
    ]
    for mode in ("omitted", "metric_mismatch", "raw_spine"):
        env = make_env(tmp_path / mode, requirements=requirements)
        payload = enable(env)
        initial = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
        assert initial.status == "enabled", initial.reason
        run_path = env.rust_dir / "evidence" / "meshing" / "runs" / "candidate.json"
        run = json.loads(run_path.read_text(encoding="utf-8"))
        if mode == "omitted":
            run["requirement_results"] = [
                item
                for item in run["requirement_results"]
                if item["requirement_id"] != "quality_req"
            ]
        elif mode == "metric_mismatch":
            run["metrics"]["quality"]["value"] = 0.1
        else:
            artifact = next(
                item for item in run["inputs"] if item["role"] == "spine-source"
            )
            spine_path = (
                env.rust_dir
                / "evidence"
                / "meshing"
                / "runs"
                / "bundle"
                / artifact["path"]
            )
            changed = spine_path.read_text(encoding="utf-8").replace(
                "name: rust-test", "name: changed-spine"
            )
            spine_path.write_text(changed, encoding="utf-8")
            artifact["sha256"] = hashlib.sha256(changed.encode("utf-8")).hexdigest()
            run["spine_sha256"] = artifact["sha256"]
        raw = json.dumps(run).encode("utf-8")
        run_path.write_bytes(raw)
        payload["candidate_run"]["sha256"] = hashlib.sha256(raw).hexdigest()
        _store_evidence_payload(env, payload)
        readiness = env.catalog.readiness(
            "meshing", "voxel_mesh", env.downstream_version
        )
        assert readiness.status == "evidence_invalid", (mode, readiness.reason)
        expected = {
            "omitted": "coverage",
            "metric_mismatch": "requirement",
            "raw_spine": "raw spine",
        }[mode]
        assert expected in readiness.reason


def test_geometry_evidence_uses_each_requirements_own_node_metrics(
    tmp_path: Path,
) -> None:
    root_requirement = {
        "id": "root_geometry",
        "description": "root geometry",
        "metric": "max_relative_error",
        "adapter": "geometry_check",
        "operator": "<=",
        "target": {"value": 0.05, "unit": "dimensionless"},
    }
    nested_requirement = {
        "id": "nested_geometry",
        "description": "nested geometry",
        "metric": "max_relative_error",
        "adapter": "geometry_check",
        "operator": "<=",
        "target": {"value": 0.005, "unit": "dimensionless"},
    }
    env = make_env(
        tmp_path, adapter_id="geometry_check", requirements=[root_requirement]
    )
    env.downstream.name = "geometry_check"
    spine_data = env.context.spine.model_dump(mode="json", exclude_none=True)
    spine_data["root"]["children"] = [
        {
            "id": "child",
            "kind": "part",
            "requirements": [nested_requirement],
        }
    ]
    env.context.spine = Spine.model_validate(spine_data)
    (env.context.project_dir / "spine.yaml").write_text(
        yaml.safe_dump(spine_data, sort_keys=False), encoding="utf-8"
    )
    payload = enable(env)
    evidence_path = env.rust_dir / "evidence" / "geometry_check" / "voxel_mesh.json"
    runs_dir = evidence_path.parent / "runs"

    def write_run(side: str, run: dict[str, Any]) -> None:
        raw = json.dumps(run).encode("utf-8")
        (runs_dir / f"{side}.json").write_bytes(raw)
        payload[f"{side}_run"]["sha256"] = hashlib.sha256(raw).hexdigest()
        evidence_path.write_text(json.dumps(payload), encoding="utf-8")

    for side in ("baseline", "candidate"):
        run_path = runs_dir / f"{side}.json"
        run = json.loads(run_path.read_text(encoding="utf-8"))
        actual = {
            "value": 0.001 if side == "candidate" else 0.002,
            "unit": "dimensionless",
        }
        requirement_path = f"runs/{side}/nested-requirement.json"
        requirement_bytes = json.dumps(
            {
                "requirement_id": "nested_geometry",
                "status": "pass",
                "actual": actual,
                "target": nested_requirement["target"],
            }
        ).encode("utf-8")
        bundle_path = runs_dir / "bundle" / requirement_path
        bundle_path.parent.mkdir(parents=True, exist_ok=True)
        bundle_path.write_bytes(requirement_bytes)
        run["outputs"].append(
            {
                "path": requirement_path,
                "sha256": hashlib.sha256(requirement_bytes).hexdigest(),
                "media_type": "application/json",
                "role": "requirement-evidence",
            }
        )
        run["requirement_results"].append(
            {
                "requirement_id": "nested_geometry",
                "node_id": "child",
                "status": "pass",
                "actual": actual,
                "target": nested_requirement["target"],
                "message": "nested known-answer check",
                "evidence": [requirement_path],
            }
        )
        run["metadata"]["node_metrics"] = {
            "root": {"max_relative_error": run["metrics"]["max_relative_error"]},
            "child": {"max_relative_error": actual},
        }
        write_run(side, run)

    readiness = env.catalog.readiness(
        "geometry_check", "voxel_mesh", env.downstream_version
    )
    assert readiness.status == "enabled", readiness.reason

    candidate_path = runs_dir / "candidate.json"
    candidate = json.loads(candidate_path.read_text(encoding="utf-8"))
    candidate["metadata"]["node_metrics"]["child"]["max_relative_error"]["value"] = (
        0.004
    )
    write_run("candidate", candidate)
    readiness = env.catalog.readiness(
        "geometry_check", "voxel_mesh", env.downstream_version
    )
    assert readiness.status == "evidence_invalid"
    assert "actual differs" in readiness.reason


def test_all_twenty_one_functional_adapters_and_manifests_preserve_public_contract() -> (
    None
):
    root = Path(__file__).resolve().parents[3]
    catalog = RustCapabilityCatalog(root / "rust")
    assert len(PUBLIC_ADAPTERS) == 22
    assert len(RUST_ADAPTERS) == 21
    assert RUST_ADAPTERS.issubset(PUBLIC_ADAPTERS)
    assert set(catalog.adapter_names()) == RUST_ADAPTERS
    assert not catalog._issues

    registry = default_registry()
    assert len(registry.names()) == 22
    assert set(registry.names()) == PUBLIC_ADAPTERS
    for name in registry.names():
        wrapped = registry.get(name)
        assert isinstance(wrapped, RustAdapterRouter)
        assert wrapped.name == name
        assert wrapped.downstream.name == name
        assert (wrapped.catalog.manifest(name) is not None) == (name in RUST_ADAPTERS)
        assert wrapped.domain == wrapped.downstream.domain
        assert wrapped.version == wrapped.downstream.version
        assert wrapped.requires_build == wrapped.downstream.requires_build

    for adapter_id, capability_name in DFM_CAPABILITIES.items():
        manifest = catalog.manifest(adapter_id)
        assert manifest is not None
        assert manifest.status == "not_ready"
        assert [capability.name for capability in manifest.capabilities] == [
            capability_name
        ]
        assert manifest.capabilities[0].status == "not_ready"
        assert manifest.capabilities[0].baseline_adapter == adapter_id

    assert EVIDENCE_JSON_SCHEMA["additionalProperties"] is False
    assert "binary_sha256" in EVIDENCE_JSON_SCHEMA["required"]
    assert (
        EVIDENCE_JSON_SCHEMA["properties"]["binary_sha256"]["pattern"]
        == "^[0-9a-fA-F]{64}$"
    )


@pytest.mark.parametrize(("adapter_id", "capability"), sorted(DFM_CAPABILITIES.items()))
def test_new_dfm_adapters_delegate_auto_and_fail_explicit_rust(
    tmp_path: Path, adapter_id: str, capability: str
) -> None:
    env = make_env(tmp_path, adapter_id=adapter_id, with_manifest=False)
    root = Path(__file__).resolve().parents[3]
    env.catalog = RustCapabilityCatalog(root / "rust")
    env.router = RustAdapterRouter(
        env.downstream, catalog=env.catalog, executor=env.executor
    )

    env.context.parameters.update(engine="rust", rust_capability=capability)
    with pytest.raises(AdapterError, match="not.ready|No Rust process|engine='rust'"):
        env.router.run(env.context)
    assert not env.executor.calls
    assert not env.downstream.calls

    env.context.parameters["engine"] = "auto"
    assert env.router.run(env.context).command == ["downstream"]
    assert len(env.downstream.calls) == 1
    assert not env.executor.calls


def test_product_aliases_raise_instead_of_resolving() -> None:
    registry = default_registry()
    for alias in sorted(PRODUCT_ALIASES):
        with pytest.raises(AdapterError, match="Unknown adapter"):
            registry.get(alias)


def test_missing_checkout_degrades_to_downstream_with_actionable_probe(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path, with_manifest=False)
    env.context.parameters.update(engine="auto", rust_capability="voxel_mesh")
    result = env.router.run(env.context)
    assert result.command == ["downstream"]
    assert len(env.downstream.calls) == 1
    assert not env.executor.calls
    probe = env.router.probe_availability()
    assert probe["adapter"] == "meshing"
    assert probe["downstream_adapter"] == "gmsh"
    assert probe["rust"]["status"] == "missing"
    assert "downstream-only" in probe["rust"]["install_hint"]


def test_default_auto_and_explicit_downstream_delegate_and_strip_router_keys(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env)
    env.context.parameters.update(engine="downstream", rust_capability="voxel_mesh")
    env.context.spine.metadata["meshing"] = {"engine": "rust", "nested": 1}
    result = env.router.run(env.context)
    assert result.command == ["downstream"]
    assert not env.executor.calls
    called = env.downstream.calls[0]
    assert "engine" not in called.parameters
    assert "rust_capability" not in called.parameters
    assert called.spine.metadata["meshing"] == {"nested": 1}
    assert env.context.parameters["engine"] == "downstream"  # no caller mutation


def test_explicit_downstream_ignores_even_malformed_rust_only_options(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    env.context.parameters.update(
        engine="downstream", rust_capability={"not": "a name"}
    )
    assert env.router.run(env.context).command == ["downstream"]
    assert len(env.downstream.calls) == 1
    assert not env.executor.calls


def test_auto_without_evidence_delegates_and_candidate_probe_is_disabled(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    env.context.parameters["engine"] = "auto"
    assert env.router.run(env.context).command == ["downstream"]
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "disabled"
    assert readiness.to_dict()["readiness"] == "candidate/disabled"
    probe = env.router.probe_availability()
    assert probe["rust_capabilities"][0]["status"] == "disabled"
    assert not env.executor.calls


def test_explicit_rust_not_ready_missing_and_no_evidence_never_execute_or_fall_back(
    tmp_path: Path,
) -> None:
    for kwargs in (
        {"manifest_status": "not_ready", "capability_status": "not_ready"},
        {"manifest_status": "candidate", "capability_status": "not_ready"},
        {"manifest_status": "candidate", "capability_status": "candidate"},
        {"with_manifest": False},
    ):
        env = make_env(tmp_path / str(len(kwargs)) / str(kwargs), **kwargs)
        env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
        with pytest.raises(
            AdapterError, match="No Rust process|no Rust process|engine='rust'"
        ):
            env.router.run(env.context)
        assert not env.executor.calls
        assert not env.downstream.calls


def test_capability_candidate_can_enable_while_other_adapter_work_is_not_ready(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path, manifest_status="not_ready", capability_status="candidate")
    enable(env)
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    assert env.router.run(env.context).command == ["fake-rust"]
    assert env.executor.calls[0]["readiness"].manifest_status == "not_ready"
    assert env.executor.calls[0]["readiness"].status == "enabled"


def test_valid_evidence_enables_auto_and_explicit_rust(tmp_path: Path) -> None:
    for engine in ("auto", "rust"):
        env = make_env(tmp_path / engine)
        _install_binary(env)
        enable(env)
        env.context.parameters.update(engine=engine, rust_capability="voxel_mesh")
        result = env.router.run(env.context)
        assert result.command == ["fake-rust"]
        assert not env.downstream.calls
        call = env.executor.calls[0]
        assert call["capability"].name == "voxel_mesh"
        assert call["readiness"].status == "enabled"
        assert call["readiness"].case_check == "matched"
        assert call["domain"] == "meshing"
        assert call["case_sha256"] == call["readiness"].evidence.case_sha256


def test_multiple_auto_capabilities_are_deterministic_and_explicit_rust_disambiguates(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    path = env.rust_dir / "adapters" / "meshing" / "capability.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    second = dict(raw["capabilities"][0])
    second["name"] = "second_mesh"
    raw["capabilities"].append(second)
    path.write_text(json.dumps(raw), encoding="utf-8")
    env.catalog = RustCapabilityCatalog(env.rust_dir)
    env.router = RustAdapterRouter(
        env.downstream, catalog=env.catalog, executor=env.executor
    )
    _install_binary(env)
    enable(env)
    env.context.parameters["engine"] = "auto"
    assert env.router.run(env.context).command == ["fake-rust"]
    assert env.executor.calls[0]["capability"].name == "voxel_mesh"

    env.context.parameters["engine"] = "rust"
    env.context.parameters.pop("rust_capability", None)
    with pytest.raises(AdapterError, match="ambiguous"):
        env.router.run(env.context)
    assert len(env.executor.calls) == 1


def test_auto_capability_selection_and_non_auto_opt_in(tmp_path: Path) -> None:
    env = make_env(tmp_path / "default", auto=False)
    _install_binary(env)
    enable(env)
    env.context.parameters["engine"] = "auto"
    assert env.router.run(env.context).command == ["downstream"]
    assert not env.executor.calls

    env.context.parameters["rust_capability"] = "voxel_mesh"
    assert env.router.run(env.context).command == ["fake-rust"]
    assert len(env.executor.calls) == 1

    explicit = make_env(tmp_path / "explicit", auto=False)
    enable(explicit)
    explicit.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    assert explicit.router.run(explicit.context).command == ["fake-rust"]


@pytest.mark.parametrize(
    "direction,candidate,baseline,thresholds",
    [
        (
            "lower",
            1.0,
            2.0,
            {
                "candidate_max": 1.5,
                "candidate_min": 0.5,
                "max_ratio_to_baseline": 0.75,
                "min_ratio_to_baseline": 0.25,
            },
        ),
        (
            "higher",
            3.0,
            2.0,
            {
                "candidate_max": 3.5,
                "candidate_min": 2.5,
                "max_ratio_to_baseline": 1.75,
                "min_ratio_to_baseline": 1.25,
            },
        ),
    ],
)
def test_every_comparison_direction_and_all_thresholds_pass(
    tmp_path: Path,
    direction: str,
    candidate: float,
    baseline: float,
    thresholds: dict[str, float],
) -> None:
    env = make_env(tmp_path)
    comparison = {
        "metric": "score",
        "candidate": candidate,
        "baseline": baseline,
        "direction": direction,
        **thresholds,
    }
    enable(env, comparisons=[comparison])
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "enabled", readiness.reason


@pytest.mark.parametrize(
    "comparison",
    [
        {"metric": "x", "candidate": 2.0, "baseline": 2.0, "direction": "lower"},
        {"metric": "x", "candidate": 3.0, "baseline": 2.0, "direction": "lower"},
        {"metric": "x", "candidate": 2.0, "baseline": 2.0, "direction": "higher"},
        {"metric": "x", "candidate": 1.0, "baseline": 2.0, "direction": "higher"},
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 2.0,
            "direction": "lower",
            "candidate_max": 0.5,
        },
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 2.0,
            "direction": "lower",
            "candidate_min": 1.5,
        },
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 2.0,
            "direction": "lower",
            "max_ratio_to_baseline": 0.4,
        },
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 2.0,
            "direction": "lower",
            "min_ratio_to_baseline": 0.6,
        },
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 0.0,
            "direction": "higher",
            "max_ratio_to_baseline": 2.0,
        },
        {"metric": "x", "candidate": True, "baseline": 2.0, "direction": "lower"},
        {
            "metric": "x",
            "candidate": float("nan"),
            "baseline": 2.0,
            "direction": "lower",
        },
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": float("inf"),
            "direction": "lower",
        },
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 2.0,
            "direction": "lower",
            "candidate_max": float("nan"),
        },
        {"metric": "x", "candidate": 10**400, "baseline": 2.0, "direction": "higher"},
        {"metric": "x", "candidate": 1.0, "baseline": 2.0, "direction": "sideways"},
        {
            "metric": "x",
            "candidate": 1.0,
            "baseline": 2.0,
            "direction": "lower",
            "unknown": 1,
        },
    ],
)
def test_failed_direction_threshold_or_malformed_comparison_closes(
    tmp_path: Path, comparison: dict[str, Any]
) -> None:
    env = make_env(tmp_path)
    enable(env, comparisons=[comparison])
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "evidence_invalid"
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError):
        env.router.run(env.context)
    assert not env.executor.calls


def test_conflicting_duplicate_metric_comparisons_are_closed(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    enable(
        env,
        comparisons=[
            {"metric": "x", "candidate": 1, "baseline": 2, "direction": "lower"},
            {"metric": "x", "candidate": 3, "baseline": 2, "direction": "higher"},
        ],
    )
    assert (
        env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version).status
        == "evidence_invalid"
    )


def test_every_comparison_must_pass_not_just_average(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    enable(
        env,
        comparisons=[
            {"metric": "a", "candidate": 1, "baseline": 2, "direction": "lower"},
            {"metric": "b", "candidate": 5, "baseline": 2, "direction": "lower"},
        ],
    )
    assert (
        env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version).status
        == "evidence_invalid"
    )


@pytest.mark.parametrize(
    "updates",
    [
        {"schema_version": 1},
        {"adapter": "other"},
        {"capability": "other"},
        {"baseline_adapter": "other"},
        {"candidate_version": "9.0"},
        {"downstream_version": "9.0"},
        {"case_sha256": "0" * 64},
        {"source_sha256": "0" * 64},
        {"binary_sha256": "not-a-sha256"},
        {"comparisons": []},
        {"unknown": True},
    ],
)
def test_mismatched_malformed_and_stale_evidence_are_closed(
    tmp_path: Path, updates: dict[str, Any]
) -> None:
    env = make_env(tmp_path)
    enable(env, **updates)
    clean = env.router._clean_context(env.context)
    expected_case = compute_case_sha256("voxel_mesh", clean.parameters, clean.spine)
    readiness = env.catalog.readiness(
        "meshing",
        "voxel_mesh",
        env.downstream_version,
        expected_case_sha256=expected_case,
    )
    expected = "stale" if "source_sha256" in updates else "evidence_invalid"
    assert readiness.status == expected
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError):
        env.router.run(env.context)
    assert not env.executor.calls
    assert not env.downstream.calls


def test_malformed_json_duplicate_keys_and_nonfinite_numbers_are_invalid(
    tmp_path: Path,
) -> None:
    for index, text in enumerate(
        (
            "{not json",
            '{"schema_version": 1, "schema_version": 1}',
            '{"schema_version": 1, "comparisons": [{"candidate": NaN}]}',
        )
    ):
        env = make_env(tmp_path / str(index))
        path = env.rust_dir / "evidence" / "meshing" / "voxel_mesh.json"
        path.parent.mkdir(parents=True)
        path.write_text(text, encoding="utf-8")
        assert (
            env.catalog.readiness(
                "meshing", "voxel_mesh", env.downstream_version
            ).status
            == "evidence_invalid"
        )


def test_malformed_evidence_is_invalid_even_when_lockfile_is_missing(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env, unknown=True)
    (env.rust_dir / "Cargo.lock").unlink()
    assert (
        env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version).status
        == "evidence_invalid"
    )


def test_readiness_rejects_path_like_names(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    readiness = env.catalog.readiness("meshing", "../../outside", "0.1.0")
    assert readiness.status == "missing"
    assert readiness.evidence_path is None


def test_binary_sha256_is_required_for_schema_v2(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    payload = enable(env)
    payload.pop("binary_sha256")
    path = env.rust_dir / "evidence" / "meshing" / "voxel_mesh.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "evidence_invalid"
    assert "binary_sha256" in readiness.reason
    assert readiness.binary_hash_match is None


@pytest.mark.parametrize(
    "keys,value",
    [
        (("binary",), "replacement-binary"),
        (("crate",), "replacement-crate"),
        (("version",), "9.0.0"),
        (("capabilities", 0, "baseline_adapter"), "other"),
        (("capabilities", 0, "status"), "not_ready"),
    ],
)
def test_every_manifest_routing_field_changes_source_hash(
    tmp_path: Path, keys: tuple[str | int, ...], value: str
) -> None:
    env = make_env(tmp_path)
    original = compute_rust_source_sha256(env.rust_dir, "meshing")
    path = env.rust_dir / "adapters" / "meshing" / "capability.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    target: Any = manifest
    for key in keys[:-1]:
        target = target[key]
    target[keys[-1]] = value
    path.write_text(json.dumps(manifest), encoding="utf-8")
    assert compute_rust_source_sha256(env.rust_dir, "meshing") != original


def test_source_hash_covers_manifest_adapter_shared_and_lock_but_excludes_target_evidence(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    original = compute_rust_source_sha256(env.rust_dir, "meshing")
    enable(env)
    assert compute_rust_source_sha256(env.rust_dir, "meshing") == original
    target = env.rust_dir / "target" / "release" / _manifest_binary(env)
    target.parent.mkdir(parents=True)
    target.write_bytes(b"binary")
    assert compute_rust_source_sha256(env.rust_dir, "meshing") == original
    for relative in (
        "adapters/meshing/capability.json",
        "adapters/meshing/src/lib.rs",
        "shared/common.rs",
        "Cargo.lock",
    ):
        path = env.rust_dir / relative
        path.write_text(
            path.read_text(encoding="utf-8") + "// change\n", encoding="utf-8"
        )
        assert compute_rust_source_sha256(env.rust_dir, "meshing") != original
        path.write_text(
            path.read_text(encoding="utf-8").removesuffix("// change\n"),
            encoding="utf-8",
        )
        assert compute_rust_source_sha256(env.rust_dir, "meshing") == original


def test_source_change_makes_otherwise_valid_evidence_stale(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    enable(env)
    source = env.rust_dir / "adapters" / "meshing" / "src" / "lib.rs"
    source.write_text("pub fn changed() {}\n", encoding="utf-8")
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "stale"
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="stale"):
        env.router.run(env.context)
    assert not env.executor.calls


def test_case_hash_is_checked_at_run_and_auto_does_not_use_mismatched_case(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env)
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh", case=8)
    with pytest.raises(AdapterError, match="case_sha256"):
        env.router.run(env.context)
    assert not env.executor.calls
    env.context.parameters["engine"] = "auto"
    assert env.router.run(env.context).command == ["downstream"]
    assert not env.executor.calls


def test_probe_distinguishes_not_ready_invalid_stale_and_enabled(
    tmp_path: Path,
) -> None:
    not_ready = make_env(
        tmp_path / "not-ready",
        manifest_status="not_ready",
        capability_status="not_ready",
    )
    assert not_ready.router.probe_availability()["rust"]["status"] == "not_ready"

    invalid = make_env(tmp_path / "invalid")
    enable(invalid, downstream_version="bad")
    assert invalid.router.probe_availability()["rust"]["status"] == "evidence_invalid"

    stale = make_env(tmp_path / "stale")
    enable(stale, source_sha256="0" * 64)
    assert stale.router.probe_availability()["rust"]["status"] == "stale"

    enabled = make_env(tmp_path / "enabled")
    enable(enabled)
    probe = enabled.router.probe_availability()
    assert probe["rust"]["status"] == "enabled"
    assert probe["rust"]["capabilities"][0]["case_check"] == "deferred_to_run"
    assert probe["available"] is True  # downstream probe is preserved


def test_manifest_change_makes_otherwise_valid_binary_and_source_evidence_stale(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    _install_binary(env)
    enable(env)
    path = env.rust_dir / "adapters" / "meshing" / "capability.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["crate"] = "changed-crate"
    path.write_text(json.dumps(manifest), encoding="utf-8")
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "stale"
    assert "source is stale" in readiness.reason
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="stale"):
        env.router.run(env.context)
    assert not env.executor.calls
    assert not env.downstream.calls


def test_wrong_binary_hash_is_stale_without_process_staging_or_fallback(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    binary = _install_binary(env, content=b"original-binary")
    actual_hash = hashlib.sha256(binary.read_bytes()).hexdigest()
    enable(env, binary_sha256="0" * 64)
    calls: list[list[str]] = []
    env.router.executor = RustExecutor(
        _runner_runtime({}, lambda *_: pytest.fail("process called"), calls)
    )
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "stale"
    assert readiness.binary_available is True
    assert readiness.binary_hash_match is False
    assert readiness.evidence_binary_sha256 == "0" * 64
    assert readiness.binary_sha256 == actual_hash
    assert "binary_sha256" in readiness.reason and "stale" in readiness.reason
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="stale"):
        env.router.run(env.context)
    assert calls == []
    assert not (env.context.run_dir / "meshing").exists()
    assert not env.downstream.calls


def test_manifest_validation_rejects_unknown_enabled_flag_and_cross_baseline(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    path = env.rust_dir / "adapters" / "meshing" / "capability.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw["enabled"] = True
    raw["capabilities"][0]["baseline_adapter"] = "other"
    path.write_text(json.dumps(raw), encoding="utf-8")
    catalog = RustCapabilityCatalog(env.rust_dir)
    assert catalog.manifest("meshing") is None
    assert "Invalid Rust manifest" in catalog.issue("meshing")


def _runner_runtime(
    binary_map: dict[str, str],
    on_run: OnRun,
    calls: list[list[str]] | None = None,
) -> ExecutionRuntime:
    def runner(
        command: list[str], **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        if calls is not None:
            calls.append(command)
        if len(command) > 1 and command[1] == "--version":
            binary_name = Path(command[0]).name.removeprefix(".").removesuffix(".exec")
            return subprocess.CompletedProcess(
                command, 0, stdout=f"{binary_name} 0.1.0\n", stderr=""
            )
        cwd = cast(str | Path, kwargs.get("cwd", "."))
        return on_run(command, Path(cwd))

    return ExecutionRuntime(
        which=lambda name: binary_map.get(name),
        import_checker=lambda _: (False, None),
        runner=runner,
    )


def _install_binary(
    env: Env, profile: str = "release", content: bytes = b"release-binary"
) -> Path:
    path = env.rust_dir / "target" / profile / _manifest_binary(env)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    path.chmod(0o755)
    return path


def test_executor_success_typed_metrics_artifacts_requirements_and_provenance(
    tmp_path: Path,
) -> None:
    requirements = [
        _correctness_requirement(),
        {
            "id": "quality_req",
            "description": "quality",
            "metric": "quality",
            "adapter": "meshing",
            "operator": ">=",
            "target": {"value": 0.8, "unit": "dimensionless"},
        },
    ]
    env = make_env(tmp_path, requirements=requirements)
    binary = _install_binary(env)
    # Debug and PATH must not win over release.
    _install_binary(env, "debug", b"debug-binary")
    seen_input: dict[str, Any] = {}
    seen_case: dict[str, Any] = {}
    source = env.context.project_dir / "scripts" / "downstream.py"
    source.parent.mkdir(parents=True)
    source.write_text("VALUE = 1", encoding="utf-8")

    def on_run(command: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        executed = Path(command[0])
        assert executed.parent == cwd
        assert executed.name == f".{_manifest_binary(env)}.exec"
        assert executed.read_bytes() == binary.read_bytes()
        assert command[1:] == [
            "run",
            "--capability",
            "voxel_mesh",
            "--input",
            "input.json",
            "--output",
            "output.json",
        ]
        seen_input.update(json.loads((cwd / "input.json").read_text(encoding="utf-8")))
        seen_case.update(json.loads((cwd / "case.json").read_text(encoding="utf-8")))
        (cwd / "mesh.txt").write_text("mesh\n", encoding="utf-8")
        (cwd / "output.json").write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "metrics": {
                        "max_relative_error": {"value": 0.01, "unit": "dimensionless"},
                        "quality": {"value": 0.9, "unit": "dimensionless"},
                        "size": {"value": 2.0, "unit": "mm"},
                    },
                    "artifacts": [
                        {"path": "mesh.txt", "role": "mesh", "media_type": "text/plain"}
                    ],
                    "metadata": {
                        "native_detail": "ok",
                        "input_hash": "untrusted-spoof",
                    },
                }
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(
            command, 0, stdout="rust stdout\n", stderr="rust stderr\n"
        )

    runtime = _runner_runtime({_manifest_binary(env): "/should/not/win"}, on_run)
    env.router.executor = RustExecutor(runtime)
    enable(env)
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    result = env.router.run(env.context)

    assert set(seen_input) == {"capability", "parameters", "spine"}
    assert seen_input["capability"] == "voxel_mesh"
    assert "engine" not in seen_input["parameters"]
    assert "rust_capability" not in seen_input["parameters"]
    assert seen_case["case_inputs"]["sources"] == {
        "scripts/downstream.py": hashlib.sha256(b"VALUE = 1").hexdigest()
    }
    assert result.metrics["size"] == Quantity(value=2, unit="mm")
    assert [r.requirement_id for r in result.requirement_results] == [
        "correctness",
        "quality_req",
    ]
    assert all(r.status.value == "pass" for r in result.requirement_results)
    assert all(
        r.evidence == ["runs/run/output.json"] for r in result.requirement_results
    )
    assert {a.path for a in result.artifacts} == {
        "runs/run/output.json",
        "runs/run/mesh.txt",
    }
    assert result.inputs[0].path == "runs/run/input.json"
    assert result.inputs[1].path == "runs/run/case.json"
    assert result.metadata["rust_output"]["native_detail"] == "ok"
    assert result.metadata["input_hash"] != "untrusted-spoof"
    assert result.metadata["engine"] == "rust"
    assert result.metadata["capability"] == "voxel_mesh"
    assert result.metadata["readiness"] == "enabled"
    assert result.metadata["source_sha256"] == compute_rust_source_sha256(
        env.rust_dir, "meshing"
    )
    assert result.metadata["evidence_sha256"]
    assert result.metadata["case_sha256"] == result.metadata["input_hash"]
    assert (
        result.metadata["binary_sha256"]
        == hashlib.sha256(binary.read_bytes()).hexdigest()
    )
    assert result.metadata["tool_version"] == f"{_manifest_binary(env)} 0.1.0"
    assert result.metadata["duration_seconds"] >= 0
    assert result.metadata["returncode"] == 0
    assert (env.context.run_dir / "meshing.stdout.log").read_text() == "rust stdout\n"
    assert (env.context.run_dir / "meshing.stderr.log").read_text() == "rust stderr\n"


def test_executor_debug_then_path_location(tmp_path: Path) -> None:
    for mode in ("debug", "path"):
        env = make_env(tmp_path / mode)
        if mode == "debug":
            binary = _install_binary(env, "debug", b"debug")
            binary_map = {}
        else:
            binary = tmp_path / mode / "path-bin"
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_bytes(b"path")
            binary_map = {_manifest_binary(env): str(binary)}

        def on_run(
            command: list[str], cwd: Path, binary: Path = binary
        ) -> subprocess.CompletedProcess[str]:
            assert Path(command[0]).parent == cwd
            assert Path(command[0]).read_bytes() == binary.read_bytes()
            (cwd / "output.json").write_text(
                json.dumps({"metrics": {"x": {"value": 1, "unit": "count"}}}),
                encoding="utf-8",
            )
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

        env.router.executor = RustExecutor(_runner_runtime(binary_map, on_run))
        enable(env, binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest())
        env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
        assert env.router.run(env.context).metrics["x"].value == 1


def test_enabled_but_missing_binary_raises_without_process_or_fallback(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    calls: list[list[str]] = []
    env.router.executor = RustExecutor(
        _runner_runtime({}, lambda *_: pytest.fail("process called"), calls)
    )
    enable(env)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.enabled
    assert readiness.binary_available is False
    assert readiness.binary_path is None
    assert readiness.binary_sha256 is None
    assert readiness.binary_hash_match is None
    assert readiness.evidence_binary_sha256 == "0" * 64
    assert "no binary hash match" in readiness.reason
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="not found"):
        env.router.run(env.context)
    assert calls == []
    assert not (env.context.run_dir / "meshing").exists()
    assert not env.downstream.calls


@pytest.mark.parametrize("mode", ["release", "debug", "path"])
def test_executor_rechecks_selected_binary_before_staging_or_process(
    tmp_path: Path, mode: str
) -> None:
    env = make_env(tmp_path)
    binary_map: dict[str, str] = {}
    if mode == "path":
        binary = tmp_path / "path-bin"
        binary.write_bytes(b"original-path-binary")
        binary.chmod(0o755)
        binary_map = {_manifest_binary(env): str(binary)}
    else:
        binary = _install_binary(env, mode, b"original-" + mode.encode() + b"-binary")
    enable(env, binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest())
    locator = (lambda _: str(binary)) if mode == "path" else None
    readiness = env.catalog.readiness(
        "meshing", "voxel_mesh", env.downstream_version, binary_locator=locator
    )
    assert readiness.enabled and readiness.binary_hash_match is True
    manifest = env.catalog.manifest("meshing")
    assert manifest is not None
    capability = manifest.capability("voxel_mesh")
    assert capability is not None

    # Keep the previously valid readiness object: execute must independently
    # hash the currently selected release/debug/PATH file, not trust the probe.
    binary.write_bytes(b"replaced-after-readiness")
    calls: list[list[str]] = []
    executor = RustExecutor(
        _runner_runtime(binary_map, lambda *_: pytest.fail("process called"), calls)
    )
    with pytest.raises(AdapterError, match="Refusing to stage or execute"):
        executor.execute(
            context=env.context,
            manifest=manifest,
            capability=capability,
            readiness=readiness,
            case_sha256=readiness.case_sha256 or "",
            case_inputs={},
            domain="meshing",
        )
    assert calls == []
    assert not (env.context.run_dir / "meshing").exists()
    assert not env.downstream.calls


def test_nonzero_timeout_and_missing_output_raise_adapter_error(tmp_path: Path) -> None:
    for mode in ("nonzero", "timeout", "missing-output"):
        env = make_env(tmp_path / mode)
        _install_binary(env)

        def on_run(
            command: list[str], cwd: Path, mode: str = mode
        ) -> subprocess.CompletedProcess[str]:
            if mode == "nonzero":
                return subprocess.CompletedProcess(
                    command, 7, stdout="bad\n", stderr="solver failed\n"
                )
            if mode == "timeout":
                raise subprocess.TimeoutExpired(
                    command, 1, output="partial", stderr="slow"
                )
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

        env.router.executor = RustExecutor(_runner_runtime({}, on_run))
        enable(env)
        env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
        with pytest.raises(AdapterError):
            env.router.run(env.context)
        assert not env.downstream.calls


@pytest.mark.parametrize(
    "output",
    [
        "{bad json",
        json.dumps({"metrics": {}}),
        json.dumps({"metrics": {"x": {"value": True, "unit": "count"}}}),
        json.dumps({"metrics": {"x": {"value": 1, "unit": "not_a_unit"}}}),
        json.dumps(
            {
                "metrics": {"x": {"value": 1, "unit": "count"}},
                "artifacts": [{"path": "../escape"}],
            }
        ),
        json.dumps(
            {
                "metrics": {"x": {"value": 1, "unit": "count"}},
                "artifacts": ["missing.txt"],
            }
        ),
        json.dumps({"metrics": {"x": {"value": 1, "unit": "count"}}, "unknown": 1}),
    ],
)
def test_malformed_success_output_never_returns_empty_success(
    tmp_path: Path, output: str
) -> None:
    env = make_env(tmp_path)
    _install_binary(env)

    def on_run(command: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "output.json").write_text(output, encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    env.router.executor = RustExecutor(_runner_runtime({}, on_run))
    enable(env)
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="Malformed Rust output"):
        env.router.run(env.context)


def test_mdo_direct_target_run_cannot_bypass_gate(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    registry = AdapterRegistry()
    registry.register(env.router)
    mdo = MDOAdapter(registry_factory=lambda: registry)
    context = AdapterContext(
        project_dir=env.context.project_dir,
        run_dir=env.context.run_dir / "mdo",
        spine=env.context.spine,
        parameters={
            "evaluator": "adapter",
            "target_adapter": "meshing",
            "adapter_parameters": {"engine": "rust", "rust_capability": "voxel_mesh"},
            "variables": [{"name": "x", "unit": "mm", "lower": 1, "upper": 2}],
            "objectives": [{"name": "y", "metric": "quality", "unit": "dimensionless"}],
            "samples": 4,
        },
    )
    with pytest.raises(AdapterError, match="Rust engine disabled"):
        mdo.run(context)
    assert not env.executor.calls
    assert not env.downstream.calls


def test_service_preflight_rejects_disabled_rust_before_build(tmp_path: Path) -> None:
    env = make_env(tmp_path, manifest_status="not_ready", capability_status="not_ready")
    env.downstream.requires_build = True
    env.router.requires_build = True
    registry = AdapterRegistry()
    registry.register(env.router)
    service = EngineeringService(env.context.project_dir, registry=registry)

    def forbidden_build() -> Any:
        raise AssertionError("build must not start")

    service._build = forbidden_build  # type: ignore[method-assign]
    with pytest.raises(AdapterError, match="Rust engine disabled"):
        service.run(
            "meshing", parameters={"engine": "rust", "rust_capability": "voxel_mesh"}
        )
    assert not env.downstream.calls
    assert not env.executor.calls


def test_errors_after_run_creation_keep_failed_run(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    env.executor.error = AdapterError("rust exploded")
    registry = AdapterRegistry()
    registry.register(env.router)
    service = EngineeringService(env.context.project_dir, registry=registry)
    # Evidence pins the exact parameters EngineeringService adds (backend=auto).
    env.context.parameters = {
        "engine": "rust",
        "rust_capability": "voxel_mesh",
        "backend": "auto",
    }
    enable(env)
    with pytest.raises(AdapterError, match="rust exploded"):
        service.run(
            "meshing", parameters={"engine": "rust", "rust_capability": "voxel_mesh"}
        )
    run_files = list((env.context.project_dir / "runs").glob("*/run.json"))
    assert len(run_files) == 1
    run = json.loads(run_files[0].read_text(encoding="utf-8"))
    assert run["status"] == "failed"
    assert "rust exploded" in run["error"]


def test_source_paths_delegate_to_downstream(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    assert env.router.source_paths(env.context.spine) == ["scripts/downstream.py"]


def test_auto_preserves_downstream_non_json_parameters_even_with_evidence(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env)
    env.context.parameters.update(engine="auto", unused=float("nan"))
    assert env.router.run(env.context).command == ["downstream"]
    assert len(env.downstream.calls) == 1
    assert not env.executor.calls


def test_downstream_tool_change_invalidates_comparative_evidence(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env)
    env.downstream.version = "9.0"
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="downstream_version"):
        env.router.run(env.context)
    assert not env.executor.calls
    assert not env.downstream.calls


def test_case_hash_covers_generative_sources_parameters_and_build(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    source = env.context.project_dir / "scripts" / "downstream.py"
    source.parent.mkdir(parents=True)
    source.write_text("VALUE = 1", encoding="utf-8")
    parameter_file = env.context.project_dir / "inputs" / "case.txt"
    parameter_file.parent.mkdir(parents=True)
    parameter_file.write_text("case-v1", encoding="utf-8")
    step = env.context.project_dir / "artifacts" / "latest" / "root.step"
    step.parent.mkdir(parents=True)
    step.write_text("STEP-v1", encoding="utf-8")
    env.context.parameters["input_file"] = "inputs/case.txt"
    env.context.build = SimpleNamespace(step_path=step, children=[])  # type: ignore[assignment]
    enable(env)
    inputs = env.router.case_inputs(env.context)
    assert set(inputs) == {"sources", "parameter_files", "build_artifacts"}

    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    assert env.router.run(env.context).command == ["fake-rust"]
    source.write_text("VALUE = 2", encoding="utf-8")
    with pytest.raises(AdapterError, match="case_sha256"):
        env.router.run(env.context)
    env.context.parameters["engine"] = "auto"
    assert env.router.run(env.context).command == ["downstream"]


def test_executor_runs_staged_bytes_if_original_binary_is_replaced(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    binary = _install_binary(env, content=b"original-binary")
    original_hash = hashlib.sha256(binary.read_bytes()).hexdigest()
    enable(env, binary_sha256=original_hash)

    def on_run(command: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        staged = Path(command[0])
        assert staged.parent == cwd
        assert staged.read_bytes() == b"original-binary"
        binary.write_bytes(b"replacement-after-staging")
        (cwd / "output.json").write_text(
            json.dumps({"metrics": {"x": {"value": 1, "unit": "count"}}}),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    env.router.executor = RustExecutor(_runner_runtime({}, on_run))
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    result = env.router.run(env.context)
    assert result.metadata["binary_sha256"] == original_hash
    executed = Path(result.command[0])
    assert executed.read_bytes() == b"original-binary"
    assert binary.read_bytes() == b"replacement-after-staging"


def test_executor_rejects_replacement_during_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path)
    binary = _install_binary(env, content=b"original-binary")
    enable(env, binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest())
    real_copy = shutil.copy2

    def replace_then_copy(source: Path, destination: Path) -> str | Path:
        Path(source).write_bytes(b"replacement-during-copy")
        return real_copy(source, destination)

    monkeypatch.setattr(shutil, "copy2", replace_then_copy)
    calls: list[list[str]] = []
    env.router.executor = RustExecutor(
        _runner_runtime({}, lambda *_: pytest.fail("process called"), calls)
    )
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="Staged Rust binary hash mismatch"):
        env.router.run(env.context)
    assert calls == []


def test_default_registry_nested_mdo_preserves_rust_dir_executor_and_provenance(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    _install_binary(env)
    registry = default_registry(rust_dir=env.rust_dir, rust_executor=env.executor)
    target = registry.get("meshing")
    assert isinstance(target, RustAdapterRouter)
    parameters = {
        "engine": "rust",
        "rust_capability": "voxel_mesh",
        "backend": "native",
        "x": {"value": 1.0, "unit": "mm"},
    }
    context = AdapterContext(
        project_dir=env.context.project_dir,
        run_dir=env.context.run_dir / "nested",
        spine=env.context.spine,
        parameters=parameters,
    )
    clean = target._clean_context(context)
    canonical_case = canonical_case_bytes(
        "voxel_mesh",
        clean.parameters,
        clean.spine,
        case_inputs=target.case_inputs(context),
    )
    case_hash = hashlib.sha256(canonical_case).hexdigest()
    enable(
        env,
        downstream_version=target.downstream_fingerprint(parameters),
        case_sha256=case_hash,
        canonical_case=canonical_case,
    )
    mdo = registry.get("mdo")
    assert isinstance(mdo, RustAdapterRouter)
    assert isinstance(mdo.downstream, MDOAdapter)
    nested: list[dict[str, Any]] = []
    evaluator = mdo.downstream._build_evaluator(
        context,
        {
            "evaluator": "adapter",
            "target_adapter": "meshing",
            "adapter_parameters": {
                "engine": "rust",
                "rust_capability": "voxel_mesh",
                "backend": "native",
            },
            "parameter_mapping": {"x": "x"},
        },
        {"x": "mm"},
        [],
        nested_results=nested,
    )
    assert evaluator({"x": 1.0}) == {"engine_used": 1.0}
    assert len(env.executor.calls) == 1
    assert nested[0]["metadata"]["engine"] == "rust"
    assert nested[0]["command"] == ["fake-rust"]

    service_registry = AdapterRegistry()
    service_registry.register(target)
    service = EngineeringService(env.context.project_dir, registry=service_registry)
    run = service._new_run(env.context.spine, RunType.SOLVER, "mdo", "0.1.0")
    run.status = RunStatus.SUCCEEDED
    run.metadata["nested_results"] = nested
    service._write_run(run)
    summaries = service._run_summaries(
        service._spine_hash(),
        service._source_hashes(env.context.spine),
        current_spine=env.context.spine,
    )
    assert summaries[0]["stale"] is False, summaries[0]
    source = env.rust_dir / "adapters" / "meshing" / "src" / "lib.rs"
    source.write_text("pub fn mesh() { /* nested change */ }", encoding="utf-8")
    summaries = service._run_summaries(
        service._spine_hash(),
        service._source_hashes(env.context.spine),
        current_spine=env.context.spine,
    )
    assert summaries[0]["stale"] is True
    assert "nested" in summaries[0]["rust_provenance_issue"]


def test_failed_auto_selected_nested_rust_preserves_and_checks_provenance(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    binary = _install_binary(env)
    env.executor.error = AdapterError("simulated Rust execution failure")
    registry = default_registry(rust_dir=env.rust_dir, rust_executor=env.executor)
    target = registry.get("meshing")
    assert isinstance(target, RustAdapterRouter)
    parameters = {
        "engine": "auto",
        "rust_capability": "voxel_mesh",
        "backend": "native",
        "x": {"value": 1.0, "unit": "mm"},
    }
    context = AdapterContext(
        project_dir=env.context.project_dir,
        run_dir=env.context.run_dir / "nested-auto",
        spine=env.context.spine,
        parameters=parameters,
    )
    clean = target._clean_context(context)
    canonical_case = canonical_case_bytes(
        "voxel_mesh",
        clean.parameters,
        clean.spine,
        case_inputs=target.case_inputs(context),
    )
    case_hash = hashlib.sha256(canonical_case).hexdigest()
    enable(
        env,
        downstream_version=target.downstream_fingerprint(parameters),
        case_sha256=case_hash,
        canonical_case=canonical_case,
    )
    mdo = registry.get("mdo")
    assert isinstance(mdo, RustAdapterRouter)
    assert isinstance(mdo.downstream, MDOAdapter)
    nested: list[dict[str, Any]] = []
    evaluator = mdo.downstream._build_evaluator(
        context,
        {
            "evaluator": "adapter",
            "target_adapter": "meshing",
            "adapter_parameters": parameters,
            "parameter_mapping": {"x": "x"},
        },
        {"x": "mm"},
        [],
        nested_results=nested,
    )
    with pytest.raises(
        AdapterError, match="simulated Rust execution failure"
    ) as caught:
        evaluator({"x": 1.0})
    assert len(nested) == 1
    metadata = nested[0]["metadata"]
    assert metadata["engine"] == "rust"
    assert metadata["attempt_status"] == "failed"
    assert metadata["case_sha256"] == case_hash
    assert metadata["binary_sha256"] == hashlib.sha256(binary.read_bytes()).hexdigest()
    assert metadata["source_sha256"]

    service_registry = AdapterRegistry()
    service_registry.register(target)
    service = EngineeringService(env.context.project_dir, registry=service_registry)
    run = service._new_run(env.context.spine, RunType.SOLVER, "mdo", "0.1.0")
    service._fail(run, caught.value)
    assert "engine" not in run.metadata
    assert run.metadata["nested_results"] == nested
    summaries = service._run_summaries(
        service._spine_hash(),
        service._source_hashes(env.context.spine),
        current_spine=env.context.spine,
    )
    assert summaries[0].get("rust_provenance_issue") is None, summaries[0]
    source = env.rust_dir / "adapters" / "meshing" / "src" / "lib.rs"
    source.write_text("pub fn mesh() { /* failed auto change */ }", encoding="utf-8")
    summaries = service._run_summaries(
        service._spine_hash(),
        service._source_hashes(env.context.spine),
        current_spine=env.context.spine,
    )
    assert summaries[0]["stale"] is True
    assert "nested" in summaries[0]["rust_provenance_issue"]


def test_service_marks_rust_run_stale_when_provenance_changes(tmp_path: Path) -> None:
    env = make_env(tmp_path)
    _install_binary(env)
    enable(env)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.enabled and readiness.binary_hash_match
    registry = AdapterRegistry()
    registry.register(env.router)
    service = EngineeringService(env.context.project_dir, registry=registry)
    run = service._new_run(env.context.spine, RunType.SOLVER, "meshing", "0.1.0")
    run.status = RunStatus.SUCCEEDED
    run.metadata.update(
        {
            "engine": "rust",
            "capability": "voxel_mesh",
            "backend": "native",
            "downstream_backend": "native",
            "case_sha256": readiness.case_sha256,
            "case_inputs": {},
            "case_parameters": dict(env.router._clean_context(env.context).parameters),
            "case_workshop_path": None,
            "case_workshop_sha256": None,
            "source_sha256": readiness.source_sha256,
            "evidence_sha256": readiness.evidence_sha256,
            "binary_sha256": readiness.binary_sha256,
            "downstream_version": env.downstream_version,
        }
    )
    service._write_run(run)
    summaries = service._run_summaries(
        service._spine_hash(), service._source_hashes(env.context.spine)
    )
    assert summaries[0]["stale"] is False

    changed_spine = env.context.spine.model_copy(deep=True)
    changed_spine.root.verification.last_run_id = "verification-only-edit"
    summaries = service._run_summaries(
        service._spine_hash(),
        service._source_hashes(env.context.spine),
        current_spine=changed_spine,
    )
    assert summaries[0]["stale"] is True
    assert "canonical case" in summaries[0]["rust_provenance_issue"]

    source = env.rust_dir / "adapters" / "meshing" / "src" / "lib.rs"
    source.write_text("pub fn mesh() { /* changed */ }", encoding="utf-8")
    summaries = service._run_summaries(
        service._spine_hash(), service._source_hashes(env.context.spine)
    )
    assert summaries[0]["stale"] is True
    assert "rust_provenance_issue" in summaries[0]


def test_service_preflight_honors_spine_metadata_before_build(tmp_path: Path) -> None:
    env = make_env(tmp_path, manifest_status="not_ready", capability_status="not_ready")
    env.context.spine.metadata["meshing"] = {
        "engine": "rust",
        "rust_capability": "voxel_mesh",
    }
    (env.context.project_dir / "spine.yaml").write_text(
        yaml.safe_dump(env.context.spine.model_dump(mode="json", exclude_none=True)),
        encoding="utf-8",
    )
    env.router.requires_build = True
    registry = AdapterRegistry()
    registry.register(env.router)
    service = EngineeringService(env.context.project_dir, registry=registry)
    service._build = lambda: pytest.fail("build must not start")  # type: ignore[method-assign]
    with pytest.raises(AdapterError, match="Rust engine disabled"):
        service.run("meshing")


def test_downstream_fingerprint_includes_worker_modules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import eng_core.adapters.rust_adapter as rust_module

    env = make_env(tmp_path)
    hashed: list[str] = []

    def fake_sha256(path: Path) -> str:
        hashed.append(path.name)
        return "0" * 64

    monkeypatch.setattr(rust_module, "sha256_file", fake_sha256)
    env.router.downstream_fingerprint({"backend": "native"}, probe={"available": True})
    assert "geometry_check_worker.py" in hashed
    assert "mujoco_worker.py" in hashed
    assert "geometry.py" in hashed


def test_external_workshop_and_rebuild_paths_have_stable_content_identity(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    workshop = tmp_path / "external-workshop.yaml"
    workshop.write_text("equipment: []\n", encoding="utf-8")
    workshop_hash = hashlib.sha256(workshop.read_bytes()).hexdigest()
    env.context.workshop_path = workshop
    env.context.workshop_sha256 = workshop_hash
    step_a = env.context.project_dir / "artifacts" / "run-a" / "root.step"
    step_a.parent.mkdir(parents=True)
    step_a.write_text("same-step", encoding="utf-8")
    env.context.build = SimpleNamespace(  # type: ignore[assignment]
        step_path=step_a, node=SimpleNamespace(id="root"), children=[]
    )
    first = env.router.case_inputs(env.context)
    assert first["parameter_files"] == [
        {
            "parameter": "workshop_path",
            "path": f"external:{workshop.resolve()}",
            "sha256": workshop_hash,
        }
    ]
    assert first["workshop_sha256"] == workshop_hash
    assert set(first["build_artifacts"]) == {"step/root.step"}

    step_b = env.context.project_dir / "artifacts" / "run-b" / "root.step"
    step_b.parent.mkdir(parents=True)
    step_b.write_text("same-step", encoding="utf-8")
    env.context.build = SimpleNamespace(  # type: ignore[assignment]
        step_path=step_b, node=SimpleNamespace(id="root"), children=[]
    )
    assert env.router.case_inputs(env.context) == first
    enable(env)

    workshop.write_text("equipment: [{name: changed}]\n", encoding="utf-8")
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError, match="case_sha256"):
        env.router.run(env.context)
    assert not env.executor.calls


def _recorded_rust_metadata(env: Env, readiness: RustReadiness) -> dict[str, Any]:
    return {
        "engine": "rust",
        "capability": "voxel_mesh",
        "backend": "docker",
        "downstream_backend": "native",
        "source_sha256": readiness.source_sha256,
        "evidence_sha256": readiness.evidence_sha256,
        "binary_sha256": readiness.binary_sha256,
        "downstream_version": env.downstream_version,
        "case_sha256": readiness.case_sha256,
        "case_inputs": env.router.case_inputs(env.context),
        "case_parameters": dict(env.router._clean_context(env.context).parameters),
        "case_workshop_path": None,
        "case_workshop_sha256": None,
    }


def test_stale_inspection_checks_case_inputs_case_hash_and_baseline_backend(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path)
    original_probe = env.downstream.probe_availability

    def backend_sensitive_probe(backend: str = "auto") -> AdapterAvailability:
        probe = original_probe(backend)
        return replace(
            probe,
            backend=cast(ResolvedBackend, backend),
            version=f"{probe.version}-{backend}",
        )

    monkeypatch.setattr(env.downstream, "probe_availability", backend_sensitive_probe)
    _install_binary(env)
    source = env.context.project_dir / "scripts" / "downstream.py"
    source.parent.mkdir(parents=True)
    source.write_text("VALUE = 1", encoding="utf-8")
    enable(env)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    metadata = _recorded_rust_metadata(env, readiness)
    assert (
        env.router.rust_provenance_issue(metadata, project_dir=env.context.project_dir)
        is None
    )

    missing_case = dict(metadata)
    missing_case.pop("case_sha256")
    assert "case_sha256" in (env.router.rust_provenance_issue(missing_case) or "")

    source.write_text("VALUE = 2", encoding="utf-8")
    issue = env.router.rust_provenance_issue(
        metadata, project_dir=env.context.project_dir
    )
    assert issue and "case input changed" in issue

    source.write_text("VALUE = 1", encoding="utf-8")
    wrong_baseline = dict(metadata, downstream_backend="docker")
    issue = env.router.rust_provenance_issue(
        wrong_baseline, project_dir=env.context.project_dir
    )
    assert issue and "Docker digest" in issue


def _store_evidence_payload(env: Env, payload: dict[str, Any]) -> Path:
    path = env.rust_dir / "evidence" / "meshing" / "voxel_mesh.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_runtime_claim_without_bundled_run_records_is_not_enabled(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    payload = enable(env)
    payload.pop("candidate_run")
    _store_evidence_payload(env, payload)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "evidence_invalid"
    env.context.parameters.update(engine="rust", rust_capability="voxel_mesh")
    with pytest.raises(AdapterError):
        env.router.run(env.context)
    assert not env.executor.calls
    assert not env.downstream.calls


def test_evidence_ignores_host_build_id_but_not_solver_case_changes(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    payload = enable(env)
    for side in ("baseline", "candidate"):
        run_path = env.rust_dir / "evidence" / "meshing" / "runs" / f"{side}.json"
        run = json.loads(run_path.read_text(encoding="utf-8"))
        run["metadata"]["case_parameters"]["build_run_id"] = f"build-{side}"
        raw = json.dumps(run).encode("utf-8")
        run_path.write_bytes(raw)
        payload[f"{side}_run"]["sha256"] = hashlib.sha256(raw).hexdigest()
    _store_evidence_payload(env, payload)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "enabled", readiness.reason

    run_path = env.rust_dir / "evidence" / "meshing" / "runs" / "candidate.json"
    run = json.loads(run_path.read_text(encoding="utf-8"))
    run["metadata"]["case_parameters"]["case"] = 8
    raw = json.dumps(run).encode("utf-8")
    run_path.write_bytes(raw)
    payload["candidate_run"]["sha256"] = hashlib.sha256(raw).hexdigest()
    _store_evidence_payload(env, payload)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    assert readiness.status == "evidence_invalid"
    assert "canonical case" in readiness.reason or "case_parameters" in readiness.reason


def test_evidence_run_hash_and_metric_linkage_are_enforced(tmp_path: Path) -> None:
    for mode in ("hash", "metric"):
        env = make_env(tmp_path / mode)
        payload = enable(env)
        run_path = env.rust_dir / "evidence" / "meshing" / "runs" / "candidate.json"
        run = json.loads(run_path.read_text(encoding="utf-8"))
        run["metrics"]["runtime_seconds"]["value"] = 1.5
        raw = json.dumps(run).encode("utf-8")
        run_path.write_bytes(raw)
        if mode == "metric":
            payload["candidate_run"]["sha256"] = hashlib.sha256(raw).hexdigest()
            _store_evidence_payload(env, payload)
        readiness = env.catalog.readiness(
            "meshing", "voxel_mesh", env.downstream_version
        )
        assert readiness.status == "evidence_invalid"
        expected = "SHA-256" if mode == "hash" else "run metric"
        assert expected in readiness.reason


def test_evidence_requires_correctness_comparison_and_passing_requirements(
    tmp_path: Path,
) -> None:
    missing = make_env(tmp_path / "missing")
    payload = enable(missing)
    payload["comparisons"] = [
        item
        for item in payload["comparisons"]
        if item["metric"] != payload["correctness_metric"]
    ]
    _store_evidence_payload(missing, payload)
    readiness = missing.catalog.readiness(
        "meshing", "voxel_mesh", missing.downstream_version
    )
    assert readiness.status == "evidence_invalid"
    assert "correctness_metric" in readiness.reason

    failed = make_env(tmp_path / "failed")
    payload = enable(failed)
    run_path = failed.rust_dir / "evidence" / "meshing" / "runs" / "candidate.json"
    run = json.loads(run_path.read_text(encoding="utf-8"))
    run["verification_status"] = "fail"
    run["requirement_results"] = [
        {
            "requirement_id": "quality",
            "node_id": "root",
            "status": "fail",
            "message": "known-answer check failed",
            "evidence": [],
        }
    ]
    raw = json.dumps(run).encode("utf-8")
    run_path.write_bytes(raw)
    payload["candidate_run"]["sha256"] = hashlib.sha256(raw).hexdigest()
    _store_evidence_payload(failed, payload)
    readiness = failed.catalog.readiness(
        "meshing", "voxel_mesh", failed.downstream_version
    )
    assert readiness.status == "evidence_invalid"
    assert "requirement" in readiness.reason


def test_auto_missing_binary_uses_downstream_and_records_comparison_case(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env)
    env.context.parameters.update(
        engine="auto", rust_capability="voxel_mesh", record_rust_evidence=True
    )
    result = env.router.run(env.context)
    assert result.command == ["downstream"]
    assert len(env.downstream.calls) == 1
    assert not env.executor.calls
    assert result.metadata["engine"] == "downstream"
    assert result.metadata["capability"] == "voxel_mesh"
    assert result.metadata["source_sha256"] == compute_rust_source_sha256(
        env.rust_dir, "meshing"
    )
    case_artifacts = [item for item in result.inputs if item.role == "comparison-case"]
    assert len(case_artifacts) == 1
    assert case_artifacts[0].sha256 == result.metadata["case_sha256"]
    staged = json.loads(
        (
            env.context.run_dir / ".engbench-rust-evidence" / "voxel_mesh" / "case.json"
        ).read_text(encoding="utf-8")
    )
    assert staged["capability"] == "voxel_mesh"
    assert "engine" not in staged["parameters"]


def test_stale_inspection_checks_current_build_and_canonical_spine(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    _install_binary(env)
    step = env.context.project_dir / "artifacts" / "latest" / "root.step"
    step.parent.mkdir(parents=True)
    step.write_text("STEP-v1", encoding="utf-8")
    env.context.build = SimpleNamespace(  # type: ignore[assignment]
        step_path=step, node=SimpleNamespace(id="root"), children=[]
    )
    enable(env)
    readiness = env.catalog.readiness("meshing", "voxel_mesh", env.downstream_version)
    metadata = _recorded_rust_metadata(env, readiness)
    assert (
        env.router.rust_provenance_issue(
            metadata,
            project_dir=env.context.project_dir,
            current_spine=env.context.spine,
        )
        is None
    )

    step.write_text("STEP-v2", encoding="utf-8")
    issue = env.router.rust_provenance_issue(
        metadata,
        project_dir=env.context.project_dir,
        current_spine=env.context.spine,
    )
    assert issue and "build artifact changed" in issue

    step.write_text("STEP-v1", encoding="utf-8")
    changed_spine = env.context.spine.model_copy(deep=True)
    changed_spine.root.verification.last_run_id = "verification-only-edit"
    issue = env.router.rust_provenance_issue(
        metadata,
        project_dir=env.context.project_dir,
        current_spine=changed_spine,
    )
    assert issue and "canonical case" in issue


def test_opt_in_downstream_recording_is_atomic_and_preserves_case_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path)
    enable(env)
    existing = env.context.run_dir / "case.json"
    existing.write_bytes(b"downstream-owned-case")
    env.context.parameters.update(
        engine="downstream", rust_capability="voxel_mesh", record_rust_evidence=True
    )

    def fail_publication(*args: Any, **kwargs: Any) -> Any:
        raise OSError("simulated artifact publication failure")

    monkeypatch.setattr(
        "eng_core.adapters.rust_adapter.make_artifact", fail_publication
    )
    result = env.router.run(env.context)
    assert result.command == ["downstream"]
    assert existing.read_bytes() == b"downstream-owned-case"
    assert result.inputs == []
    assert result.metadata == {"verification_status": "unverified", "backend": "native"}


def test_explicit_downstream_is_unchanged_without_evidence_opt_in(
    tmp_path: Path,
) -> None:
    env = make_env(tmp_path)
    enable(env)
    existing = env.context.run_dir / "case.json"
    existing.write_bytes(b"downstream-owned-case")
    env.context.parameters.update(engine="downstream", rust_capability="voxel_mesh")
    result = env.router.run(env.context)
    assert result.command == ["downstream"]
    assert existing.read_bytes() == b"downstream-owned-case"
    assert result.inputs == []
    assert "case_sha256" not in result.metadata
