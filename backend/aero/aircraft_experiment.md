# Aircraft measurement benchmark: NASA CRM, NTF test 197 run 103

This is a test of **interpolation within one measured polar**, not a CFD solve or
validation of a different aircraft. No aerodynamic acceptance limit is assumed.

## Reproduce from the repository root (Python 3.10+, standard library)

```sh
out=$(mktemp -d)
export NTF197_ZIP="$out/NTF197Data.zip"
curl -fLsS https://commonresearchmodel.larc.nasa.gov/wp-content/uploads/sites/7/2017/06/NTF197Data.zip -o "$NTF197_ZIP"
script=backend/aero/aircraft_experiment.py
python "$script" "$NTF197_ZIP" > "$out/result.json"
python -m unittest discover -s backend/aero -p test_aircraft_experiment.py -v
```

The script only reads local files. Use the original zip, not a repacked copy.
[NASA's experimental results](https://commonresearchmodel.larc.nasa.gov/experimental-data/)
identify it as first-entry National Transonic Facility force and moment data.
SHA-256 pins (raw bytes):

- `NTF197Data.zip`: `6f2ef0d10c4e2f1b037461f874ed7f055d39ccab6985e331e45d7146da1ca95d`
- `ClassicalCorr/t197R103.csv`: `890e49fac4f72e7714fe00442b5dc343c2a2ece80dae809bd10e96b87d80a333`

The archive's `ClassicalCorr/CRM NTF Test 197 Run Log.xls`, sheets `Runs`
and `Variable Name Defs`, identifies series 4, configuration 3 (wing, body,
horizontal tail at 0°, trips off), nominal Mach 0.70, chord Reynolds number
19.8 million and temperature −182 °F. Use `WCALPHA` (degrees), `WCMACH`,
`WCQFT` (dynamic pressure, lbf/ft²), `WCCLC`, `WCCDC`, `WCCMC` (lift, drag,
pitching moment) with **classical wall corrections**, not the similarly named
uncorrected columns. `CREYN` is the published chord Reynolds number in millions,
not recomputed at corrected Mach. The [NASA model description](https://commonresearchmodel.larc.nasa.gov/home-2/high-speed-crm/experimental-approach/model-description/)
gives S = 3.011 ft², mean chord 7.447 in, moment center MS 35.799 in,
WL 4.805 in. Preserve the published coefficient signs and center; no CG shift.

## Result and limitations

Use all 25 points in acquisition order (corrected incidence −2.90038° to
7.70936°). Retain 13 even point IDs 1322–1346. Predict each odd point
1323–1345 by linear interpolation between its two retained neighbors at its
actual corrected angle. No smoothing, extrapolation or use of withheld loads.
Unweighted dimensionless errors on 12 withheld points, predicted minus measured:

| Component | Mean signed | Mean absolute | RMS | Peak absolute |
|---|---:|---:|---:|---:|
| CL | −0.000389184 | 0.000470924 | 0.000709026 | 0.001939530 |
| CD | +0.000290924 | 0.000290924 | 0.000419098 | 0.000902961 |
| Cm | +0.000439680 | 0.000842401 | 0.001255918 | 0.002603954 |

This split tests local reconstruction, not independent-run generalization.
The baseline ignores small variations in Mach (0.699936–0.702253), Re and q;
its errors also reflect experimental variation and are not uncertainty bounds.

## Compare independent predictions

```sh
python "$script" "$NTF197_ZIP" --template > "$out/predictions.json"
# Supply method/run identifier and all null coefficients, then:
python "$script" "$NTF197_ZIP" --predictions "$out/predictions.json" > "$out/comparison.json"
```

Use predictions produced without fitting to the withheld data. Preserve the
exact template metadata and order. Each point must match the specified ID,
angle, Mach, Re and q; rounded conditions, a different reference, missing or
extra fields, duplicate keys and nonfinite coefficients are rejected. Use the
same NTF force and moment conventions, including correction basis, rather than
substituting body-axis forces or moments about another point. JSON includes the
prediction file digest, per-point residuals and separate aggregate metrics.
The adapter checks declarations, not the actual run setup or independence.
Review geometry, support, transition, tunnel corrections, normalization,
uncertainty and solver provenance separately before drawing physical conclusions.
