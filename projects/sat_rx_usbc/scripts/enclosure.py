"""Parametric mechanical enclosure + internal PCB assembly for sat_rx_usbc.

KiCad coordinates (Y down) match electronics/sat_rx_usbc.kicad_pcb (115 x 65 x 1.6 mm):
- Board origin: (0, 0) to (115, 65) in XY, seated on standoffs at Z = 5.0..6.6 mm
- M3 mounting holes: (4.5, 4.5), (110.5, 4.5), (4.5, 60.5), (110.5, 60.5)
- Integrated 35.6x35.6 mm L-band patch antenna: centered at (32.0, 32.5)
- USB-C receptacle J1: right edge at (111.325, 32.5)
- SMA RF test port J2: (69.0, 11.0)
"""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path
import cadquery as cq

# Shared mechanical & PCB coordinate constants (mm)
PCB_W = 115.0
PCB_H = 65.0
PCB_T = 1.6
CLEARANCE = 1.5
WALL = 2.5
EXT_W = PCB_W + 2 * (CLEARANCE + WALL)   # 123.0 mm
EXT_H = PCB_H + 2 * (CLEARANCE + WALL)   # 73.0 mm
CX = PCB_W / 2.0                          # 57.5 mm
CY = PCB_H / 2.0                          # 32.5 mm

STANDOFF_Z = 5.0
SPLIT_Z = 12.0
LID_TOP_Z = 21.0
# KiCad uses a top-left origin; CadQuery uses a bottom-left origin.
def board_xy(x: float, y: float) -> tuple[float, float]:
    return x, PCB_H - y


MOUNT_HOLES = [board_xy(x, y) for y in (4.5, 60.5) for x in (4.5, 110.5)]
SMA_XY = board_xy(69.0, 11.0)
LED_Y = board_xy(94.0, 55.0)[1]
USB_XY = board_xy(111.325, 32.5)
PATCH_XY = board_xy(32.0, 32.5)


# A recessed face hides the PCB without forcing a plug through 4 mm of wall.
# Datum: USB4105 metal mouth at the board edge, centre 1.73 above PCB top.
USB_AXIS_Z = STANDOFF_Z + PCB_T + 1.73
USB_FACE_X = PCB_W + 0.8


def usb_profile(x: float, width: float, height: float, radius: float,
                depth: float) -> cq.Workplane:
    return (cq.Workplane("YZ").workplane(offset=x)
            .center(USB_XY[1], USB_AXIS_Z).rect(width, height).extrude(depth)
            .edges("|X").fillet(radius))


def usb_pocket() -> cq.Workplane:
    # Overmould relief across both halves, with a small lead-in at the rim.
    outside = CX + EXT_W / 2.0
    pocket = usb_profile(USB_FACE_X, 14.0, 8.2, 2.5, outside - USB_FACE_X + 1.0)
    rim = usb_profile(outside - 0.3, 14.6, 8.8, 2.8, 1.0)
    return pocket.union(rim.faces("<X").edges().chamfer(0.3))


def make_bottom_shell() -> cq.Workplane:
    # Outer rounded box from Z = 0..SPLIT_Z
    outer = (
        cq.Workplane("XY")
        .center(CX, CY)
        .rect(EXT_W, EXT_H)
        .extrude(SPLIT_Z)
        .edges("|Z")
        .fillet(4.0)
    )
    # Hollow interior cavity leaving WALL on sides and 2.2mm floor
    cavity = (
        cq.Workplane("XY")
        .workplane(offset=2.2)
        .center(CX, CY)
        .rect(EXT_W - 2 * WALL, EXT_H - 2 * WALL)
        .extrude(SPLIT_Z)
        .edges("|Z")
        .fillet(2.0)
    )
    shell = outer.cut(cavity)

    # Add 4 internal M3 standoffs up to STANDOFF_Z
    for hx, hy in MOUNT_HOLES:
        boss = (
            cq.Workplane("XY")
            .workplane(offset=2.0)
            .center(hx, hy)
            .circle(3.4)
            .extrude(STANDOFF_Z - 2.0)
        )
        bore = (
            cq.Workplane("XY")
            .workplane(offset=1.5)
            .center(hx, hy)
            .circle(1.6)
            .extrude(STANDOFF_Z)
        )
        shell = shell.union(boss).cut(bore)

    # Keep the bezel below the lid split. Leave 0.2 mm behind the face
    # for board insertion and 0.6 mm of material around the capsule slot.
    bezel = usb_profile(PCB_W + 0.2, 17.0, 10.5, 3.0, CLEARANCE)
    bezel = bezel.cut(cq.Workplane("XY").workplane(offset=SPLIT_Z)
                      .center(PCB_W, CY).rect(10, 25).extrude(5))
    slot = usb_profile(PCB_W, 9.6, 3.9, 1.85, 2.0)
    shell = shell.union(bezel).cut(usb_pocket()).cut(slot)

    # LED light-pipe hole on right wall aligned with LED1
    led_cut = (
        cq.Workplane("YZ")
        .workplane(offset=CX + EXT_W / 2.0 - 4.0)
        .center(LED_Y, STANDOFF_Z + PCB_T + 1.8)
        .circle(1.4)
        .extrude(8.0)
    )
    shell = shell.cut(led_cut)
    return shell


def make_radome_lid() -> cq.Workplane:
    lid_h = LID_TOP_Z - SPLIT_Z
    outer = (
        cq.Workplane("XY")
        .workplane(offset=SPLIT_Z)
        .center(CX, CY)
        .rect(EXT_W, EXT_H)
        .extrude(lid_h)
        .edges("|Z")
        .fillet(4.0)
    )
    # Hollow interior leaving 2.0mm RF-transparent radome top wall
    cavity = (
        cq.Workplane("XY")
        .workplane(offset=SPLIT_Z - 0.5)
        .center(CX, CY)
        .rect(EXT_W - 2 * WALL, EXT_H - 2 * WALL)
        .extrude(lid_h - 1.5)
        .edges("|Z")
        .fillet(2.0)
    )
    # Continue the recessed face above the split so the pocket has no
    # open slit into the case along its top edge.
    upper_bezel = (cq.Workplane("XY").workplane(offset=SPLIT_Z)
                   .center(PCB_W + 0.2 + CLEARANCE / 2, USB_XY[1])
                   .rect(CLEARANCE, 17.0).extrude(1.8))
    lid = outer.cut(cavity).union(upper_bezel).cut(usb_pocket())

    # Subtle raised radome panel over the 35.6x35.6mm patch antenna (x=32, y=32.5)
    radome_cap = (
        cq.Workplane("XY")
        .workplane(offset=LID_TOP_Z - 0.2)
        .center(*PATCH_XY)
        .rect(50.0, 50.0)
        .extrude(1.4)
        .edges("|Z")
        .fillet(3.0)
    )
    lid = lid.union(radome_cap)

    # J2 shoulder Z=8.905, first thread ~10.86, tip 15.455 mm.
    # Recess only the coupling nut, preserving the antenna's radome spacing.
    seat_z = 9.6
    well_bottom = seat_z - 1.2

    # Clear the 6.35 mm square SMA shoulder even at its corners.
    def port_cylinder(radius: float, z: float) -> cq.Workplane:
        return (cq.Workplane("XY").workplane(offset=z).center(*SMA_XY)
                .circle(radius).extrude(LID_TOP_Z - z))

    lid = lid.union(port_cylinder(10.0, well_bottom))
    lid = lid.cut(port_cylinder(8.0, seat_z))
    lid = lid.cut(port_cylinder(5.1, well_bottom - 0.5))

    # 4 corner M3 through-holes + countersinks
    for hx, hy in MOUNT_HOLES:
        thru = (
            cq.Workplane("XY")
            .workplane(offset=SPLIT_Z - 1.0)
            .center(hx, hy)
            .circle(1.7)
            .extrude(lid_h + 3.0)
        )
        csink = (
            cq.Workplane("XY")
            .workplane(offset=LID_TOP_Z - 2.6)
            .center(hx, hy)
            .circle(3.1)
            .extrude(4.0)
        )
        lid = lid.cut(thru).cut(csink)
    return lid


def make_pcb_board() -> cq.Workplane:
    pcb = (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z)
        .center(CX, CY)
        .rect(PCB_W, PCB_H)
        .extrude(PCB_T)
    )
    for hx, hy in MOUNT_HOLES:
        hole = (
            cq.Workplane("XY")
            .workplane(offset=STANDOFF_Z - 0.5)
            .center(hx, hy)
            .circle(1.6)
            .extrude(PCB_T + 1.0)
        )
        pcb = pcb.cut(hole)
    return pcb


def make_patch_antenna() -> cq.Workplane:
    patch = (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z + PCB_T)
        .center(*PATCH_XY)
        .rect(35.6, 35.6)
        .extrude(0.25)
    )
    feed = (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z + PCB_T)
        .center(56.5, 32.5)
        .rect(6.0, 1.8)
        .extrude(0.25)
    )
    return patch.union(feed)


def make_usbc_receptacle() -> cq.Workplane:
    return (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z + PCB_T)
        .center(*USB_XY)
        .rect(7.6, 9.0)
        .extrude(3.2)
    )


def make_sma_connector() -> cq.Workplane:
    base = (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z + PCB_T)
        .center(*SMA_XY)
        .rect(6.4, 6.4)
        .extrude(2.2)
    )
    barrel = (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z + PCB_T + 2.2)
        .center(*SMA_XY)
        .circle(3.1)
        .extrude(11.0)
    )
    return base.union(barrel)


def make_m3_screw(hx: float, hy: float) -> cq.Workplane:
    shank = (
        cq.Workplane("XY")
        .workplane(offset=STANDOFF_Z + 1.0)
        .center(hx, hy)
        .circle(1.45)
        .extrude(LID_TOP_Z - STANDOFF_Z - 3.2)
    )
    head = (
        cq.Workplane("XY")
        .workplane(offset=LID_TOP_Z - 2.4)
        .center(hx, hy)
        .circle(2.75)
        .extrude(2.4)
    )
    return shank.union(head)


def export_multi_part_glb(parts: list[tuple[str, cq.Workplane, tuple[float, float, float, float], float, float]], out_path: Path) -> None:
    """Export named CadQuery solids into a single multi-part binary glTF (.glb) in meters (Y-up/Z-up compatible)."""
    MM = 0.001
    bin_chunks: list[bytes] = []
    bin_offset = 0
    buffer_views: list[dict] = []
    accessors: list[dict] = []
    materials: list[dict] = []
    meshes: list[dict] = []
    nodes: list[dict] = []

    def push_buf(data: bytes, target: int | None = None) -> int:
        nonlocal bin_offset
        pad = (4 - (bin_offset % 4)) % 4
        if pad:
            bin_chunks.append(b"\x00" * pad)
            bin_offset += pad
        bv_idx = len(buffer_views)
        bv = {"buffer": 0, "byteOffset": bin_offset, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        buffer_views.append(bv)
        bin_chunks.append(data)
        bin_offset += len(data)
        return bv_idx

    for name, wp, rgba, metallic, roughness in parts:
        shape = wp.val()
        verts, tris = shape.tessellate(0.15)
        # Convert mm -> meters and center around XY origin
        pos_floats: list[float] = []
        min_v = [1e9, 1e9, 1e9]
        max_v = [-1e9, -1e9, -1e9]
        for v in verts:
            x = (v.x - CX) * MM
            y = (v.y - CY) * MM
            z = v.z * MM
            pos_floats.extend([x, y, z])
            min_v[0], max_v[0] = min(min_v[0], x), max(max_v[0], x)
            min_v[1], max_v[1] = min(min_v[1], y), max(max_v[1], y)
            min_v[2], max_v[2] = min(min_v[2], z), max(max_v[2], z)

        idx_ints: list[int] = []
        for a, b, c in tris:
            idx_ints.extend([a, b, c])

        pos_bytes = struct.pack(f"<{len(pos_floats)}f", *pos_floats)
        idx_bytes = struct.pack(f"<{len(idx_ints)}I", *idx_ints)

        pos_bv = push_buf(pos_bytes, 34962)
        idx_bv = push_buf(idx_bytes, 34963)

        pos_acc = len(accessors)
        accessors.append({
            "bufferView": pos_bv,
            "componentType": 5126,
            "count": len(verts),
            "type": "VEC3",
            "min": min_v,
            "max": max_v,
        })
        idx_acc = len(accessors)
        accessors.append({
            "bufferView": idx_bv,
            "componentType": 5125,
            "count": len(idx_ints),
            "type": "SCALAR",
        })

        mat_idx = len(materials)
        mat_def = {
            "name": f"mat_{name}",
            "pbrMetallicRoughness": {
                "baseColorFactor": list(rgba),
                "metallicFactor": metallic,
                "roughnessFactor": roughness,
            },
            "doubleSided": True,
        }
        if rgba[3] < 0.99:
            mat_def["alphaMode"] = "BLEND"
        materials.append(mat_def)

        mesh_idx = len(meshes)
        meshes.append({
            "name": name,
            "primitives": [{
                "attributes": {"POSITION": pos_acc},
                "indices": idx_acc,
                "material": mat_idx,
            }],
        })
        nodes.append({"name": name, "mesh": mesh_idx})

    bin_data = b"".join(bin_chunks)
    pad = (4 - (len(bin_data) % 4)) % 4
    if pad:
        bin_data += b"\x00" * pad

    gltf = {
        "asset": {"version": "2.0", "generator": "werk-eng-cadquery"},
        "scene": 0,
        "scenes": [{"name": "sat_rx_enclosure", "nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": materials,
        "buffers": [{"byteLength": len(bin_data)}],
        "bufferViews": buffer_views,
        "accessors": accessors,
    }
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jpad = (4 - (len(json_bytes) % 4)) % 4
    if jpad:
        json_bytes += b" " * jpad

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_data)
    glb = (
        struct.pack("<4sII", b"glTF", 2, total_len)
        + struct.pack("<I4s", len(json_bytes), b"JSON")
        + json_bytes
        + struct.pack("<I4s", len(bin_data), b"BIN\x00")
        + bin_data
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(glb)


def merge_kicad_pcb_glb(enc_glb_path: Path, kicad_glb_path: Path) -> None:
    """Merge KiCad's exported 3D PCB GLB (real 3D component models, copper tracks,
    pads, vias, solder mask, and white silkscreen labels) into the enclosure GLB."""
    def unpack_glb(p: Path):
        raw = p.read_bytes()
        jlen, _ = struct.unpack_from("<II", raw, 12)
        gltf = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
        boff = 20 + jlen
        blen, _ = struct.unpack_from("<II", raw, boff)
        return gltf, raw[boff + 8 : boff + 8 + blen]

    g1, b1 = unpack_glb(enc_glb_path)
    g2, b2 = unpack_glb(kicad_glb_path)

    if len(b1) % 4:
        b1 += b"\x00" * (4 - (len(b1) % 4))
    b_off = len(b1)
    merged_bin = b1 + b2
    if len(merged_bin) % 4:
        merged_bin += b"\x00" * (4 - (len(merged_bin) % 4))

    bv_off = len(g1.get("bufferViews", []))
    acc_off = len(g1.get("accessors", []))
    mat_off = len(g1.get("materials", []))
    mesh_off = len(g1.get("meshes", []))
    node_off = len(g1.get("nodes", []))
    tex_off = len(g1.get("textures", []))
    img_off = len(g1.get("images", []))
    samp_off = len(g1.get("samplers", []))

    for bv in g2.get("bufferViews", []):
        nbv = dict(bv)
        nbv["buffer"] = 0
        nbv["byteOffset"] = int(nbv.get("byteOffset", 0)) + b_off
        g1.setdefault("bufferViews", []).append(nbv)
    for acc in g2.get("accessors", []):
        nacc = dict(acc)
        if "bufferView" in nacc:
            nacc["bufferView"] += bv_off
        g1.setdefault("accessors", []).append(nacc)
    for img in g2.get("images", []):
        nimg = dict(img)
        if "bufferView" in nimg:
            nimg["bufferView"] += bv_off
        g1.setdefault("images", []).append(nimg)
    for samp in g2.get("samplers", []):
        g1.setdefault("samplers", []).append(dict(samp))
    for tex in g2.get("textures", []):
        ntex = dict(tex)
        if "source" in ntex:
            ntex["source"] += img_off
        if "sampler" in ntex:
            ntex["sampler"] += samp_off
        g1.setdefault("textures", []).append(ntex)

    def remap_tex(obj):
        if isinstance(obj, dict):
            return {k: (v + tex_off if k == "index" and isinstance(v, int) else remap_tex(v)) for k, v in obj.items()}
        if isinstance(obj, list):
            return [remap_tex(x) for x in obj]
        return obj

    for mat in g2.get("materials", []):
        g1.setdefault("materials", []).append(remap_tex(mat))
    for msh in g2.get("meshes", []):
        nmsh = dict(msh)
        prims = []
        for prim in msh.get("primitives", []):
            np_ = dict(prim)
            if "attributes" in np_:
                np_["attributes"] = {k: v + acc_off for k, v in np_["attributes"].items()}
            if "indices" in np_:
                np_["indices"] += acc_off
            if "material" in np_:
                np_["material"] += mat_off
            prims.append(np_)
        nmsh["primitives"] = prims
        g1.setdefault("meshes", []).append(nmsh)
    for nd in g2.get("nodes", []):
        nnd = dict(nd)
        if "mesh" in nnd:
            nnd["mesh"] += mesh_off
        if "children" in nnd:
            nnd["children"] = [c + node_off for c in nnd["children"]]
        g1.setdefault("nodes", []).append(nnd)

    wrapper_idx = len(g1["nodes"])
    g1["nodes"].append({
        "name": "kicad_populated_pcb",
        "children": [r + node_off for r in g2["scenes"][0]["nodes"]],
        # KiCad 10 exports the substrate bottom at zero, not the mid-plane.
        "translation": [-CX * 1e-3, CY * 1e-3, STANDOFF_Z * 1e-3],
        "rotation": [0.7071067811865475, 0.0, 0.0, 0.7071067811865476],
    })
    g1["scenes"][0]["nodes"].append(wrapper_idx)
    g1["buffers"] = [{"byteLength": len(merged_bin)}]

    jbytes = json.dumps(g1, separators=(",", ":")).encode("utf-8")
    if len(jbytes) % 4:
        jbytes += b" " * (4 - (len(jbytes) % 4))
    total_len = 12 + 8 + len(jbytes) + 8 + len(merged_bin)
    enc_glb_path.write_bytes(
        struct.pack("<4sII", b"glTF", 2, total_len)
        + struct.pack("<I4s", len(jbytes), b"JSON")
        + jbytes
        + struct.pack("<I4s", len(merged_bin), b"BIN\x00")
        + merged_bin
    )


def main() -> None:
    proj = Path(__file__).resolve().parents[1]
    out_dir = proj / "artifacts" / "latest"
    out_dir.mkdir(parents=True, exist_ok=True)

    pcb_file = proj / "electronics" / "sat_rx_usbc.kicad_pcb"
    kicad_cli = shutil.which("kicad-cli")
    kicad_glb_tmp = None
    if kicad_cli and pcb_file.is_file():
        tmp_dir = Path(tempfile.mkdtemp(prefix="sat_rx_pcb_glb_"))
        cand = tmp_dir / "pcb.glb"
        models_dir = "/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels"
        r = subprocess.run(
            [
                kicad_cli, "pcb", "export", "glb",
                "-o", str(cand),
                "-D", f"KICAD8_3DMODEL_DIR={models_dir}",
                "-D", f"KICAD9_3DMODEL_DIR={models_dir}",
                "--include-tracks", "--include-pads", "--include-zones",
                "--include-silkscreen", "--include-soldermask", "--subst-models",
                str(pcb_file),
            ],
            capture_output=True,
            text=True,
        )
        if r.returncode == 0 and cand.is_file():
            kicad_glb_tmp = cand

    parts: list[tuple[str, cq.Workplane, tuple[float, float, float, float], float, float]] = [
        ("bottom_shell", make_bottom_shell(), (0.16, 0.19, 0.23, 1.0), 0.15, 0.48),
        ("radome_lid", make_radome_lid(), (0.86, 0.89, 0.93, 0.72), 0.05, 0.28),
        ("patch_antenna_element", make_patch_antenna(), (0.88, 0.70, 0.22, 1.0), 0.90, 0.22),
    ]
    if not kicad_glb_tmp:
        parts.extend([
            ("pcb_board", make_pcb_board(), (0.06, 0.34, 0.17, 1.0), 0.10, 0.45),
            ("usbc_receptacle", make_usbc_receptacle(), (0.76, 0.78, 0.82, 1.0), 0.88, 0.26),
            ("sma_connector", make_sma_connector(), (0.86, 0.68, 0.20, 1.0), 0.92, 0.20),
        ])
    for idx, (hx, hy) in enumerate(MOUNT_HOLES):
        parts.append((f"m3_screw_{idx}", make_m3_screw(hx, hy), (0.74, 0.76, 0.80, 1.0), 0.90, 0.28))

    glb_path = out_dir / "sat_rx_enclosure.glb"
    export_multi_part_glb(parts, glb_path)
    if kicad_glb_tmp:
        merge_kicad_pcb_glb(glb_path, kicad_glb_tmp)
        shutil.rmtree(kicad_glb_tmp.parent, ignore_errors=True)

    # Also export STEP assembly for mechanical CAD interoperability
    assy = cq.Assembly(name="sat_rx_enclosure")
    for name, wp, _, _, _ in parts:
        assy.add(wp, name=name)
    step_path = out_dir / "sat_rx_enclosure.step"
    assy.save(str(step_path))

    print(json.dumps({
        "ok": True,
        "glb": str(glb_path),
        "glb_bytes": glb_path.stat().st_size,
        "step": str(step_path),
        "step_bytes": step_path.stat().st_size,
        "part_count": len(parts),
        "parts": [p[0] for p in parts],
    }))


if __name__ == "__main__":
    main()
