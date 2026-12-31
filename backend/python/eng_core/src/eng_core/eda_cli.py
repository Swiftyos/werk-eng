"""CLI wrapper for eng_core semantic KiCad EDA & electronics authoring operations.

Invoked by the 3D Build Werk mod host via:
  python -m eng_core.eda_cli --request <json_path>
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from .service import EngineeringService


def _dispatch(req: dict[str, Any]) -> dict[str, Any]:
    operation = str(req.get("operation") or "").strip()
    project_dir = req.get("project_dir")
    if not isinstance(project_dir, str) or not project_dir.strip():
        raise ValueError("Missing required 'project_dir'")

    with EngineeringService(project_dir) as svc:
        if operation == "eda_inspect":
            return svc.eda_inspect(
                schematic=req.get("schematic"),
                pcb=req.get("pcb"),
            )

        if operation == "eda_search_library":
            query = str(req.get("query") or "").strip()
            if not query:
                raise ValueError("Missing required 'query'")
            return svc.eda_search_library(
                query,
                kind=str(req.get("kind") or "all"),
                limit=int(req.get("limit") or 20),
            )

        if operation == "eda_get_footprint":
            footprint_id = str(req.get("footprint_id") or "").strip()
            if not footprint_id:
                raise ValueError("Missing required 'footprint_id'")
            return svc.eda_get_footprint(footprint_id)

        if operation == "eda_edit":
            pcb_path = str(req.get("pcb_path") or "").strip()
            operations = req.get("operations")
            if not pcb_path or not isinstance(operations, list):
                raise ValueError("Missing required 'pcb_path' or 'operations' list")
            return svc.eda_edit(
                pcb_path,
                operations,
                verify=bool(req.get("verify", True)),
                max_diagnostics=int(req.get("max_diagnostics") or 25),
            )

        if operation == "eda_route":
            pcb_path = str(req.get("pcb_path") or "").strip()
            if not pcb_path:
                raise ValueError("Missing required 'pcb_path'")
            return svc.eda_route(
                pcb_path,
                nets=req.get("nets"),
                grid_mm=float(req.get("grid_mm", 0.5)),
                trace_width_mm=float(req.get("trace_width_mm", 0.25)),
                clearance_mm=float(req.get("clearance_mm", 0.2)),
                via_drill_mm=float(req.get("via_drill_mm", 0.3)),
                via_size_mm=float(req.get("via_size_mm", 0.6)),
                verify=bool(req.get("verify", True)),
                max_diagnostics=int(req.get("max_diagnostics") or 25),
            )

        if operation == "eda_check_3d":
            pcb_path = str(req.get("pcb_path") or "").strip()
            if not pcb_path:
                raise ValueError("Missing required 'pcb_path'")
            max_z = req.get("max_z_mm")
            return svc.eda_check_3d(
                pcb_path,
                max_z_mm=float(max_z) if max_z is not None else None,
            )

        if operation == "eda_render_preview":
            pcb_path = str(req.get("pcb_path") or "").strip()
            if not pcb_path:
                raise ValueError("Missing required 'pcb_path'")
            return svc.eda_render_preview(
                pcb_path,
                output_dir=req.get("output_dir"),
                views=req.get("views"),
                width=int(req.get("width") or 1200),
                height=int(req.get("height") or 900),
            )

        if operation == "build_electronics":
            spec_path = str(req.get("spec_path") or "").strip()
            if not spec_path:
                raise ValueError("Missing required 'spec_path'")
            return svc.build_electronics(
                spec_path,
                output_dir=str(req.get("output_dir") or "electronics"),
                verify=bool(req.get("verify", True)),
                max_diagnostics=int(req.get("max_diagnostics") or 25),
            )

        raise ValueError(f"Unsupported eda_cli operation: {operation!r}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="eng_core EDA CLI")
    parser.add_argument("--request", required=True, help="Path to JSON request file")
    args = parser.parse_args(argv)
    try:
        req = json.loads(Path(args.request).read_text(encoding="utf-8"))
        if not isinstance(req, dict):
            raise ValueError("Request JSON must be an object")
        result = _dispatch(req)
        print(json.dumps(result, default=str))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
