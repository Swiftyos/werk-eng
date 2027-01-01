import json
import os
import tempfile
import unittest
from pathlib import Path

import experiment
import rotor_experiment as rotor


class ExperimentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.model = Path(tmp.name) / "map.json"
        self.test = Path(tmp.name) / "test.json"
        self.model.write_text(
            json.dumps(
                dict(
                    rotor="bench",
                    radius=0.1,
                    rho=1.2,
                    rpm=2000,
                    inflow=1,
                    calibration_runs=["train"],
                    map=dict(
                        rpm=[1000, 3000],
                        inflow=[0, 2],
                        thrust=[[2, 1], [4, 3]],
                        torque=[[0.1, 0.1], [0.3, 0.3]],
                    ),
                )
            )
        )
        self.card = experiment.run(self.model)
        self.card.update(
            source="synthetic fixture",
            test_run="holdout",
            independent=True,
            uncertainty_basis="synthetic bounds",
            configuration_and_frame="isolated axial",
        )
        for key, m in zip(experiment.ROTOR, [2.5, 0.2], strict=True):
            self.card["channels"][key].update(
                measured=m, measurement_bound=0.01, prediction_bound=0.02, limit=0.04
            )

    def score(self):
        self.test.write_text(json.dumps(self.card))
        return experiment.run(self.model, self.test)

    def test_budget(self):
        self.assertEqual(self.score()["status"], "within_limits")
        self.card["channels"]["torque_Nm"]["measured"] = 0.22
        result = self.score()
        self.assertEqual(result["status"], "unresolved")
        self.assertAlmostEqual(result["results"]["torque_Nm"]["margin"], -0.01)

    def test_independence_and_matching(self):
        for key, value in [
            ("independent", False),
            ("test_run", "train"),
            ("prediction_sha256", "bad"),
            ("conditions", {}),
            ("channels", {}),
        ]:
            old = self.card[key]
            self.card[key] = value
            with self.assertRaises(ValueError):
                self.score()
            self.card[key] = old
        for value in (None, 0, True, float("nan")):
            self.card["channels"]["thrust_N"]["measurement_bound"] = value
            with self.assertRaises(ValueError):
                self.score()

    def test_airframe_channels(self):
        loads = dict.fromkeys(experiment.AIRFRAME, 0.0)
        template = experiment.template({}, loads, "pin")
        card = dict(
            self.card,
            conditions={},
            prediction_sha256="pin",
            channels={
                k: dict(
                    measured=0.0,
                    measurement_bound=0.01,
                    prediction_bound=0.01,
                    limit=0.1,
                )
                for k in loads
            },
        )
        card["channels"]["Mz_Nm"]["measured"] = -0.2
        result = experiment.compare(card, template, loads, [])
        self.assertEqual(result["status"], "unresolved")
        self.assertEqual(result["results"]["Mz_Nm"]["error"], 0.2)

    def test_wrong_uiuc_file(self):
        folder = self.model.parent
        (folder / next(iter(rotor.FILES))).write_text("not measurements")
        with self.assertRaises(ValueError):
            rotor.evaluate(folder)

    @unittest.skipUnless(os.getenv("UIUC_DIR"), "set UIUC_DIR for real rotor data")
    def test_uiuc(self):
        r = rotor.evaluate(Path(os.environ["UIUC_DIR"]))
        self.assertNotIn(r["held_out"], r["calibration"])
        self.assertEqual(len(r["points"]), 14)
        self.assertEqual(r["excluded_J"], [0.113, 0.548, 0.581])
        self.assertAlmostEqual(r["mae"][0], 0.00643487115)
        self.assertAlmostEqual(r["mae"][1], 0.00242114344)
