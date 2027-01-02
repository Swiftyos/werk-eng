"""Original fixture only. From root: media/studio/.venv/bin/python -B media/variety/fea/link.py"""
import json
from pathlib import Path
import platform

import numpy as np
import scipy
from scipy.spatial import ConvexHull, Delaunay, cKDTree
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.sparse.linalg import spsolve

HERE = Path(__file__).parent
E, NU, T, LOAD = 68900., .33, 9., 2250.  # MPa, -, mm, N
# Each contour is a convex hull of disks (x, z, radius); first outer, then voids.
LOOPS = [
    [(-74, 33, 14), (-74, -33, 14), (70, 0, 21)],
    [(-74, 33, 7)], [(-74, -33, 7)], [(70, 0, 10.5)],
    [(-73, 14, 6), (-73, -14, 6), (-62, -10, 6)],
    [(-54, 25, 6.8), (-24, 20, 6.8), (-41, -22, 6.8)],
    [(-21, -20, 6.8), (-4, 16, 6.8), (9, -15, 6.8)],
    [(16, 13, 6.8), (27, -11, 6.8), (42, 8, 6.8)],
]


def profile(disks, h):
    rings = []
    for x, z, r in disks:
        a = np.linspace(0, 2*np.pi, 4*int(np.ceil(np.pi*r/h)), endpoint=False)
        rings.append([x, z] + r*np.column_stack((np.cos(a), np.sin(a))))
    ring = np.vstack(rings)
    ring = ring[ConvexHull(ring).vertices]
    return np.vstack([np.linspace(a, b, int(np.ceil(np.linalg.norm(a-b)/(.76*h))), endpoint=False)
                      for a, b in zip(ring, np.roll(ring, -1, axis=0))])


def mesh(h):
    curves = [profile(d, h) for d in LOOPS]
    tests = [Delaunay(c) for c in curves]

    def inside(p):
        keep = tests[0].find_simplex(p) >= 0
        for hole in tests[1:]:
            keep &= hole.find_simplex(p) < 0
        return keep

    edge = np.vstack(curves)
    z, x = np.mgrid[-47:47:h*np.sqrt(.75), -88:91:h]
    x[1::2] += .5*h
    pts = np.column_stack((x.ravel(), z.ravel()))
    free = inside(pts) & (cKDTree(edge).query(pts)[0] > .69*h)
    p = np.vstack((edge, pts[free]))
    tri = Delaunay(p).simplices
    tri = tri[inside(p[tri].mean(axis=1))]
    loops = np.split(np.arange(len(edge)), np.cumsum(list(map(len, curves)))[:-1])
    edges = np.vstack([np.column_stack((c, np.roll(c, -1)))
                       for c in [loops[0]] + [l[::-1] for l in loops[1:]]])
    # Reject any shortcut across a bore, open seam, or detached island.
    a, b = tri.ravel(), np.roll(tri, -1, axis=1).ravel()
    graph = coo_matrix((np.ones(len(a)), (a, b)), shape=(len(p), len(p))).tocsr()
    assert connected_components(graph, directed=False)[0] == 1
    assert np.all(graph[edges[:, 0], edges[:, 1]] == 1)
    assert (graph - graph.T).nnz == 2*len(edges)
    p[:, 0] -= 1.5
    return p, tri, loops, edges


def solve(h):
    p, tri, loops, edges = mesh(h)
    fixed = np.concatenate(loops[1:3])
    pin = loops[3]
    radial = (p[pin] - [68.5, 0])/10.5
    f = np.zeros_like(p)
    f[pin] = radial * np.maximum(0., -radial[:, 1:])
    f *= LOAD / -f[:, 1].sum()
    # Constant-strain triangles; engineering shear component gamma_xz.
    x, z = p[tri].transpose(2, 0, 1)
    dx = np.roll(z, -1, axis=1) - np.roll(z, 1, axis=1)
    dz = np.roll(x, 1, axis=1) - np.roll(x, -1, axis=1)
    area = (x*dx).sum(axis=1)/2
    assert np.min(area) > 0
    B = np.zeros((len(tri), 3, 6))
    B[:, 0, ::2] = B[:, 2, 1::2] = dx/(2*area[:, None])
    B[:, 1, 1::2] = B[:, 2, ::2] = dz/(2*area[:, None])
    D = E/(1-NU**2)*np.array([[1, NU, 0], [NU, 1, 0], [0, 0, (1-NU)/2]])
    ke = (T*area[:, None, None])*(B.transpose(0, 2, 1) @ D @ B)
    dof = (tri[:, :, None]*2 + np.arange(2)).reshape(-1, 6)
    K = coo_matrix((ke.ravel(), (dof.repeat(6, axis=1).ravel(), np.tile(dof, 6).ravel())),
                   shape=(p.size, p.size)).tocsr()
    u = np.zeros_like(p)
    free = np.ones_like(p, dtype=bool)
    free[fixed] = False
    free = free.ravel()
    u.ravel()[free] = spsolve(K[free][:, free], f.ravel()[free])
    reaction = (K @ u.ravel()).reshape(-1, 2) - f
    net = f.copy()
    net[fixed] += reaction[fixed]
    err = np.linalg.norm(net.sum(axis=0))
    moment = abs(np.sum(p[:, 0]*net[:, 1] - p[:, 1]*net[:, 0]))
    assert err < 1e-7*LOAD and moment < 1e-7*LOAD*144
    stress = (D @ B @ u.ravel()[dof, None]).squeeze(-1)
    # Recover smooth nodal tensors before computing plane-stress von Mises.
    w = np.bincount(tri.ravel(), area.repeat(3))
    sx, sz, tau = [np.bincount(tri.ravel(), (v*area).repeat(3))/w for v in stress.T]
    vm = np.sqrt(sx*sx - sx*sz + sz*sz + 3*tau*tau)
    mag = np.linalg.norm(u, axis=1)
    info = dict(spacing_mm=h, nodes=len(p), elements=len(tri), fixed_nodes=len(fixed),
                loaded_nodes=int(np.count_nonzero(f[:, 1])), force_residual_n=err,
                moment_residual_n_mm=moment, max_displacement_mm=mag.max(),
                peak_stress_mpa=vm.max(), p99_stress_mpa=np.percentile(vm, 99))
    return info, p, tri, edges, fixed, u, vm


def surface(p, tri, edges, fixed, u, vm):
    # XZ CCW faces point toward -Y; split sharp rims for Three.js vertex normals.
    n, m = len(p), len(edges)
    ids = np.r_[np.arange(n), np.arange(n), np.arange(m), np.arange(m)]
    y = T/2*np.repeat([-1, 1, -1, 1], [n, n, m, m])
    verts = np.column_stack((p[ids, 0], y, p[ids, 1]))
    disp = np.column_stack((u[ids, 0], y*0, u[ids, 1]))
    a, b = edges.T + 2*n
    faces = np.vstack((tri, tri[:, ::-1]+n, np.c_[a, a+m, b], np.c_[b, a+m, b+m]))
    clamp = np.flatnonzero(np.isin(ids, fixed))
    return dict(vertices_mm=verts.round(7).ravel().tolist(), triangles=faces.ravel().tolist()), \
        dict(displacements_mm=disp.round(11).ravel().tolist(), von_mises_mpa=vm[ids].round(7).tolist()), \
        dict(constraints=[dict(surface_node_indices=clamp.tolist())],
             loads=[dict(position_mm=[68.5, 0, 0], force_n=[0, 0, -LOAD])])


if __name__ == '__main__':
    coarse = solve(1.55)[0]
    fine, p, tri, edges, fixed, u, vm = solve(1.0)
    print(coarse, fine, np.percentile(vm/vm.max(), [25, 50, 75, 90, 95, 99]))
    for k in ('max_displacement_mm', 'p99_stress_mpa'):
        assert abs(coarse[k]/fine[k] - 1) < .06
    mesh_data, fields, annotations = surface(p, tri, edges, fixed, u, vm)
    case = dict(run_id='warren-link-01', name='Tapered link · pin load',
                mesh=mesh_data, fields=fields, annotations=annotations, summary=fine,
                provenance=dict(scope='Offline UI demo only; not validated for hardware use.',
                                solver='Linear static plane stress, 3-node CST; area-weighted nodal stress tensors',
                                source='media/variety/fea/link.py', material='aluminum-6061-t6',
                                youngs_modulus_mpa=E, assumed_poisson_ratio=NU, thickness_mm=T,
                                assumptions='Two root bore rims fixed in XZ. Cosine radial bearing load on lower tip semicircle. No pin contact, preload, plasticity, out-of-plane response or strength assessment. Display extrudes identical planar results through thickness; rims split for hard shading. Peaks mesh/support dependent.',
                                python=platform.python_version(), numpy=np.__version__, scipy=scipy.__version__,
                                coarse_mesh_check=coarse),
                camera=dict(up=[0, 0, 1], eye_mm=[94, -330, 113], target_mm=[0, 0, 0], horizontal_fov_deg=35))
    (HERE/'field.json').write_text(json.dumps(case, separators=(',', ':'), allow_nan=False)+'\n')
