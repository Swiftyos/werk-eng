# Enclosed candidate study — not the current artwork

The candidate is a 41.55 mm square centred at (32.5,32.5) mm. Probe centre (41.2,32.5), shifted +1.7 mm in X from Rev A. Preserve the current launch spacing if prototyping: move shield land centre to X44.7, braid start to X43.7, and move the hole in the board, mask, ground clearance and assembly. Do not apply these dimensions to a production build without a real launch and bench tuning. No board or assembly was changed.

## Selection and limits

- trial1: 40.8 mm square, +7 mm probe. Minimum at 1726 MHz, Z ≈ 31.34 + j5.57 Ω there. At 1694 MHz S11 was −4.04 dB. Inverse length scaling suggests ~41.57 mm. Raising probe offset by roughly √(50/31.34) suggests 8.84 mm; selected 8.7 mm for the next full-wave evaluation. This is an estimate, not a substituted result.
- offset87: 41.55 mm, +8.7 mm, 0.84 mm local patch edge cells (one third inside, two thirds outside), three cells in the 1.53 mm core, 30 mm clear air to six further PML cells. +Z boresight, 50 Ω z-directed port on the lower ground and top patch. 1 MHz S11 sampling, not a claim of 1 MHz absolute accuracy. Realized gain uses radiation efficiency and mismatch once; total field, no polarization credit. No link claim without actual noise, bandwidth, source and path data at 8 dB required SNR.
- refined: 0.70 mm edge cells, four through core, reduced local and interior spacing. farther: restore nominal mesh and increase PML standoff to 45 mm. These are independent perturbations; remote geometry stays coarse. Changes to worker count are logged, not physical model differences. Each comparison requires |Δf| ≤ 2 MHz, |ΔS11| ≤ 1 dB, |Δη| ≤ 0.02, and |Δgain| ≤ 0.25 dB both peak and +Z. Each candidate must meet −10 dB at 1694 MHz and minimum within ±5 MHz. No bare comparison or detuning claim.

## Model basis and exclusions

CadQuery 2.8.0 STEP readback via backend/.venv/bin/python and cq.importers.importStep(...).solids().vals() bounding boxes, together with scripts/enclosure.py:155 onward. mm Z-up. Shell −14..212 × −14..79 × 0..24, cavity from generator −2..200 × −2..67 × 3..24, lid Z24..28. PCB 0..65 both axes, Z14..15.6. Solver PEC sheets at inner copper faces 14.035 and 15.565, model gap 8.435; STEP visual overlay Z15.60..15.61 not a second conductor. STEP probe begins around X39.5, current patch X/Y11.5..53.5; candidate edges 11.725..53.275. NESDR metal envelope X96..166, Y22.5..42.5, Z5.5..19.5 and SMA X76..96, Y27..38, Z7..18 modeled as PEC boxes. Coax replaced by PEC return envelope Y31.25..33.75 from Z11.25 extended to ground Z14.035, bonded the entire overlap: not a model of the physical insulated jacket or the detailed solder joint. This can change common-mode currents and pattern. See case.json for omitted screws, supports, seals, cables, mask, antipad and losses. Dry PC and FR4 properties unverified. Do not attribute changes vs older runs solely to mesh: PML, shield and feed changed too.

## Reproduction

Run python3 -B projects/sat_rx_usbc/evidence/rf-edge-20270101T160954Z/check.py from workspace root to check immutable input baselines and summaries. Standalone runs, not adapter results. Each run's command.txt shows generation and solve commands; use a new folder with its case.json and replace the folder argument. After preview inspect model.xml then record a NEW check_inputs.py manifest with the same dependency set, using the new paths. Run --solve with the same interpreter and check the manifest and solver.log again. Previews candidate and air were not solved; fine is an interrupted ten-thread attempt, superseded by identical XML under refined. Only completed, decay-verified runs count. Existing board, CAD, viewer and historical runs have not been updated.

## Result — HOLD for convergence and physical validation

| run | f at minimum, MHz | S11 at 1694, dB | Z at 1694, Ω | radiation efficiency | peak/+Z realized dBi |
|---|---:|---:|---:|---:|---:|
| offset87 |1697|−19.81|44.33 + j7.84|38.78%|1.36 / −0.69|
| refined |1700|−16.73|44.70 + j12.88|38.50%|1.23 / −0.87|
| farther |1697|−19.77|44.34 + j7.90|38.76%|1.36 / −0.68|

Boundary distance passes all gates: 0 MHz, 0.039 dB S11, 0.00012 efficiency, 0.002 dB peak and 0.012 dB +Z. All completed cases reached −70 dB decay. Four completed runs used 163.72 s of engine time, plus ~15 s for interrupted attempt.

Nominal and refined have sampled −10 dB intervals of 1682–1713 and 1685–1716 MHz respectively, with peak radiation toward θ20°, φ180°, not +Z. Integral of realized gain over the sphere divided by 4π ≈0.38373 and 0.37686 vs Prad/Pincident ≈0.38372 and 0.37683. Both target matches pass, but the refined minimum is +6 MHz above target (limit 5). Mesh changes of 3 MHz and 3.09 dB fail the 2 MHz and 1 dB gates. Peak and boresight changes are 0.124 and 0.182 dB and efficiency changes by 0.0028, within study limits. No selection of production dimensions from these screens. Next: converge local grid and feed, evaluate laminate and PC uncertainty and real return geometry, then prototype a length sweep and VNA/over-the-air validation.
