"""20x simulated pass. Resets to start when looped; never send to motors."""

import json
import struct
from pathlib import Path

import numpy as np

root = Path(__file__).resolve().parents[1]


def load(file):
    data = file.read_bytes()
    size = struct.unpack_from("<I", data, 12)[0]
    return json.loads(data[20 : 20 + size]), bytearray(data[28 + size :])


d, buf = load(root / "artifacts/latest/sat_rx_ku.glb")
nodes = d["nodes"]
fixed, fork, tilt = [
    [i for i in nodes[0]["children"] if nodes[i]["extras"]["stage"] == s]
    for s in ("fixed", "fork", "tilt")
]
assert len(fixed + fork + tilt) == 69 and fixed and fork and tilt
az = len(nodes)
pivot = (
    np.array(
        json.loads((root / "evidence/cad_D/inspection.json").read_text())[
            "interface_mm"
        ]["pivot_world"]
    )
    / 1000
)
nodes[0]["children"] = fixed + [az]
nodes.extend(
    [
        {"name": "Azimuth", "children": fork + [az + 1]},
        {"name": "Elevation", "translation": pivot.tolist(), "children": [az + 2]},
        {"name": "Rest", "translation": (-pivot).tolist(), "children": tilt},
    ]
)


def save(array):
    a = np.asarray(array, dtype="<f4")
    acc = {
        "bufferView": len(d["bufferViews"]),
        "componentType": 5126,
        "count": len(a),
        "type": "VEC4",
    }
    if a.ndim == 1:
        acc.update(type="SCALAR", min=[float(a.min())], max=[float(a.max())])
        assert np.all(np.diff(a) > 0)
    d["bufferViews"].append(
        {"buffer": 0, "byteOffset": len(buf), "byteLength": a.nbytes}
    )
    buf.extend(a.tobytes())
    d["accessors"].append(acc)
    return len(d["accessors"]) - 1


t, bearing, alt, _ = np.loadtxt(
    root / "evidence/motion_D01/arc_150.csv", delimiter=",", skiprows=1
).T
time = save((t - t[0]) / 20)
anim = {"name": "Synthetic pass 20x", "channels": [], "samplers": []}
axes = [(2, bearing), (0, 60 - alt)]
for i, (axis, angle) in enumerate(axes):
    q = np.zeros((len(t), 4))
    q[:, axis] = np.sin(np.radians(angle) / 2)
    q[:, 3] = np.cos(np.radians(angle) / 2)
    anim["channels"].append(
        {"sampler": i, "target": {"node": az + i, "path": "rotation"}}
    )
    anim["samplers"].append(
        {"input": time, "output": save(q), "interpolation": "LINEAR"}
    )
d["animations"] = [anim]
d["buffers"][0]["byteLength"] = len(buf)
j = json.dumps(d, separators=(",", ":")).encode()
j += b" " * (-len(j) % 4)
path = root / "artifacts/tracking.glb"
path.write_bytes(
    struct.pack("<4sIII4s", b"glTF", 2, 28 + len(j) + len(buf), len(j), b"JSON")
    + j
    + struct.pack("<I4s", len(buf), b"BIN\0")
    + buf
)
d, buf = load(path)
for i, (axis, angle) in enumerate(axes):
    acc = d["animations"][0]["samplers"][i]["output"]
    offset = d["bufferViews"][d["accessors"][acc]["bufferView"]]["byteOffset"]
    q = np.frombuffer(buf, "<f4", 4 * len(t), offset).reshape(-1, 4)
    assert np.allclose(np.linalg.norm(q, axis=1), 1)
    assert max(abs(np.degrees(2 * np.arctan2(q[:, axis], q[:, 3])) - angle)) < 0.00005
print(len(t), "samples per axis;", (t[-1] - t[0]) / 20, "seconds")
