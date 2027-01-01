# Reproduction in a fresh, separate copy

Use a new directory next to the same `artifacts/` and copy `surface.py setup.py run.sh solve.sh integrate.py` there. Also copy those four non-surface files from `coarse/` into a fresh `coarse/` subdirectory. Do not rerun in archived cases. From the fresh directory on arm64, run:

```sh
uv run --no-project --with trimesh==5.2.6 --with scipy python surface.py
python3 setup.py
(cd coarse && python3 setup.py && ln -s ../../constant/triSurface constant/triSurface)
docker run --rm -v "$PWD":/work -w /work python:3.10-slim-trixie bash -ec '
 apt-get update
 apt-get install -y --no-install-recommends openfoam=1912.200626-3+b1
 bash run.sh
 cd coarse
 bash run.sh'
python3 integrate.py
(cd coarse && python3 integrate.py)
```

Host integration used NumPy 2.1.2. `versions` records the original cached python:3.10-slim Debian Trixie image ID and surface converter versions. For audited reruns create new checker manifests before solving and verify them afterwards; preserve the archived originals. Results are distributed OpenFOAM fields at 20-step intervals. The package includes `reconstructPar` for optional reassembly in a copy. OF01 failed parsing missing disabled-stage dictionary entries. OF02 generated the fine volume mesh but lacked Scotch. OF03 used simple decomposition but the packaged runtime function-object stream failed at startup. OF04 retained that decomposition and ran with function objects disabled; use only the final run scripts. No integrated viscous loads were produced.
