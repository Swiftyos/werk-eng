import json
import unittest

import numpy as np
from disks import prepare


class DiskTests(unittest.TestCase):
    def setUp(self):
        self.mask = np.zeros((22, 24, 32), bool)
        self.origin = np.array([-0.15, -0.11, -0.12])
        self.ref = np.array([0.07, -0.03, 0.02])
        self.dx, self.rho, self.dt = 0.01, 1.2, 0.00002
        self.disk = dict(
            center=[0.002, 0.006, -0.003],
            axis=[1, 2, -2],
            spin=-1,
            radius=0.05,
            source="synthetic",
            rpm=1500,
            fixed=dict(thrust=2.0, torque=0.04),
        )

    def run_case(self, disks, speed=0):
        rows, body, stats = prepare(
            disks, self.mask, self.origin, self.dx, self.ref, self.rho, self.dt, speed
        )
        json.dumps(stats, allow_nan=False)
        self.assertTrue(rows.flags.c_contiguous)
        self.assertEqual(rows.dtype, np.dtype("<f4"))
        self.assertEqual(rows.shape, (stats["cells"], 4))
        ids = rows.view("<u4")[:, 0]
        self.assertEqual(len(np.unique(ids)), len(rows))
        z, y, x = np.unravel_index(ids, np.array(self.mask.shape) + 2)
        xyz = np.column_stack((x, y, z)) - 1
        self.assertTrue(((xyz >= 0) & (xyz < self.mask.shape[::-1])).all())
        p = self.origin + (xyz + 0.5) * self.dx
        force = rows[:, 1:].astype(float) * self.rho * self.dx**4 / self.dt**2
        fluid = np.r_[force.sum(axis=0), np.cross(p - self.ref, force).sum(axis=0)]
        np.testing.assert_allclose(fluid, -body, atol=2e-8, rtol=2e-7)
        return xyz, body, stats

    def test_hover_oblique(self):
        xyz, body, stats = self.run_case([self.disk])
        self.assertGreater(len(xyz), 50)
        axis = np.array([1, 2, -2]) / 3
        expected = np.cross(self.disk["center"] - self.ref, -2 * axis) + 0.04 * axis
        np.testing.assert_allclose(body, np.r_[-2 * axis, expected])
        self.assertEqual(stats["disks"][0]["inflow"], 0)
        self.mask[tuple(xyz[0, ::-1])] = True
        with self.assertRaisesRegex(ValueError, "solid"):
            self.run_case([self.disk])

    def test_superposition(self):
        d = dict(self.disk, axis=[0, 0, -1])
        xyz, _, _ = self.run_case([d])
        both, body, _ = self.run_case([d, dict(d, spin=1)])
        np.testing.assert_array_equal(xyz, both)
        np.testing.assert_allclose(body, [0, 0, 4, 0.144, 0.272, 0])
        empty, zero, _ = self.run_case([])
        self.assertEqual(len(empty), 0)
        np.testing.assert_array_equal(zero, np.zeros(6))

    def test_map(self):
        d = self.disk
        del d["fixed"]
        d["map"] = dict(
            rpm=[1000, 3000],
            inflow=[0, 6, 8],
            thrust=[[2, 1, 0], [6, 3, 2]],
            torque=[[0.02, 0.01, 0.01], [0.06, 0.05, 0.04]],
        )
        _, _, stats = self.run_case([d], speed=9)
        point = stats["disks"][0]
        self.assertEqual(point["inflow"], 3)
        self.assertAlmostEqual(point["thrust"], 2.25)
        self.assertAlmostEqual(point["torque"], 0.025)
        for rpm, speed, thrust in [(1000, 0, 2), (3000, 24, 2)]:
            _, _, stats = self.run_case([dict(d, rpm=rpm)], speed)
            self.assertEqual(stats["disks"][0]["thrust"], thrust)
        for bad in [
            dict(d, rpm=999),
            dict(d, axis=[-1, 0, 0]),
            dict(d, axis=[1, 0, 0]),
            dict(d, map=dict(d["map"], rpm=[1, 1])),
            dict(d, map=dict(d["map"], torque=[1])),
        ]:
            with self.assertRaises(ValueError):
                self.run_case([bad], speed=9)

    def test_invalid(self):
        for change in [
            dict(radius=0.019),
            dict(radius=0.25),
            dict(source=" "),
            dict(spin=0),
            dict(axis=[0] * 3),
            dict(rpm=np.nan),
            dict(map={}),
            dict(fixed=dict(thrust=1, torque=-0.1)),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.run_case([dict(self.disk, **change)])
