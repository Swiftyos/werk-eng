"""Command-line interface for local automation and verification."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from .adapters.materials_adapter import (
    DEFAULT_MATERIALS_PROJECT_FIELDS,
    MaterialsProjectClient,
    refresh_materials_project_cache,
)
from .adapters.registry import default_registry
from .schema import write_schemas
from .service import EngineeringService
from .workshop import validate_workshop


def emit(value: object) -> None:
    print(json.dumps(value, indent=2, default=str))


def _parse_json_object(raw: str, label: str) -> dict[str, Any]:
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError(f"{label} must be a JSON object")
    return parsed


def _parse_json_array(raw: str, label: str) -> list[Any]:
    parsed = json.loads(raw)
    if not isinstance(parsed, list):
        raise ValueError(f"{label} must be a JSON array")
    return parsed


def main() -> int:
    parser = argparse.ArgumentParser(prog="eng-core")
    subparsers = parser.add_subparsers(dest="command", required=True)
    for name in ("inspect", "validate", "build", "run", "run-solver", "run-adapter"):
        subparser = subparsers.add_parser(name)
        subparser.add_argument("project", type=Path)
        if name in ("run", "run-solver", "run-adapter"):
            subparser.add_argument("--adapter", default="geometry_check")
            subparser.add_argument("--workshop", type=Path, default=None)
            subparser.add_argument(
                "--backend", choices=("auto", "native", "docker"), default="auto"
            )
            subparser.add_argument(
                "--params", default=None, help="JSON object of adapter parameters"
            )
            subparser.add_argument(
                "--force-build",
                action="store_true",
                help="Force a project build before running the adapter",
            )
    subparsers.add_parser("list-adapters")
    probe_cmd = subparsers.add_parser("probe-adapters")
    probe_cmd.add_argument(
        "--backend", choices=("auto", "native", "docker"), default="auto"
    )
    get_run = subparsers.add_parser("get-run")
    get_run.add_argument("project", type=Path)
    get_run.add_argument("run_id")
    update = subparsers.add_parser("update-node")
    update.add_argument("project", type=Path)
    update.add_argument("node_id")
    update.add_argument("patch", help="JSON object containing node fields")
    schema = subparsers.add_parser("schema")
    schema.add_argument("--output-dir", type=Path, default=Path("schema"))

    val_ws = subparsers.add_parser("validate-workshop")
    val_ws.add_argument("workshop", type=Path)

    eval_ws = subparsers.add_parser("evaluate-workshop")
    eval_ws.add_argument("project", type=Path)
    eval_ws.add_argument("--workshop", type=Path, required=True)
    eval_ws.add_argument("--build", action="store_true")

    gen_trav = subparsers.add_parser("generate-traveler")
    gen_trav.add_argument("project", type=Path)
    gen_trav.add_argument("--workshop", type=Path, required=True)
    gen_trav.add_argument("--nodes", nargs="*", default=None)

    ingest = subparsers.add_parser("ingest-readings")
    ingest.add_argument("project", type=Path)
    ingest.add_argument("--traveler-id", required=True)
    ingest.add_argument(
        "--readings", required=True, help="JSON array of TravelerReading objects"
    )
    ingest.add_argument("--workshop", type=Path, default=None)

    refresh = subparsers.add_parser(
        "refresh-materials",
        help="Explicitly refresh the permanent repo Materials Project cache",
    )
    refresh.add_argument("material_ids", nargs="+", help="Materials Project IDs")
    refresh.add_argument(
        "--fields",
        default=",".join(DEFAULT_MATERIALS_PROJECT_FIELDS),
        help="Comma-separated summary fields to cache",
    )
    refresh.add_argument("--timeout-seconds", type=float, default=20.0)

    sp_search = subparsers.add_parser(
        "search-standard-parts",
        help="Search standard CAD parts via the standard_parts adapter",
    )
    sp_search.add_argument("project", type=Path)
    sp_search.add_argument("query", help="Search query string")
    sp_search.add_argument("--provider", default="auto")
    sp_search.add_argument("--format", default="step")
    sp_search.add_argument("--limit", type=int, default=10)

    sp_import = subparsers.add_parser(
        "import-standard-part",
        help="Download and import a standard CAD part into a project",
    )
    sp_import.add_argument("project", type=Path)
    sp_import.add_argument("part_id", help="Provider part ID or URL")
    sp_import.add_argument("--provider", default="auto")
    sp_import.add_argument("--format", default="step")
    sp_import.add_argument("--parts-dir", default="parts")
    sp_import.add_argument(
        "--generate-loader",
        action="store_true",
        help="Generate a scripts/import_<part>.py loader compatible with cad_build",
    )
    sp_import.add_argument(
        "--refresh",
        action="store_true",
        help="Re-download even if a hash-verified local copy exists",
    )

    hist = subparsers.add_parser("history", help="List design revision history")
    hist.add_argument("project", type=Path)
    hist.add_argument("--ref", default="HEAD")
    hist.add_argument("--limit", type=int, default=50)

    diff_cmd = subparsers.add_parser("diff", help="Diff two design revisions")
    diff_cmd.add_argument("project", type=Path)
    diff_cmd.add_argument("from_ref")
    diff_cmd.add_argument("to_ref", nargs="?", default="HEAD")

    branch_cmd = subparsers.add_parser("branch", help="List or create branches")
    branch_cmd.add_argument("project", type=Path)
    branch_cmd.add_argument("name", nargs="?", default=None)
    branch_cmd.add_argument("--from-ref", default="HEAD")

    checkout_cmd = subparsers.add_parser("checkout", help="Switch HEAD to a ref")
    checkout_cmd.add_argument("project", type=Path)
    checkout_cmd.add_argument("ref")

    tag_cmd = subparsers.add_parser("tag", help="Create an immutable release tag")
    tag_cmd.add_argument("project", type=Path)
    tag_cmd.add_argument("name")
    tag_cmd.add_argument("--ref", default="HEAD")

    rollback_cmd = subparsers.add_parser(
        "rollback", help="Create a new revision restoring an earlier ref"
    )
    rollback_cmd.add_argument("project", type=Path)
    rollback_cmd.add_argument("to_ref")
    rollback_cmd.add_argument("--author", default="user")
    rollback_cmd.add_argument("--message", default=None)

    exp_cmd = subparsers.add_parser(
        "export-yaml", help="Export a deterministic spine.yaml snapshot"
    )
    exp_cmd.add_argument("project", type=Path)
    exp_cmd.add_argument("--ref", default="HEAD")
    exp_cmd.add_argument("--include-verification", action="store_true")
    exp_cmd.add_argument("--no-requirements", action="store_true")

    imp_cmd = subparsers.add_parser(
        "import-yaml", help="Import spine.yaml into the SQLite revision store"
    )
    imp_cmd.add_argument("project", type=Path)
    imp_cmd.add_argument("--path", type=Path, default=None)
    imp_cmd.add_argument("--author", default="import")
    imp_cmd.add_argument("--message", default="Import from spine.yaml")
    imp_cmd.add_argument("--branch", default=None)

    args = parser.parse_args()
    try:
        if args.command == "schema":
            emit([str(path) for path in write_schemas(args.output_dir)])
            return 0
        if args.command == "validate-workshop":
            _, workshop_report = validate_workshop(args.workshop)
            emit(workshop_report.model_dump(mode="json"))
            return 0 if workshop_report.valid else 1
        if args.command == "list-adapters":
            emit({"adapters": default_registry().names()})
            return 0
        if args.command == "probe-adapters":
            emit({"adapters": default_registry().probe_all(backend=args.backend)})
            return 0
        if args.command == "refresh-materials":
            fields = tuple(
                field.strip() for field in args.fields.split(",") if field.strip()
            )
            cache = refresh_materials_project_cache(
                MaterialsProjectClient(timeout_seconds=args.timeout_seconds),
                args.material_ids,
                fields=fields,
            )
            emit(
                {
                    "cache": "repo",
                    "persistence": "permanent",
                    "refreshed_material_ids": args.material_ids,
                    "snapshot_count": len(cache.snapshots),
                }
            )
            return 0
        with EngineeringService(args.project) as service:
            return _dispatch_project_command(service, args)
    except Exception as exc:
        print(f"eng-core: {exc}", file=sys.stderr)
        return 1


def _dispatch_project_command(
    service: EngineeringService, args: argparse.Namespace
) -> int:
    if args.command == "inspect":
        emit(service.inspect())
    elif args.command == "validate":
        report = service.validate()
        emit(report.model_dump(mode="json"))
        return 0 if report.valid else 1
    elif args.command == "build":
        emit(service.build())
    elif args.command in ("run", "run-solver", "run-adapter"):
        extra_params = (
            _parse_json_object(args.params, "--params") if args.params else None
        )
        emit(
            service.run(
                args.adapter,
                workshop_path=args.workshop,
                parameters=extra_params,
                backend=args.backend,
                force_build=args.force_build,
            )
        )
    elif args.command == "get-run":
        emit(service.get_run(args.run_id))
    elif args.command == "update-node":
        emit(service.update_node(args.node_id, _parse_json_object(args.patch, "patch")))
    elif args.command == "evaluate-workshop":
        emit(service.evaluate_workshop(args.workshop, build=args.build))
    elif args.command == "generate-traveler":
        emit(service.generate_traveler(args.workshop, node_ids=args.nodes))
    elif args.command == "search-standard-parts":
        emit(
            service.run(
                "standard_parts",
                parameters={
                    "action": "search",
                    "query": args.query,
                    "provider": args.provider,
                    "format": args.format,
                    "limit": args.limit,
                },
            )
        )
    elif args.command == "import-standard-part":
        emit(
            service.run(
                "standard_parts",
                parameters={
                    "action": "import",
                    "part_id": args.part_id,
                    "provider": args.provider,
                    "format": args.format,
                    "parts_dir": args.parts_dir,
                    "generate_loader": args.generate_loader,
                    "refresh": args.refresh,
                },
            )
        )
    elif args.command == "ingest-readings":
        emit(
            service.ingest_traveler_readings(
                args.traveler_id,
                _parse_json_array(args.readings, "--readings"),
                workshop_path=args.workshop,
            )
        )
    elif args.command == "history":
        emit(service.history(ref=args.ref, limit=args.limit))
    elif args.command == "diff":
        emit(service.diff(args.from_ref, to_ref=args.to_ref))
    elif args.command == "branch":
        if args.name is None:
            emit(service.list_refs())
        else:
            emit(service.create_branch(args.name, from_ref=args.from_ref))
    elif args.command == "checkout":
        emit(service.checkout(args.ref))
    elif args.command == "tag":
        emit(service.create_tag(args.name, ref=args.ref))
    elif args.command == "rollback":
        emit(service.rollback(args.to_ref, author=args.author, message=args.message))
    elif args.command == "export-yaml":
        emit(
            service.export_yaml(
                ref=args.ref,
                include_verification=args.include_verification,
                write_requirements=not args.no_requirements,
            )
        )
    elif args.command == "import-yaml":
        emit(
            service.import_yaml(
                path=args.path,
                author=args.author,
                message=args.message,
                branch=args.branch,
            )
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
