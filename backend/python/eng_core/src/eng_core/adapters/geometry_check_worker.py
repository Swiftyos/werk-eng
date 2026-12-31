"""Isolated known-answer geometry measurements, interference, hollowness, and keep-out gates."""

from __future__ import annotations

import argparse
import json
import math
import sys
import traceback
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from eng_core.geometry import Geometry
from eng_core.units import as_quantity
from eng_core.verification import evaluate_requirement, summarize_status

_EPS = 1e-5
_RAY_DIRECTIONS: tuple[tuple[float, float, float], ...] = (
    (1.0, 0.3713906763541037, 0.1973855084879307),
    (-0.2913857587091345, 1.0, 0.413802944301184),
    (0.1739274226119289, -0.5217822678357868, 1.0),
)

Vec3 = tuple[float, float, float]
Tri = tuple[Vec3, Vec3, Vec3]


def _sub(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a: Vec3, b: Vec3) -> Vec3:
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _norm(v: Vec3) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def compute_surface_area(geometry: Geometry) -> float:
    """Exact total triangle surface area in geometry.length_unit**2."""

    area = 0.0
    vertices = geometry.vertices
    for i0, i1, i2 in geometry.triangles:
        v0, v1, v2 = vertices[i0], vertices[i1], vertices[i2]
        area += 0.5 * _norm(_cross(_sub(v1, v0), _sub(v2, v0)))
    return area


def measure(geometry: Geometry) -> dict[str, Any]:
    bounds = geometry.bounds()
    metrics: dict[str, Any] = {}
    extents: list[float] = []
    for axis in "xyz":
        low, high = bounds[axis]
        span = high - low
        extents.append(span)
        metrics[f"bounding_box.{axis}"] = {
            "value": span,
            "unit": geometry.length_unit,
        }
        metrics[f"bounds_min.{axis}"] = {"value": low, "unit": geometry.length_unit}
        metrics[f"bounds_max.{axis}"] = {"value": high, "unit": geometry.length_unit}
    metrics["triangle_count"] = {"value": len(geometry.triangles), "unit": "count"}
    metrics["vertex_count"] = {"value": len(geometry.vertices), "unit": "count"}
    surface_area = compute_surface_area(geometry)
    metrics["surface_area"] = {
        "value": surface_area,
        "unit": f"{geometry.length_unit}**2",
    }
    if geometry.volume is not None:
        metrics["volume"] = {
            "value": geometry.volume,
            "unit": geometry.volume_unit or f"{geometry.length_unit}**3",
        }
        if surface_area > 0.0:
            ratio = float(geometry.volume) / surface_area
            metrics["volume_to_surface_ratio"] = {
                "value": ratio,
                "unit": geometry.length_unit,
            }
            metrics["effective_wall_thickness"] = {
                "value": 2.0 * ratio,
                "unit": geometry.length_unit,
            }
        bbox_volume = extents[0] * extents[1] * extents[2]
        if bbox_volume > 0.0:
            metrics["solid_fill_ratio"] = {
                "value": float(geometry.volume) / bbox_volume,
                "unit": "dimensionless",
            }
    return metrics


def _aabb(points: tuple[Vec3, ...] | list[Vec3]) -> tuple[Vec3, Vec3]:
    if not points:
        return ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0))
    return (
        (
            min(p[0] for p in points),
            min(p[1] for p in points),
            min(p[2] for p in points),
        ),
        (
            max(p[0] for p in points),
            max(p[1] for p in points),
            max(p[2] for p in points),
        ),
    )


def _aabbs_strictly_overlap(
    box_a: tuple[Vec3, Vec3], box_b: tuple[Vec3, Vec3], eps: float = _EPS
) -> bool:
    min_a, max_a = box_a
    min_b, max_b = box_b
    return (
        min_a[0] < max_b[0] - eps
        and min_b[0] < max_a[0] - eps
        and min_a[1] < max_b[1] - eps
        and min_b[1] < max_a[1] - eps
        and min_a[2] < max_b[2] - eps
        and min_b[2] < max_a[2] - eps
    )


def _point_strictly_in_triangle(
    point: Vec3, tri: Tri, normal: Vec3, eps: float = _EPS
) -> bool:
    v0, v1, v2 = tri
    e0 = _sub(v1, v0)
    e1 = _sub(v2, v1)
    e2 = _sub(v0, v2)
    area2 = _norm(normal)
    if area2 <= eps:
        return False
    threshold = eps * area2
    if _dot(normal, _cross(e0, _sub(point, v0))) <= threshold:
        return False
    if _dot(normal, _cross(e1, _sub(point, v1))) <= threshold:
        return False
    if _dot(normal, _cross(e2, _sub(point, v2))) <= threshold:
        return False
    return True


def _segment_strictly_pierces_triangle(
    p0: Vec3, p1: Vec3, tri: Tri, eps: float = _EPS
) -> bool:
    v0, v1, v2 = tri
    raw_normal = _cross(_sub(v1, v0), _sub(v2, v0))
    n_len = _norm(raw_normal)
    if n_len <= eps:
        return False
    normal = (raw_normal[0] / n_len, raw_normal[1] / n_len, raw_normal[2] / n_len)
    d0 = _dot(_sub(p0, v0), normal)
    d1 = _dot(_sub(p1, v0), normal)
    if (d0 > eps and d1 < -eps) or (d0 < -eps and d1 > eps):
        t = d0 / (d0 - d1)
        hit = (
            p0[0] + t * (p1[0] - p0[0]),
            p0[1] + t * (p1[1] - p0[1]),
            p0[2] + t * (p1[2] - p0[2]),
        )
        return _point_strictly_in_triangle(hit, tri, raw_normal, eps)
    return False


def _triangles_strictly_intersect(tri_a: Tri, tri_b: Tri, eps: float = _EPS) -> bool:
    a0, a1, a2 = tri_a
    b0, b1, b2 = tri_b
    for p0, p1 in ((a0, a1), (a1, a2), (a2, a0)):
        if _segment_strictly_pierces_triangle(p0, p1, tri_b, eps):
            return True
    for p0, p1 in ((b0, b1), (b1, b2), (b2, b0)):
        if _segment_strictly_pierces_triangle(p0, p1, tri_a, eps):
            return True
    return False


def _ray_hits_triangle(origin: Vec3, direction: Vec3, tri: Tri) -> float | None:
    v0, v1, v2 = tri
    edge1 = _sub(v1, v0)
    edge2 = _sub(v2, v0)
    h = _cross(direction, edge2)
    det = _dot(edge1, h)
    if abs(det) < 1e-12:
        return None
    inv_det = 1.0 / det
    s = _sub(origin, v0)
    u = inv_det * _dot(s, h)
    if u < 0.0 or u > 1.0:
        return None
    q = _cross(s, edge1)
    v = inv_det * _dot(direction, q)
    if v < 0.0 or u + v > 1.0:
        return None
    t = inv_det * _dot(edge2, q)
    return t if t > 1e-9 else None


def _point_strictly_inside_mesh(
    point: Vec3, tris: list[tuple[Tri, tuple[Vec3, Vec3]]], eps: float = _EPS
) -> bool:
    # Reject points lying on or within eps of any triangle plane & interior.
    for tri, box in tris:
        if (
            box[0][0] - eps <= point[0] <= box[1][0] + eps
            and box[0][1] - eps <= point[1] <= box[1][1] + eps
            and box[0][2] - eps <= point[2] <= box[1][2] + eps
        ):
            v0, v1, v2 = tri
            raw_n = _cross(_sub(v1, v0), _sub(v2, v0))
            n_len = _norm(raw_n)
            if n_len > eps:
                dist = abs(_dot(_sub(point, v0), raw_n)) / n_len
                if dist <= eps:
                    return False

    odd_votes = 0
    for direction in _RAY_DIRECTIONS:
        hits = 0
        for tri, _ in tris:
            if _ray_hits_triangle(point, direction, tri) is not None:
                hits += 1
        if hits % 2 == 1:
            odd_votes += 1
    return odd_votes >= 2


def _extract_triangles(
    geometry: Geometry,
) -> tuple[tuple[Vec3, Vec3], list[tuple[Tri, tuple[Vec3, Vec3]]]]:
    mesh_box = _aabb(geometry.vertices)
    tris: list[tuple[Tri, tuple[Vec3, Vec3]]] = []
    verts = geometry.vertices
    for i0, i1, i2 in geometry.triangles:
        tri = (verts[i0], verts[i1], verts[i2])
        tris.append((tri, _aabb(tri)))
    return mesh_box, tris


def _interior_sample_points(geometry: Geometry) -> list[Vec3]:
    if not geometry.triangles or not geometry.vertices:
        return []
    bounds = geometry.bounds()
    center = (
        0.5 * (bounds["x"][0] + bounds["x"][1]),
        0.5 * (bounds["y"][0] + bounds["y"][1]),
        0.5 * (bounds["z"][0] + bounds["z"][1]),
    )
    v0, v1, v2 = (geometry.vertices[i] for i in geometry.triangles[0])
    centroid = (
        (v0[0] + v1[0] + v2[0]) / 3.0,
        (v0[1] + v1[1] + v2[1]) / 3.0,
        (v0[2] + v1[2] + v2[2]) / 3.0,
    )
    # Nudge centroid slightly inward toward bbox center to avoid boundary coincidences.
    to_center = _sub(center, centroid)
    dist = _norm(to_center)
    samples = [centroid]
    if dist > 1e-4:
        step = min(0.01, 0.25 * dist)
        samples.append(
            (
                centroid[0] + to_center[0] * (step / dist),
                centroid[1] + to_center[1] * (step / dist),
                centroid[2] + to_center[2] * (step / dist),
            )
        )
    return samples


def meshes_interfere(geom_a: Geometry, geom_b: Geometry, eps: float = _EPS) -> bool:
    """Strict interior mesh interference check (ignores flush touching within eps)."""

    if not geom_a.triangles or not geom_b.triangles:
        return False
    box_a, tris_a = _extract_triangles(geom_a)
    box_b, tris_b = _extract_triangles(geom_b)
    if not _aabbs_strictly_overlap(box_a, box_b, eps):
        return False

    for tri_a, tbox_a in tris_a:
        if not _aabbs_strictly_overlap(tbox_a, box_b, eps):
            continue
        for tri_b, tbox_b in tris_b:
            if not _aabbs_strictly_overlap(tbox_a, tbox_b, eps):
                continue
            if _triangles_strictly_intersect(tri_a, tri_b, eps):
                return True

    # Catch coplanar-sided overlaps (where edges ride on shared outer faces) via
    # overlapping-face centroids and the AABB intersection center.
    overlap_center: Vec3 = (
        0.5 * (max(box_a[0][0], box_b[0][0]) + min(box_a[1][0], box_b[1][0])),
        0.5 * (max(box_a[0][1], box_b[0][1]) + min(box_a[1][1], box_b[1][1])),
        0.5 * (max(box_a[0][2], box_b[0][2]) + min(box_a[1][2], box_b[1][2])),
    )
    if _point_strictly_inside_mesh(
        overlap_center, tris_a, eps
    ) and _point_strictly_inside_mesh(overlap_center, tris_b, eps):
        return True

    for tri_a, tbox_a in tris_a:
        if not _aabbs_strictly_overlap(tbox_a, box_b, eps):
            continue
        v0, v1, v2 = tri_a
        centroid = (
            (v0[0] + v1[0] + v2[0]) / 3.0,
            (v0[1] + v1[1] + v2[1]) / 3.0,
            (v0[2] + v1[2] + v2[2]) / 3.0,
        )
        if _point_strictly_inside_mesh(centroid, tris_b, eps):
            return True

    for tri_b, tbox_b in tris_b:
        if not _aabbs_strictly_overlap(tbox_b, box_a, eps):
            continue
        v0, v1, v2 = tri_b
        centroid = (
            (v0[0] + v1[0] + v2[0]) / 3.0,
            (v0[1] + v1[1] + v2[1]) / 3.0,
            (v0[2] + v1[2] + v2[2]) / 3.0,
        )
        if _point_strictly_inside_mesh(centroid, tris_a, eps):
            return True

    for sample in _interior_sample_points(geom_a):
        if _point_strictly_inside_mesh(sample, tris_b, eps):
            return True
    for sample in _interior_sample_points(geom_b):
        if _point_strictly_inside_mesh(sample, tris_a, eps):
            return True
    return False


def _box_geometry(min_pt: Vec3, max_pt: Vec3, unit: str) -> Geometry:
    x0, y0, z0 = min_pt
    x1, y1, z1 = max_pt
    vertices: list[Vec3] = [
        (x0, y0, z0),
        (x1, y0, z0),
        (x1, y1, z0),
        (x0, y1, z0),
        (x0, y0, z1),
        (x1, y0, z1),
        (x1, y1, z1),
        (x0, y1, z1),
    ]
    triangles: list[tuple[int, int, int]] = [
        (0, 2, 1),
        (0, 3, 2),
        (4, 5, 6),
        (4, 6, 7),
        (0, 1, 5),
        (0, 5, 4),
        (2, 3, 7),
        (2, 7, 6),
        (1, 2, 6),
        (1, 6, 5),
        (0, 4, 7),
        (0, 7, 3),
    ]
    vol = max(0.0, (x1 - x0) * (y1 - y0) * (z1 - z0))
    return Geometry(
        vertices=vertices, triangles=triangles, length_unit=unit, volume=vol
    )


def _length_in_unit(value: Any, target_unit: str) -> float:
    if isinstance(value, Mapping) and "value" in value and "unit" in value:
        return float(as_quantity(value).to(target_unit).magnitude)
    return float(value)


def _vec3_in_unit(raw: Any, target_unit: str) -> Vec3:
    if isinstance(raw, Mapping):
        return (
            _length_in_unit(raw.get("x", 0.0), target_unit),
            _length_in_unit(raw.get("y", 0.0), target_unit),
            _length_in_unit(raw.get("z", 0.0), target_unit),
        )
    seq = list(raw)
    return (
        _length_in_unit(seq[0], target_unit),
        _length_in_unit(seq[1], target_unit),
        _length_in_unit(seq[2], target_unit),
    )


def _rotate_translate_geometry(
    geometry: Geometry,
    pivot: Vec3,
    axis: Vec3,
    angle_deg: float,
    translation: Vec3,
) -> Geometry:
    a_len = _norm(axis)
    ux, uy, uz = (
        (axis[0] / a_len, axis[1] / a_len, axis[2] / a_len)
        if a_len > 0
        else (0.0, 0.0, 1.0)
    )
    rad = math.radians(angle_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    px, py, pz = pivot
    tx, ty, tz = translation
    out_verts: list[Vec3] = []
    for vx, vy, vz in geometry.vertices:
        x, y, z = vx - px, vy - py, vz - pz
        dot = ux * x + uy * y + uz * z
        rx = x * c + (uy * z - uz * y) * s + ux * dot * (1.0 - c)
        ry = y * c + (uz * x - ux * z) * s + uy * dot * (1.0 - c)
        rz = z * c + (ux * y - uy * x) * s + uz * dot * (1.0 - c)
        out_verts.append((rx + px + tx, ry + py + ty, rz + pz + tz))
    return Geometry(
        vertices=out_verts,
        triangles=list(geometry.triangles),
        length_unit=geometry.length_unit,
        volume=geometry.volume,
        volume_unit=geometry.volume_unit,
    )


def run(request: dict[str, Any]) -> dict[str, Any]:
    report_path = Path(request["report_path"])
    node_paths = request.get("node_geometries") or {
        request.get("root_node", "root"): request["mesh_path"]
    }
    loaded_nodes = {
        node_id: Geometry.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))
        for node_id, path in node_paths.items()
    }
    node_metrics = {node_id: measure(geom) for node_id, geom in loaded_nodes.items()}
    root_node = request.get("root_node", next(iter(node_metrics)))
    root_unit = (
        loaded_nodes[root_node].length_unit if root_node in loaded_nodes else "mm"
    )
    metrics = dict(node_metrics.get(root_node, {}))

    raw_leaf_paths = request.get("leaf_geometries") or {}
    leaf_geometries: dict[str, Geometry] = {
        node_id: Geometry.from_dict(
            json.loads(Path(path).read_text(encoding="utf-8"))
        ).converted(root_unit)
        for node_id, path in raw_leaf_paths.items()
    }

    # 1. Static leaf-to-leaf mesh interference gate.
    interference_pairs: list[dict[str, Any]] = []
    if request.get("check_interference", True) and len(leaf_geometries) >= 2:
        leaf_ids = sorted(leaf_geometries)
        for idx, node_a in enumerate(leaf_ids):
            for node_b in leaf_ids[idx + 1 :]:
                if meshes_interfere(leaf_geometries[node_a], leaf_geometries[node_b]):
                    interference_pairs.append(
                        {
                            "node_a": node_a,
                            "node_b": node_b,
                            "method": "mesh_intersection",
                        }
                    )
    metrics["interference_pair_count"] = {
        "value": len(interference_pairs),
        "unit": "count",
    }

    # 2. Kinematic-sweep interference gate (u = 0..1).
    kinematic_interferences: list[dict[str, Any]] = []
    raw_sweeps = request.get("kinematic_sweeps") or []
    for sweep in raw_sweeps:
        if not isinstance(sweep, Mapping):
            continue
        moving_id = str(sweep.get("node_id", ""))
        if moving_id not in leaf_geometries:
            continue
        pivot = _vec3_in_unit(sweep.get("pivot", [0.0, 0.0, 0.0]), root_unit)
        raw_axis = sweep.get("axis", [0.0, 0.0, 1.0])
        axis: Vec3 = (float(raw_axis[0]), float(raw_axis[1]), float(raw_axis[2]))
        start_deg = float(sweep.get("start_angle_deg", 0.0))
        end_deg = float(sweep.get("end_angle_deg", 0.0))
        translation = _vec3_in_unit(
            sweep.get("translation", [0.0, 0.0, 0.0]), root_unit
        )
        steps = max(2, int(sweep.get("steps", 5)))
        raw_against = sweep.get("against")
        targets = (
            [
                str(item)
                for item in raw_against
                if str(item) in leaf_geometries and str(item) != moving_id
            ]
            if isinstance(raw_against, list)
            else [nid for nid in sorted(leaf_geometries) if nid != moving_id]
        )
        base_geom = leaf_geometries[moving_id]
        for step_idx in range(steps):
            u = step_idx / (steps - 1)
            angle = start_deg + u * (end_deg - start_deg)
            shift = (translation[0] * u, translation[1] * u, translation[2] * u)
            posed = _rotate_translate_geometry(base_geom, pivot, axis, angle, shift)
            for target_id in targets:
                if meshes_interfere(posed, leaf_geometries[target_id]):
                    kinematic_interferences.append(
                        {
                            "moving_node": moving_id,
                            "target_node": target_id,
                            "u": round(u, 6),
                            "angle_deg": round(angle, 4),
                            "method": "mesh_intersection",
                        }
                    )
    metrics["kinematic_sweep_interference_count"] = {
        "value": len(kinematic_interferences),
        "unit": "count",
    }

    # 3. RF / antenna keep-out zone intrusion gate.
    rf_keepout_violations: list[dict[str, Any]] = []
    raw_zones = request.get("rf_keepout_zones") or []
    for zone in raw_zones:
        if not isinstance(zone, Mapping):
            continue
        zone_name = str(zone.get("name", "rf-keepout"))
        z_min = _vec3_in_unit(zone.get("min", [0.0, 0.0, 0.0]), root_unit)
        z_max = _vec3_in_unit(zone.get("max", [0.0, 0.0, 0.0]), root_unit)
        allowed = {str(n) for n in (zone.get("allowed_nodes") or [])}
        zone_box = _box_geometry(z_min, z_max, root_unit)
        for node_id in sorted(leaf_geometries):
            if node_id in allowed:
                continue
            if meshes_interfere(leaf_geometries[node_id], zone_box):
                rf_keepout_violations.append(
                    {
                        "zone": zone_name,
                        "node_id": node_id,
                        "method": "mesh_intersection",
                    }
                )
    metrics["rf_keepout_violation_count"] = {
        "value": len(rf_keepout_violations),
        "unit": "count",
    }

    # 4. Shell wall-thickness / hollowness audit.
    hollowness_audit: list[dict[str, Any]] = []
    raw_max_wall = request.get("max_effective_wall_thickness")
    if raw_max_wall is not None:
        max_wall = _length_in_unit(raw_max_wall, root_unit)
        raw_audit_nodes = request.get("hollowness_nodes")
        audit_nodes = (
            [str(n) for n in raw_audit_nodes if str(n) in node_metrics]
            if isinstance(raw_audit_nodes, list)
            else sorted(leaf_geometries or node_metrics)
        )
        for node_id in audit_nodes:
            wall_entry = node_metrics.get(node_id, {}).get("effective_wall_thickness")
            if isinstance(wall_entry, Mapping):
                eff_wall = _length_in_unit(wall_entry, root_unit)
                if eff_wall > max_wall:
                    hollowness_audit.append(
                        {
                            "node_id": node_id,
                            "effective_wall_thickness": eff_wall,
                            "max_effective_wall_thickness": max_wall,
                            "unit": root_unit,
                        }
                    )
    metrics["wall_thickness_flag_count"] = {
        "value": len(hollowness_audit),
        "unit": "count",
    }

    node_metrics[root_node] = metrics
    results = [
        evaluate_requirement(
            requirement,
            node_metrics.get(requirement["node_id"], {}),
            [report_path.name],
        )
        for requirement in request.get("requirements", [])
    ]
    report = {
        "adapter": "geometry_check",
        "metrics": metrics,
        "node_metrics": node_metrics,
        "interference_pairs": interference_pairs,
        "kinematic_sweep_interferences": kinematic_interferences,
        "rf_keepout_violations": rf_keepout_violations,
        "hollowness_audit": hollowness_audit,
        "requirement_results": results,
        "verification_status": summarize_status(results),
        "root_node": root_node,
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        result = run(request)
        print(json.dumps(result))
        return 0
    except Exception:
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
