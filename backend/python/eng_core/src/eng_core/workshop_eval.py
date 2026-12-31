"""Dynamic equipment-aware evaluation of a product spine against any workshop.yaml.

Swapping workshop.yaml re-evaluates fabrication DFM, part splitting, electronics assembly,
BOM fastener/insert/wire/connector selection, Tier C make-vs-buy trade-offs, and
instrument-aware verification plans without changing the product spine.
"""

from __future__ import annotations

from typing import Any

from .geometry import BuiltNode, Geometry
from .hardware.traveler import select_instrument_for_requirement
from .hardware.vendors import evaluate_fabrication_options
from .models import Node, NodeKind, PortKind, Spine
from .spine import merged_parameters, walk_nodes
from .units import as_quantity
from .workshop import HardwareTier, WorkshopProfile, smd_package_supported


def _to_unit(value: Any, unit: str) -> float | None:
    if value is None:
        return None
    try:
        return float(as_quantity(value).to(unit).magnitude)
    except Exception:
        return None


def _collect_built_geometries(built: BuiltNode | None) -> dict[str, Geometry]:
    geometries: dict[str, Geometry] = {}
    if built is None:
        return geometries

    def visit(item: BuiltNode) -> None:
        geom = item.world_geometry()
        if geom is not None:
            geometries[item.node.id] = geom
        for child in item.children:
            visit(child)

    visit(built)
    return geometries


def _node_manufacturing_spec(node: Node, geometry: Geometry | None) -> dict[str, Any]:
    params = merged_parameters(node)
    mfg = dict(node.metadata.get("manufacturing") or {})

    dims_mm: tuple[float, float, float] | None = None
    volume_cm3: float | None = None
    area_cm2: float | None = None

    if geometry is not None and geometry.vertices:
        mm_geom = geometry.converted("mm")
        bounds = mm_geom.bounds()
        dx = bounds["x"][1] - bounds["x"][0]
        dy = bounds["y"][1] - bounds["y"][0]
        dz = bounds["z"][1] - bounds["z"][0]
        dims_mm = (dx, dy, dz)
        area_cm2 = (dx * dy) / 100.0
        if mm_geom.volume is not None:
            volume_cm3 = mm_geom.volume / 1000.0
    else:
        x = _to_unit(
            mfg.get("size_x") or params.get("length") or params.get("size_x"), "mm"
        )
        y = _to_unit(
            mfg.get("size_y") or params.get("width") or params.get("size_y"), "mm"
        )
        z = _to_unit(
            mfg.get("size_z")
            or params.get("thickness")
            or params.get("height")
            or params.get("size_z"),
            "mm",
        )
        if x is not None and y is not None and z is not None:
            dims_mm = (x, y, z)
            area_cm2 = (x * y) / 100.0
            volume_cm3 = (x * y * z) / 1000.0

    min_wall_mm = _to_unit(
        mfg.get("min_wall_thickness")
        or params.get("min_wall_thickness")
        or params.get("thickness"),
        "mm",
    )
    min_hole_mm = _to_unit(
        mfg.get("min_hole_diameter") or params.get("hole_diameter"), "mm"
    )
    min_feature_mm = _to_unit(
        mfg.get("min_feature_size") or params.get("min_feature_size"), "mm"
    )
    tolerance_mm = _to_unit(mfg.get("tolerance"), "mm")
    overhang_deg = _to_unit(mfg.get("max_overhang_angle"), "deg")
    material = mfg.get("material") or params.get("material")
    process = mfg.get("process")
    quantity = int(mfg.get("quantity", 1))

    return {
        "node_id": node.id,
        "dims_mm": dims_mm,
        "volume_cm3": volume_cm3,
        "area_cm2": area_cm2,
        "material": str(material) if material is not None else None,
        "process": str(process) if process is not None else None,
        "min_wall_mm": min_wall_mm,
        "min_hole_mm": min_hole_mm,
        "min_feature_mm": min_feature_mm,
        "tolerance_mm": tolerance_mm,
        "overhang_deg": overhang_deg,
        "quantity": quantity,
    }


def _evaluate_electronics_node(
    node: Node, workshop: WorkshopProfile
) -> dict[str, Any] | None:
    elec_meta = node.metadata.get("electronics")
    if not isinstance(elec_meta, dict) or not elec_meta:
        return None
    cap = workshop.electronics
    issues: list[str] = []
    warnings: list[str] = []

    board_x = _to_unit(elec_meta.get("board_x"), "mm")
    board_y = _to_unit(elec_meta.get("board_y"), "mm")
    if board_x is not None and board_y is not None:
        if cap.reflow_hotplate_area is None:
            issues.append("Workshop has no reflow_hotplate_area configured")
        else:
            hx = float(as_quantity(cap.reflow_hotplate_area.x).to("mm").magnitude)
            hy = float(as_quantity(cap.reflow_hotplate_area.y).to("mm").magnitude)
            fits_direct = board_x <= hx + 1e-9 and board_y <= hy + 1e-9
            fits_rotated = board_y <= hx + 1e-9 and board_x <= hy + 1e-9
            if not (fits_direct or fits_rotated):
                issues.append(
                    f"Board {board_x:g}x{board_y:g} mm exceeds reflow hotplate area {hx:g}x{hy:g} mm"
                )

    min_smd = elec_meta.get("min_smd_package")
    if min_smd is not None:
        if not smd_package_supported(str(min_smd), cap.min_smd_package):
            issues.append(
                f"SMD package {min_smd} is smaller than workshop capability {cap.min_smd_package or 'none'}"
            )

    min_pitch = _to_unit(elec_meta.get("min_pin_pitch"), "mm")
    if min_pitch is not None and cap.min_pin_pitch is not None:
        cap_pitch = float(as_quantity(cap.min_pin_pitch).to("mm").magnitude)
        if min_pitch + 1e-9 < cap_pitch:
            issues.append(
                f"Pin pitch {min_pitch:g} mm is finer than workshop minimum {cap_pitch:g} mm"
            )

    if elec_meta.get("has_bga") and not cap.bga_capable:
        issues.append(
            "Node requires BGA assembly/rework, but workshop has bga_capable=false"
        )
    if elec_meta.get("has_qfn") and not cap.qfn_capable:
        issues.append(
            "Node requires QFN assembly/rework, but workshop has qfn_capable=false"
        )
    if (
        elec_meta.get("has_qfn") or elec_meta.get("has_bga")
    ) and not cap.hot_air_rework:
        warnings.append(
            "Leadless package rework benefits from hot-air rework capability"
        )
    if not cap.fume_extraction:
        warnings.append(
            "Workshop has no fume extraction configured for soldering/rework"
        )

    reflow_temp = _to_unit(elec_meta.get("reflow_peak_temp"), "degC")
    if reflow_temp is not None and cap.max_reflow_temp is not None:
        max_temp = float(as_quantity(cap.max_reflow_temp).to("degC").magnitude)
        if reflow_temp > max_temp + 1e-9:
            issues.append(
                f"Reflow peak {reflow_temp:g} degC exceeds hotplate max {max_temp:g} degC"
            )

    return {
        "node_id": node.id,
        "feasible_in_house": len(issues) == 0,
        "issues": issues,
        "warnings": warnings,
    }


def _select_bom_for_spine(spine: Spine, workshop: WorkshopProfile) -> dict[str, Any]:
    stock = workshop.stock
    selected: list[dict[str, Any]] = []
    missing: list[dict[str, Any]] = []

    hex_sizes_mm = {
        round(float(as_quantity(size).to("mm").magnitude), 3)
        for tool in stock.hand_tools
        if tool.kind == "hex_driver"
        for size in tool.sizes
    }
    crimper_families = {
        fam.lower()
        for tool in stock.hand_tools
        if tool.kind == "crimper"
        for fam in tool.connector_families
    }

    for node, _ in walk_nodes(spine.root):
        bom = dict(node.metadata.get("bom") or {})
        params = merged_parameters(node)

        # Fasteners declared via metadata.bom.fasteners or parameter fastener_thread.
        fastener_reqs = list(bom.get("fasteners") or [])
        if params.get("fastener_thread"):
            fastener_reqs.append(
                {
                    "thread": str(params["fastener_thread"]),
                    "length": params.get("fastener_length"),
                }
            )
        for req in fastener_reqs:
            thread = str(req.get("thread", "")).upper()
            req_length_mm = _to_unit(req.get("length"), "mm")
            match = next(
                (f for f in stock.fasteners if f.thread.upper() == thread), None
            )
            if match is None:
                missing.append(
                    {
                        "node_id": node.id,
                        "kind": "fastener",
                        "requested": req,
                        "reason": f"Thread {thread} not in workshop stock",
                    }
                )
                continue
            length_ok = True
            if req_length_mm is not None and match.lengths:
                stock_lengths = [
                    float(as_quantity(item).to("mm").magnitude)
                    for item in match.lengths
                ]
                length_ok = any(
                    abs(item - req_length_mm) <= 0.5 for item in stock_lengths
                )
            if not length_ok:
                missing.append(
                    {
                        "node_id": node.id,
                        "kind": "fastener",
                        "requested": req,
                        "reason": f"Thread {thread} stocked, but length {req_length_mm:g} mm missing",
                    }
                )
                continue
            selected.append(
                {
                    "node_id": node.id,
                    "kind": "fastener",
                    "thread": match.thread,
                    "nominal_diameter_mm": float(
                        as_quantity(match.nominal_diameter).to("mm").magnitude
                    ),
                    "clearance_hole_mm": float(
                        as_quantity(match.clearance_hole).to("mm").magnitude
                    )
                    if match.clearance_hole
                    else None,
                    "hex_driver_available": bool(hex_sizes_mm),
                    "in_stock": True,
                }
            )

        # Heat-set / press-fit inserts.
        for req in list(bom.get("inserts") or []):
            thread = str(req.get("thread", "")).upper()
            kind = str(req.get("kind", "heat_set"))
            insert_match = next(
                (
                    i
                    for i in stock.inserts
                    if i.thread.upper() == thread and i.kind == kind
                ),
                None,
            )
            if insert_match is None:
                missing.append(
                    {
                        "node_id": node.id,
                        "kind": "insert",
                        "requested": req,
                        "reason": f"{kind} insert {thread} not in workshop stock",
                    }
                )
            else:
                selected.append(
                    {
                        "node_id": node.id,
                        "kind": "insert",
                        "thread": insert_match.thread,
                        "insert_kind": insert_match.kind,
                        "boss_hole_diameter_mm": float(
                            as_quantity(insert_match.boss_hole_diameter)
                            .to("mm")
                            .magnitude
                        )
                        if insert_match.boss_hole_diameter
                        else None,
                        "in_stock": True,
                    }
                )

        # Wire selection by required current & voltage (or explicit gauge).
        wire_reqs = list(bom.get("wires") or [])
        for port in node.ports:
            if (
                port.kind == PortKind.ELECTRICAL
                and port.interface
                and isinstance(port.interface.metadata, dict)
            ):
                meta = port.interface.metadata
                if meta.get("max_current") or meta.get("wire_current"):
                    wire_reqs.append(
                        {
                            "port_id": port.id,
                            "current": meta.get("wire_current")
                            or meta.get("max_current"),
                            "voltage": meta.get("voltage", {"value": 24, "unit": "V"}),
                        }
                    )
        for req in wire_reqs:
            req_a = _to_unit(req.get("current"), "A") or 0.0
            req_v = _to_unit(req.get("voltage"), "V") or 0.0
            candidates = [
                w
                for w in stock.wires
                if float(as_quantity(w.max_current).to("A").magnitude) + 1e-9 >= req_a
                and float(as_quantity(w.max_voltage).to("V").magnitude) + 1e-9 >= req_v
            ]
            if not candidates:
                missing.append(
                    {
                        "node_id": node.id,
                        "kind": "wire",
                        "requested": req,
                        "reason": f"No stock wire rated >= {req_a:g} A and >= {req_v:g} V",
                    }
                )
            else:
                # Choose the smallest cross-section meeting ampacity/voltage ratings.
                chosen = min(
                    candidates,
                    key=lambda w: float(
                        as_quantity(w.cross_section).to("mm**2").magnitude
                    ),
                )
                selected.append(
                    {
                        "node_id": node.id,
                        "kind": "wire",
                        "gauge_awg": chosen.gauge_awg,
                        "cross_section_mm2": float(
                            as_quantity(chosen.cross_section).to("mm**2").magnitude
                        ),
                        "insulation": chosen.insulation,
                        "max_current_a": float(
                            as_quantity(chosen.max_current).to("A").magnitude
                        ),
                        "in_stock": True,
                    }
                )

        # Connector selection from metadata.bom.connectors and electrical ports.
        conn_reqs = list(bom.get("connectors") or [])
        for port in node.ports:
            if (
                port.kind == PortKind.ELECTRICAL
                and port.interface
                and isinstance(port.interface.metadata, dict)
            ):
                meta = port.interface.metadata
                if meta.get("connector_family") or meta.get("pin_count"):
                    conn_reqs.append(
                        {
                            "port_id": port.id,
                            "family": meta.get("connector_family"),
                            "pin_count": meta.get("pin_count"),
                            "current": meta.get("max_current"),
                            "voltage": meta.get("voltage"),
                        }
                    )
        for req in conn_reqs:
            family = str(req.get("family") or "").lower()
            pin_count = req.get("pin_count")
            req_a = _to_unit(req.get("current"), "A") or 0.0
            req_v = _to_unit(req.get("voltage"), "V") or 0.0
            connector_candidates = []
            for conn in stock.connectors:
                if family and family not in conn.family.lower():
                    continue
                if (
                    pin_count is not None
                    and conn.pin_counts
                    and int(pin_count) not in conn.pin_counts
                ):
                    continue
                if (
                    float(as_quantity(conn.max_current).to("A").magnitude) + 1e-9
                    < req_a
                ):
                    continue
                if (
                    float(as_quantity(conn.max_voltage).to("V").magnitude) + 1e-9
                    < req_v
                ):
                    continue
                connector_candidates.append(conn)
            if not connector_candidates:
                missing.append(
                    {
                        "node_id": node.id,
                        "kind": "connector",
                        "requested": req,
                        "reason": "No matching connector in workshop stock",
                    }
                )
            else:
                connector_chosen = min(
                    connector_candidates,
                    key=lambda c: float(as_quantity(c.max_current).to("A").magnitude),
                )
                has_crimper = connector_chosen.crimp_capable and (
                    not crimper_families
                    or any(
                        f in connector_chosen.family.lower() for f in crimper_families
                    )
                    or connector_chosen.family.lower() in crimper_families
                )
                selected.append(
                    {
                        "node_id": node.id,
                        "kind": "connector",
                        "family": connector_chosen.family,
                        "pin_counts": connector_chosen.pin_counts,
                        "max_current_a": float(
                            as_quantity(connector_chosen.max_current).to("A").magnitude
                        ),
                        "crimp_tooling_available": has_crimper,
                        "in_stock": True,
                    }
                )

    return {
        "selected": selected,
        "missing": missing,
        "in_stock_count": len(selected),
        "missing_count": len(missing),
    }


def _build_verification_plan(spine: Spine, workshop: WorkshopProfile) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    gaps: list[dict[str, Any]] = []
    by_tier = {
        HardwareTier.TIER_A.value: 0,
        HardwareTier.TIER_B.value: 0,
        "simulation": 0,
        "gap": 0,
    }

    for node, _ in walk_nodes(spine.root):
        for req in node.requirements:
            if req.metric in {
                "triangle_count",
                "vertex_count",
                "volume",
                "surface_area",
                "simulation.time",
                "simulation.steps",
                "simulation.finite",
            }:
                by_tier["simulation"] += 1
                entries.append(
                    {
                        "node_id": node.id,
                        "requirement_id": req.id,
                        "method": "simulation",
                        "adapter": req.adapter or "geometry_check",
                        "instrument_id": None,
                        "tier": "simulation",
                    }
                )
                continue
            instrument, reason = select_instrument_for_requirement(req, workshop)
            if instrument is None:
                by_tier["gap"] += 1
                gap = {
                    "node_id": node.id,
                    "requirement_id": req.id,
                    "description": req.description,
                    "reason": reason,
                }
                gaps.append(gap)
                entries.append(
                    {
                        "node_id": node.id,
                        "requirement_id": req.id,
                        "method": "unassigned",
                        "instrument_id": None,
                        "tier": "gap",
                        "reason": reason,
                    }
                )
            else:
                by_tier[instrument.tier.value] += 1
                entries.append(
                    {
                        "node_id": node.id,
                        "requirement_id": req.id,
                        "method": "automated_instrument"
                        if instrument.tier == HardwareTier.TIER_A
                        else "guided_traveler",
                        "instrument_id": instrument.id,
                        "instrument_label": instrument.label or instrument.id,
                        "instrument_kind": instrument.kind,
                        "tier": instrument.tier.value,
                        "reason": reason,
                    }
                )

    return {
        "entries": entries,
        "capability_gaps": gaps,
        "counts_by_tier": by_tier,
    }


def evaluate_workshop(
    spine: Spine,
    workshop: WorkshopProfile,
    *,
    built: BuiltNode | None = None,
    workshop_sha256: str | None = None,
) -> dict[str, Any]:
    """Evaluate a product spine dynamically against the provided workshop profile."""
    geometries = _collect_built_geometries(built)

    fabrication_dfm: list[dict[str, Any]] = []
    electronics_dfm: list[dict[str, Any]] = []

    for node, _ in walk_nodes(spine.root):
        geom = geometries.get(node.id)
        is_fabricable_part = (
            node.kind == NodeKind.PART or "manufacturing" in node.metadata
        )
        if is_fabricable_part:
            spec = _node_manufacturing_spec(node, geom)
            if (
                spec["dims_mm"] is not None
                or spec["material"] is not None
                or spec["process"] is not None
            ):
                fab_eval = evaluate_fabrication_options(
                    spec, workshop.fabrication, quantity=spec["quantity"]
                )
                fabrication_dfm.append(
                    {
                        "node_id": node.id,
                        "spec": {k: v for k, v in spec.items() if k != "node_id"},
                        "geometry_source": "built_cad"
                        if geom is not None
                        else "spine_parameters",
                        **fab_eval,
                    }
                )

        elec = _evaluate_electronics_node(node, workshop)
        if elec is not None:
            electronics_dfm.append(elec)

    bom = _select_bom_for_spine(spine, workshop)
    verification_plan = _build_verification_plan(spine, workshop)

    parts_needing_split = sum(
        1
        for item in fabrication_dfm
        if item["make_vs_buy"]["strategy"]
        in {"in_house_split", "trade_off_split_or_outsource"}
    )
    parts_in_house_single = sum(
        1 for item in fabrication_dfm if item["make_vs_buy"]["strategy"] == "in_house"
    )
    parts_outsourced_only = sum(
        1
        for item in fabrication_dfm
        if item["make_vs_buy"]["strategy"] == "outsource_tier_c"
    )
    parts_unfeasible = sum(
        1 for item in fabrication_dfm if item["make_vs_buy"]["strategy"] == "unfeasible"
    )
    elec_issues = sum(len(item["issues"]) for item in electronics_dfm)

    metrics = {
        "workshop.parts_evaluated": {
            "value": float(len(fabrication_dfm)),
            "unit": "count",
        },
        "workshop.parts_in_house_single": {
            "value": float(parts_in_house_single),
            "unit": "count",
        },
        "workshop.parts_needing_split": {
            "value": float(parts_needing_split),
            "unit": "count",
        },
        "workshop.parts_outsourced_only": {
            "value": float(parts_outsourced_only),
            "unit": "count",
        },
        "workshop.parts_unfeasible": {
            "value": float(parts_unfeasible),
            "unit": "count",
        },
        "workshop.electronics_issues": {"value": float(elec_issues), "unit": "count"},
        "workshop.bom_in_stock": {
            "value": float(bom["in_stock_count"]),
            "unit": "count",
        },
        "workshop.bom_missing": {"value": float(bom["missing_count"]), "unit": "count"},
        "workshop.verification_gaps": {
            "value": float(len(verification_plan["capability_gaps"])),
            "unit": "count",
        },
    }

    return {
        "project": spine.project.name,
        "workshop_id": workshop.id,
        "workshop_name": workshop.name,
        "workshop_sha256": workshop_sha256,
        "fabrication_dfm": fabrication_dfm,
        "electronics_dfm": electronics_dfm,
        "bom_selection": bom,
        "verification_plan": verification_plan,
        "metrics": metrics,
        "summary": {
            "parts_evaluated": len(fabrication_dfm),
            "parts_in_house_single": parts_in_house_single,
            "parts_needing_split": parts_needing_split,
            "parts_outsourced_only": parts_outsourced_only,
            "parts_unfeasible": parts_unfeasible,
            "electronics_nodes_evaluated": len(electronics_dfm),
            "electronics_issues": elec_issues,
            "bom_in_stock": bom["in_stock_count"],
            "bom_missing": bom["missing_count"],
            "verification_gaps": len(verification_plan["capability_gaps"]),
        },
    }
