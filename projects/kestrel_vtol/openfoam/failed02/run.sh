#!/bin/bash
set -e
export WM_PROJECT_DIR=/usr/share/openfoam
blockMesh > block.log 2>&1
snappyHexMesh -overwrite > mesh.log 2>&1
checkMesh > check.log 2>&1
grep 'Mesh OK' check.log
decomposePar > split.log 2>&1
mpirun --allow-run-as-root -np 6 simpleFoam -parallel > solve.log 2>&1
