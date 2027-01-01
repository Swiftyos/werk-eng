import json
import os
import tempfile
import unittest
from pathlib import Path

import aircraft_experiment as crm


class AircraftTests(unittest.TestCase):
    def setUp(self):
        self.target = dict(
            point=1,
            alpha_deg=1,
            mach=0.7,
            re_c_million=20,
            q_psf=1700,
            CL=100,
            CD=100,
            Cm=100,
        )
        self.held = [self.target]
        self.doc = crm.template(self.held)
        self.doc["method"] = "synthetic parser test"
        self.doc["points"][0].update(CL=1, CD=0.01, Cm=-0.1)

    def test_uneven_spacing_no_leakage(self):
        records = [
            dict(alpha_deg=0, CL=0, CD=0, Cm=0),
            self.target,
            dict(alpha_deg=4, CL=4, CD=8, Cm=-4),
        ]
        pred = crm.interpolate(records)
        self.assertEqual(pred, [dict(CL=1, CD=2, Cm=-1)])
        self.assertEqual(crm.score(self.held, pred)["metrics"]["Cm"]["bias"], -101)

    def test_prediction_contract(self):
        self.assertEqual(crm.external(json.dumps(self.doc), self.held), self.doc)
        for k in crm.CONDITIONS:
            with self.subTest(field=k), self.assertRaises(ValueError):
                row = {**self.doc["points"][0], k: self.target[k] + 0.00001}
                crm.external(json.dumps(dict(self.doc, points=[row])), self.held)
        for patch in [
            dict(case=dict(crm.CASE, trips="on")),
            dict(case=dict(crm.CASE, tail_deg=False)),
            dict(method=""),
            dict(points=[]),
            dict(points=self.doc["points"] * 2),
        ]:
            with self.assertRaises(ValueError):
                crm.external(json.dumps({**self.doc, **patch}), self.held)
        for value in (True, "1", None, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self.doc["points"][0]["CD"] = value
                crm.external(json.dumps(self.doc), self.held)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            crm.external('{"case":0,"case":1}', self.held)

    def test_wrong_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.zip"
            path.write_bytes(b"wrong")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                crm.measurements(path)

    @unittest.skipUnless(
        os.getenv("NTF197_ZIP"), "set NTF197_ZIP for NASA integration test"
    )
    def test_nasa(self):
        rows = crm.measurements(os.environ["NTF197_ZIP"])
        held = rows[1::2]
        self.assertEqual([r["point"] for r in held], list(range(1323, 1346, 2)))
        self.assertEqual(held[0]["CL"], -0.103493)
        pred = crm.interpolate(rows)
        doc = crm.template(held)
        doc["method"] = "baseline round trip, not independent"
        for row, values in zip(doc["points"], pred, strict=True):
            row.update(values)
        supplied = crm.external(json.dumps(doc), held)
        stats = crm.score(held, supplied["points"])["metrics"]
        for k, expected in dict(
            CL=0.000709026223, CD=0.000419098458, Cm=0.001255918389
        ).items():
            self.assertAlmostEqual(stats[k]["rmse"], expected, places=11)
        doc["points"].reverse()
        with self.assertRaises(ValueError):
            crm.external(json.dumps(doc), held)
