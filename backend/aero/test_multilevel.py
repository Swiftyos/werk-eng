"""Synthetic integration cases, not propulsion performance evidence."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import refinement
import trimesh
import tunnel

CASE = json.loads((tunnel.HERE / "sphere.json").read_text())
DISK = dict(
    center=[0, 0, 0],
    axis=[1, 0, 0],
    radius=0.05,
    spin=1,
    rpm=1500,
    source="synthetic regression fixture",
    fixed=dict(thrust=0.01, torque=0.0001),
)


class Planning(unittest.TestCase):
    def test_alignment(self):
        c = dict(CASE, refinement={"levels": 3})
        with self.assertRaisesRegex(ValueError, "align"):
            refinement.hierarchy(c, None, 0.01, np.array([160, 120, 120]), 13)
        with self.assertRaisesRegex(ValueError, "clearance"):
            refinement.hierarchy(
                c, trimesh.creation.box(), 0.01, np.array([160, 120, 120]), 80
            )

    def test_tags(self):
        field = np.zeros((32, 32, 32, 3))
        field[..., 0] = 1
        field[8, 12, 19, 2] = 0.25
        field[0, 1, 2, 2] = 1
        tags = refinement.tags(field, [0, 0, 0], 1, 1, 0.2)
        self.assertEqual((tags["selected"], tags["clipped"]), (1, 1))
        np.testing.assert_allclose(tags["bounds"][0], [19.5, 12.5, 8.5])


@unittest.skipUnless(sys.platform == "darwin", "Metal requires macOS")
class Metal(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = tempfile.TemporaryDirectory()
        cls.addClassCleanup(work.cleanup)
        cls.folder = Path(work.name)
        cls.binary = tunnel.build(cls.folder)

    def solve(self, levels, steps, speed=1, disks=None, width=96, mesh=None, padding=0):
        c = dict(
            CASE,
            origin=[-width * 0.005] * 3,
            size=[width * 0.01] * 3,
            dt=0.0005,
            duration=steps * 0.0005,
            refinement=dict(levels=levels, padding=padding),
            disks=disks or [],
            speed=speed,
        )
        info = {}
        h, w = tunnel.simulate(self.binary, self.folder, mesh, c, 0.01, info)
        self.assertLess(max(info["restriction_error_m_s"], default=0), 2e-6)
        return h, w, info

    def test_four_level_empty(self):
        h, w, _ = self.solve(4, 128, width=160)
        self.assertFalse(h.any())
        self.assertLess(abs(w - [1, 0, 0]).max(), 0.00001)

    def test_hover_impulse_and_swirl(self):
        # Integrate momentum before any disturbance reaches a boundary.
        h, w, _ = self.solve(1, 1, speed=0, disks=[DISK], width=32)
        xyz = np.indices(w.shape[:3])[::-1].transpose(1, 2, 3, 0) * 0.01 - 0.155
        f = w.astype(float) * 0.01**3 / 0.0005
        wrench = np.r_[f.sum((0, 1, 2)), np.cross(xyz, f).sum((0, 1, 2))]
        np.testing.assert_allclose(wrench, [0.01, 0, 0, 0.0001, 0, 0], atol=1e-9)
        np.testing.assert_allclose(wrench, -h[0], atol=1e-9)
        with np.load(self.folder / "solution.npz") as data:
            self.assertIn("pressure_pa", data)
            self.assertNotIn("cp", data)

    def test_hover_boundary_rotation(self):
        # A cyclic axis permutation is a proper rotation, preserving spin.
        fields = []
        for axis in ([1, 0, 0], [0, 1, 0]):
            _, w, _ = self.solve(
                1, 128, speed=0, disks=[dict(DISK, axis=axis)], width=32
            )
            fields.append(w)
        self.assertGreater(abs(fields[0][:, :, -1]).max(), 1e-5)
        rotated = fields[0].transpose(1, 2, 0, 3)[..., [2, 0, 1]]
        np.testing.assert_allclose(fields[1], rotated, atol=2e-6)

    def test_hover_interpolated_wall_balance(self):
        mesh = trimesh.creation.icosphere(subdivisions=2, radius=0.064)
        disk = dict(DISK, center=[-0.13, 0, 0], fixed=dict(thrust=0.03, torque=0.0001))
        for levels in (1, 2):
            with self.subTest(levels=levels):
                _, _, info = self.solve(
                    levels, 1440, speed=0, disks=[disk], width=64, mesh=mesh
                )
                self.assertLess(info["volume_flux_error"], CASE["flux_limit"])

    def test_momentum_through_two_interfaces(self):
        self.solve(3, 32, speed=0, disks=[DISK])
        with np.load(self.folder / "solution.npz") as data:
            root = data["level2_wind"].astype(float)
            # Use the root alone, including its volume-averaged covered cells.
            # The disturbance has crossed both interfaces, not the outer boundary.
            self.assertGreater(abs(root[:, :, 17, :]).max(), 1e-7)
            self.assertFalse(root[:, :, -1, :].any())
            force = root.sum((0, 1, 2)) * 0.04**3 / 0.016
            np.testing.assert_allclose(force, [0.01, 0, 0], atol=1e-8)

    def test_wake_crossing_and_spin(self):
        h, w, info = self.solve(3, 1024, disks=[DISK])
        np.testing.assert_allclose(h[-1], [-0.01, 0, 0, -0.0001, 0, 0], atol=1e-9)
        self.assertGreater(w[..., 0].max(), 1.1)
        with np.load(self.folder / "solution.npz") as data:
            root = data["level2_wind"]
            self.assertGreater(root[:, :, -2, 0].max(), 1.001)
        self.assertLess(info["updates"], info["uniform_updates"])
        reverse, _, _ = self.solve(2, 32, disks=[dict(DISK, spin=-1)])
        self.assertAlmostEqual(reverse[-1, 3], 0.0001)

    def test_moved_interface(self):
        mesh = trimesh.creation.icosphere(subdivisions=2, radius=0.064)
        baseline = None
        for levels, pad in [(1, 0), (2, 0), (2, 0.035)]:
            h, _, _ = self.solve(levels, 640, width=64, mesh=mesh, padding=pad)
            drag = h[-128:, 0].mean()
            if baseline is None:
                baseline = drag
                self.assertGreater(drag, 0)
            self.assertLess(abs(drag / baseline - 1), 0.05)
