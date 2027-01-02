# Rev D | Passive Ku mount — nominal CAD study only

From workspace root run `backend/.venv/bin/python projects/sat_rx_ku/scripts/sat_rx_ku.py` (CadQuery, NumPy, VTK, Pillow). Replaces this study's named STEP/GLB and `evidence/cad_D/{inspection.json,assembly.png}`. The JSON records source/export hashes, contact adjacency, rigid sweep and exact nominal dimensions. Independent CAD generator, not a spine build. Colours distinguish functions, not material certifications.

## Interface

Millimetres, Z up, floor Z=0, az axis through origin. Local mirror z=(x²+y²)/3400, projected circle radius 600 at (0,660), backing displaced −6 in Z. Trimmed quadratic surface, not a spherical approximation. Aperture normal reference +Z. Ø50 horn mouth at (0,0,850), aimed at (0,660,660²/3400). PLL LNB and F jack envelopes only; no mounted IF equipment. Phase centre, illumination and feed physics are not established by CAD.

World point = (0,0,1800) + Rz(az) Rx(90°−el) [local point − (0,660,100)]. GLB nodes have `extras.stage` fixed, fork, or tilt. Export pose 0° az / 60° elevation. Use ±170° az, 30–85° elevation only; no over-the-top tracking. Drive limits are controls requirements, **not** physical stops. At az zero, boresight has negative Y and positive Z. Increasing elevation decreases the X-axis mechanical angle.

## Intended load path and assembly order

1. Anchor the hollow steel pedestal on an engineered foundation (8 × Ø22 through Ø730 foot, Ø630 bolt circle; site anchors and foundation excluded). Bolt geared azimuth bearing to pedestal and welded fork to rotor. Opposing flanges expose screw heads in the outer annular recess; require side-entry torque tooling. Machine the fork bearing seats coaxially after welding.
2. Install commercial hollow-output geared elevation unit on +X and self-aligning idler on −X **before** lifting in the cradle. Both use 6 holes on Ø196, az flanges 8 on Ø394. Representations include bearing/encoder/brake space, not internals or selected products. Clock and independently restrain both axes for assembly and service.
3. Lower welded aluminium cradle between cheeks, support with jig, align and insert Ø70 trunnions from outside through cartridges into 36 mm ears. Nominal shaft/ear and shaft/cartridge interface cylinders coincide by intent. Select positively retained locking bushes or keyed couplings and an axial floating idler, verify transmitted torque, end float and removal clearance; these details are outstanding. Support cradle and withdraw pins **before** removing cartridges. Curved 16 mm saddle webs at X=±280 follow the dish rear. Bond formed conductive reflector in a metrology fixture; zero-gap model needs adhesive allowance and environmental isolation.
4. Insert Ø40 LNB neck from behind into integral collar **before** fitting separate flare from front. Specify bonded or clamped retention, sealing, skew setting and a separable horn before procurement; a one-piece oversize horn/head cannot slide through. Jig the focus, survey boresight, then provide weatherproof RG6 strain relief and two moving service loops. Cable, plug, limit sensors and hard stops are not represented. No cable travel clearance implied.

Fastener sections: 28 M12×40 socket screws with Ø24/13×2.5 washers through 20 mm plates with Ø13.5 holes into nominal Ø12 tapped representations. Head Ø18 gives 2.5 mm radial washer overlap, washer seats 5.25 mm beyond hole. Penetration 17.5 mm; allowing two pitches (3.5 mm) for incomplete threads gives 14 mm usable **if** full-depth tapping is achievable. Blind bottoms 21/22 mm give 3.5/4.5 mm nominal tip gaps. Confirm drill-point allowance, torque, material strength, tolerances, spanner sweep and installation before release. Threads not cut helically.

## Review boundary

| Area | Status and evidence | Next gate |
|---|---|---|
| Electrical | Not applicable to mechanical export. F jack only. | Verify supplier interfaces, protection and moving harness separately. |
| Mechanical | Pass for nominal rigid solids only. `inspection.json`: STEP solids and GLB names checked; per-part mesh bounds within 0.25 mm, common volumes ≤0.001 mm³, contact graph reaches every part. | Check fits, retention, adhesive, tolerances and service access with actual hardware. |
| Manufacture | Unverified. Hollow sections and interfaces represented; welds, anchor loads, material grades, optical form and assembly tolerances not qualified. | DFM review and fixture trial. |
| Simulation | Nominal kinematics only. 56 one-degree samples; see bounds below. No load, stability, wind, tracking-error, RF or thermal validation here. | Size drives and foundation; verify backlash, stiffness, braking, wind stow and emergency stops. |
| Visual | `assembly.png` from GLB geometry, including a separated group view, feed and drive details. Not an assembly sequence. | Inspect in installed viewer; check actual connector and service tooling. |
| Release | **Hold.** Envelope components are not supplier drawings. | Reconcile shared geometry with controls/EM, select hardware and repeat installed checks. |

The whole tilted group stays at least 230.48 mm above the Z=800 bridge at sampled poses (limiting arm, 30°). Except intentional shaft passages, the group stays ≥45.5 mm inside the innermost cheek screw plane (|X|=685.5); shafts have 13 mm radial clearance in Ø96 cheek holes, intentional contact at bearing seats. The upper bridge rotates over a concentric pedestal, so azimuth does not change these gaps. Sampled bounding boxes fit within radius 1269 mm and height 2641 mm, **not** a safety perimeter. Cable wrap, pinch zones, personnel clearances, tool paths and neighbouring structures require separate review.
