"""KiCad installed & project-local symbol, footprint, and 3D STEP library introspection."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .eda import _children, _first_child, _parse_at, parse_sexpr


def _existing_dirs(candidates: list[Path]) -> list[Path]:
    seen: set[str] = set()
    out: list[Path] = []
    for p in candidates:
        try:
            rp = p.resolve()
        except OSError:
            continue
        key = str(rp)
        if key not in seen and rp.is_dir():
            seen.add(key)
            out.append(rp)
    return out


def footprint_library_roots(project_dir: str | Path | None = None) -> list[Path]:
    cands: list[Path] = []
    if project_dir is not None:
        pd = Path(project_dir)
        cands.extend([pd / "electronics", pd / "kicad", pd / "parts"])
    for key in ("KICAD10_FOOTPRINT_DIR", "KICAD9_FOOTPRINT_DIR", "KICAD8_FOOTPRINT_DIR", "KICAD_FOOTPRINT_DIR"):
        v = os.environ.get(key)
        if v:
            cands.append(Path(v))
    cands.extend(
        [
            Path("/Applications/KiCad/KiCad.app/Contents/SharedSupport/footprints"),
            Path("/usr/share/kicad/footprints"),
        ]
    )
    return _existing_dirs(cands)


def symbol_library_roots(project_dir: str | Path | None = None) -> list[Path]:
    cands: list[Path] = []
    if project_dir is not None:
        pd = Path(project_dir)
        cands.extend([pd / "electronics", pd / "kicad"])
    for key in ("KICAD10_SYMBOL_DIR", "KICAD9_SYMBOL_DIR", "KICAD8_SYMBOL_DIR", "KICAD_SYMBOL_DIR"):
        v = os.environ.get(key)
        if v:
            cands.append(Path(v))
    cands.extend(
        [
            Path("/Applications/KiCad/KiCad.app/Contents/SharedSupport/symbols"),
            Path("/usr/share/kicad/symbols"),
        ]
    )
    return _existing_dirs(cands)


def model_3d_roots(project_dir: str | Path | None = None) -> list[Path]:
    cands: list[Path] = []
    if project_dir is not None:
        pd = Path(project_dir)
        cands.extend([pd / "parts", pd / "electronics", pd / "kicad"])
    for key in ("KICAD10_3DMODEL_DIR", "KICAD9_3DMODEL_DIR", "KICAD8_3DMODEL_DIR", "KICAD_3DMODEL_DIR"):
        v = os.environ.get(key)
        if v:
            cands.append(Path(v))
    cands.extend(
        [
            Path("/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels"),
            Path("/usr/share/kicad/3dmodels"),
        ]
    )
    return _existing_dirs(cands)


def resolve_step_model(
    footprint_id: str,
    project_dir: str | Path | None = None,
) -> Path | None:
    """Resolve an official or project-local .step 3D model for a Lib:Footprint ID."""
    roots = model_3d_roots(project_dir)
    if ":" in footprint_id:
        lib_name, mod_name = footprint_id.split(":", 1)
    else:
        lib_name, mod_name = "", footprint_id
    for root in roots:
        if lib_name:
            shape_dir = root / f"{lib_name}.3dshapes"
            if shape_dir.is_dir():
                exact = shape_dir / f"{mod_name}.step"
                if exact.is_file():
                    return exact
                low = mod_name.lower()
                for cand in sorted(shape_dir.glob("*.step")):
                    if cand.stem.lower().startswith(low):
                        return cand
        # Also search flat parts/ directory (standard_parts imports)
        for cand in sorted(root.glob("*.step")):
            if mod_name.lower() in cand.stem.lower():
                return cand
    return None


def search_library(
    project_dir: str | Path | None,
    query: str,
    *,
    kind: str = "all",
    limit: int = 20,
) -> dict[str, Any]:
    """Search installed KiCad and project-local footprint/symbol/3D libraries."""
    q = query.strip().lower()
    if not q:
        raise ValueError("search_library requires a non-empty query")
    tokens = [t for t in q.replace(":", " ").replace("_", " ").replace("-", " ").split() if t]
    cap = max(1, min(100, int(limit)))
    results: list[dict[str, Any]] = []

    def _matches(text: str) -> bool:
        low = text.lower()
        return all(tok in low for tok in tokens)

    if kind in ("all", "footprint"):
        for root in footprint_library_roots(project_dir):
            for pretty in sorted(root.glob("*.pretty")):
                if not pretty.is_dir():
                    continue
                lib_name = pretty.stem
                for mod in sorted(pretty.glob("*.kicad_mod")):
                    full_id = f"{lib_name}:{mod.stem}"
                    if _matches(full_id):
                        step_p = resolve_step_model(full_id, project_dir)
                        results.append(
                            {
                                "kind": "footprint",
                                "lib": lib_name,
                                "name": mod.stem,
                                "full_id": full_id,
                                "path": str(mod),
                                "has_3d_model": step_p is not None,
                                **({"step_path": str(step_p)} if step_p else {}),
                            }
                        )
                        if len(results) >= cap:
                            return {"query": query, "kind": kind, "count": len(results), "results": results}

    if kind in ("all", "symbol"):
        for root in symbol_library_roots(project_dir):
            for sym_file in sorted(root.glob("*.kicad_sym")):
                lib_name = sym_file.stem
                if _matches(lib_name):
                    results.append(
                        {
                            "kind": "symbol_library",
                            "lib": lib_name,
                            "name": lib_name,
                            "full_id": lib_name,
                            "path": str(sym_file),
                        }
                    )
                    if len(results) >= cap:
                        return {"query": query, "kind": kind, "count": len(results), "results": results}

    if kind in ("all", "3dmodel"):
        for root in model_3d_roots(project_dir):
            for shapes in sorted(root.glob("*.3dshapes")):
                if not shapes.is_dir():
                    continue
                lib_name = shapes.stem
                for step_f in sorted(shapes.glob("*.step")):
                    full_id = f"{lib_name}:{step_f.stem}"
                    if _matches(full_id):
                        results.append(
                            {
                                "kind": "3dmodel",
                                "lib": lib_name,
                                "name": step_f.stem,
                                "full_id": full_id,
                                "path": str(step_f),
                            }
                        )
                        if len(results) >= cap:
                            return {"query": query, "kind": kind, "count": len(results), "results": results}

    return {"query": query, "kind": kind, "count": len(results), "results": results}


def _find_footprint_file(footprint_id: str, project_dir: str | Path | None) -> Path | None:
    if ":" not in footprint_id:
        return None
    lib_name, mod_name = footprint_id.split(":", 1)
    for root in footprint_library_roots(project_dir):
        pretty = root / f"{lib_name}.pretty"
        if not pretty.is_dir():
            continue
        exact = pretty / f"{mod_name}.kicad_mod"
        if exact.is_file():
            return exact
        low = mod_name.lower()
        for cand in sorted(pretty.glob("*.kicad_mod")):
            if cand.stem.lower().startswith(low):
                return cand
    return None


def get_footprint_info(
    project_dir: str | Path | None,
    footprint_id: str,
) -> dict[str, Any]:
    """Parse a real KiCad .kicad_mod footprint and return pads, courtyard, pin-1 origin, and 3D model info."""
    mod_file = _find_footprint_file(footprint_id, project_dir)
    if mod_file is None:
        raise FileNotFoundError(
            f"Footprint {footprint_id!r} not found in installed KiCad or project-local libraries. "
            "Use eng_eda_search_library to find exact Lib:Footprint names."
        )
    trees = parse_sexpr(mod_file.read_text(encoding="utf-8"))
    root = next((t for t in trees if isinstance(t, list) and t and t[0] == "footprint"), None)
    if root is None:
        raise ValueError(f"Invalid KiCad footprint file: {mod_file}")

    pads: list[dict[str, Any]] = []
    xs: list[float] = []
    ys: list[float] = []
    pin1_origin: dict[str, float] | None = None
    for p in _children(root, "pad"):
        p_num = str(p[1]) if len(p) >= 2 else ""
        p_type = str(p[2]) if len(p) >= 3 else "smd"
        px, py, _ = _parse_at(p)
        sz = _first_child(p, "size")
        sx = float(sz[1]) if sz and len(sz) >= 3 else 0.8
        sy = float(sz[2]) if sz and len(sz) >= 3 else 0.8
        dr = _first_child(p, "drill")
        drill_mm = float(dr[1]) if dr and len(dr) >= 2 and str(dr[1]).replace(".", "", 1).isdigit() else None
        pads.append(
            {
                "num": p_num,
                "type": p_type,
                "x_mm": px,
                "y_mm": py,
                "sx_mm": round(sx, 4),
                "sy_mm": round(sy, 4),
                **({"drill_mm": round(drill_mm, 4)} if drill_mm is not None else {}),
            }
        )
        xs.extend([px - sx / 2, px + sx / 2])
        ys.extend([py - sy / 2, py + sy / 2])
        if p_num == "1" and pin1_origin is None:
            pin1_origin = {"x_mm": px, "y_mm": py}

    # Parse courtyard lines if present
    c_xs: list[float] = []
    c_ys: list[float] = []
    for tag in ("fp_line", "fp_rect"):
        for item in _children(root, tag):
            lyr = _first_child(item, "layer")
            if lyr and len(lyr) >= 2 and "CrtYd" in str(lyr[1]):
                for pt_tag in ("start", "end"):
                    pt = _first_child(item, pt_tag)
                    if pt and len(pt) >= 3:
                        c_xs.append(float(pt[1]))
                        c_ys.append(float(pt[2]))
    if not c_xs:
        c_xs, c_ys = xs or [-1.0, 1.0], ys or [-1.0, 1.0]

    courtyard = {
        "min_x_mm": round(min(c_xs), 4),
        "min_y_mm": round(min(c_ys), 4),
        "max_x_mm": round(max(c_xs), 4),
        "max_y_mm": round(max(c_ys), 4),
        "width_mm": round(max(c_xs) - min(c_xs), 4),
        "height_mm": round(max(c_ys) - min(c_ys), 4),
    }

    models = [str(m[1]) for m in _children(root, "model") if len(m) >= 2]
    resolved_step = resolve_step_model(footprint_id, project_dir)
    low = footprint_id.lower()
    is_edge_mount = "edgemount" in low or "edge_mount" in low or ("sma" in low and "horizontal" in low)
    # Official KiCad EdgeMount SMA models have launch legs in -X and coaxial barrel extending in +X
    outward_axis = "+X" if is_edge_mount else None

    return {
        "full_id": f"{mod_file.parent.stem}:{mod_file.stem}",
        "path": str(mod_file),
        "pad_count": len(pads),
        "pads": pads,
        "pin1_origin_mm": pin1_origin,
        "courtyard_mm": courtyard,
        "models": models,
        "step_path": str(resolved_step) if resolved_step else None,
        "is_edge_mount": is_edge_mount,
        "outward_axis": outward_axis,
    }
