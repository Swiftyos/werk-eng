"""Tests for the standard_parts functional adapter and its providers."""

from __future__ import annotations

import io
import json
import zipfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any, cast

import pytest
import yaml
from eng_core.adapters.base import AdapterError, AdapterRegistry
from eng_core.adapters.registry import default_registry
from eng_core.adapters.rust_adapter import RustAdapterRouter
from eng_core.adapters.standard_parts_adapter import (
    ElectronicParts3DProvider,
    FreeCadLibraryProvider,
    HttpResponse,
    MisumiIncadProvider,
    StandardPartsAdapter,
    ThreeDFinditProvider,
)
from eng_core.service import EngineeringService
from eng_core.standard_parts import (
    extract_cad_from_zip,
    load_standard_parts_manifest,
)

SAMPLE_STEP = (
    b"ISO-10303-21;\n"
    b"HEADER;\n"
    b"FILE_DESCRIPTION(('Standard part'),'2;1');\n"
    b"FILE_NAME('m6_bolt.step','2026-12-29T00:00:00',('eng'),('eng'),'','','');\n"
    b"FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));\n"
    b"ENDSEC;\n"
    b"DATA;\n"
    b"ENDSEC;\n"
    b"END-ISO-10303-21;\n"
)

MISUMI_DETAIL_HTML = """<!DOCTYPE html>
<html>
<head>
  <title>No.000153&nbsp;Lifting Mechanism Using Rack and Pinions | inCAD Library | MISUMI</title>
  <meta name="description" content="Lifting mechanism driven by rack and pinion gears with oil-free bushings." />
</head>
<body>
  <h1>No.000153 Lifting Mechanism Using Rack and Pinions</h1>
  <p>Log in to download free CAD models.</p>
  <p>Components: RGEAP2-100, GEABP2-20, MPBZ12-25</p>
  <a href="/eu/incadlibrary/download/000153.zip">Download CAD</a>
</body>
</html>
"""

MISUMI_INDEX_HTML = """<!DOCTYPE html>
<html>
<body>
  <a href="/eu/incadlibrary/detail/000153.html">No.000153 Lifting Mechanism Using Rack and Pinions</a>
  <a href="/eu/incadlibrary/detail/000010.html">No.000010 Slide Table Mechanism</a>
</body>
</html>
"""


def _make_zip(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


def _create_project(tmp_path: Path, *, with_node_part: bool = False) -> Path:
    project = tmp_path / "std_parts_proj"
    EngineeringService.create_project(project, "Standard Parts Demo")
    if with_node_part:
        spine_path = project / "spine.yaml"
        spine = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
        spine["root"]["children"] = [
            {
                "id": "fastener_m6",
                "kind": "part",
                "description": "ISO 4762 M6x20 socket head cap screw",
                "metadata": {
                    "standard_part": {
                        "provider": "3dfindit",
                        "part_id": "iso4762-m6x20",
                        "format": "step",
                        "generate_loader": True,
                    }
                },
                "requirements": [
                    {
                        "id": "req-std-part-present",
                        "description": "Standard CAD part must be hash-verified locally",
                        "category": "interface",
                        "adapter": "standard_parts",
                        "metric": "standard_part_verified",
                        "operator": "==",
                        "target": {"value": 1, "unit": "dimensionless"},
                    }
                ],
            }
        ]
        spine_path.write_text(yaml.safe_dump(spine, sort_keys=False), encoding="utf-8")
    return project


def _report(project: Path, result: dict[str, Any]) -> dict[str, Any]:
    artifact = next(a for a in result["artifacts"] if a["role"] == "solver-report")
    return cast(
        dict[str, Any],
        json.loads((project / artifact["path"]).read_text(encoding="utf-8")),
    )


def test_threedfindit_search_import_and_loader_generation(tmp_path: Path) -> None:
    seen_headers: list[dict[str, str]] = []

    def fake_transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> HttpResponse:
        del timeout
        seen_headers.append(dict(headers))
        if "/api/v1/parts/search" in url:
            body = json.dumps(
                {
                    "results": [
                        {
                            "id": "iso4762-m6x20",
                            "title": "ISO 4762 M6x20 Socket Head Cap Screw",
                            "manufacturer": "ISO",
                            "part_number": "ISO4762-M6x20",
                            "url": "/en/part/iso4762-m6x20",
                            "downloads": [
                                {
                                    "url": "/api/v1/parts/iso4762-m6x20/file.step",
                                    "format": "step",
                                    "filename": "iso4762_m6x20.step",
                                }
                            ],
                        }
                    ]
                }
            ).encode("utf-8")
            return HttpResponse(200, url, {"Content-Type": "application/json"}, body)
        if "/api/v1/parts/iso4762-m6x20/file.step" in url:
            return HttpResponse(
                200,
                url,
                {
                    "Content-Type": "application/step",
                    "Content-Disposition": 'attachment; filename="iso4762_m6x20.step"',
                },
                SAMPLE_STEP,
            )
        if "/api/v1/parts/iso4762-m6x20" in url:
            body = json.dumps(
                {
                    "part": {
                        "id": "iso4762-m6x20",
                        "title": "ISO 4762 M6x20 Socket Head Cap Screw",
                        "manufacturer": "ISO",
                        "part_number": "ISO4762-M6x20",
                        "url": "/en/part/iso4762-m6x20",
                        "downloads": [
                            {
                                "url": "/api/v1/parts/iso4762-m6x20/file.step",
                                "format": "step",
                                "filename": "iso4762_m6x20.step",
                            }
                        ],
                    }
                }
            ).encode("utf-8")
            return HttpResponse(200, url, {"Content-Type": "application/json"}, body)
        return HttpResponse(404, url, {}, b"not found")

    project = _create_project(tmp_path)
    provider = ThreeDFinditProvider(
        api_key="super-secret-token", transport=fake_transport
    )
    registry = AdapterRegistry()
    registry.register(StandardPartsAdapter(providers={"3dfindit": provider}))
    service = EngineeringService(project, registry=registry)

    search_run = service.run(
        "standard_parts",
        parameters={
            "action": "search",
            "query": "M6 socket screw",
            "provider": "3dfindit",
        },
    )
    search_report = _report(project, search_run)
    assert search_report["candidate_count"] == 1
    assert search_report["candidates"][0]["part_id"] == "iso4762-m6x20"
    assert seen_headers[0]["Authorization"] == "Bearer super-secret-token"

    import_run = service.run(
        "standard_parts",
        parameters={
            "action": "import",
            "part_id": "iso4762-m6x20",
            "provider": "3dfindit",
            "generate_loader": True,
        },
    )
    import_report = _report(project, import_run)
    assert import_report["reused_cache"] is False
    imported = import_report["imported_part"]
    cad_file = project / imported["cad_path"]
    loader_file = project / imported["loader_script"]
    assert cad_file.is_file()
    assert cad_file.read_bytes() == SAMPLE_STEP
    assert loader_file.is_file()
    loader_text = loader_file.read_text(encoding="utf-8")
    assert "file.insert_step" in loader_text
    assert "cq.importers.importStep" in loader_text

    manifest = load_standard_parts_manifest(project / "parts" / "manifest.yaml")
    assert len(manifest.parts) == 1
    assert manifest.parts[0].cad_sha256 == imported["cad_sha256"]

    # Second import reuses verified local cache without hitting download again
    call_count_before = len(seen_headers)
    second_run = service.run(
        "standard_parts",
        parameters={
            "action": "import",
            "part_id": "iso4762-m6x20",
            "provider": "3dfindit",
        },
    )
    assert _report(project, second_run)["reused_cache"] is True
    # Only get_part was called, not the file download
    assert len(seen_headers) == call_count_before + 1


def test_threedfindit_cloudflare_fails_closed_with_actionable_error(
    tmp_path: Path,
) -> None:
    def cf_transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> HttpResponse:
        del headers, timeout
        return HttpResponse(
            403,
            url,
            {"Content-Type": "text/html", "cf-mitigated": "challenge"},
            b"<html><head><title>Attention Required! | Cloudflare</title></head></html>",
        )

    project = _create_project(tmp_path)
    registry = AdapterRegistry()
    registry.register(
        StandardPartsAdapter(
            providers={"3dfindit": ThreeDFinditProvider(transport=cf_transport)}
        )
    )
    service = EngineeringService(project, registry=registry)
    with pytest.raises(AdapterError, match="Cloudflare WAF"):
        service.run(
            "standard_parts",
            parameters={"action": "search", "query": "M6 bolt", "provider": "3dfindit"},
        )


def test_misumi_incad_public_metadata_and_authenticated_zip_import(
    tmp_path: Path,
) -> None:
    zip_bytes = _make_zip(
        {
            "000153/readme.txt": b"MISUMI inCAD 000153",
            "000153/assembly.stp": SAMPLE_STEP,
        }
    )

    def misumi_transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> HttpResponse:
        del timeout
        if url.endswith("/eu/incadlibrary/"):
            return HttpResponse(
                200, url, {"Content-Type": "text/html"}, MISUMI_INDEX_HTML.encode()
            )
        if url.endswith("/detail/000153.html"):
            return HttpResponse(
                200, url, {"Content-Type": "text/html"}, MISUMI_DETAIL_HTML.encode()
            )
        if url.endswith("/download/000153.zip"):
            if "Cookie" not in headers:
                return HttpResponse(
                    200,
                    url,
                    {"Content-Type": "text/html"},
                    b"<!DOCTYPE html><html><body>Log in to download free CAD models</body></html>",
                )
            return HttpResponse(
                200, url, {"Content-Type": "application/zip"}, zip_bytes
            )
        return HttpResponse(404, url, {}, b"not found")

    project = _create_project(tmp_path)

    # 1) Unauthenticated: search & metadata succeed, CAD download fails closed
    unauth_provider = MisumiIncadProvider(transport=misumi_transport)
    records = unauth_provider.search("rack pinions")
    assert len(records) == 1
    assert records[0].part_id == "000153"

    detail = unauth_provider.get_part(
        "https://uk.misumi-ec.com/eu/incadlibrary/detail/000153.html"
    )
    assert "Lifting Mechanism Using Rack and Pinions" in detail.title
    assert "RGEAP2-100" in detail.attributes["referenced_part_codes"]
    assert detail.attributes["login_required_for_cad"] is True

    with pytest.raises(AdapterError, match="ENG_MISUMI_COOKIE"):
        unauth_provider.download(detail)

    # 2) Authenticated: ZIP download extracts STEP into parts/
    auth_provider = MisumiIncadProvider(
        cookie="SESSION=valid-cookie", transport=misumi_transport
    )
    registry = AdapterRegistry()
    registry.register(StandardPartsAdapter(providers={"misumi_incad": auth_provider}))
    service = EngineeringService(project, registry=registry)
    run = service.run(
        "standard_parts",
        parameters={
            "action": "import",
            "provider": "misumi_incad",
            "url": "https://uk.misumi-ec.com/eu/incadlibrary/detail/000153.html",
            "generate_loader": True,
        },
    )
    rep = _report(project, run)
    imported = rep["imported_part"]
    assert imported["part_id"] == "000153"
    assert imported["format"] == "step"
    assert imported["extracted_from_archive"] == "000153.zip"
    assert (project / imported["cad_path"]).read_bytes() == SAMPLE_STEP
    assert (project / imported["loader_script"]).is_file()


def test_resolve_spine_parts_and_evaluate_requirements(tmp_path: Path) -> None:
    def fake_transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> HttpResponse:
        del headers, timeout
        if url.endswith("file.step"):
            return HttpResponse(
                200, url, {"Content-Type": "application/step"}, SAMPLE_STEP
            )
        body = json.dumps(
            {
                "part": {
                    "id": "iso4762-m6x20",
                    "title": "ISO 4762 M6x20",
                    "downloads": [
                        {
                            "url": "https://www.3dfindit.com/api/v1/parts/iso4762-m6x20/file.step",
                            "format": "step",
                        }
                    ],
                }
            }
        ).encode("utf-8")
        return HttpResponse(200, url, {"Content-Type": "application/json"}, body)

    project = _create_project(tmp_path, with_node_part=True)
    registry = AdapterRegistry()
    registry.register(
        StandardPartsAdapter(
            providers={"3dfindit": ThreeDFinditProvider(transport=fake_transport)}
        )
    )
    service = EngineeringService(project, registry=registry)

    # Offline resolve fails closed when part is not cached yet
    with pytest.raises(AdapterError, match="not present or hash-verified"):
        service.run("standard_parts")

    # Resolve with allow_network=True imports part and passes requirement
    run = service.run("standard_parts", parameters={"allow_network": True})
    assert run["status"] == "succeeded"
    assert run["requirement_results"][0]["requirement_id"] == "req-std-part-present"
    assert run["requirement_results"][0]["status"] == "pass"

    # Subsequent offline resolve succeeds using local cache
    offline_run = service.run("standard_parts")
    assert offline_run["status"] == "succeeded"
    assert offline_run["requirement_results"][0]["status"] == "pass"
    assert _report(project, offline_run)["parts"][0]["source"] == "local_cache"


def test_rejects_sensitive_credentials_in_run_parameters(tmp_path: Path) -> None:
    project = _create_project(tmp_path)
    service = EngineeringService(project)
    with pytest.raises(AdapterError, match="environment variables"):
        service.run("standard_parts", parameters={"api_key": "do-not-persist"})
    with pytest.raises(AdapterError, match="environment variables"):
        service.run("standard_parts", parameters={"cookie": "SESSION=secret"})
    # Preflight rejected before creating any run record
    assert not list((project / "runs").glob("run-*"))


def test_freecad_library_search_import_and_auto_fallback_without_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for var in (
        "ENG_3DFINDIT_API_KEY",
        "THREEDFINDIT_API_KEY",
        "ENG_3DFINDIT_COOKIE",
        "THREEDFINDIT_COOKIE",
        "ENG_MISUMI_COOKIE",
        "MISUMI_COOKIE",
        "ENG_MISUMI_TOKEN",
        "MISUMI_TOKEN",
    ):
        monkeypatch.delenv(var, raising=False)

    def fc_transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> HttpResponse:
        del headers, timeout
        if "/git/trees/master?recursive=1" in url:
            body = json.dumps(
                {
                    "tree": [
                        {
                            "path": "Mechanical Parts/Fasteners/ISO 4762 M6x20.step",
                            "type": "blob",
                        },
                        {
                            "path": "Mechanical Parts/Fasteners/ISO 4762 M6x20.FCStd",
                            "type": "blob",
                        },
                        {
                            "path": "Mechanical Parts/Bearings/608ZZ Bearing.stp",
                            "type": "blob",
                        },
                    ]
                }
            ).encode("utf-8")
            return HttpResponse(200, url, {"Content-Type": "application/json"}, body)
        if "ISO%204762%20M6x20.step" in url:
            return HttpResponse(
                200, url, {"Content-Type": "application/octet-stream"}, SAMPLE_STEP
            )
        return HttpResponse(404, url, {}, b"not found")

    project = _create_project(tmp_path)
    registry = AdapterRegistry()
    registry.register(StandardPartsAdapter(transport=fc_transport))
    service = EngineeringService(project, registry=registry)

    # Default provider='auto' falls back to freecad_library when no credentials exist
    search_run = service.run(
        "standard_parts",
        parameters={"action": "search", "query": "ISO 4762 M6x20"},
    )
    search_report = _report(project, search_run)
    assert search_report["provider"] == "freecad_library"
    assert search_report["candidate_count"] == 1
    assert (
        search_report["candidates"][0]["part_id"]
        == "Mechanical Parts/Fasteners/ISO 4762 M6x20.step"
    )

    import_run = service.run(
        "standard_parts",
        parameters={
            "action": "import",
            "url": "https://github.com/FreeCAD/FreeCAD-library/blob/master/Mechanical%20Parts/Fasteners/ISO%204762%20M6x20.step",
            "generate_loader": True,
        },
    )
    import_report = _report(project, import_run)
    assert import_report["provider"] == "freecad_library"
    imported = import_report["imported_part"]
    assert (project / imported["cad_path"]).read_bytes() == SAMPLE_STEP
    assert (project / imported["loader_script"]).is_file()

    # When 3Dfindit credentials ARE set, provider='auto' prefers 3dfindit
    monkeypatch.setenv("ENG_3DFINDIT_API_KEY", "live-key")
    adapter = StandardPartsAdapter(
        providers={
            "3dfindit": ThreeDFinditProvider(transport=fc_transport),
            "misumi_incad": MisumiIncadProvider(transport=fc_transport),
            "freecad_library": FreeCadLibraryProvider(transport=fc_transport),
        }
    )
    assert adapter._resolve_auto_provider_name() == "3dfindit"


def test_electronic_parts_3d_catalog_search_import_and_license(
    tmp_path: Path,
) -> None:
    catalogs: dict[str, dict[str, Any]] = {
        "library.json": {
            "version": "1.15.0",
            "license": "CC BY 4.0",
            "license_url": "https://creativecommons.org/licenses/by/4.0/",
            "credit": "Electronic Parts 3D / sin1's studio",
            "units": "mm",
            "parts": [
                {
                    "id": "thbp07",
                    "title": "Side tactile switch",
                    "category": "switch",
                    "mpn": "THBP07-043CB",
                    "manufacturer": "Example Manufacturer",
                    "grade": "A",
                    "akizuki": [{"code": "114891"}],
                    "files": {
                        "step": ["STEP/thbp07.step"],
                        "stl": ["STL/thbp07.stl"],
                        "color_3mf": ["3MF/thbp07.3mf"],
                    },
                },
                {
                    "id": "thbp07_variant",
                    "title": "Side tactile switch variant",
                    "mpn": "THBP07-VARIANT",
                    "akizuki": [{"code": "114891"}],
                    "files": {"step": ["STEP/thbp07_variant.step"]},
                },
            ],
        },
        "m5stack.json": {
            "license": "MIT",
            "copyright": "Copyright (c) 2021 M5Stack",
            "units": "mm",
            "parts": [
                {
                    "id": "m5_fire",
                    "title": "M5Stack Fire",
                    "sku": "K007-V27",
                    "kind": "controller",
                    "stl": "M5Stack/STL/m5_fire.stl",
                    "color_3mf": "M5Stack/3MF/m5_fire.3mf",
                }
            ],
        },
    }
    sample_stl = b"solid m5_fire\nendsolid m5_fire\n"

    def fake_transport(
        url: str, headers: Mapping[str, str], timeout: float
    ) -> HttpResponse:
        del headers, timeout
        if url.endswith(".json"):
            filename = url.rsplit("/", 1)[-1]
            body = json.dumps(catalogs.get(filename, {"parts": []})).encode()
            return HttpResponse(200, url, {"Content-Type": "application/json"}, body)
        if url.endswith("/STEP/thbp07.step"):
            return HttpResponse(
                200, url, {"Content-Type": "application/octet-stream"}, SAMPLE_STEP
            )
        if url.endswith("/M5Stack/STL/m5_fire.stl"):
            return HttpResponse(
                200, url, {"Content-Type": "application/octet-stream"}, sample_stl
            )
        return HttpResponse(404, url, {}, b"not found")

    project = _create_project(tmp_path)
    registry = AdapterRegistry()
    registry.register(StandardPartsAdapter(transport=fake_transport))
    service = EngineeringService(project, registry=registry)

    search_run = service.run(
        "standard_parts",
        parameters={
            "action": "search",
            "provider": "electronic_parts_3d",
            "query": "THBP07-043CB",
        },
    )
    search_report = _report(project, search_run)
    assert search_report["provider"] == "electronic_parts_3d"
    assert search_report["candidate_count"] == 1
    candidate = search_report["candidates"][0]
    assert candidate["part_id"] == "thbp07"
    assert candidate["license"] == "CC BY 4.0"
    assert candidate["attributes"]["grade"] == "A"
    assert [item["format"] for item in candidate["downloads"]] == ["step", "stl"]

    import_run = service.run(
        "standard_parts",
        parameters={
            "action": "import",
            "provider": "electronic_parts_3d",
            "url": "https://github.com/sin1n24/electronic-parts-3d/blob/main/STEP/thbp07.step",
        },
    )
    imported = _report(project, import_run)["imported_part"]
    assert (project / imported["cad_path"]).read_bytes() == SAMPLE_STEP
    assert imported["license"] == "CC BY 4.0"
    assert imported["attributes"]["attribution"] == (
        "Electronic Parts 3D / sin1's studio"
    )
    assert imported["attributes"]["units"] == "mm"

    manifest = load_standard_parts_manifest(project / "parts" / "manifest.yaml")
    entry = manifest.find(part_id="thbp07", provider="electronic_parts_3d")
    assert entry is not None
    assert entry.license == "CC BY 4.0"
    assert entry.attributes["license_url"] == (
        "https://creativecommons.org/licenses/by/4.0/"
    )

    vendor_run = service.run(
        "standard_parts",
        parameters={
            "action": "import",
            "provider": "electronic_parts_3d",
            "part_id": "m5_fire",
            "format": "stl",
        },
    )
    vendor = _report(project, vendor_run)["imported_part"]
    assert vendor["format"] == "stl"
    assert vendor["license"] == "MIT"
    assert (project / vendor["cad_path"]).read_bytes() == sample_stl

    provider = ElectronicParts3DProvider(transport=fake_transport)
    with pytest.raises(AdapterError, match="does not match"):
        provider.get_part(
            "https://example.com/sin1n24/electronic-parts-3d/blob/main/STEP/thbp07.step"
        )
    with pytest.raises(AdapterError, match="ambiguous"):
        provider.get_part("114891")


def test_zip_slip_archive_is_rejected() -> None:
    bad_zip = _make_zip({"../escape.step": SAMPLE_STEP})
    with pytest.raises(ValueError, match="Unsafe path"):
        extract_cad_from_zip(bad_zip)


def test_rust_facade_for_standard_parts_is_not_ready(tmp_path: Path) -> None:
    registry = default_registry()
    router = registry.get("standard_parts")
    assert isinstance(router, RustAdapterRouter)
    manifest = router.catalog.manifest("standard_parts")
    assert manifest is not None
    assert manifest.status == "not_ready"

    project = _create_project(tmp_path)
    service = EngineeringService(project)
    with pytest.raises(AdapterError, match="not_ready|not available|Rust"):
        service.run("standard_parts", parameters={"engine": "rust"})
