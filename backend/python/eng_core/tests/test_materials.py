"""Known-answer tests for repo catalogs and permanent MP snapshots."""

from __future__ import annotations

import json
import shutil
from collections.abc import Mapping
from pathlib import Path
from typing import Any, NoReturn, cast
from urllib.parse import parse_qs, urlparse

import pytest
import yaml
from eng_core.adapters.base import AdapterError, AdapterRegistry
from eng_core.adapters.materials_adapter import (
    REPO_CACHE_URI,
    MaterialsAdapter,
    MaterialsProjectClient,
    refresh_materials_project_cache,
)
from eng_core.adapters.registry import default_registry
from eng_core.adapters.rust_adapter import RustAdapterRouter
from eng_core.materials import (
    REPO_MATERIALS_CATALOG_PATH,
    load_repo_materials_catalog,
    normalize_material_key,
)
from eng_core.materials_cache import load_materials_project_cache
from eng_core.service import EngineeringService

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = ROOT / "examples" / "materials_library"
REPO_CATALOG_URI = "repo://eng_core/data/materials.yaml"


def _project(tmp_path: Path) -> Path:
    project = tmp_path / "materials_library"
    shutil.copytree(EXAMPLE, project)
    return project


def _report(project: Path, result: dict[str, Any]) -> dict[str, Any]:
    artifact = next(a for a in result["artifacts"] if a["role"] == "solver-report")
    return cast(
        dict[str, Any],
        json.loads((project / artifact["path"]).read_text(encoding="utf-8")),
    )


def test_common_catalog_has_separate_attributed_bambu_manufacturer_data() -> None:
    catalog = load_repo_materials_catalog()
    entries = {entry.id: entry for entry in catalog.materials}

    assert catalog.storage == "repo"
    assert REPO_MATERIALS_CATALOG_PATH.is_file()
    assert not (EXAMPLE / "catalog" / "materials.yaml").exists()
    assert len(entries) >= 34
    assert {"petg", "class-12-9", "brass-c360", "acetal-pom"} <= set(entries)
    assert normalize_material_key("12.9_alloy steel") == "12.9-alloy-steel"
    assert "12.9-alloy-steel" in entries["class-12-9"].aliases

    generic_pla = entries["pla"]
    bambu_pla = entries["bambu-pla-basic"]
    assert generic_pla.properties["youngs_modulus"]["value"] == 3500
    assert generic_pla.properties["nozzle_temperature"]["min"]["value"] == 185
    assert entries["abs"].properties["nozzle_temperature"]["max"]["value"] == 255
    assert "stainless-304l" not in entries["stainless-304"].aliases
    assert bambu_pla.properties["youngs_modulus"]["x_y"] == {
        "value": 2580,
        "unit": "MPa",
    }
    assert bambu_pla.properties["youngs_modulus"]["z"] == {"value": 2060, "unit": "MPa"}
    assert "2580 ± 220 MPa" in bambu_pla.property_notes["youngs_modulus"]
    assert any(
        source.title == "Bambu Lab PLA Basic Technical Data Sheet"
        and source.url
        == "https://cdn.shopify.com/s/files/1/0584/7236/6216/files/Bambu_PLA_Basic_Technical_Data_Sheet_bf3411ce-be39-4db7-9669-1b4671d2196b.pdf?v=1734060943"
        for source in bambu_pla.sources
    )
    assert any(
        source.url == "https://bambulab.com/en-eu/filament/collections"
        for source in bambu_pla.sources
    )
    assert (
        generic_pla.properties["youngs_modulus"]
        != bambu_pla.properties["youngs_modulus"]
    )


def test_requested_bambu_sources_and_aero_products_are_cataloged() -> None:
    catalog = load_repo_materials_catalog()
    entries = {entry.id: entry for entry in catalog.materials}
    expected_sources = {
        "bambu-pla-basic": {
            "https://cdn.shopify.com/s/files/1/0584/7236/6216/files/Bambu_PLA_Basic_Technical_Data_Sheet_bf3411ce-be39-4db7-9669-1b4671d2196b.pdf?v=1734060943",
        },
        "bambu-petg-basic": {
            "https://eu.store.bambulab.com/products/petg-basic",
            "https://store.bblcdn.com/s7/default/696ec1d873084d049c735f3defc4610c/Bambu_PETG_Basic_Technical_Data_Sheet.pdf",
        },
        "bambu-asa": {
            "https://bambulab.com/en-eu/filament/asa",
            "https://cdn.shopify.com/s/files/1/0645/5876/0155/files/Bambu_ASA_Technical_Data_Sheet.pdf",
        },
        "bambu-pla-aero": {
            "https://eu.store.bambulab.com/products/pla-aero?from=home_web_filament_overview",
            "https://store.bblcdn.com/cbc8b808aaf84ead9bb3b0b9b43e66af.pdf",
        },
        "bambu-asa-aero": {
            "https://eu.store.bambulab.com/products/asa-aero?from=home_web_filament_overview",
            "https://store.bblcdn.com/s1/default/02b005fdf02d450084e3128f7cf0c36f/Bambu_ASA_Aero_Technical_Data_Sheet.pdf",
        },
    }
    for material_id, urls in expected_sources.items():
        assert urls <= {source.url for source in entries[material_id].sources}
        assert "manufacturer_data" in entries[material_id].categories

    petg = entries["bambu-petg-basic"]
    assert petg.properties["density"] == {"value": 1.25, "unit": "g/cm^3"}
    assert petg.properties["youngs_modulus"]["x_y"] == {"value": 2780, "unit": "MPa"}
    assert petg.properties["impact_strength"]["x_y"] == {
        "value": 34.2,
        "unit": "kJ/m^2",
    }

    for material_id, filament_density, printed_min, printed_max in [
        ("bambu-pla-aero", 1.21, 0.55, 1.05),
        ("bambu-asa-aero", 0.99, 0.46, 0.97),
    ]:
        entry = entries[material_id]
        assert entry.properties["density"]["value"] == filament_density
        assert entry.properties["printed_density"]["min"]["value"] == printed_min
        assert entry.properties["printed_density"]["max"]["value"] == printed_max
        assert "not the density of a foamed print" in entry.property_notes["density"]
        assert "comparison-table" in entry.property_notes["printed_density"]
        assert (
            "not filament or specification limits"
            in entry.property_notes["printed_density"]
        )

    assert (
        entries["bambu-pla-aero"].properties["nozzle_temperature"]["min"]["value"]
        == 210
    )
    assert (
        entries["bambu-asa-aero"].properties["nozzle_temperature"]["max"]["value"]
        == 280
    )
    asa_guide = next(
        source
        for source in entries["bambu-asa"].sources
        if source.title == "Bambu Lab ASA filament guide"
    )
    assert (
        asa_guide.note is not None and "this entry uses the TDS range" in asa_guide.note
    )


def test_local_example_runs_offline_with_root_and_per_node_requirements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _project(tmp_path)
    monkeypatch.setenv("MATERIALS_PROJECT_API_KEY", "must-not-be-recorded")

    def no_network(*args: object, **kwargs: object) -> NoReturn:
        raise AssertionError("local lookup attempted a Materials Project request")

    monkeypatch.setattr(MaterialsProjectClient, "summary", no_network)
    result = EngineeringService(project).run("materials")

    assert result["status"] == "succeeded"
    assert result["verification_status"] == "pass"
    assert result["metrics"]["material_count"] == {"value": 3.0, "unit": "count"}
    assert result["metrics"]["material_error_count"] == {"value": 0.0, "unit": "count"}
    assert {r["status"] for r in result["requirement_results"]} == {"pass"}
    assert len(result["requirement_results"]) == 4

    report = _report(project, result)
    assert [(m["node_id"], m["material_id"]) for m in report["materials"]] == [
        ("printed_bracket", "petg"),
        ("m3_screw", "class-12-9"),
        ("machined_spacer", "acetal-pom"),
    ]
    run = json.loads(
        (project / "runs" / result["run_id"] / "run.json").read_text(encoding="utf-8")
    )
    assert set(run["source_hashes"]) == {REPO_CATALOG_URI}
    for path in (project / "runs" / result["run_id"]).rglob("*.json"):
        assert "must-not-be-recorded" not in path.read_text(encoding="utf-8")


def test_unknown_local_material_is_an_error_not_a_pass(tmp_path: Path) -> None:
    project = _project(tmp_path)
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    raw["root"]["children"][0]["parameters"]["material"] = "not-in-catalog"
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False), encoding="utf-8")

    result = EngineeringService(project).run("materials")

    assert result["verification_status"] == "error"
    assert result["metrics"]["material_error_count"]["value"] == 1
    by_node = {r["node_id"]: r for r in result["requirement_results"]}
    assert by_node["printed_bracket"]["status"] == "error"
    assert by_node["materials_example"]["status"] == "fail"
    assert by_node["m3_screw"]["status"] == "pass"
    assert "not-in-catalog" in _report(project, result)["errors"][0]["message"]


def test_materials_project_snapshot_preserves_requested_and_returned_ids(
    tmp_path: Path,
) -> None:
    project = _project(tmp_path)
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    raw["root"]["children"] = [
        {
            "id": "silicon_reference",
            "kind": "part",
            "parameters": {
                "material": "mp-149",
                "material_source": "materials_project",
            },
            "requirements": [
                {
                    "id": "silicon_density",
                    "description": "Known-answer fake summary density.",
                    "category": "other",
                    "metric": "density",
                    "adapter": "materials",
                    "operator": ">=",
                    "target": {"value": 2.0, "unit": "g/cm^3"},
                }
            ],
        }
    ]
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False), encoding="utf-8")

    row = {
        "material_id": "mp-aaaaaaft",
        "formula_pretty": "Si",
        "chemsys": "Si",
        "is_stable": True,
        "theoretical": False,
        "deprecated": False,
        "density": 2.328,
        "volume": 40.1,
        "band_gap": 1.17,
        "bulk_modulus": {"voigt": 100.0, "reuss": 90.0, "vrh": 95.0},
        "shear_modulus": None,
        "homogeneous_poisson": 0.2,
    }
    payload = {"data": [row], "meta": {"api_version": "test-api-v1"}}
    calls = []

    def transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> dict[str, Any]:
        calls.append((url, dict(headers), timeout))
        return payload

    client = MaterialsProjectClient(api_key="test-secret", transport=transport)
    registry = AdapterRegistry()
    registry.register(MaterialsAdapter(client=client))
    result = EngineeringService(project, registry=registry).run("materials")

    assert result["verification_status"] == "pass"
    assert result["metrics"]["materials_project_material_count"]["value"] == 1
    assert len(calls) == 1
    url, headers, timeout = calls[0]
    query = parse_qs(urlparse(url).query)
    assert query["material_ids"] == ["mp-149"]
    assert "density" in query["_fields"][0].split(",")
    assert headers["X-API-KEY"] == "test-secret"
    assert 0.1 <= timeout <= 60

    report = _report(project, result)
    record = report["materials"][0]
    assert record["requested_material_id"] == "mp-149"
    assert record["material_id"] == "mp-aaaaaaft"
    assert record["properties"]["density"] == {"value": 2.328, "unit": "g/cm**3"}
    assert record["properties"]["bulk_modulus.vrh"] == {"value": 95.0, "unit": "GPa"}
    assert report["materials_project"]["api_versions"] == ["test-api-v1"]
    raw_snapshot = project / record["raw_artifact"]
    assert json.loads(raw_snapshot.read_text(encoding="utf-8")) == payload
    run = json.loads(
        (project / "runs" / result["run_id"] / "run.json").read_text(encoding="utf-8")
    )
    assert REPO_CATALOG_URI not in run["source_hashes"]
    for path in (project / "runs" / result["run_id"]).rglob("*.json"):
        assert "test-secret" not in path.read_text(encoding="utf-8")


def test_repo_cache_refresh_is_permanent_and_offline(tmp_path: Path) -> None:
    project = _project(tmp_path)
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    raw["root"]["children"] = [
        {
            "id": "silicon_reference",
            "kind": "part",
            "parameters": {
                "material": "mp-149",
                "material_source": "auto",
            },
            "requirements": [
                {
                    "id": "silicon_density",
                    "description": "Cached known-answer density.",
                    "category": "other",
                    "metric": "density",
                    "adapter": "materials",
                    "operator": ">=",
                    "target": {"value": 2.0, "unit": "g/cm^3"},
                }
            ],
        }
    ]
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False), encoding="utf-8")
    row = {
        "material_id": "mp-aaaaaaft",
        "formula_pretty": "Si",
        "density": 2.328,
    }
    payload = {"data": [row], "meta": {"api_version": "cache-test-v1"}}
    client = MaterialsProjectClient(
        api_key="cache-test-secret", transport=lambda *_args: payload
    )
    cache_path = tmp_path / "repo-cache.yaml"
    curated_before = REPO_MATERIALS_CATALOG_PATH.read_bytes()

    refreshed = refresh_materials_project_cache(
        client,
        ["mp-149"],
        fields=("density", "formula_pretty"),
        cache_path=cache_path,
    )

    assert refreshed.storage == "repo"
    assert refreshed.cache == "permanent"
    assert refreshed.snapshots[0].requested_material_id == "mp-149"
    assert refreshed.snapshots[0].material_id == "mp-aaaaaaft"
    assert (
        load_materials_project_cache(cache_path).snapshots[0].summary["density"]
        == 2.328
    )
    assert REPO_MATERIALS_CATALOG_PATH.read_bytes() == curated_before
    assert "cache-test-secret" not in cache_path.read_text(encoding="utf-8")
    cache_before_run = cache_path.read_bytes()

    def no_network(*args: object, **kwargs: object) -> NoReturn:
        raise AssertionError("cached lookup attempted network access")

    registry = AdapterRegistry()
    registry.register(
        MaterialsAdapter(
            client=MaterialsProjectClient(transport=no_network),
            repo_cache_path=cache_path,
        )
    )
    result = EngineeringService(project, registry=registry).run("materials")

    assert result["verification_status"] == "pass"
    assert result["metrics"]["materials_project_cache_material_count"]["value"] == 1
    assert result["metrics"]["materials_project_material_count"]["value"] == 0
    report = _report(project, result)
    record = report["materials"][0]
    assert record["source"] == "materials_project_cache"
    assert record["requested_material_id"] == "mp-149"
    assert record["material_id"] == "mp-aaaaaaft"
    assert record["cache_storage"] == "repo"
    assert record["cache_persistence"] == "permanent"
    assert record["properties"]["density"] == {"value": 2.328, "unit": "g/cm**3"}
    assert report["repo_data"]["cache_storage"] == "repo"
    assert report["repo_data"]["cache_persistence"] == "permanent"
    assert cache_path.read_bytes() == cache_before_run
    run = json.loads(
        (project / "runs" / result["run_id"] / "run.json").read_text(encoding="utf-8")
    )
    assert set(run["source_hashes"]) == {REPO_CATALOG_URI, REPO_CACHE_URI}
    for path in (project / "runs" / result["run_id"]).rglob("*"):
        if path.is_file():
            assert "cache-test-secret" not in path.read_text(encoding="utf-8")


def test_missing_remote_key_fails_before_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MATERIALS_PROJECT_API_KEY", raising=False)
    monkeypatch.delenv("MP_API_KEY", raising=False)
    called = False

    def transport(*args: object) -> NoReturn:
        nonlocal called
        called = True
        raise AssertionError("transport must not be called")

    client = MaterialsProjectClient(transport=transport)
    with pytest.raises(AdapterError, match="MATERIALS_PROJECT_API_KEY"):
        client.summary("mp-149", ("density",))
    assert not called


def test_run_parameter_credentials_are_rejected_before_run_creation(
    tmp_path: Path,
) -> None:
    project = _project(tmp_path)
    service = EngineeringService(project)

    with pytest.raises(AdapterError, match="environment"):
        service.run("materials", parameters={"api_key": "do-not-record"})

    run_records = list(project.glob("runs/*/run.json"))
    assert run_records == []
    for path in project.rglob("*.json"):
        assert "do-not-record" not in path.read_text(encoding="utf-8")


def test_materials_rust_boundary_is_not_ready_and_fails_closed(tmp_path: Path) -> None:
    project = _project(tmp_path)
    registry = default_registry()
    router = registry.get("materials")
    assert isinstance(router, RustAdapterRouter)
    manifest = router.catalog.manifest("materials")
    assert manifest is not None
    assert manifest.status == "not_ready"
    assert [c.name for c in manifest.capabilities] == ["material_lookup"]
    assert manifest.capabilities[0].status == "not_ready"

    with pytest.raises(AdapterError, match="not_ready"):
        EngineeringService(project, registry=registry).run(
            "materials",
            parameters={"engine": "rust", "rust_capability": "material_lookup"},
        )
