---
name: calculix-gmsh-fea-playbook
description: Standard playbook for CalculiX + Gmsh structural and thermal FEA: pre-FEA geometry/visual gates, automatic 1D/2D boundary mesh sanitization, C3D10-to-C3D4 volumetric mesh fallback, boundary-condition checks, and evidence-backed safety factors.
---

Follow this playbook whenever setting up or running structural or thermal FEA with CalculiX and Gmsh (`structural_analysis`).

## Prerequisites (do not skip)

1. **Pass geometry and visual gates first**
   - Never spend solver cycles on broken geometry. Confirm `geometry_check` passed (`interference_pair_count == 0`, hollowness verified) and multi-angle renders show clean geometry before meshing.

2. **Volumetric meshing and sanitization**
   - Generate a watertight 3D tetrahedral mesh in Gmsh from the AP242 STEP artifact.
   - Always sanitize the exported Abaqus `.inp` mesh (`sanitize_calculix_inp_mesh`) before running `ccx`:
     - Strip stray 1D/2D boundary element blocks (`T3D2`, `B31`, `CPS3`, `S3`, `S4`, etc.) that cause CalculiX `*SOLID SECTION` or solver failures while preserving `*NODE`, `*NSET`, `*ELSET`, and 3D solid element blocks (`C3D10`, `C3D4`, `C3D8`, `C3D20`).
   - Prefer second-order `C3D10` tetrahedra for accurate bending stress; when thin walls or sliver geometry cause quadratic Jacobian or meshing errors, allow automatic fallback to linear `C3D4` tetrahedra and record `element_order_fallback` and element type in the run summary.

3. **Boundary conditions, loads, and materials**
   - Pull elastic modulus, Poisson's ratio, density, thermal conductivity, and yield strength from the `materials` catalog or explicit project material overrides in `spine.yaml` with Pint units.
   - Constrain all 6 rigid-body degrees of freedom without artificially over-constraining load paths; inspect reaction forces to confirm static equilibrium.
   - Apply worst-case operational and handling loads declared in `spine.yaml` requirements.

4. **Verification and reporting**
   - Evaluate peak von Mises stress against material yield strength (`safety_factor = yield_strength / max_von_mises`) and check peak displacement against functional clearances (e.g. enclosure deflection toward PCB/screen).
   - Inspect mesh quality, element count, and solver exit status in `run.json`; treat non-zero exit codes or missing stress fields as `error`, never `pass`.
