"""Project-scoped physical harness operations for the viewer and agent tools."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import stat
import tempfile
from collections import Counter
from collections.abc import Hashable
from copy import deepcopy
from pathlib import Path
from typing import Any

import yaml

Data = dict[str, Any]

DEFAULT = "electronics/harness.yaml"
READS = {"inspect", "list_ports", "validate", "preview"}
EDITS = {"connect", "update", "bundle", "add_clip", "route", "repair"}


class _HarnessLoader(yaml.SafeLoader):
    def construct_mapping(self, node: Any, deep: bool = False) -> dict[Hashable, Any]:
        # Never silently discard duplicate keys during a load/save cycle.
        keys = [
            self.construct_object(k)
            for k, _ in node.value
            if k.tag != "tag:yaml.org,2002:merge"
        ]
        if len(set(keys)) != len(keys):
            raise ValueError("Duplicate YAML mapping key")
        return super().construct_mapping(node, deep)


def _text(value: object, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Expected non-empty {name}")
    return value


def _number(value: Any) -> float:
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("Expected finite number")
    return float(value)


def _point(value: object) -> None:
    if not isinstance(value, list) or len(value) != 3:
        raise ValueError("Expected [x,y,z] in mm")
    for coordinate in value:
        _number(coordinate)


def _fields(patch: Data, allowed: set[str]) -> None:
    invalid = patch.keys() - allowed
    if invalid:
        raise ValueError(f"Unexpected fields: {sorted(invalid)}")


def _merge(old: Data, patch: Data) -> Data:
    result = {**old, **patch}
    if "route" in patch:
        route = patch["route"]
        if not isinstance(route, dict):
            raise ValueError("route must be an object")
        _fields(route, {"via", "mode", "slack_pct"})
        if "mode" in route:
            if route["mode"] not in ("auto", "guided", "explicit"):
                raise ValueError("Expected auto, guided or explicit route mode")
        if _number(route.get("slack_pct", 0)) < 0:
            raise ValueError("Negative slack")
        via = route.get("via", [])
        if not isinstance(via, list):
            raise ValueError("via must be a list")
        for point in via:
            if isinstance(point, str):
                _text(point, "feature name")
            else:
                _point(point)
        result["route"] = {**old.get("route", {}), **route}
    return result


def _edit(document: Data, action: str, patch: Data) -> None:
    ident = _text(patch.get("id"), "id")
    wires = list(document.get("wires", []))
    if action in {"bundle", "add_clip"}:
        physical = document["physical"] = dict(document.get("physical", {}))
        if action == "add_clip":
            _fields(patch, {"id", "position_mm"})
            _point(patch.get("position_mm"))
            features = physical["features"] = dict(physical.get("features", {}))
            if ident in features:
                raise ValueError(f"Duplicate feature: {ident}")
            features[ident] = {"type": "clip", "position_mm": patch["position_mm"]}
            return
        _fields(patch, {"id", "wires", "covering", "route"})
        members = patch.get("wires")
        if (
            not isinstance(members, list)
            or not members
            or len(set(members)) != len(members)
        ):
            raise ValueError("Expected distinct bundle wire IDs")
        if "covering" in patch:
            _text(patch["covering"], "covering")
        wire_ids = {wire["id"] for wire in wires}
        for member in members:
            if _text(member, "wire ID") not in wire_ids:
                raise ValueError(f"Unknown wire: {member}")
        bundles = physical["bundles"] = list(physical.get("bundles", []))
        for index, bundle in enumerate(bundles):
            if bundle["id"] == ident:
                bundles[index] = _merge(bundle, patch)
                return
        bundles.append(_merge({}, patch))
        return

    if action in {"route", "repair"}:
        if "route" in patch and len(patch) > 2:
            raise ValueError("Use route or inline route fields, not both")
        _fields(
            patch,
            {"id"}
            if action == "repair"
            else {"id", "route", "mode", "via", "slack_pct"},
        )
        route = patch.get("route", {k: v for k, v in patch.items() if k != "id"})
        patch = {"id": ident, "route": route or {"mode": "auto", "via": []}}
    _fields(
        patch,
        {
            "id",
            "from",
            "to",
            "awg",
            "color",
            "diameter_mm",
            "min_bend_radius_mm",
            "route",
            "net",
            "type",
            "allowance_mm",
            "current_a",
            "voltage_v",
        },
    )
    for key in ("allowance_mm", "current_a", "voltage_v"):
        if key in patch and _number(patch[key]) < 0:
            raise ValueError(f"Negative {key}")
    for key in ("from", "to", "color", "net", "type"):
        if key in patch or (action == "connect" and key in {"from", "to"}):
            _text(patch.get(key), key)
    for key in ("diameter_mm", "min_bend_radius_mm"):
        if key in patch and _number(patch[key]) <= 0:
            raise ValueError(f"Expected positive {key}")
    if "awg" in patch and (
        type(patch["awg"]) is not int or not 0 <= patch["awg"] <= 60
    ):
        raise ValueError("Expected integer AWG 0–60")
    document["wires"] = wires
    matches = [i for i, wire in enumerate(wires) if wire["id"] == ident]
    if action == "connect" and not matches:
        wires.append(_merge({}, patch))
    elif action != "connect" and len(matches) == 1:
        index = matches[0]
        wires[index] = _merge(wires[index], patch)
    else:
        raise ValueError(f"Missing or duplicate wire ID: {ident}")


def _improved(before: Data, after: Data, ident: str) -> bool:
    def issues(result: Data) -> Counter[tuple[str | None, str]]:
        return Counter((item.get("wire"), item["code"]) for item in result["issues"])

    old, new = issues(before), issues(after)
    return (
        new < old
        and any(wire == ident for wire, _ in old - new)
        and any(
            route["id"] == ident and len(route.get("points", [])) >= 2
            for route in after["routes"]
        )
    )


def _save(path: Path, original: bytes | None, document: Data) -> None:
    data = yaml.safe_dump(document, allow_unicode=True, sort_keys=False).encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
            if (
                path.is_symlink()
                or (path.read_bytes() if path.exists() else None) != original
            ):
                raise ValueError("Harness changed during edit; inspect and retry")
            if original is not None:
                temp.chmod(stat.S_IMODE(path.stat().st_mode) & 0o777)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def _check_path(root: Path, path: Path) -> None:
    if any(p.is_symlink() for p in (path, *path.parents) if p.is_relative_to(root)):
        raise ValueError("Harness symlinks are not allowed")


def _run(root: Path, request: Data) -> Data:
    action = request["action"]
    patch = request.get("patch", {})
    if action not in READS | EDITS | {"export"} or not isinstance(patch, dict):
        raise ValueError("Invalid wiring action or patch")
    relative = Path(_text(request.get("harness_path", DEFAULT), "harness path"))
    if (
        relative.is_absolute()
        or ".." in relative.parts
        or relative.suffix not in {".yaml", ".yml"}
    ):
        raise ValueError("Expected project-relative harness YAML path")
    path = root / relative
    _check_path(root, path)
    original = None
    document: Data = {"wires": []}
    if path.exists():
        if not path.is_file():
            raise ValueError("Expected a regular harness file")
        original = path.read_bytes()
        document = yaml.load(original, Loader=_HarnessLoader)
        if not isinstance(document, dict) or not isinstance(
            document.get("wires", []), list
        ):
            raise ValueError("Expected a harness mapping with a wire list")
        if not document.keys() & {"wires", "physical", "connectors"}:
            raise ValueError("Not a wiring harness")
    elif action not in {"connect", "add_clip"} or str(relative) != DEFAULT:
        raise FileNotFoundError(f"Missing harness: {relative}")

    expected = request.get("expected_revision")
    if expected is not None and (
        original is None or hashlib.sha256(original).hexdigest() != expected
    ):
        raise ValueError("Harness changed. Reload the model before editing.")
    previous = document
    if action in EDITS or (action == "preview" and patch):
        document = deepcopy(previous)
        if action == "connect" and set(patch) == {"wire"}:
            patch = patch["wire"]
            if not isinstance(patch, dict):
                raise ValueError("Expected wire object")
        _edit(document, action, patch)
    elif patch:
        raise ValueError(f"No patch expected for {action}")
    from ..physical_wiring import solve_physical
    from ..wiring_import import import_geometry

    physical = solve_physical(import_geometry(document, root))
    if action == "repair":
        before = solve_physical(import_geometry(previous, root))
        if not _improved(before, physical, patch["id"]):
            document, physical = previous, before
    changed = action in EDITS and document != previous
    result: Data = {"physical": physical, "document": document, "changed": changed}
    json.dumps(
        result, allow_nan=False
    )  # Ensure a serializable response before committing.
    if changed:
        _check_path(root, path)
        path.parent.mkdir(parents=True, exist_ok=True)
        _save(path, original, document)
    elif action == "export":
        from ..wiring_exports import export_wiring

        directory = Path(tempfile.mkdtemp(prefix="wiring-export-", dir=root))
        outputs = export_wiring(document, physical, directory)
        result["exports"] = [str(file.resolve().relative_to(root)) for file in outputs]
    if path.exists():
        content = path.read_bytes() if changed else original
        if content is not None:
            result["revision"] = hashlib.sha256(content).hexdigest()
    return result


def run_request(request: Data) -> Data:
    root = Path(_text(request["project_dir"], "project directory")).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Expected a project directory")
    # Serialize read-modify-replace across independent tool and RPC processes.
    if os.name == "posix" and request["action"] in EDITS:
        import fcntl

        fd = os.open(root, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            return _run(root, request)
        finally:
            os.close(fd)
    return _run(root, request)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", type=Path, required=True)
    args = parser.parse_args()
    try:
        result = run_request(json.loads(args.request.read_text(encoding="utf-8")))
    except Exception as exc:
        result = {"error": str(exc) or type(exc).__name__}
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
