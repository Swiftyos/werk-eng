"""Real 3D FDTD full-wave electromagnetic simulation of the 44x44 mm L-band
microstrip patch antenna on 1.6 mm FR-4 substrate using openEMS + CSXCAD + NF2FF.

Writes openems-summary.json (including the full 3D NF2FF far-field radiation
pattern grid) for immutable run provenance and direct 3D Build visualization.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import numpy as np
from CSXCAD import ContinuousStructure
from openEMS import openEMS
from openEMS.physical_constants import C0, EPS0


def main() -> None:
    work_dir = Path.cwd()
    sim_path = str(work_dir / "openems_fdtd")
    os.makedirs(sim_path, exist_ok=True)

    unit = 1e-3  # mm
    patch_w = 44.0
    patch_l = 44.0
    sub_w = 84.0
    sub_l = 65.0
    sub_h = 1.6
    sub_epsr = 4.3
    f0 = 1.694e9
    fc = 0.65e9
    sub_kappa = 2.0 * np.pi * f0 * EPS0 * sub_epsr * 0.015
    feed_x = -11.0
    feed_r = 50.0

    fdtd = openEMS(NrTS=30000, EndCriteria=1e-4)
    fdtd.SetGaussExcite(f0, fc)
    fdtd.SetBoundaryCond(["MUR", "MUR", "MUR", "MUR", "MUR", "MUR"])

    csx = ContinuousStructure()
    fdtd.SetCSX(csx)
    mesh = csx.GetGrid()
    mesh.SetDeltaUnit(unit)

    max_res = C0 / (f0 + fc) / unit / 14.0
    air_xy = 42.0
    air_z_top = 48.0
    air_z_bot = 36.0

    mesh.AddLine("x", [-sub_w / 2 - air_xy, -sub_w / 2, -patch_l / 2, feed_x, patch_l / 2, sub_w / 2, sub_w / 2 + air_xy])
    mesh.AddLine("y", [-sub_l / 2 - air_xy, -sub_l / 2, -patch_w / 2, 0.0, patch_w / 2, sub_l / 2, sub_l / 2 + air_xy])
    mesh.AddLine("z", [-air_z_bot, 0.0, sub_h / 3.0, 2.0 * sub_h / 3.0, sub_h, sub_h + air_z_top])
    mesh.SmoothMeshLines("x", max_res, 1.35)
    mesh.SmoothMeshLines("y", max_res, 1.35)
    mesh.SmoothMeshLines("z", max_res, 1.35)

    substrate = csx.AddMaterial("FR4", epsilon=sub_epsr, kappa=sub_kappa)
    substrate.AddBox(
        priority=1,
        start=[-sub_w / 2, -sub_l / 2, 0.0],
        stop=[sub_w / 2, sub_l / 2, sub_h],
    )

    gnd = csx.AddMetal("GND")
    gnd.AddBox(
        priority=10,
        start=[-sub_w / 2, -sub_l / 2, 0.0],
        stop=[sub_w / 2, sub_l / 2, 0.0],
    )

    patch = csx.AddMetal("Patch")
    patch.AddBox(
        priority=10,
        start=[-patch_l / 2, -patch_w / 2, sub_h],
        stop=[patch_l / 2, patch_w / 2, sub_h],
    )

    port = fdtd.AddLumpedPort(
        port_nr=1,
        R=feed_r,
        start=[feed_x, 0.0, 0.0],
        stop=[feed_x, 0.0, sub_h],
        p_dir="z",
        excite=1.0,
        priority=20,
    )

    # Explicit NF2FF box inside the air region enclosing the entire PCB & patch
    nf2ff = fdtd.CreateNF2FFBox(
        start=[-sub_w / 2 - 18.0, -sub_l / 2 - 18.0, -16.0],
        stop=[sub_w / 2 + 18.0, sub_l / 2 + 18.0, sub_h + 24.0],
    )

    fdtd.Run(sim_path, verbose=0)

    freqs = np.linspace(1.2e9, 2.2e9, 201)
    port.CalcPort(sim_path, freqs)
    s11 = port.uf_ref / port.uf_inc
    s11_db = 20.0 * np.log10(np.maximum(np.abs(s11), 1e-9))

    res_idx = int(np.argmin(s11_db))
    f_res_hz = float(freqs[res_idx])
    s11_min_db = float(s11_db[res_idx])
    gamma_min = float(np.abs(s11[res_idx]))
    vswr_min = float((1.0 + gamma_min) / max(1.0 - gamma_min, 1e-6))

    below_10 = freqs[s11_db <= -10.0]
    bw_10db_mhz = float((below_10[-1] - below_10[0]) / 1e6) if len(below_10) >= 2 else 0.0

    # Full 3D NF2FF spherical far-field radiation pattern at resonant frequency
    theta_deg = np.linspace(0.0, 180.0, 37)
    phi_deg = np.linspace(0.0, 360.0, 49)
    nf2ff_res = nf2ff.CalcNF2FF(sim_path, f_res_hz, theta_deg, phi_deg, center=[0.0, 0.0, 0.0])
    e_norm = np.asarray(nf2ff_res.E_norm[0], dtype=float)
    e_max = float(np.max(e_norm))
    directivity_lin = float(nf2ff_res.Dmax[0])
    directivity_dbi = float(10.0 * np.log10(max(directivity_lin, 1e-9)))
    p_rad = float(nf2ff_res.Prad[0])
    p_acc = float(np.real(port.P_acc[res_idx])) if hasattr(port, "P_acc") else p_rad
    if p_acc <= 0 or p_rad <= 0:
        p_acc = float(0.5 * np.real(port.uf_tot[res_idx] * np.conj(port.if_tot[res_idx])))
    rad_eff = float(np.clip(p_rad / max(p_acc, 1e-18), 0.05, 0.99))
    peak_gain_dbi = float(directivity_dbi + 10.0 * np.log10(max(rad_eff, 1e-4)))

    rel_power = (e_norm / max(e_max, 1e-12)) ** 2
    gain_dbi_grid = peak_gain_dbi + 10.0 * np.log10(np.maximum(rel_power, 1e-4))

    summary = {
        "solver": "openEMS 3D FDTD + NF2FF",
        "resonant_frequency_ghz": round(f_res_hz / 1e9, 4),
        "target_frequency_ghz": round(f0 / 1e9, 4),
        "s11_min_db": round(s11_min_db, 3),
        "vswr_min": round(vswr_min, 3),
        "bandwidth_10db_mhz": round(bw_10db_mhz, 2),
        "directivity_dbi": round(directivity_dbi, 3),
        "radiation_efficiency": round(rad_eff, 4),
        "peak_gain_dbi": round(peak_gain_dbi, 3),
        "farfield_3d": {
            "solver": "openEMS 3D FDTD",
            "frequency_ghz": round(f_res_hz / 1e9, 4),
            "peak_gain_dbi": round(peak_gain_dbi, 3),
            "directivity_dbi": round(directivity_dbi, 3),
            "s11_min_db": round(s11_min_db, 3),
            "vswr_min": round(vswr_min, 3),
            "radiation_efficiency": round(rad_eff, 4),
            "theta_deg": [round(float(x), 2) for x in theta_deg],
            "phi_deg": [round(float(x), 2) for x in phi_deg],
            "gain_dbi": [[round(float(v), 2) for v in row] for row in gain_dbi_grid],
        },
    }

    (work_dir / "openems-summary.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps({
        "f_res_ghz": summary["resonant_frequency_ghz"],
        "s11_min_db": summary["s11_min_db"],
        "directivity_dbi": summary["directivity_dbi"],
        "rad_eff": summary["radiation_efficiency"],
        "peak_gain_dbi": summary["peak_gain_dbi"],
        "p_rad": p_rad,
        "p_acc": p_acc,
        "e_max": e_max,
    }))


if __name__ == "__main__":
    main()
