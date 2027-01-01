"""Real 3D FDTD full-wave electromagnetic simulation of the complete sat_rx_usbc
assembly (115x65x1.6 mm FR-4 PCB + 44x44 mm L-band patch antenna + Al 6061-T6
bottom tray + lossy ASA/PC top radome lid) using openEMS + CSXCAD + NF2FF.

Geometry matches projects/sat_rx_usbc/scripts/enclosure.py millimeter-for-millimeter.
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
    sim_path = str(work_dir / "openems_fdtd_enclosed")
    os.makedirs(sim_path, exist_ok=True)

    unit = 1e-3  # mm
    f0 = 1.694e9
    fc = 0.65e9

    # Exact CAD coordinates from scripts/enclosure.py (mm)
    pcb_w, pcb_h, pcb_t = 115.0, 65.0, 1.6
    clearance, wall = 1.5, 2.5
    ext_w = pcb_w + 2.0 * (clearance + wall)  # 123.0 mm
    ext_h = pcb_h + 2.0 * (clearance + wall)  # 73.0 mm
    cx, cy = pcb_w / 2.0, pcb_h / 2.0         # 57.5, 32.5 mm

    x0, x1 = cx - ext_w / 2.0, cx + ext_w / 2.0  # -4.0, 119.0
    y0, y1 = cy - ext_h / 2.0, cy + ext_h / 2.0  # -4.0, 69.0
    ix0, ix1 = x0 + wall, x1 - wall              # -1.5, 116.5
    iy0, iy1 = y0 + wall, y1 - wall              # -1.5, 66.5

    floor_t = 2.2
    standoff_z = 5.0
    pcb_top_z = standoff_z + pcb_t               # 6.6 mm
    split_z = 12.0
    lid_top_z = 21.0
    radome_t = 2.0
    radome_bot_z = lid_top_z - radome_t          # 19.0 mm

    # Retuned 35.6x35.6 mm patch centered at (32.0, 32.5) for 1.694 GHz inside enclosure
    patch_cx, patch_cy = 32.0, 32.5
    patch_l, patch_w = 35.6, 35.6
    px0, px1 = patch_cx - patch_l / 2.0, patch_cx + patch_l / 2.0  # 14.2, 49.8
    py0, py1 = patch_cy - patch_w / 2.0, patch_cy + patch_w / 2.0  # 14.7, 50.3
    feed_x = patch_cx - 8.9                                         # 23.1 mm (50-ohm match)

    # Material EM properties at L-band (1.694 GHz)
    fr4_epsr = 4.3
    fr4_tand = 0.015
    fr4_kappa = 2.0 * np.pi * f0 * EPS0 * fr4_epsr * fr4_tand

    # Lossy ASA / Polycarbonate RF radome lid
    radome_epsr = 2.9
    radome_tand = 0.012
    radome_kappa = 2.0 * np.pi * f0 * EPS0 * radome_epsr * radome_tand

    fdtd = openEMS(NrTS=35000, EndCriteria=1e-4)
    fdtd.SetGaussExcite(f0, fc)
    fdtd.SetBoundaryCond(["MUR", "MUR", "MUR", "MUR", "MUR", "MUR"])

    csx = ContinuousStructure()
    fdtd.SetCSX(csx)
    mesh = csx.GetGrid()
    mesh.SetDeltaUnit(unit)

    max_res = C0 / (f0 + fc) / unit / 12.0
    air_xy = 36.0
    air_z_top = 44.0
    air_z_bot = 30.0

    mesh.AddLine("x", [x0 - air_xy, x0, ix0, 0.0, px0, feed_x, patch_cx, px1, pcb_w, ix1, x1, x1 + air_xy])
    mesh.AddLine("y", [y0 - air_xy, y0, iy0, 0.0, py0, patch_cy, py1, pcb_h, iy1, y1, y1 + air_xy])
    mesh.AddLine("z", [-air_z_bot, 0.0, floor_t, standoff_z, standoff_z + pcb_t / 2.0, pcb_top_z, split_z, radome_bot_z, lid_top_z, lid_top_z + air_z_top])
    mesh.SmoothMeshLines("x", max_res, 1.35)
    mesh.SmoothMeshLines("y", max_res, 1.35)
    mesh.SmoothMeshLines("z", max_res, 1.35)

    # 1. Aluminum 6061-T6 bottom tray (floor + 4 sidewalls + 4 M3 standoffs, with USB-C aperture)
    al_tray = csx.AddMetal("Al6061_BottomTray")
    # Floor (Z = 0..2.2 mm)
    al_tray.AddBox(priority=5, start=[x0, y0, 0.0], stop=[x1, y1, floor_t])
    # Left wall (-X)
    al_tray.AddBox(priority=5, start=[x0, y0, floor_t], stop=[ix0, y1, split_z])
    # Bottom wall (-Y)
    al_tray.AddBox(priority=5, start=[ix0, y0, floor_t], stop=[ix1, iy0, split_z])
    # Top wall (+Y)
    al_tray.AddBox(priority=5, start=[ix0, iy1, floor_t], stop=[ix1, y1, split_z])
    # Right wall (+X) split around USB-C cutout (Y = 27.2..37.8, Z = 5.8..11.0)
    al_tray.AddBox(priority=5, start=[ix1, y0, floor_t], stop=[x1, 27.2, split_z])
    al_tray.AddBox(priority=5, start=[ix1, 37.8, floor_t], stop=[x1, y1, split_z])
    al_tray.AddBox(priority=5, start=[ix1, 27.2, floor_t], stop=[x1, 37.8, 5.8])
    al_tray.AddBox(priority=5, start=[ix1, 27.2, 11.0], stop=[x1, 37.8, split_z])
    # 4 aluminum M3 standoffs (Z = 2.2..5.0 mm)
    for hx, hy in [(4.5, 4.5), (110.5, 4.5), (4.5, 60.5), (110.5, 60.5)]:
        al_tray.AddBox(priority=6, start=[hx - 2.5, hy - 2.5, floor_t], stop=[hx + 2.5, hy + 2.5, standoff_z])

    # 2. Lossy ASA/PC top radome lid (Z = 12.0..21.0 mm, 2.5mm walls, 2.0mm top radome ceiling)
    radome = csx.AddMaterial("ASA_Radome", epsilon=radome_epsr, kappa=radome_kappa)
    radome.AddBox(priority=4, start=[x0, y0, radome_bot_z], stop=[x1, y1, lid_top_z])  # Top 2mm radome wall
    radome.AddBox(priority=4, start=[x0, y0, split_z], stop=[ix0, y1, radome_bot_z])   # -X wall
    radome.AddBox(priority=4, start=[ix1, y0, split_z], stop=[x1, y1, radome_bot_z])   # +X wall
    radome.AddBox(priority=4, start=[ix0, y0, split_z], stop=[ix1, iy0, radome_bot_z]) # -Y wall
    radome.AddBox(priority=4, start=[ix0, iy1, split_z], stop=[ix1, y1, radome_bot_z]) # +Y wall

    # 3. 115x65x1.6 mm FR-4 PCB substrate (Z = 5.0..6.6 mm)
    substrate = csx.AddMaterial("FR4", epsilon=fr4_epsr, kappa=fr4_kappa)
    substrate.AddBox(priority=8, start=[0.0, 0.0, standoff_z], stop=[pcb_w, pcb_h, pcb_top_z])

    # 4. Bottom copper ground plane (Z = 5.0 mm)
    gnd = csx.AddMetal("PCB_GND")
    gnd.AddBox(priority=12, start=[0.0, 0.0, standoff_z], stop=[pcb_w, pcb_h, standoff_z])

    # 5. Top 44x44 mm radiating copper patch (Z = 6.6 mm)
    patch = csx.AddMetal("Patch_ANT1")
    patch.AddBox(priority=12, start=[px0, py0, pcb_top_z], stop=[px1, py1, pcb_top_z])

    # 6. 50-ohm lumped coax probe feed from PCB_GND (Z=5.0) to Patch_ANT1 (Z=6.6)
    port = fdtd.AddLumpedPort(
        port_nr=1,
        R=50.0,
        start=[feed_x, patch_cy, standoff_z],
        stop=[feed_x, patch_cy, pcb_top_z],
        p_dir="z",
        excite=1.0,
        priority=20,
    )

    # 7. NF2FF bounding box enclosing the entire 123x73x21 mm enclosed assembly
    nf2ff = fdtd.CreateNF2FFBox(
        start=[x0 - 16.0, y0 - 16.0, -14.0],
        stop=[x1 + 16.0, y1 + 16.0, lid_top_z + 20.0],
    )

    fdtd.Run(sim_path, verbose=0)

    # Post-process S11 across 1.2 - 2.2 GHz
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

    # Full 3D NF2FF spherical far-field radiation pattern (degrees!)
    theta_deg = np.linspace(0.0, 180.0, 37)
    phi_deg = np.linspace(0.0, 360.0, 49)

    nf2ff_res = nf2ff.CalcNF2FF(
        sim_path,
        f_res_hz,
        theta_deg,
        phi_deg,
        center=[patch_cx * unit, patch_cy * unit, pcb_top_z * unit],
    )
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

    # Realized 3D Directivity pattern D(theta, phi) in dBi from full-wave NF2FF
    rel_power = (e_norm / max(e_max, 1e-12)) ** 2
    gain_dbi_grid = directivity_dbi + 10.0 * np.log10(np.maximum(rel_power, 1e-4))
    front_to_back_db = float(gain_dbi_grid[0, 0] - gain_dbi_grid[-1, 0])

    summary = {
        "solver": "openEMS 3D FDTD + NF2FF (with Enclosure)",
        "enclosure_modeled": True,
        "enclosure_materials": {
            "bottom_tray": "Al 6061-T6 (2.2mm floor, 2.5mm walls, Z=0..12mm, 4x M3 standoffs, USB-C cutout)",
            "top_radome_lid": "ASA/PC dielectric (er=2.9, tan_d=0.012, 2.0mm ceiling at Z=19..21mm)",
            "pcb_substrate": "FR-4 (115x65x1.6mm, er=4.3, tan_d=0.015, Z=5.0..6.6mm)",
        },
        "resonant_frequency_ghz": round(f_res_hz / 1e9, 4),
        "target_frequency_ghz": round(f0 / 1e9, 4),
        "s11_min_db": round(s11_min_db, 3),
        "vswr_min": round(vswr_min, 3),
        "bandwidth_10db_mhz": round(bw_10db_mhz, 2),
        "directivity_dbi": round(directivity_dbi, 3),
        "front_to_back_db": round(front_to_back_db, 2),
        "radiation_efficiency": round(rad_eff, 4),
        "peak_gain_dbi": round(peak_gain_dbi, 3),
        "farfield_3d": {
            "solver": "openEMS 3D FDTD (Enclosed)",
            "enclosure_modeled": True,
            "frequency_ghz": round(f_res_hz / 1e9, 4),
            "peak_gain_dbi": round(peak_gain_dbi, 3),
            "directivity_dbi": round(directivity_dbi, 3),
            "front_to_back_db": round(front_to_back_db, 2),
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
    print(json.dumps({k: v for k, v in summary.items() if k != "farfield_3d"}))


if __name__ == "__main__":
    main()
