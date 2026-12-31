"""CLI bridge for StandardPartsAdapter search and auto-measured STEP import."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import traceback
from pathlib import Path
from typing import Any

from .adapters.solidcraft_runner import SolidCraftMcpSession
from .adapters.standard_parts_adapter import StandardPartsAdapter


def _principal_axis(size_mm: list[float]) -> str:
    idx = max(range(3), key=lambda i: size_mm[i])
    return ("X", "Y", "Z")[idx]


async def _measure_step_async(project_dir: Path, step_path: Path, part_id: str) -> dict[str, Any]:
    async with SolidCraftMcpSession(
        [project_dir], timeout=60.0, cwd=project_dir, probe_contracts=False
    ) as design:
        await design.new_design("measure_standard_part")
        await design.insert_step(step_path, part_id, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0])
        meas = await design.measure_async(summary=True)
        bbox = (meas.get("total") or {}).get("bbox")
        result: dict[str, Any] = {
            "body_count": len(meas.get("bodies") or []),
            "volume_mm3": (meas.get("total") or {}).get("volume_mm3"),
            "bbox": bbox,
        }
        if isinstance(bbox, dict) and "min" in bbox and "max" in bbox:
            bmin = [float(v) for v in bbox["min"]]
            bmax = [float(v) for v in bbox["max"]]
            size = [round(bmax[i] - bmin[i], 3) for i in range(3)]
            center = [round((bmax[i] + bmin[i]) / 2.0, 3) for i in range(3)]
            result["size_mm"] = size
            result["center_mm"] = center
            result["principal_axis"] = _principal_axis(size)
        return result


def _search(request: dict[str, Any]) -> dict[str, Any]:
    query = str(request.get("query") or "").strip()
    if not query:
        raise ValueError("query is required")
    provider_name = str(request.get("provider") or "auto").strip()
    step_only = bool(request.get("step_only", True))
    limit = max(1, min(int(request.get("limit", 10)), 30))

    adapter = StandardPartsAdapter()
    providers = (
        [("freecad_library", adapter._providers["freecad_library"]), ("electronic_parts_3d", adapter._providers["electronic_parts_3d"])]
        if provider_name == "auto"
        else [(provider_name, adapter._providers[provider_name])]
    )

    results: list[dict[str, Any]] = []
    for pname, prov in providers:
        try:
            hits = prov.search(query, limit=limit * 2 if step_only else limit)
        except Exception as exc:
            results.append({"provider": pname, "error": str(exc)})
            continue
        for h in hits:
            is_step = h.part_id.lower().endswith((".step", ".stp"))
            if step_only and pname == "freecad_library" and not is_step:
                continue
            results.append(
                {
                    "provider": pname,
                    "part_id": h.part_id,
                    "title": h.title,
                    "manufacturer": h.manufacturer,
                    "is_step": is_step,
                }
            )
            if len(results) >= limit:
                break
        if len(results) >= limit:
            break
    return {"ok": True, "operation": "search", "query": query, "results": results}


def _import_part(request: dict[str, Any]) -> dict[str, Any]:
    project_dir = Path(str(request["project_dir"])).expanduser().resolve()
    if not project_dir.is_dir():
        raise ValueError(f"project_dir is not an existing directory: {project_dir}")
    provider_name = str(request["provider"]).strip()
    part_id = str(request["part_id"]).strip()
    query = str(request.get("query") or Path(part_id).stem).strip()
    generate_loader = bool(request.get("generate_loader", True))
    measure = bool(request.get("measure", True))

    adapter = StandardPartsAdapter()
    prov = adapter._providers[provider_name]
    hits = prov.search(query, limit=25)
    rec = next((h for h in hits if h.part_id == part_id), None)
    if rec is None:
        raise ValueError(
            f"Standard part {part_id!r} not found in provider {provider_name!r} for query {query!r}"
        )

    part, cached = adapter._import_record(
        project_dir=project_dir,
        parts_dir="parts",
        provider=prov,
        record=rec,
        format_preference="step",
        generate_loader=generate_loader,
        loader_script_override=None,
        refresh=bool(request.get("refresh", False)),
    )
    dump = part.model_dump(mode="json")
    local_path = dump.get("local_path") or dump.get("path")
    out: dict[str, Any] = {
        "ok": True,
        "operation": "import",
        "cached": cached,
        "part_id": dump.get("part_id"),
        "title": dump.get("title"),
        "provider": provider_name,
        "local_path": local_path,
        "loader_script": dump.get("loader_script"),
        "format": dump.get("format"),
        "sha256": dump.get("sha256"),
    }
    if measure and local_path and str(local_path).lower().endswith((".step", ".stp")):
        step_file = (project_dir / str(local_path)).resolve()
        if step_file.is_file():
            out["geometry"] = asyncio.run(
                _measure_step_async(project_dir, step_file, str(dump.get("part_id")))
            )
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        operation = request.get("operation")
        if operation == "search":
            result = _search(request)
        elif operation == "import":
            result = _import_part(request)
        else:
            raise ValueError(f"Unknown standard_parts_cli operation: {operation!r}")
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        print(f"standard_parts_cli error ({type(exc).__name__}): {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
