"""Stationary, closed solid geometry. Coordinates in metres in the tunnel frame."""

import numpy as np
import trimesh as tm
from scipy.ndimage import binary_fill_holes


def audit(mesh):
    count = np.bincount(mesh.edges_unique_inverse.ravel())
    return dict(
        faces=len(mesh.faces),
        boundary_edges=int(sum(count == 1)),
        nonmanifold_edges=int(sum(count > 2)),
        volume_m3=float(mesh.volume),
        outward_volume=bool(mesh.is_volume),
        bounds_m=mesh.bounds.tolist(),
    )


def prepare(path, scale, report):
    scene = tm.load_scene(path, process=False)
    solids = []
    report["parts"] = {}
    for name in scene.graph.nodes_geometry:
        matrix, key = scene.graph[name]
        mesh = scene.geometry[key].copy()
        if not isinstance(mesh, tm.Trimesh) or not np.isfinite(mesh.vertices).all():
            raise ValueError(f"Invalid triangle geometry: {name}")
        mesh.apply_transform(matrix)
        mesh.apply_scale(scale)
        mesh.merge_vertices(merge_tex=True, merge_norm=True)
        item = report["parts"][name] = {"welded": audit(mesh)}
        mesh.update_faces(mesh.unique_faces() & mesh.nondegenerate_faces())
        mesh.remove_unreferenced_vertices()
        mesh.fix_normals(multibody=True)
        item["clean"] = audit(mesh)
        if not mesh.is_volume:
            raise ValueError(f"{name}: repair open or non-manifold shell in CAD")
        solids.extend(mesh.split(only_watertight=False))
    if not solids:
        raise ValueError("No triangle solids")
    # Explicit closed-solid semantics: nested shells represent solids, not voids.
    union = tm.boolean.union(solids, engine="manifold")
    report["union"] = audit(union)
    if not union.is_volume:
        raise ValueError("Boolean result is not a closed volume")
    shells = union.split(only_watertight=False, repair=False)
    exterior = tm.util.concatenate([m for m in shells if m.volume > 0])
    report["sealed_shells_removed"] = sum(int(m.volume < 0) for m in shells)
    report["exterior"] = audit(exterior)
    if not exterior.is_volume:
        raise ValueError("Invalid exterior")
    return exterior


def classify(mesh, shape, origin, dx):
    mask = np.zeros(shape[::-1], bool)
    if mesh is None:
        return mask, {}
    bounds = (mesh.bounds - origin) / dx
    if (bounds[0] < 3).any() or (bounds[1] > np.array(shape) - 3).any():
        raise ValueError("Need at least three clear cells on all sides")
    # Bound temporary ray batches. Exact centre-on-face ties may fail the cut check.
    lo, hi = np.floor(bounds[0]).astype(int), np.ceil(bounds[1]).astype(int)
    dims = hi - lo
    for first in range(0, int(dims.prod()), 65536):
        indices = np.arange(first, min(first + 65536, dims.prod()))
        xyz = lo + np.array(np.unravel_index(indices, dims)).T
        mask[tuple(xyz[:, ::-1].T)] = mesh.contains(origin + (xyz + 0.5) * dx)
    if not mask.any():
        raise ValueError("No occupied centres: refine the grid")
    filled = binary_fill_holes(mask, structure=np.ones((3, 3, 3)))
    # This surface alignment metric is diagnostic, not a coverage guarantee.
    idx = np.floor((mesh.triangles_center - origin) / dx).astype(int)
    missed = ~mask[tuple(idx[:, ::-1].T)]
    return filled, dict(
        occupied=int(filled.sum()),
        sealed_cells=int((filled ^ mask).sum()),
        face_centres_in_fluid=int(missed.sum()),
        face_count=len(idx),
        volume_error_fraction=float(filled.sum() * dx**3 / mesh.volume - 1),
    )


def cuts(mesh, links, mask, origin, dx, reference):
    if not len(links):
        if mesh is not None:
            raise ValueError("Missing wall links")
        return np.empty((0, 4)), {}
    a, b = np.split(links.astype(int), 2, axis=1)
    start = origin + (a + 0.5) * dx
    delta = (b - a) * dx
    hit, ray, face = mesh.ray.intersects_location(
        start, delta.copy(), multiple_hits=False
    )
    q = np.full(len(a), np.nan)
    q[ray] = np.sum((hit - start[ray]) * delta[ray], axis=1) / np.sum(
        delta[ray] ** 2, axis=1
    )
    bad = ~np.isfinite(q) | (q <= 0) | (q > 1.00001)
    if bad.any():
        raise ValueError(
            f"{bad.sum()} unresolved cuts: check geometry or grid alignment"
        )
    q = np.minimum(q, 1.0)
    lever = start + q[:, None] * delta - reference
    if (mask[tuple((2 * a - b)[:, ::-1].T)] & (q < 0.5)).any():
        raise ValueError("Under-resolved gap: missing second fluid site; refine mesh")
    # Do not silently drop an isolated thin component on a coarse grid.
    components = tm.graph.connected_component_labels(
        mesh.face_adjacency, node_count=len(mesh.faces)
    )
    counts = np.bincount(components[face], minlength=int(components.max()) + 1)
    if (counts == 0).any():
        raise ValueError("Exterior component has no wall links; refine grid")
    normals = np.empty_like(start)
    normals[ray] = mesh.face_normals[face]
    return np.column_stack([lever, q]), dict(
        links=len(a),
        component_links=counts.tolist(),
        q_min=float(q.min()),
        q_max=float(q.max()),
        near_links=int((q < 0.5).sum()),
        cut_normals=normals,
    )
