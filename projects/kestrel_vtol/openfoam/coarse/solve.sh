#!/bin/bash
set -e
export WM_PROJECT_DIR=/usr/share/openfoam
decomposePar > split.log 2>&1
mpirun --allow-run-as-root -np 6 simpleFoam -parallel -noFunctionObjects > solve.log 2>&1
