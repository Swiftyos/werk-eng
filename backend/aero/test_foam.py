import argparse
import json
import tempfile
import unittest
from pathlib import Path

import foam
import foam_post
import numpy as np
import trimesh
import tunnel
from geometry import audit


class FoamTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        c = json.loads((tunnel.HERE / "sphere.json").read_text())
        self.case = dict(c, rho=1.23, reference=[0.01, 0, 0])
        self.mesh = trimesh.creation.box(extents=[0.2] * 3)
        self.exterior = self.root / "exterior.npz"
        np.savez(self.exterior, vertices=self.mesh.vertices, faces=self.mesh.faces)
        n = round(c["duration"] / c["dt"])
        data = np.zeros((n, 7))
        data[:, 0] = np.arange(1, n + 1) * c["dt"]
        data[:, 1] = 1
        grids = []
        for i, dx in enumerate(c["grids"]):
            path = self.root / f"grid-{i}" / "loads.csv"
            path.parent.mkdir()
            np.savetxt(path, data, delimiter=",", header="t,Fx,Fy,Fz,Mx,My,Mz")
            grid = dict(dx=dx, steps=n, volume_flux_error=0)
            tunnel.monitor(data[:, 1:], grid, c)
            grids.append(grid)
        self.report = dict(
            case=self.case,
            grids=grids,
            status="screen_pass",
            geometry=dict(exterior=audit(self.mesh)),
            inputs=foam.hashes([self.exterior]),
            outputs=foam.hashes(self.root.glob("grid-*/loads.csv")),
        )
        self.file = self.root / "report.json"
        self.file.write_text(json.dumps(self.report))

    def test_prepare_and_no_overwrite(self):
        out = self.root / "out"
        args = argparse.Namespace(
            output=out,
            archive=self.root,
            model="sst",
            iterations=80,
            window=10,
            report_sha256=foam.digest(self.file),
            prepare=True,
        )
        self.assertEqual(foam.run(args), "prepared")
        with self.assertRaises(FileExistsError):
            foam.run(args)
        for i in range(3):
            folder = out / f"grid-{i}"
            control = (folder / "system/controlDict").read_text()
            self.assertIn("rhoInf 1.23;", control)
            self.assertIn("CofR (0.01 0 0);", control)
            self.assertIn(
                "kOmegaSST", (folder / "constant/turbulenceProperties").read_text()
            )
            block = (folder / "system/blockMeshDict").read_text()
            self.assertEqual(block.count("type symmetryPlane;"), 4)
            for field in ("U", "p", "k", "omega", "nut"):
                self.assertIn(
                    '"side.*" {type symmetryPlane;}', (folder / "0" / field).read_text()
                )
            mesh = (folder / "system/snappyHexMeshDict").read_text()
            self.assertIn("nCellsBetweenLevels 1;", mesh)
            self.assertIn("nSurfaceLayers 3", mesh)

    def test_tampering_and_disks(self):
        with self.assertRaisesRegex(ValueError, "SHA256"):
            foam.archive(self.root, "wrong")
        self.case["disks"] = [{"thrust": 5}]
        self.file.write_text(json.dumps(self.report))
        with self.assertRaisesRegex(ValueError, "disks"):
            foam.archive(self.root)
        self.case["disks"] = []
        self.file.write_text(json.dumps(self.report))
        (self.root / "grid-1/loads.csv").write_text("corrupt")
        with self.assertRaisesRegex(ValueError, "loads.csv"):
            foam.archive(self.root)
        self.exterior.write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "exterior.npz"):
            foam.archive(self.root)

    def test_outputs_and_gates(self):
        def write(name, text):
            p = self.root / name
            p.parent.mkdir(exist_ok=True, parents=True)
            p.write_text(text)

        write("surface.log", "Surface is closed.\nSurface is not self-intersecting")
        write(
            "check.log",
            "Mesh OK.\nNumber of regions: 1 (OK)\n cells: 100\n body 6 8 ok (closed singly connected)",
        )
        write(
            "mesh.log",
            "Snapped mesh :\nAdded 18 out of 18 cells\nFinished meshing without any errors",
        )
        write(
            "solve.log",
            "".join(
                f"Solving for {field}, Initial residual = 1e-7,\n"
                for field in ["Ux", "Uy", "Uz", "p"]
            )
            * 8
            + "End\n",
        )
        post = "postProcessing/"
        for patch, value in [("inlet", -2), ("outlet", 2)]:
            write(
                post + patch + "Flow/0/surfaceFieldValue.dat",
                "".join(f"{i} {value}\n" for i in range(1, 9)),
            )
        header = "#\n# CofR : (0.01 0 0)\n#\n# Time total_x total_y total_z pressure_x pressure_y pressure_z viscous_x viscous_y viscous_z\n"
        for name in ["force", "moment"]:
            rows = "".join(f"{i} 3 0 0 1 0 0 2 0 0\n" for i in range(1, 9))
            write(post + "loads/0/" + name + ".dat", header + rows)

        def analyze(y):
            write(post + "wallUnits/0/yPlus.dat", f"#\n#\n8 body 0.1 {y} 0.2\n")
            return foam_post.analyze(self.root, 8, 2, self.case, "laminar")

        result = analyze(0.4)
        self.assertTrue(result["passed"])
        self.assertEqual(result["window_means"]["viscous"][-1], [2, 0, 0, 2, 0, 0])
        self.assertFalse(analyze(1.1)["passed"])
        # Keep signed lateral loads and off-axis moments, even for symmetric inputs.
        write(
            post + "loads/0/force.dat",
            header + rows.replace("3 0 0 1 0 0", "3 -4 5 1 -4 5"),
        )
        write(
            post + "loads/0/moment.dat",
            header + rows.replace("3 0 0 1 0 0", "3 6 -7 1 6 -7"),
        )
        total = analyze(0.4)["window_means"]["total"][-1]
        self.assertEqual(total, [3, -4, 5, 3, 6, -7])
        write(post + "loads/0/moment.dat", header + rows.replace("3 0 0", "4 0 0"))
        with self.assertRaisesRegex(ValueError, "Inconsistent"):
            analyze(0.4)
        write(post + "loads/0/moment.dat", header + rows.splitlines()[0])
        with self.assertRaisesRegex(ValueError, "incomplete"):
            analyze(0.4)
