"""Rev D nominal mechanical study. Standalone CadQuery; dimensions mm."""

import hashlib
import json
import math
import struct
from pathlib import Path

import cadquery as cq
import numpy as np
from OCP.BRepMesh import BRepMesh_IncrementalMesh

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "artifacts"
CHECK = ROOT / "evidence/cad_D"
Z = (0, 0, 1)
X = (1, 0, 0)
H = 1800
NAVY, BLUE, ICE, GOLD, STEEL, DARK = (
    "20374c",
    "28718a",
    "dae6ea",
    "ec9c32",
    "95a7b7",
    "333e4d",
)
parts = {}


def add(name, s, color=STEEL, stage="fork"):
    assert name not in parts and s.isValid() and len(s.Solids()) == 1, name
    parts[name] = (s.Solids()[0], color, stage)


def box(x, y, z, a, b, h):
    return cq.Solid.makeBox(a, b, h, (x - a / 2, y - b / 2, z))


def cyl(r, h, p, d=Z):
    return cq.Solid.makeCylinder(r, h, p, d)


def ring(r, bore, h, p, d=Z):
    return cyl(r, h, p, d).cut(cyl(bore, h, p, d))


def bolt(name, p, d, stage):
    # M12x40 socket cap with 2.5 thick washer; p lies on clamped flange.
    def at(z):
        return tuple(np.array(p) + np.array(d) * z)

    socket = (
        cq.Workplane(cq.Plane(origin=at(-15), normal=d))
        .polygon(6, 20 / math.sqrt(3))
        .extrude(7)
        .val()
    )
    head = cyl(9, 12, at(-14.5), d).cut(socket)
    add(name + "_M12", head.fuse(cyl(6, 40, at(-2.5), d)), STEEL, stage)
    add(name + "_washer", ring(12, 6.5, 2.5, at(-2.5), d), DARK, stage)


def mount():
    # Site anchors outside scope. Hollow steel mast with welded circular end plates.
    mast = cyl(365, 25, (0, 0, 0)).fuse(
        ring(136, 128, 430, (0, 0, 25)), cyl(225, 25, (0, 0, 455))
    )
    lower = cyl(225, 20, (0, 0, 480)).fuse(cyl(162, 70, (0, 0, 500)))
    upper = cyl(156, 40, (0, 0, 570)).fuse(cyl(225, 20, (0, 0, 610)))
    deck = cyl(225, 25, (0, 0, 630))
    for i in range(8):
        c, s = math.cos(math.pi * i / 4), math.sin(math.pi * i / 4)
        x, y = 197 * c, 197 * s
        mast = mast.cut(cyl(11, 25, (315 * c, 315 * s, 0)), cyl(6, 21, (x, y, 459)))
        lower = lower.cut(cyl(6.75, 20, (x, y, 480)))
        upper = upper.cut(cyl(6.75, 20, (x, y, 610)))
        deck = deck.cut(cyl(6, 21, (x, y, 630)))
        bolt("az_base_" + str(i), (x, y, 500), (0, 0, -1), "fixed")
        bolt("az_rotor_" + str(i), (x, y, 610), Z, "fork")
    add("anchor_pedestal", mast, NAVY, "fixed")
    add("az_servo_brake_stator", lower, BLUE, "fixed")
    add("az_output_bearing", upper, GOLD)
    beam = box(0, 0, 655, 1640, 180, 145).cut(box(0, 0, 663, 1642, 164, 129))
    fork = deck.fuse(beam)
    for a, hand in [(-1, "west"), (1, "east")]:
        # Outer faces of the cheeks carry removable drive and idler cartridges.
        axis = (a, 0, 0)
        leg = box(770 * a, 0, 800, 100, 140, 850).cut(
            box(770 * a, 0, 800, 86, 126, 850)
        )
        cheek = box(710 * a, 0, 1520, 20, 270, 420).cut(
            cyl(48, 20, (700 * a, 0, H), axis)
        )
        unit = ring(120, 35, 38, (720 * a, 0, H), axis)
        if a == 1:
            unit = unit.fuse(
                ring(84, 35, 94, (758, 0, H), axis), ring(78, 35, 45, (852, 0, H), axis)
            )
        for i in range(6):
            y, z = 98 * math.cos(i * math.pi / 3), H + 98 * math.sin(i * math.pi / 3)
            cheek = cheek.cut(cyl(6.75, 20, (700 * a, y, z), axis))
            unit = unit.cut(cyl(6, 22, (720 * a, y, z), axis))
            bolt(hand + "_" + str(i), (700 * a, y, z), axis, "fork")
        fork = fork.fuse(leg, cheek)
        add(hand + ("_elevation_servo_brake" if a == 1 else "_idler"), unit, BLUE)
    add("welded_az_fork", fork, NAVY)


def optics(f=850, offset=660, radius=600, thick=6, pivot=100, horn_r=25):
    # Full paraboloid via exact quadratic Bezier; trim with projected aperture.
    blank = (
        cq.Workplane("XZ")
        .moveTo(0, 0)
        .bezier([(700, 0), (1400, 1400**2 / (4 * f))], includeCurrent=True)
        .lineTo(1400, -500)
        .lineTo(0, -500)
        .close()
        .revolve()
        .val()
    )
    rear = blank.translate((0, 0, -thick))
    dish = blank.cut(rear).intersect(cyl(radius, 1000, (0, offset, -100)))
    assert abs(dish.Volume() / (math.pi * radius**2 * thick) - 1) < 1e-4
    add("offset_reflector", dish, ICE, "tilt")
    # Curved bonded saddle webs on sealed-end transverse torque box.
    cradle = box(0, offset, -70, 1280, 120, 100).cut(box(0, offset, -64, 1268, 108, 88))
    for a in (-1, 1):
        web = box(a * 280, 730, 30, 16, 600, 400).intersect(rear)
        # Lower edge bears on the torque tube, web follows back of dish.
        ear = box(a * 620, offset, 30, 36, 120, 130)
        pin = cyl(35, (228 if a > 0 else 156), (602 * a, offset, pivot), (a, 0, 0))
        cradle = cradle.fuse(web, ear.cut(pin))
        add(("east" if a > 0 else "west") + "_removable_trunnion", pin, STEEL, "tilt")
    # Under-slung closed beam and hollow feed riser keep supports off the projected aperture.
    boom = box(0, 310, -140, 60, 800, 70).cut(box(0, 310, -136, 52, 792, 62))
    riser = box(0, -63, -70, 36, 30, 1040).cut(box(0, -63, -70, 30, 24, 1040))
    angle = math.degrees(math.atan2(offset, f - offset**2 / (4 * f)))

    def feed(s):
        return s.rotate((0, 0, 0), X, angle).translate((0, 0, f))

    riser = riser.cut(feed(box(0, 224, -500, 300, 500, 1000)))
    collar = ring(32, 20, 60, (0, 0, 35)).cut(box(0, -76, 30, 80, 100, 80))
    cradle = cradle.fuse(boom, riser, feed(collar))
    add("elevation_saddle_and_feed_arm", cradle, BLUE, "tilt")
    # Matched LNB unit represented by conductive flare, neck and sealed electronics envelope.
    flare = cq.Solid.makeCone(horn_r, 20, 34).cut(cq.Solid.makeCone(horn_r - 2, 10, 34))
    add("horn_flare", feed(flare), GOLD, "tilt")
    lnb = (
        cyl(20, 66, (0, 0, 34))
        .fuse(cyl(39, 81, (0, 0, 100)))
        .cut(cyl(10, 40, (0, 0, 34)))
    )
    add("PLL_LNB", feed(lnb), DARK, "tilt")
    add("F_jack_envelope", feed(ring(4.8, 1.5, 15, (0, 0, 181))), STEEL, "tilt")


def locate(s, stage, e, az, pivot):
    if stage == "tilt":
        s = (
            s.translate(tuple(-np.array(pivot)))
            .rotate((0, 0, 0), X, 90 - e)
            .translate((0, 0, H))
        )
    return s.rotate((0, 0, 0), Z, az) if stage != "fixed" else s


def glb_write(path, world):
    # Same Z-up mm -> Y-up metres convention as eng_core. Identity part transforms.
    nodes = [
        {
            "name": "Rev_D",
            "rotation": [-(2**-0.5), 0, 0, 2**-0.5],
            "children": list(range(1, len(world) + 1)),
        }
    ]
    doc = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": nodes,
        "materials": [],
        "meshes": [],
        "accessors": [],
        "bufferViews": [],
    }
    data = bytearray()

    def attr(a, typ, component):
        k = len(doc["accessors"])
        doc["bufferViews"].append(
            {"buffer": 0, "byteOffset": len(data), "byteLength": a.nbytes}
        )
        data.extend(a.tobytes())
        info = {
            "bufferView": k,
            "componentType": component,
            "type": typ,
            "count": len(a),
        }
        if typ == "VEC3":
            info.update(min=a.min(0).tolist(), max=a.max(0).tolist())
        doc["accessors"].append(info)
        return k

    for k, (name, shape) in enumerate(world.items()):
        BRepMesh_IncrementalMesh(shape.wrapped, 0.08, False, 0.105, True)
        v, t = shape.tessellate(0.1, 0.11)
        pos = np.array([p.toTuple() for p in v], "<f4") * 0.001
        tri = np.array(t, "<u4")
        rgb = [(x / 255.0) ** 2.2 for x in bytes.fromhex(parts[name][1])]
        mat = {
            "baseColorFactor": rgb + [1],
            "metallicFactor": 0.28,
            "roughnessFactor": 0.51,
        }
        doc["materials"].append({"name": name + "_finish", "pbrMetallicRoughness": mat})
        prim = {
            "attributes": {"POSITION": attr(pos, "VEC3", 5126)},
            "indices": attr(tri.ravel(), "SCALAR", 5125),
            "material": k,
        }
        doc["meshes"].append({"name": name, "primitives": [prim]})
        nodes.append({"name": name, "mesh": k, "extras": {"stage": parts[name][2]}})
    doc["buffers"] = [{"byteLength": len(data)}]
    j = json.dumps(doc, separators=(",", ":")).encode()
    j += b" " * (-len(j) % 4)
    path.write_bytes(
        struct.pack("<4sIII4s", b"glTF", 2, 28 + len(j) + len(data), len(j), b"JSON")
        + j
        + struct.pack("<I4s", len(data), b"BIN\0")
        + data
    )


def read_glb(path):
    raw = path.read_bytes()
    magic, version, size, n = struct.unpack_from("<4sIII", raw)
    assert magic == b"glTF" and version == 2 and size == len(raw)
    d = json.loads(raw[20 : 20 + n])

    def get(i, dt):
        view = d["bufferViews"][d["accessors"][i]["bufferView"]]
        return np.frombuffer(
            raw, dt, view["byteLength"] // 4, 28 + n + view["byteOffset"]
        ).reshape(-1, 3)

    meshes = {}
    for node in d["nodes"][1:]:
        p = d["meshes"][node["mesh"]]["primitives"][0]
        v, t = get(p["attributes"]["POSITION"], "<f4") * 1000, get(p["indices"], "<u4")
        assert np.isfinite(v).all() and t.max() < len(v)
        meshes[node["name"]] = (v, t)
    return meshes


def bounds(b):
    return np.array([[b.xmin, b.ymin, b.zmin], [b.xmax, b.ymax, b.zmax]])


def check(world, step, meshes):
    solids = cq.importers.importStep(str(step)).solids().vals()
    print("STEP", len(solids), "GLB", len(meshes), flush=True)
    assert len(solids) == len(world) and set(meshes) == set(world)
    assert all(s.isValid() for s in solids)
    boxes = {k: bounds(s.BoundingBox()) for k, s in world.items()}
    drift = max(
        abs(np.array([v.min(0), v.max(0)]) - boxes[k]).max()
        for k, (v, t) in meshes.items()
    )
    print("Drift mm", drift, flush=True)
    assert drift < 0.25
    assert all(name in step.read_text() for name in world)
    contacts = {k: [] for k in world}
    collisions, count = {}, 0
    for i, (k, (lo, hi)) in enumerate(boxes.items()):
        for j, (a, b) in list(boxes.items())[:i]:
            extent = np.minimum(hi, b) - np.maximum(lo, a)
            if np.all(extent >= -1e-5) and world[k].distance(world[j]) < 1e-5:
                contacts[k].append(j)
                contacts[j].append(k)
            if np.all(extent > 1e-5):
                count += 1
                common = world[k].intersect(world[j])
                vol = sum(s.Volume() for s in common.Solids())
                if vol > 1e-3:
                    collisions[k + " / " + j] = vol
    print("Common volumes", collisions, flush=True)
    assert not collisions
    seen = set()
    frontier = ["anchor_pedestal"]
    while frontier:
        item = frontier.pop()
        if item not in seen:
            seen.add(item)
            frontier.extend(contacts[item])
    assert set(world) == seen, set(world) - seen
    bb = bounds(cq.Compound.makeCompound(solids).BoundingBox())
    return {
        "solids": len(solids),
        "step_mm": bb.tolist(),
        "glb_bound_error_mm": float(drift),
        "nominal_common_checks": count,
        "overlaps_mm3": collisions,
        "contacts": contacts,
    }


def inspect_views(meshes):
    import vtk
    from PIL import Image, ImageDraw
    from vtk.util.numpy_support import numpy_to_vtk, numpy_to_vtkIdTypeArray

    panel = Image.new("RGB", (1600, 1540), "white")
    paint = ImageDraw.Draw(panel)
    for i, (title, eye, center, scale) in enumerate(
        [
            ("A   Nominal • 60 deg", (1, -2, 1.5), (0, -320, 1300), 3100),
            ("B   Rear • tilt group lifted", (-1, 2, 0.6), (0, -160, 1600), 4130),
            ("C   Feed collar and IF jack", (1, -0.1, 0.45), (0, -1000, 2100), 410),
            ("D   East elevation cartridge", (1, -1, 0.52), (760, 0, 1780), 580),
        ]
    ):
        ren = vtk.vtkRenderer()
        ren.SetBackground(0.92, 0.95, 0.97)
        win = vtk.vtkRenderWindow()
        win.SetOffScreenRendering(1)
        win.SetSize(790, 730)
        win.AddRenderer(ren)
        for name, (v, t) in meshes.items():
            pts = vtk.vtkPoints()
            pts.SetData(numpy_to_vtk(v, deep=True))
            cells = vtk.vtkCellArray()
            cells.SetData(
                3, numpy_to_vtkIdTypeArray(t.astype("int64").ravel(), deep=True)
            )
            poly = vtk.vtkPolyData()
            poly.SetPoints(pts)
            poly.SetPolys(cells)
            mapper = vtk.vtkPolyDataMapper()
            mapper.SetInputData(poly)
            actor = vtk.vtkActor()
            actor.SetMapper(mapper)
            actor.GetProperty().SetColor(
                *[x / 255 for x in bytes.fromhex(parts[name][1])]
            )
            actor.GetProperty().SetAmbient(0.34)
            actor.GetProperty().SetDiffuse(0.70)
            if i == 1:
                if parts[name][2] == "tilt":
                    actor.SetPosition(0, -150, 600)
                if name == "offset_reflector":
                    actor.SetPosition(0, -320, 895)
                if "trunnion" in name:
                    actor.SetPosition((1 if "east" in name else -1) * 290, -150, 600)
            ren.AddActor(actor)
        camera = ren.GetActiveCamera()
        camera.SetFocalPoint(*center)
        camera.SetPosition(*(np.array(center) + np.array(eye) * 4000))
        camera.SetViewUp(0, 0, 1)
        camera.ParallelProjectionOn()
        camera.SetParallelScale(scale / 2)
        ren.ResetCameraClippingRange()
        win.Render()
        capture = vtk.vtkWindowToImageFilter()
        capture.SetInput(win)
        capture.Update()
        frame = capture.GetOutput()
        img = Image.frombytes(
            "RGB", (790, 730), bytes(memoryview(frame.GetPointData().GetScalars()))
        )
        x, y = i % 2 * 800, i // 2 * 770
        panel.paste(img.transpose(Image.Transpose.FLIP_TOP_BOTTOM), (x, y + 38))
        paint.text((x + 8, y + 6), title, fill="#22364a", font_size=22)
        win.Finalize()
    panel.save(CHECK / "assembly.png")


def sweep(world):
    # Full azimuth envelope follows from symmetry about Z. Compare all tilting
    # solids with conservative fork bounds, not just the reflector rim.
    rows = []
    for e in range(30, 86):
        low, side, radius, high = [], [], [], []
        for k, s in world.items():
            if parts[k][2] != "tilt":
                continue
            b = s.rotate((0, 0, H), (1, 0, H), 60 - e).BoundingBox()
            x, y = max(abs(b.xmin), abs(b.xmax)), max(abs(b.ymin), abs(b.ymax))
            low.append((b.zmin - 800, k))
            high.append(b.zmax)
            radius.append(math.hypot(x, y))
            if "trunnion" not in k:
                side.append((685.5 - x, k))
        gap, limiter = min(low)
        rows.append(
            {
                "el_deg": e,
                "above_bridge_mm": gap,
                "low_part": limiter,
                "inboard_mm": min(side)[0],
                "turn_radius_bound_mm": max(radius),
                "top_mm": max(high),
            }
        )
    assert min(min(r["inboard_mm"], r["above_bridge_mm"]) for r in rows) > 0
    return rows


def main():
    parts.clear()
    mount()
    # Fixed Rev D interface. Changes require re-fitting the webs, ears and feed arm.
    dims = {
        "f": 850,
        "offset": 660,
        "radius": 600,
        "thick": 6,
        "pivot": 100,
        "horn_r": 25,
    }
    optics(**dims)
    pivot = [0, dims["offset"], dims["pivot"]]
    nominal = {k: locate(s, g, 60, 0, pivot) for k, (s, c, g) in parts.items()}
    OUT.mkdir(exist_ok=True)
    CHECK.mkdir(parents=True, exist_ok=True)
    glb = OUT / "latest/sat_rx_ku.glb"
    glb.parent.mkdir(exist_ok=True)
    step = OUT / "sat_rx_ku.step"
    assy = cq.Assembly(name="Rev_D")
    for name, shape in nominal.items():
        assy.add(shape, name=name, color=cq.Color("#" + parts[name][1]))
    assy.export(str(step))
    glb_write(glb, nominal)
    meshes = read_glb(glb)
    result = check(nominal, step, meshes)
    result["interface_mm"] = {
        **dims,
        "pivot_world": [0, 0, H],
        "pivot_local": pivot,
        "focus_local": [0, 0, dims["f"]],
    }
    result["sweep"] = sweep(nominal)
    inspect_views(meshes)
    result["cadquery"] = cq.__version__
    result["sha256"] = {
        str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in [Path(__file__).resolve(), step, glb, CHECK / "assembly.png"]
    }
    (CHECK / "inspection.json").write_text(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
