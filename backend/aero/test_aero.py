import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import trimesh as tm
import tunnel
from geometry import classify, cuts, prepare

CASE = json.loads((tunnel.HERE / "sphere.json").read_text())


class AeroTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)

    def test_transforms_overlaps_nested_and_duplicates(self):
        scene = tm.Scene()
        for x, width in [(0, 1), (0.5, 1), (0, 0.2)]:
            scene.add_geometry(
                tm.creation.box(extents=[width] * 3),
                transform=tm.transformations.translation_matrix([x, 0, 0]),
            )
        path = self.root / "assembly.glb"
        scene.export(path)
        report = {}
        m = prepare(path, 1, report)
        self.assertEqual(len(report["parts"]), 3)
        self.assertAlmostEqual(m.volume, 1.5)
        self.assertEqual(len(m.split()), 1)
        self.assertTrue(m.is_volume)

    def test_open_surface_rejected(self):
        m = tm.creation.box()
        m.update_faces(np.arange(11))
        path = self.root / "hole.stl"
        m.export(path)
        with self.assertRaisesRegex(ValueError, "open"):
            prepare(path, 1, {})

    def test_analytic_cuts_and_gap(self):
        origin = np.full(3, -8.0)
        m = tm.creation.box(extents=[4.5, 3.5, 4])
        mask, _ = classify(m, [16] * 3, origin, 1.0)
        links = np.array(
            [[10, 8, 8, 9, 8, 8], [8, 10, 8, 8, 9, 8], [10, 10, 8, 9, 9, 8]]
        )
        data, stats = cuts(m, links, mask, origin, 1.0, np.zeros(3))
        np.testing.assert_allclose(data[:, 3], [0.25, 0.75, 0.75])
        np.testing.assert_allclose(data[0, :3], [2.25, 0.5, 0.5])
        self.assertEqual(stats["near_links"], 1)
        mask[8, 8, 11] = True
        with self.assertRaisesRegex(ValueError, "gap"):
            cuts(m, links, mask, origin, 1.0, np.zeros(3))

    def test_missing_isolated_component(self):
        m = tm.util.concatenate(
            [
                tm.creation.box(extents=[4.5] * 3),
                tm.creation.box(extents=[0.1] * 3).apply_translation([4, 0, 0]),
            ]
        )
        origin = np.full(3, -8.0)
        mask, _ = classify(m, [16] * 3, origin, 1.0)
        with self.assertRaisesRegex(ValueError, "component"):
            cuts(m, np.array([[10, 8, 8, 9, 8, 8]]), mask, origin, 1.0, np.zeros(3))

    def test_near_zero_and_unresolved(self):
        a = np.zeros(6)
        a[1] = 1e-10
        comparison = tunnel.compare(a, -a, CASE)
        self.assertTrue(comparison["passed"])
        self.assertTrue(comparison["sign_reversed"][1])
        a[5] = 0.002
        self.assertFalse(tunnel.compare(a, -a, CASE)["passed"])
        info = {"volume_flux_error": 0}
        h = np.zeros((4800, 6))
        h[:, 0] = 1
        h[-800:, 4] = 0.1
        tunnel.monitor(h, info, CASE)
        self.assertFalse(info["passed"])
        with self.assertRaises(ValueError):
            tunnel.monitor(h[:2400], info, CASE)
        with self.assertRaises(ValueError):
            tunnel.validate(dict(CASE, grids=[0.01] * 3))

    @unittest.skipUnless(sys.platform == "darwin", "Metal requires macOS")
    def test_reference_shift_and_ring_wrap(self):
        exe = tunnel.build(self.root)
        m = tm.creation.icosphere(subdivisions=2, radius=0.1)
        shift = np.array([0.01, 0.03, -0.04])
        c = dict(CASE, origin=[-0.32] * 3, size=[0.64] * 3, duration=4.112)

        def solve(ref):
            return tunnel.simulate(exe, self.root, m, dict(c, reference=ref), 0.02, {})[
                0
            ]

        h = solve([0] * 3)
        shifted = solve(shift)
        self.assertTrue((h[-32:, 0] > 0).all())
        np.testing.assert_allclose(h[:, :3], shifted[:, :3], atol=1e-7)
        np.testing.assert_allclose(
            shifted[:, 3:], h[:, 3:] - np.cross(shift, h[:, :3]), atol=2e-7
        )
        np.testing.assert_allclose(h[4095], h[4096], atol=1e-6)
