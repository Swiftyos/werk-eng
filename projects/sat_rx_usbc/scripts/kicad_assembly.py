"""Insert KiCad 10 boards in the enclosure's Z-up STEP (mm) and GLB (m)."""
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
from tempfile import TemporaryDirectory

import cadquery as cq


_KICAD = Path('/Applications/KiCad/KiCad.app/Contents')


def _export(pcb, output):
    cli = shutil.which('kicad-cli') or _KICAD / 'MacOS/kicad-cli'
    # Fuse coplanar pads, tracks and zones, including the probe inside the patch.
    args = [cli, 'pcb', 'export', output.suffix[1:], '-o', output,
            '--include-tracks', '--include-pads', '--include-zones',
            '--include-silkscreen', '--include-soldermask', '--subst-models',
            '--fuse-shapes', '--no-extra-pad-thickness']
    models = _KICAD / 'SharedSupport/3dmodels'
    for version in (8, 9, 10):
        key = f'KICAD{version}_3DMODEL_DIR'
        if models.is_dir() and key not in os.environ:
            args.extend(['-D', f'{key}={models}'])
    result = subprocess.run([*args, pcb], stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True)
    # Missing models do not necessarily produce a nonzero CLI status.
    if result.returncode or 'Could not add 3D model' in result.stdout or not output.is_file():
        raise RuntimeError(f'KiCad export failed for {pcb}: {result.stdout}')


def _read_glb(path):
    data = path.read_bytes()
    magic, version, total, size, kind = struct.unpack_from('<4sIII4s', data)
    if (magic, version, total, kind) != (b'glTF', 2, len(data), b'JSON'):
        raise ValueError(f'Invalid GLB: {path}')
    doc = json.loads(data[20:20 + size])
    length, kind = struct.unpack_from('<I4s', data, 20 + size)
    binary = data[28 + size:]
    if kind != b'BIN\0' or len(doc['buffers']) != 1 or len(binary) != length:
        raise ValueError(f'Expected one embedded binary buffer: {path}')
    return doc, binary


def _encode_glb(doc, binary):
    doc['buffers'][0]['byteLength'] = len(binary)
    text = json.dumps(doc, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    return (struct.pack('<4sIII4s', b'glTF', 2, 28 + len(text) + len(binary), len(text), b'JSON')
            + text + struct.pack('<I4s', len(binary), b'BIN\0') + binary)


def _import_step(path, doc):
    # Assembly.load rejects repeated model names (e.g. two identical MLCCs).
    # The STEP compound preserves each placement and the flat artwork shells.
    shape = cq.importers.importStep(str(path)).val()
    board = cq.Assembly(name='pcb')
    root, = doc['scenes'][doc['scene']]['nodes']
    children = doc['nodes'][root]['children']
    parts = list(shape)
    for i, part in enumerate(parts):
        label = 'part'
        if len(parts) == len(children):
            node = doc['nodes'][children[i]]
            label = (doc['meshes'][node['mesh']]['name'] if 'mesh' in node
                     else node.get('name', label))
        board.add(part, name=f'{i:03d}_{label}')
    return board


def _placement(board, doc, x, y, z, width, height):
    # Ignore projecting components, pins and silk. KiCad exports the substrate
    # in board coordinates (identity nodes), already Y-flipped in STEP.
    substrate, = [m for m in doc['meshes'] if m['name'].endswith('_PCB')]
    positions = [doc['accessors'][p['attributes']['POSITION']] for p in substrate['primitives']]
    u, bottom, v = [1000 * min(a['min'][i] for a in positions) for i in range(3)]
    right, top, back = [1000 * max(a['max'][i] for a in positions) for i in range(3)]
    if abs(right - u - width) > .01 or abs(back - v - height) > .01:
        raise ValueError(f'Unexpected KiCad board dimensions: {right-u} x {back-v} mm')
    # Explicit stack: 1.53 mm core + 2 x 35 um foil. KiCad's implicit
    # stack can reserve another 20 um for masks. Register top copper in
    # either case; don't stretch the CAD or shift the component instances.
    copper_top = 1000 * max(doc['accessors'][p['attributes']['POSITION']]['max'][1]
                            for m in doc['meshes'] if m['name'].endswith('_copper')
                            for p in m['primitives'])
    if abs(copper_top - top - .035) > .001 or abs(top - bottom - 1.52) > .011:
        raise ValueError(f'Expected 1.6 mm stack with 35 um outer copper; core is {top-bottom} mm')
    expected = (u, -back, bottom, right, -v, top)
    for child in board.children:
        box = child.toCompound().BoundingBox()
        actual = (box.xmin, box.ymin, box.zmin, box.xmax, box.ymax, box.zmax)
        if all(abs(a - b) < .01 for a, b in zip(actual, expected)):
            return x - u, y + back, z + 1.6 - copper_top
    raise ValueError('KiCad GLB and STEP substrate bounds disagree')


def _style(doc):
    # Presentation only: leave KiCad's mask apertures and actual layer spacing
    # intact. A translucent mask reveals the copper without hiding the feed.
    for mesh in doc['meshes']:
        layer = mesh['name'].rsplit('_', 1)[-1]
        for index in {p['material'] for p in mesh['primitives'] if 'material' in p}:
            mat = doc['materials'][index]
            pbr = mat['pbrMetallicRoughness']
            if layer == 'soldermask':
                mat['alphaMode'] = 'BLEND'
                pbr['baseColorFactor'] = [.015, .22, .12, .57]
            elif layer == 'silkscreen':
                mat['alphaMode'] = 'OPAQUE'
                pbr['baseColorFactor'] = [1, 1, 1, 1]
            elif layer == 'PCB':
                pbr['baseColorFactor'] = [.025, .065, .045, 1]
            elif layer in ('copper', 'pad'):
                pbr.update(baseColorFactor=[.95, .55, .12, 1], metallicFactor=.35)


def _merge(shell, binary, doc, data, name, origin):
    # KiCad emits uncompressed, untextured meshes. Preserve all local transforms
    # (including repeated component instances) beneath one placement node.
    if doc.get('textures') or doc.get('extensionsRequired'):
        raise ValueError('Unsupported KiCad GLB textures or required extensions')
    tables = ('bufferViews', 'accessors', 'materials', 'meshes', 'nodes')
    base = {key: len(shell[key]) for key in tables}
    for view in doc['bufferViews']:
        view['byteOffset'] = view.get('byteOffset', 0) + len(binary)
    for accessor in doc['accessors']:
        accessor['bufferView'] += base['bufferViews']
    for node in doc['nodes']:
        if 'children' in node:
            node['children'] = [i + base['nodes'] for i in node['children']]
        if 'mesh' in node:
            node['name'] = doc['meshes'][node['mesh']]['name']
            node['mesh'] += base['meshes']
        if 'name' in node:
            node['name'] = f"{name}_{node['name']}"
    for mesh in doc['meshes']:
        mesh['name'] = f"{name}_{mesh['name']}"
        for prim in mesh['primitives']:
            if 'indices' in prim:
                prim['indices'] += base['accessors']
            if 'material' in prim:
                prim['material'] += base['materials']
            for key in prim['attributes']:
                prim['attributes'][key] += base['accessors']
    for key in tables:
        shell[key].extend(doc[key])
    roots = doc['scenes'][doc['scene']]['nodes']
    shell['scenes'][shell['scene']]['nodes'].append(len(shell['nodes']))
    # +90 deg about X: KiCad GLB (X, Z, -Y) -> shell (X, Y, Z).
    shell['nodes'].append(dict(name=name, children=[base['nodes'] + i for i in roots],
                               rotation=[.5**.5, 0, 0, .5**.5],
                               translation=[a / 1000 for a in origin]))
    return _encode_glb(shell, binary + data)


def add_board(assembly, glb_path, pcb_path, name, x, y, z, width, height, cx, cy):
    """Add a 1.6 mm board at its nominal lower-left bottom corner (mm).

    The caller exports the resulting CadQuery assembly to STEP. The existing
    enclosure GLB is updated in place, relative to its XY origin (cx, cy).
    """
    glb_path = Path(glb_path)
    shell, binary = _read_glb(glb_path)
    with TemporaryDirectory() as temp:
        step = Path(temp) / 'board.step'
        glb = Path(temp) / 'board.glb'
        _export(pcb_path, step)
        _export(pcb_path, glb)
        doc, data = _read_glb(glb)
        board = _import_step(step, doc)
    dx, dy, dz = _placement(board, doc, x, y, z, width, height)
    _style(doc)
    merged = _merge(shell, binary, doc, data, name, (dx - cx, dy - cy, dz))
    assembly.add(board, name=name, loc=cq.Location((dx, dy, dz)))
    glb_path.write_bytes(merged)
