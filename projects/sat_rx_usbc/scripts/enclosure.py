"""Sheltered receiver, mm. PCB XY datum lower left, +Z toward sky.
Module, mated connectors, compressed seals and thread cylinders are envelopes.
"""
import json
import struct
from pathlib import Path
import cadquery as cq
import yaml

ROOT = Path(__file__).resolve().parents[1]
# Board datum from the USB-A face (0.235 mm overhang) and mating axis.
USB_X = 169.235
USB_Z = 12.5 - 5.750 - .035
LIP = USB_X + 55
AXIS = USB_Z + .035 + 3.345
EDGE = LIP + .20
CX, CY = (EDGE-10)/2, 32.5
DARK, WHITE, STEEL = (.14,.18,.22,1), (.85,.88,.91,1), (.64,.68,.73,1)
BLACK, GOLD = (.05,.06,.07,1), (.87,.62,.19,1)


def block(x, y, z, w, d, h, radius=0):
    obj = cq.Workplane('XY', origin=(x,y,z)).box(w,d,h,centered=(True,True,False))
    return obj.edges('|Z').fillet(radius) if radius else obj


def post(x,y,z,r,h):
    return cq.Workplane('XY', origin=(x,y,z)).circle(r).extrude(h)


def cable(x,r,length):
    return cq.Workplane('YZ', origin=(x,CY,12.5)).circle(r).extrude(length)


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


def build():
    spec = yaml.safe_load((ROOT/'electronics/sat_rx_spec.yaml').read_text())
    b, ant = spec['board'], spec['antenna']
    assert (b['width_mm'], b['height_mm'], b['thickness_mm']) == (65,65,1.6)
    assert [ant['probe'][k] for k in ('x_mm','y_mm')] == [41.2,32.5]
    parts = []
    def add(name, shape, color, metal=0):
        assert shape.val().isValid(), name
        parts.append((name,shape,color,metal,.43))

    base = block(CX,CY,0,EDGE+18,93,24,8).cut(block(CX+4,CY,3,EDGE+2,69,23,4))
    lid = block(CX,CY,24,EDGE+18,93,4,8).edges('>Z').fillet(1)
    # 2 mm foam strip compressed to 1.5 mm inside bolt line.
    seal = block(CX+3.5,CY,22.5,EDGE+8,76,1.5,7.5).cut(block(CX+3.5,CY,22,EDGE+4,72,3,5.5))
    base = base.cut(seal)
    add('compressed_perimeter_seal',seal,BLACK)
    # Rounded tongue clearance and a recessed, flared pocket for the overmould.
    def profile(x, width, height, length):
        return (cq.Workplane('YZ',origin=(x,CY,AXIS)).slot2D(width,height).extrude(length))
    pocket = (cq.Workplane('YZ',origin=(EDGE+.55,CY,AXIS))
              .slot2D(21,11).workplane(offset=4).slot2D(23,13).loft())
    base = base.cut(pocket).cut(profile(LIP-.1,10,4.1,2))
    # Removable friction-fit dust bung, shown separately in the service STEP.
    cap = profile(EDGE+.7,20.8,10.8,3.7).union(profile(EDGE+4.4,25,16,1.5))
    cap = cap.union(profile(EDGE+5.9,12,4,2))
    cq.exporters.export(cap,str(ROOT/'artifacts/latest/usb_dust_cover.step'))

    # Mechanical envelopes only. Distinguish the case, collars, mating shell
    # and wrench flats; do not represent guessed internals as vendor CAD.
    body = block(131,CY,5.5,70,20,14,2).edges('|X').fillet(1)
    add('NESDR_v5_envelope',body,(.08,.10,.12,1),.65)
    add('USB_A_plug_exposed',block(167.5,CY,10.25,3,12,4.5,.35),STEEL,.8)
    add('SMA_ferrule',cable(76,2.2,6),STEEL,.8)
    add('SMA_hex_coupling',cq.Workplane('YZ',origin=(82,CY,12.5)).polygon(6,9.24).extrude(8),GOLD,.75)
    add('SMA_barrel',cable(90,3.15,4),GOLD,.8)
    add('SMA_seat',cable(94,4.5,2),STEEL,.8)
    add('coax_jacket',cable(46.7,1.25,29.3),BLACK)
    add('coax_braid',cable(43.7,1.25,3).union(block(44.7,CY,13.5,2,1,0.5)),STEEL,.75)
    add('probe',cable(41.2,.25,2.5).union(post(41.2,CY,12.5,.25,3.1)),GOLD,.9)
    # Compliant capture pads bonded to shell and lid. Installed dimensions.
    for x in (108,154):
        add(f'pad_bottom_{x}',block(x,CY,3,12,20,2.5),BLACK)
        add(f'pad_top_{x}',block(x,CY,19.5,12,20,4.5),BLACK)
        for y in (21,44):
            base = base.union(block(x,y,3,12,2.5,13))
    rest = block(52,CY,3,6,7,10.97).cut(cable(48,1.25,8))
    for j in range(2):
        add(f'coax_saddle_{j}',rest.intersect(block(52,CY,3+j*9.5,8,8,9.5)),BLACK)

    for x in (USB_X+4,USB_X+51):
        for y in (21,44):
            label = f'{x:.3f}_{y}'
            boss, seat = USB_Z-.015, USB_Z+1.615
            base = base.union(post(x,y,3,3.1,boss-3)).cut(post(x,y,boss-4.8,2,4.8))
            insert = post(x,y,boss-4,2,4).cut(post(x,y,boss-5,1.25,6))
            head = post(x,y,seat,2.25,2.5).cut(cq.Workplane('XY',origin=(x,y,seat+1.1)).polygon(6,2.31).extrude(2))
            add('M2_5_'+label,head.union(post(x,y,seat-5,1.25,5)),STEEL,.85)
            add('USB_insert_'+label,insert,GOLD,.7)

    def joint(label,x,y,seat,boss,length):
        nonlocal base
        # M3 tapped insert major-diameter representation, nominal contact.
        base = base.cut(post(x,y,boss-7,2.5,7))
        insert = post(x,y,boss-6,2.5,6).cut(post(x,y,boss-7,1.5,8))
        add('insert_'+label,insert,GOLD,.8)
        head = post(x,y,seat,2.75,3).cut(cq.Workplane('XY',origin=(x,y,seat+1.5)).polygon(6,2.887).extrude(2))
        add('M3_'+label,head.union(post(x,y,seat-length,1.5,length)),STEEL,.85)
        engagement = boss - (seat-length)
        assert 4 <= engagement <= 5.5

    for x in (-9,70,150,EDGE-5):
        for y in (-9,74):
            lid = lid.cut(post(x,y,23,1.8,7)).cut(post(x,y,26,3.25,4))
            joint(f'lid_{x}_{y}',x,y,26,24,6)
    for hole in b['mounting_holes']:
        x,y = hole['x_mm'],65-hole['y_mm']
        base = base.union(post(x,y,3,4,10.985))
        joint(hole['ref'],x,y,15.615,13.985,6)
    add('bottom_shell',base,DARK)
    add('radome_lid',lid,WHITE)
    return parts


if __name__ == '__main__':
    parts = build()
    out = ROOT/'artifacts/latest/sat_rx_enclosure'
    assembly = cq.Assembly(name='sat_rx_enclosure')
    for name, wp, color, _, _ in parts:
        assembly.add(wp, name=name, color=cq.Color(*color))
    from kicad_assembly import add_board
    glb = out.with_suffix('.glb')
    export_multi_part_glb(parts,glb)
    add_board(assembly,glb,ROOT/'electronics/sat_rx_usbc.kicad_pcb','Antenna',0,0,14,65,65,CX,CY)
    add_board(assembly,glb,ROOT/'usb_interface/usb_interface.kicad_pcb','USB',USB_X,17.5,USB_Z,55,30,CX,CY)
    from kicad_assembly import _read_glb, _encode_glb
    doc, data = _read_glb(glb)
    scene = doc['scenes'][0]
    # Service view removes the cover, lid-mounted pads and lid screws together.
    scene['nodes'] = [i for i in scene['nodes'] if not doc['nodes'][i]['name'].startswith(
        ('radome_lid','pad_top_', 'M3_lid_'))]
    # In this inspection export only, hide mask sheets to expose etched copper.
    for node in doc['nodes']:
        if 'children' in node:
            node['children'] = [i for i in node['children']
                                if not doc['nodes'][i].get('name','').endswith('_soldermask')]
    (out.parent/'sat_rx_service.glb').write_bytes(_encode_glb(doc,data))
    step = out.with_suffix('.step')
    assembly.export(str(step))
    step.write_text("".join(line.rstrip()+"\n" for line in step.read_text().splitlines()))
    print(len(parts), 'mechanical parts + two KiCad boards')
