# Robotics simulation (MuJoCo) dynamics-only example

This project deliberately has no CAD build source. Its project-owned
`scripts/pendulum.py` receives Pint quantities, converts length and mass explicitly,
and returns MJCF; the generic adapter runs it in a subprocess.

```sh
uv run --package eng-core eng-core run examples/mujoco_pendulum --adapter robotics_sim
```

The run writes `model.mjcf`, `trajectory.json`, `mujoco-report.json`, and an
immutable `run.json` with hashes and requirement evidence. New dynamics
requirements use `adapter: robotics_sim`. MuJoCo is only the downstream
implementation; product names are not public adapter aliases. Untagged
requirements remain geometry-check inputs.
