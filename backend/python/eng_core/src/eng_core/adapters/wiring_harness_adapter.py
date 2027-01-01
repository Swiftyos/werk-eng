"""Wiring & harness verification, ampacity/voltage-drop solver, KiCad pinout cross-check, and WireViz/SVG output."""

from __future__ import annotations

import csv
import html
import io
import json
import math
from pathlib import Path
from typing import Any

import yaml

from ..eda import inspect_schematic
from ..models import Artifact, Quantity
from ..units import as_quantity
from ..wiring_exports import export_wiring
from ..workshop import WorkshopProfile, validate_workshop
from .base import AdapterContext, AdapterError, AdapterResult
from .kicad_adapter import DEFAULT_MAX_DIAGNOSTICS, summarize_kicad_diagnostics
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    evaluate_adapter_requirements,
    make_artifact,
    native_only_availability,
    provenance_metadata,
    safe_project_path,
)

# Copper resistivity at 20 C (ohm*m) and temperature coefficient (1/K)
_CU_RHO_20C = 1.68e-8
_CU_ALPHA = 0.00393

# Conservative chassis-wiring ampacity (A) by AWG (60 C insulation, single/small bundle)
_AWG_AMPACITY: dict[int, float] = {
    10: 55.0,
    12: 41.0,
    14: 32.0,
    16: 22.0,
    18: 16.0,
    20: 11.0,
    22: 7.0,
    24: 3.5,
    26: 2.2,
    28: 1.4,
    30: 0.86,
}

WIREVIZ_SPEC = ExecutionSpec(
    adapter="wiring_harness",
    domain="electronics",
    native_binaries=("wireviz",),
    docker_image=None,
    version_args=("--version",),
    install_hint="Built-in deterministic harness solver works natively; optionally install 'pip install wireviz' (plus graphviz) for WireViz diagrams.",
    timeout_seconds=60.0,
)


def awg_to_area_mm2(awg: int | float) -> float:
    """Convert AWG gauge to conductor cross-sectional area in mm^2."""
    d_mm = 0.127 * (92.0 ** ((36.0 - float(awg)) / 39.0))
    return math.pi * (d_mm / 2.0) ** 2


def awg_ampacity_a(awg: int) -> float:
    """Return conservative chassis ampacity (A) for an AWG gauge."""
    if awg in _AWG_AMPACITY:
        return _AWG_AMPACITY[awg]
    area = awg_to_area_mm2(awg)
    return max(0.25, round(area * 12.0, 2))


def _parse_awg(raw: Any) -> int | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return int(round(float(raw)))
    if isinstance(raw, str):
        cleaned = raw.upper().replace("AWG", "").strip()
        try:
            return int(round(float(cleaned)))
        except ValueError:
            return None
    return None


def _parse_length_m(raw: Any) -> float:
    if raw is None:
        return 0.25
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return float(raw)
    if isinstance(raw, dict) and "value" in raw and "unit" in raw:
        return float(as_quantity(raw).to("m").magnitude)
    if isinstance(raw, str):
        parts = raw.strip().split()
        if len(parts) == 1:
            return float(parts[0])
        if len(parts) >= 2:
            return float(as_quantity({"value": float(parts[0]), "unit": parts[1]}).to("m").magnitude)
    raise AdapterError(f"Unsupported wire length format: {raw!r}")


def _expand_pin_spec(spec: Any) -> list[str]:
    """Expand WireViz pin selectors like 1, [1, 2], or ['1-4'] into string pin IDs."""
    if isinstance(spec, (int, float)) and not isinstance(spec, bool):
        return [str(int(spec))]
    if isinstance(spec, str):
        if "-" in spec:
            parts = spec.split("-", 1)
            try:
                lo, hi = int(parts[0].strip()), int(parts[1].strip())
                step = 1 if hi >= lo else -1
                return [str(p) for p in range(lo, hi + step, step)]
            except ValueError:
                return [spec.strip()]
        return [spec.strip()]
    if isinstance(spec, list):
        out: list[str] = []
        for item in spec:
            out.extend(_expand_pin_spec(item))
        return out
    return []


def normalize_harness_spec(spec: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Normalize WireViz-style or flat harness YAML into (connectors, wires)."""
    raw_connectors = spec.get("connectors") or {}
    connectors: dict[str, dict[str, Any]] = {}
    if isinstance(raw_connectors, dict):
        for cid, cdata in raw_connectors.items():
            cdata = cdata if isinstance(cdata, dict) else {}
            pins = [str(p) for p in (cdata.get("pins") or [])]
            pinlabels = [str(p) for p in (cdata.get("pinlabels") or [])]
            pincount = int(cdata.get("pincount") or max(len(pins), len(pinlabels), 0))
            if not pins and pincount > 0:
                pins = [str(i) for i in range(1, pincount + 1)]
            label_map = {
                pins[i]: pinlabels[i]
                for i in range(min(len(pins), len(pinlabels)))
            }
            connectors[str(cid)] = {
                "id": str(cid),
                "type": str(cdata.get("type") or cdata.get("family") or ""),
                "pincount": pincount,
                "pins": pins,
                "pinlabels": label_map,
                "terminal": str(cdata.get("terminal") or ""),
                "tool": str(cdata.get("tool") or ""),
            }

    wires: list[dict[str, Any]] = []
    # 1. Flat wires format
    for idx, w in enumerate(spec.get("wires") or [], start=1):
        if not isinstance(w, dict):
            continue
        awg = _parse_awg(w.get("awg") or w.get("gauge"))
        area_mm2 = float(w["cross_section_mm2"]) if "cross_section_mm2" in w else (
            awg_to_area_mm2(awg) if awg is not None else awg_to_area_mm2(22)
        )
        wires.append(
            {
                "id": str(w.get("id") or f"W{idx}"),
                "from_pin": str(w["from"]),
                "to_pin": str(w["to"]),
                "awg": awg if awg is not None else 22,
                "area_mm2": round(area_mm2, 4),
                "length_m": _parse_length_m(w.get("length") or w.get("length_m")),
                "tolerance": str(w.get("tolerance") or "+/- 10 mm"),
                "color": str(w.get("color") or ""),
                "current_a": float(w.get("current_a") or w.get("current") or 0.0),
                "voltage_v": float(w.get("voltage_v") or w.get("voltage") or 0.0),
                "label": str(w.get("label") or w.get("net") or ""),
                "terminal": str(w.get("terminal") or ""),
                "tool": str(w.get("tool") or ""),
            }
        )

    # 2. WireViz cables + connections format
    cables = spec.get("cables") or {}
    wire_counter = len(wires)
    for conn in spec.get("connections") or []:
        if not isinstance(conn, list) or len(conn) < 2:
            continue
        # Expect [from_map, cable_map, to_map] or [from_map, to_map]
        if len(conn) == 3 and isinstance(conn[0], dict) and isinstance(conn[1], dict) and isinstance(conn[2], dict):
            from_cid, from_pins_raw = next(iter(conn[0].items()))
            cable_id, cable_wires_raw = next(iter(conn[1].items()))
            to_cid, to_pins_raw = next(iter(conn[2].items()))
            cable_def = cables.get(cable_id, {}) if isinstance(cables, dict) else {}
            from_pins = _expand_pin_spec(from_pins_raw)
            to_pins = _expand_pin_spec(to_pins_raw)
            cable_indices = _expand_pin_spec(cable_wires_raw)
            count = min(len(from_pins), len(to_pins))
            awg = _parse_awg(cable_def.get("gauge") or cable_def.get("awg")) or 22
            area_mm2 = float(cable_def["cross_section_mm2"]) if "cross_section_mm2" in cable_def else awg_to_area_mm2(awg)
            length_m = _parse_length_m(cable_def.get("length"))
            colors = cable_def.get("colors") or []
            per_wire_currents = cable_def.get("wire_currents_a") or {}
            per_wire_voltages = cable_def.get("wire_voltages_v") or {}
            default_i = float(cable_def.get("current_a") or 0.0)
            default_v = float(cable_def.get("voltage_v") or 0.0)
            for idx in range(count):
                wire_counter += 1
                fp = from_pins[idx]
                tp = to_pins[idx]
                cidx = cable_indices[idx] if idx < len(cable_indices) else str(idx + 1)
                color = str(colors[idx]) if idx < len(colors) else ""
                f_conn = connectors.get(str(from_cid), {})
                lbl = f_conn.get("pinlabels", {}).get(fp, "")
                cur_a = float(per_wire_currents.get(cidx, per_wire_currents.get(lbl, default_i)))
                vol_v = float(per_wire_voltages.get(cidx, per_wire_voltages.get(lbl, default_v)))
                wires.append(
                    {
                        "id": f"{cable_id}.{cidx}",
                        "from_pin": f"{from_cid}.{fp}",
                        "to_pin": f"{to_cid}.{tp}",
                        "awg": awg,
                        "area_mm2": round(area_mm2, 4),
                        "length_m": length_m,
                        "tolerance": str(cable_def.get("tolerance") or "+/- 10 mm"),
                        "color": color,
                        "current_a": cur_a,
                        "voltage_v": vol_v,
                        "label": lbl or f"{cable_id}.{cidx}",
                        "terminal": f_conn.get("terminal", ""),
                        "tool": f_conn.get("tool", ""),
                    }
                )
    return connectors, wires


def _render_harness_svg(
    connectors: dict[str, dict[str, Any]],
    wires: list[dict[str, Any]],
) -> str:
    """Generate a clean deterministic SVG harness diagram."""
    row_h = 26
    pad_y = 40
    height = max(180, pad_y * 2 + max(len(wires), 1) * row_h + 20)
    width = 720
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
        '<rect width="100%" height="100%" fill="#0f172a"/>',
        '<text x="20" y="24" fill="#e2e8f0" font-family="monospace" font-size="14" font-weight="bold">Wiring Harness Diagram</text>',
    ]
    for idx, w in enumerate(wires):
        y = pad_y + idx * row_h + 18
        ok = w.get("status", "pass") == "pass"
        stroke = "#38bdf8" if ok else "#f87171"
        desc = f'{w["id"]} | {w["awg"]} AWG | {w["length_m"]:.2f} m'
        if w.get("current_a", 0) > 0:
            desc += f' | {w["current_a"]:g} A ({w.get("voltage_drop_pct", 0):.1f}% drop)'
        lines.append(
            f'<rect x="20" y="{y - 12}" width="130" height="20" rx="4" fill="#1e293b" stroke="#475569"/>'
        )
        lines.append(
            f'<text x="28" y="{y + 2}" fill="#f8fafc" font-family="monospace" font-size="11">{html.escape(w["from_pin"])}</text>'
        )
        lines.append(
            f'<line x1="150" y1="{y - 2}" x2="570" y2="{y - 2}" stroke="{stroke}" stroke-width="2"/>'
        )
        lines.append(
            f'<text x="360" y="{y - 6}" text-anchor="middle" fill="#cbd5e1" font-family="monospace" font-size="10">{html.escape(desc)}</text>'
        )
        lines.append(
            f'<rect x="570" y="{y - 12}" width="130" height="20" rx="4" fill="#1e293b" stroke="#475569"/>'
        )
        lines.append(
            f'<text x="578" y="{y + 2}" fill="#f8fafc" font-family="monospace" font-size="11">{html.escape(w["to_pin"])}</text>'
        )
    lines.append("</svg>\n")
    return "\n".join(lines)


def _write_wiring_csv(wires: list[dict[str, Any]], path: Path) -> None:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        ["id", "from_pin", "to_pin", "wire", "length", "tolerance", "terminal", "tool", "label", "test"]
    )
    for w in wires:
        wire_spec = f'{w["awg"]} AWG' + (f' {w["color"]}' if w.get("color") else "")
        test_spec = "continuity < 0.5 ohm"
        if w.get("voltage_v", 0) > 0:
            test_spec += f'; rail {w["voltage_v"]:g} V'
        writer.writerow(
            [
                w["id"],
                w["from_pin"],
                w["to_pin"],
                wire_spec,
                f'{w["length_m"]:.3f} m',
                w.get("tolerance", "+/- 10 mm"),
                w.get("terminal", ""),
                w.get("tool", ""),
                w.get("label", ""),
                test_spec,
            ]
        )
    path.write_text(buf.getvalue(), encoding="utf-8")


def _apply_physical_routes(
    wires: list[dict[str, Any]], physical: dict[str, Any], diagnostics: list[dict[str, Any]],
) -> set[str]:
    """Join by wire ID, keeping global and per-route copies of a finding from double counting."""
    failed: set[str] = set()
    seen = set()

    def report(issue: dict[str, Any], wire: str = "") -> None:
        wire = str(issue.get("wire") or wire)
        if wire:
            failed.add(wire)
        key = (wire, issue["code"], issue["message"], str(issue.get("point")))
        if key in seen:
            return
        seen.add(key)
        diagnostics.append({
            "source": "physical", "severity": "error", "type": issue["code"],
            "description": (f"Wire {wire}: " if wire else "") + issue["message"],
            "items": [{"description": wire}] if wire else [],
        })

    for issue in physical["issues"]:
        report(issue)
    cuts: dict[str, float] = {}
    for route in physical["routes"]:
        wid = str(route["id"])
        for issue in route.get("issues", []):
            report(issue, wid)
        if wid in cuts:
            report({"code": "duplicate_route", "message": "Ambiguous physical cut length."}, wid)
        cuts[wid] = float(route.get("cut_mm") or 0)
    for wire in wires:
        wid = wire["id"]
        cut = cuts.get(wid, 0)
        if math.isfinite(cut) and cut > 0:
            wire["length_m"] = cut / 1000
        elif wid not in failed:
            report({"code": "missing_route", "message": "No usable physical cut length."}, wid)
    return failed


class WiringHarnessAdapter:
    """Verify wiring harnesses: ampacity, voltage drop, KiCad connector pinouts, and workshop stock."""

    name = "wiring_harness"
    implementation_name = "wireviz_solver"
    version = "0.1.0"
    domain = "electronics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package="eng_core.wiring_harness",
            version=self.version,
            install_hint=WIREVIZ_SPEC.install_hint,
            backend=backend,
        )

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        conductor_temp_c = float(config.get("conductor_temp_c", 60.0))
        max_vdrop_pct = float(config.get("max_voltage_drop_pct", 5.0))
        max_diagnostics = max(0, int(config.get("max_diagnostics", DEFAULT_MAX_DIAGNOSTICS)))

        raw_harness_path = config.get("harness")
        inline_harness = config.get("harness_content")
        inputs: list[Artifact] = []
        if raw_harness_path:
            h_path = safe_project_path(context.project_dir, str(raw_harness_path))
            if not h_path.is_file():
                raise AdapterError(f"Wiring harness YAML not found: {raw_harness_path}")
            harness_text = h_path.read_text(encoding="utf-8")
            spec = yaml.safe_load(harness_text)
            inputs.append(make_artifact(h_path, context.project_dir, "harness-source", "application/yaml"))
        elif isinstance(inline_harness, dict):
            spec = inline_harness
            harness_text = yaml.safe_dump(inline_harness, sort_keys=False)
        elif isinstance(inline_harness, str) and inline_harness.strip():
            harness_text = inline_harness
            spec = yaml.safe_load(inline_harness)
        else:
            raise AdapterError("wiring_harness requires 'harness' (YAML path) or 'harness_content'")

        if not isinstance(spec, dict):
            raise AdapterError("Wiring harness specification must be a YAML mapping")

        # Optional KiCad schematic cross-check
        sch_connectors: dict[str, dict[str, Any]] | None = None
        raw_sch = config.get("schematic")
        if raw_sch:
            sch_path = safe_project_path(context.project_dir, str(raw_sch))
            if not sch_path.is_file():
                raise AdapterError(f"KiCad schematic not found: {raw_sch}")
            sch_info = inspect_schematic(sch_path)
            sch_connectors = sch_info.get("connectors", {})
            inputs.append(make_artifact(sch_path, context.project_dir, "kicad-schematic", "text/plain"))

        # Optional workshop stock/tooling check
        workshop: WorkshopProfile | None = context.workshop
        raw_ws = context.parameters.get("workshop_path") or config.get("workshop_path")
        if workshop is None and raw_ws:
            ws_path = Path(str(raw_ws)).expanduser().resolve()
            workshop, ws_report = validate_workshop(ws_path)
            if workshop is None or not ws_report.valid:
                raise AdapterError(f"Invalid workshop profile: {raw_ws}")

        if 'physical' in spec:
            from ..physical_wiring import resolve_profiles
            from ..wiring_import import import_geometry

            if not isinstance(spec['physical'], dict):
                raise AdapterError('Expected physical harness mapping')
            spec = resolve_profiles(import_geometry(spec, context.project_dir))
            for item in spec['physical'].get('imports', []):
                source = safe_project_path(context.project_dir, item.get('pcb') or item['assembly'])
                inputs.append(make_artifact(source, context.project_dir, 'wiring-geometry',
                                            'text/plain' if 'pcb' in item else 'application/json'))
        connectors, wires = normalize_harness_spec(spec)
        if not wires:
            raise AdapterError("Wiring harness specification defines zero wires/connections")

        rho = _CU_RHO_20C * (1.0 + _CU_ALPHA * (conductor_temp_c - 20.0))
        diagnostics: list[dict[str, Any]] = []
        physical = None
        failed_routes: set[str] = set()
        if isinstance(spec.get("physical"), dict):
            from ..physical_wiring import solve_physical

            physical = solve_physical(spec)
            failed_routes = _apply_physical_routes(wires, physical, diagnostics)
        physical_errors = len(diagnostics)
        ampacity_violations = 0
        vdrop_violations = 0
        pinout_mismatches = 0
        stock_issues = 0
        max_vdrop_seen = 0.0
        total_length_m = 0.0

        # 1. Evaluate electrical ampacity & voltage drop per wire
        for w in wires:
            area_m2 = w["area_mm2"] * 1e-6
            resistance_ohm = (rho * w["length_m"]) / area_m2 if area_m2 > 0 else 0.0
            vdrop_v = w["current_a"] * resistance_ohm
            vdrop_pct = (100.0 * vdrop_v / w["voltage_v"]) if w["voltage_v"] > 0 else 0.0
            amp_limit = awg_ampacity_a(w["awg"])

            w["resistance_ohm"] = round(resistance_ohm, 5)
            w["ampacity_a"] = amp_limit
            w["voltage_drop_v"] = round(vdrop_v, 4)
            w["voltage_drop_pct"] = round(vdrop_pct, 3)
            w["status"] = "fail" if w["id"] in failed_routes else "pass"
            total_length_m += w["length_m"]
            max_vdrop_seen = max(max_vdrop_seen, vdrop_pct)

            if w["current_a"] > amp_limit:
                ampacity_violations += 1
                w["status"] = "fail"
                diagnostics.append(
                    {
                        "source": "harness",
                        "type": "ampacity_exceeded",
                        "severity": "error",
                        "description": (
                            f'Wire {w["id"]} ({w["from_pin"]} -> {w["to_pin"]}) carries '
                            f'{w["current_a"]:g} A > {amp_limit:g} A limit for {w["awg"]} AWG.'
                        ),
                        "items": [{"description": f'{w["from_pin"]} -> {w["to_pin"]}', "net": w.get("label", "")}],
                    }
                )
            if w["voltage_v"] > 0 and vdrop_pct > max_vdrop_pct:
                vdrop_violations += 1
                w["status"] = "fail"
                diagnostics.append(
                    {
                        "source": "harness",
                        "type": "voltage_drop_exceeded",
                        "severity": "error",
                        "description": (
                            f'Wire {w["id"]} voltage drop {vdrop_v:.3f} V ({vdrop_pct:.2f}%) '
                            f'exceeds {max_vdrop_pct:g}% limit on {w["voltage_v"]:g} V rail.'
                        ),
                        "items": [{"description": f'{w["from_pin"]} -> {w["to_pin"]}', "net": w.get("label", "")}],
                    }
                )

            # 2. Cross-check against KiCad schematic connector pinouts
            if sch_connectors is not None:
                from_net = None
                to_net = None
                for end_label, endpoint in (("from", w["from_pin"]), ("to", w["to_pin"])):
                    if "." not in endpoint:
                        continue
                    cid, pin = endpoint.split(".", 1)
                    if cid not in sch_connectors:
                        pinout_mismatches += 1
                        w["status"] = "fail"
                        diagnostics.append(
                            {
                                "source": "harness",
                                "type": "missing_schematic_connector",
                                "severity": "error",
                                "description": f"Connector {cid} referenced by wire {w['id']} was not found in KiCad schematic.",
                                "items": [{"description": endpoint}],
                            }
                        )
                        continue
                    sc = sch_connectors[cid]
                    pins_map = sc.get("pins", {})
                    if pins_map and pin not in pins_map:
                        pinout_mismatches += 1
                        w["status"] = "fail"
                        diagnostics.append(
                            {
                                "source": "harness",
                                "type": "invalid_connector_pin",
                                "severity": "error",
                                "description": f"Pin {pin} not present on schematic connector {cid} (pins: {sorted(pins_map)}).",
                                "items": [{"description": endpoint}],
                            }
                        )
                    elif pins_map:
                        net_val = pins_map.get(pin) or ""
                        if end_label == "from":
                            from_net = net_val
                        else:
                            to_net = net_val
                if from_net and to_net and from_net != to_net:
                    pinout_mismatches += 1
                    w["status"] = "fail"
                    diagnostics.append(
                        {
                            "source": "harness",
                            "type": "net_mismatch",
                            "severity": "error",
                            "description": (
                                f'Wire {w["id"]} connects schematic net {from_net!r} ({w["from_pin"]}) '
                                f'to incompatible net {to_net!r} ({w["to_pin"]}).'
                            ),
                            "items": [{"description": f'{w["from_pin"]} -> {w["to_pin"]}', "net": f"{from_net} != {to_net}"}],
                        }
                    )

        # 3. Workshop wire & connector stock checks
        if workshop is not None:
            stock_wires = workshop.stock.wires
            stock_conns = workshop.stock.connectors
            crimpers = {
                fam.lower()
                for tool in getattr(workshop, "tools", [])
                for fam in getattr(tool, "connector_families", [])
            }
            for w in wires:
                if stock_wires:
                    matched = any(
                        sw.gauge_awg == w["awg"]
                        and float(as_quantity(sw.max_current).to("A").magnitude) >= w["current_a"]
                        and float(as_quantity(sw.max_voltage).to("V").magnitude) >= w["voltage_v"]
                        for sw in stock_wires
                    )
                    if not matched:
                        stock_issues += 1
                        diagnostics.append(
                            {
                                "source": "harness",
                                "type": "missing_wire_stock",
                                "severity": "warning",
                                "description": (
                                    f'Workshop has no stocked {w["awg"]} AWG wire rated >= '
                                    f'{w["current_a"]:g} A / {w["voltage_v"]:g} V for wire {w["id"]}.'
                                ),
                                "items": [{"description": w["id"]}],
                            }
                        )
            for cid, cinfo in connectors.items():
                fam = cinfo.get("type", "").strip()
                if not fam or not stock_conns:
                    continue
                matched_conn = next(
                    (
                        sc
                        for sc in stock_conns
                        if fam.lower() in sc.family.lower() or sc.family.lower() in fam.lower()
                    ),
                    None,
                )
                if matched_conn is None:
                    stock_issues += 1
                    diagnostics.append(
                        {
                            "source": "harness",
                            "type": "missing_connector_stock",
                            "severity": "warning",
                            "description": f"Connector {cid} family {fam!r} is not in workshop stock.",
                            "items": [{"description": cid}],
                        }
                    )
                elif matched_conn.crimp_capable and crimpers and not any(
                    fam.lower() in c or c in fam.lower() for c in crimpers
                ):
                    stock_issues += 1
                    diagnostics.append(
                        {
                            "source": "harness",
                            "type": "missing_crimper_tool",
                            "severity": "warning",
                            "description": f"Workshop lacks a crimper for connector {cid} ({fam}).",
                            "items": [{"description": cid}],
                        }
                    )

        diag_summary = summarize_kicad_diagnostics(diagnostics, max_items=max_diagnostics)
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, {"harness.yml": harness_text})

        # Write wiring.csv & SVG diagram (use wireviz CLI if available, else built-in SVG)
        csv_path = context.run_dir / "wiring.csv"
        _write_wiring_csv(wires, csv_path)
        svg_path = context.run_dir / "harness.svg"
        wv_avail = self.runtime.probe(WIREVIZ_SPEC, backend="native")
        used_wireviz = False
        if wv_avail.available:
            wv_out = self.runtime.execute(
                WIREVIZ_SPEC,
                ["harness.yml", "-f", "s", "-o", str(context.run_dir / "harness")],
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend="native",
                input_hash=input_hash,
            )
            if wv_out.succeeded and svg_path.is_file():
                used_wireviz = True
        if not used_wireviz:
            svg_path.write_text(_render_harness_svg(connectors, wires), encoding="utf-8")

        metrics: dict[str, Quantity] = {
            "wire_count": Quantity(value=float(len(wires)), unit="count"),
            "connector_count": Quantity(value=float(len(connectors)), unit="count"),
            "total_wire_length": Quantity(value=round(total_length_m, 4), unit="m"),
            "max_voltage_drop_pct": Quantity(value=round(max_vdrop_seen, 3), unit="percent"),
            "ampacity_violations": Quantity(value=float(ampacity_violations), unit="count"),
            "voltage_drop_violations": Quantity(value=float(vdrop_violations), unit="count"),
            "pinout_mismatches": Quantity(value=float(pinout_mismatches), unit="count"),
            "workshop_stock_issues": Quantity(value=float(stock_issues), unit="count"),
            "harness_errors": Quantity(
                value=float(ampacity_violations + vdrop_violations + pinout_mismatches + physical_errors),
                unit="count",
            ),
        }

        if physical is not None:
            metrics["physical_errors"] = Quantity(value=float(physical_errors), unit="count")

        report_path = context.run_dir / "harness-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "connectors": connectors,
                    "wires": wires,
                    "used_wireviz": used_wireviz,
                    **({"physical": physical} if physical is not None else {}),
                    **diag_summary,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        artifacts = [
            make_artifact(report_path, context.project_dir, "harness-report", "application/json"),
            make_artifact(csv_path, context.project_dir, "wiring-csv", "text/csv"),
            make_artifact(svg_path, context.project_dir, "harness-svg", "image/svg+xml"),
        ]
        if physical is not None:
            media = {".csv": "text/csv", ".svg": "image/svg+xml", ".md": "text/markdown"}
            for path in export_wiring(spec, physical, context.run_dir):
                artifacts.append(make_artifact(path, context.project_dir, path.stem, media[path.suffix]))
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [artifacts[0].path]
        )
        if physical_errors and status != "error":
            status = "fail"
        outcome = ExecutionOutcome(
            available=True,
            succeeded=True,
            backend="native",
            command=["wireviz", "harness.yml"] if used_wireviz else ["python", "-m", "eng_core.adapters.wiring_harness_adapter"],
            returncode=0,
            tool_version=wv_avail.version if used_wireviz else self.version,
            input_hash=input_hash,
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(
                outcome,
                status,
                {"used_wireviz": used_wireviz, **diag_summary},
            ),
            command=outcome.command,
        )
