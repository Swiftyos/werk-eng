"""CLI bridge for SQLite ProjectStore revision history, diff, checkout, and YAML export."""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from pathlib import Path
from typing import Any

from .sqlite_store import SqliteProjectStore


def _run(request: dict[str, Any]) -> dict[str, Any]:
    project_dir = Path(str(request["project_dir"])).expanduser().resolve()
    if not project_dir.is_dir():
        raise ValueError(f"project_dir is not an existing directory: {project_dir}")
    action = str(request.get("action") or "log").strip()
    store = SqliteProjectStore(project_dir)
    if not store.is_initialized():
        yaml_path = project_dir / "spine.yaml"
        if yaml_path.is_file():
            store.migrate_from_yaml(import_runs=True, author="agent")
        else:
            raise ValueError(f"No .engbench/project.db or spine.yaml in {project_dir}")

    if action == "log":
        limit = max(1, min(int(request.get("limit", 20)), 100))
        ref = str(request.get("ref") or "HEAD")
        revs = store.list_revisions(ref, limit=limit)
        refs = store.list_refs()
        return {
            "ok": True,
            "action": "log",
            "project_path": str(project_dir),
            "refs": [r.model_dump(mode="json") for r in refs],
            "revisions": [r.model_dump(mode="json") for r in revs],
        }
    if action == "diff":
        from_ref = str(request["from_ref"])
        to_ref = str(request.get("to_ref") or "HEAD")
        diffs = store.diff_revisions(from_ref, to_ref)
        return {
            "ok": True,
            "action": "diff",
            "from_ref": from_ref,
            "to_ref": to_ref,
            "diffs": [d.model_dump(mode="json") for d in diffs],
        }
    if action == "checkout":
        target_ref = str(request["ref"])
        new_rev = store.rollback(target_ref, author="agent")
        return {
            "ok": True,
            "action": "checkout",
            "target_ref": target_ref,
            "new_revision": new_rev.model_dump(mode="json"),
        }
    if action == "export_yaml":
        ref = str(request.get("ref") or "HEAD")
        exported = store.export_yaml(ref)
        return {
            "ok": True,
            "action": "export_yaml",
            "ref": ref,
            "path": str(exported),
        }
    raise ValueError(f"Unsupported project_history action: {action!r}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        result = _run(request)
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        print(f"project_history_cli error ({type(exc).__name__}): {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
