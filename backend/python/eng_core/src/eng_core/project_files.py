"""Safe project bootstrap and project-owned Python source writes."""

from __future__ import annotations

import os
import stat
import tempfile
from pathlib import Path, PurePosixPath
from typing import Any

from .models import Node, NodeKind, Project, Spine
from .spine import dump_spine, sha256_bytes, validate_project, validate_spine
from .sqlite_store import SqliteProjectStore

MAX_SOURCE_BYTES = 1024 * 1024
MAX_PROJECT_FILE_BYTES = 4 * 1024 * 1024

ALLOWED_PROJECT_FILE_ROOTS = frozenset(
    {"scripts", "electronics", "wiring", "sim", "kicad"}
)
ALLOWED_PROJECT_FILE_EXTENSIONS = frozenset(
    {
        ".py",
        ".kicad_sch",
        ".kicad_pcb",
        ".kicad_pro",
        ".kicad_dru",
        ".kicad_sym",
        ".kicad_mod",
        ".cir",
        ".sp",
        ".spice",
        ".s1p",
        ".s2p",
        ".nec",
        ".ato",
        ".yml",
        ".yaml",
        ".csv",
        ".json",
        ".dsn",
        ".ses",
    }
)
ALLOWED_PROJECT_FILENAMES = frozenset({"sym-lib-table", "fp-lib-table"})


def _absolute_path(value: str | Path) -> Path:
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    # Normalize lexically without resolving away a final symlink before lstat().
    return Path(os.path.abspath(path))


def _require_real_directory(path: Path, label: str) -> None:
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        raise ValueError(f"{label} does not exist: {path}") from None
    if stat.S_ISLNK(mode):
        raise ValueError(f"{label} must not be a symlink: {path}")
    if not stat.S_ISDIR(mode):
        raise ValueError(f"{label} must be a real directory: {path}")


def _atomic_write(path: Path, payload: bytes) -> None:
    """Replace path from a same-directory temporary file, cleaning up on failure."""
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            descriptor = -1
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except Exception:
        if descriptor >= 0:
            os.close(descriptor)
        temporary.unlink(missing_ok=True)
        raise


def _minimal_spine(name: str, description: str | None) -> Spine:
    return Spine(
        project=Project(
            name=name,
            description=description
            if description is not None
            else "Engineering project",
            metadata={"created_by": "eng_create_project"},
        ),
        root=Node(
            id="root",
            kind=NodeKind.ASSEMBLY,
            description=description
            if description is not None
            else "Root assembly for the engineering project",
            metadata={"source_directory": "scripts"},
        ),
        metadata={"created_by": "eng_create_project"},
    )


def create_project(
    project_path: str | Path,
    name: str,
    description: str | None = None,
) -> dict[str, Any]:
    """Create or bootstrap an empty project without following project symlinks."""
    spine = _minimal_spine(name, description)
    payload = dump_spine(spine).encode("utf-8")
    candidate = _absolute_path(project_path)
    _require_real_directory(candidate.parent, "Project parent")

    try:
        mode = candidate.lstat().st_mode
    except FileNotFoundError:
        mode = None

    # Validate the model before making any filesystem changes.
    report = validate_spine(spine, candidate, sha256_bytes(payload))
    if not report.valid:
        raise ValueError("Minimal spine validation failed")

    if mode is None:
        candidate.mkdir()
    else:
        if stat.S_ISLNK(mode):
            raise ValueError(f"Project path must not be a symlink: {candidate}")
        if not stat.S_ISDIR(mode):
            raise ValueError(f"Project path must be a real directory: {candidate}")
        if os.path.lexists(candidate / "spine.yaml"):
            raise ValueError(f"Project already contains spine.yaml: {candidate}")
        if os.path.lexists(candidate / ".engbench" / "project.db"):
            raise ValueError(
                f"Project already contains .engbench/project.db: {candidate}"
            )
        if os.path.lexists(candidate / "scripts"):
            _require_real_directory(candidate / "scripts", "Project scripts directory")
        if os.path.lexists(candidate / ".engbench"):
            _require_real_directory(candidate / ".engbench", "Project state directory")

    _require_real_directory(candidate, "Project root")
    root = candidate.resolve(strict=True)
    (root / "scripts").mkdir(exist_ok=True)
    with SqliteProjectStore(root) as store:
        rev = store.initialize(
            spine,
            author="system",
            message=f"Initialize project {name}",
        )
        store.export_yaml(
            "HEAD",
            include_verification=False,
            write_requirements=False,
        )

    _, report = validate_project(root)
    if not report.valid:
        raise ValueError("Created project failed spine validation")
    return {
        "project_path": str(root),
        "spine_sha256": report.spine_sha256,
        "revision_id": rev.revision_id,
        "design_hash": rev.design_hash,
        "validation": report.model_dump(mode="json"),
    }


def _source_relative_path(value: str) -> PurePosixPath:
    if not isinstance(value, str) or not value:
        raise ValueError("Source path must be a nonempty project-relative string")
    if "\\" in value:
        raise ValueError("Source path must not contain backslashes")
    if "\x00" in value:
        raise ValueError("Source path must not contain NUL")
    if value.startswith("/") or PurePosixPath(value).is_absolute():
        raise ValueError("Source path must be relative")

    components = value.split("/")
    if ".." in components:
        raise ValueError("Source path traversal is not allowed")
    if any(not component for component in components):
        raise ValueError("Source path contains an empty component")
    if any(component.startswith(".") for component in components):
        raise ValueError("Hidden source path components are not allowed")
    if "__pycache__" in components:
        raise ValueError("__pycache__ source path components are not allowed")
    if len(components) < 2 or components[0] != "scripts":
        raise ValueError("Source writes are allowed only below scripts/")

    relative = PurePosixPath(*components)
    if relative.suffix != ".py":
        raise ValueError("Only Python .py source files are allowed")
    return relative


def _project_file_relative_path(value: str) -> PurePosixPath:
    if not isinstance(value, str) or not value:
        raise ValueError("File path must be a nonempty project-relative string")
    if "\\" in value:
        raise ValueError("File path must not contain backslashes")
    if "\x00" in value:
        raise ValueError("File path must not contain NUL")
    if value.startswith("/") or PurePosixPath(value).is_absolute():
        raise ValueError("File path must be relative")

    components = value.split("/")
    if ".." in components:
        raise ValueError("File path traversal is not allowed")
    if any(not component for component in components):
        raise ValueError("File path contains an empty component")
    if any(component.startswith(".") for component in components):
        raise ValueError("Hidden file path components are not allowed")
    if "__pycache__" in components:
        raise ValueError("__pycache__ file path components are not allowed")
    if len(components) < 2 or components[0] not in ALLOWED_PROJECT_FILE_ROOTS:
        allowed_roots = ", ".join(sorted(ALLOWED_PROJECT_FILE_ROOTS))
        raise ValueError(
            f"Project file writes are allowed only below: {allowed_roots}"
        )

    relative = PurePosixPath(*components)
    if (
        relative.name not in ALLOWED_PROJECT_FILENAMES
        and relative.suffix.lower() not in ALLOWED_PROJECT_FILE_EXTENSIONS
    ):
        raise ValueError(
            f"Unsupported project file extension {relative.suffix!r} for {relative.as_posix()}"
        )
    return relative


def _check_source_parents(root: Path, relative: PurePosixPath) -> tuple[Path, bool]:
    current = root
    parents_exist = True
    for component in relative.parts[:-1]:
        current = current / component
        try:
            mode = current.lstat().st_mode
        except FileNotFoundError:
            parents_exist = False
            break
        if stat.S_ISLNK(mode):
            raise ValueError(f"Source parent must not be a symlink: {current}")
        if not stat.S_ISDIR(mode):
            raise ValueError(f"Source parent must be a real directory: {current}")
    return current, parents_exist


def _create_source_parents(root: Path, relative: PurePosixPath) -> Path:
    current = root
    for component in relative.parts[:-1]:
        current = current / component
        try:
            mode = current.lstat().st_mode
        except FileNotFoundError:
            current.mkdir()
            mode = current.lstat().st_mode
        if stat.S_ISLNK(mode):
            raise ValueError(f"Source parent must not be a symlink: {current}")
        if not stat.S_ISDIR(mode):
            raise ValueError(f"Source parent must be a real directory: {current}")
    return current


def _write_validated_file(
    project_path: str | Path,
    relative: PurePosixPath,
    content: str,
    expected_sha256: str | None,
    *,
    max_bytes: int,
) -> dict[str, Any]:
    if not isinstance(content, str):
        raise ValueError("Source content must be a UTF-8 string")
    try:
        payload = content.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("Source content must be valid UTF-8") from None
    if len(payload) > max_bytes:
        raise ValueError(f"Source content exceeds the {max_bytes}-byte limit")

    supplied_root = _absolute_path(project_path)
    _require_real_directory(supplied_root, "Project root")
    root = supplied_root.resolve(strict=True)
    parent, parents_exist = _check_source_parents(root, relative)
    target = root.joinpath(*relative.parts)

    try:
        target_mode = target.lstat().st_mode
    except FileNotFoundError:
        target_mode = None

    if target_mode is None:
        created = True
        if expected_sha256 is not None:
            raise ValueError("A new source file requires expected_sha256 to be omitted")
    else:
        created = False
        if stat.S_ISLNK(target_mode):
            raise ValueError(f"Source target must not be a symlink: {target}")
        if not stat.S_ISREG(target_mode):
            raise ValueError(f"Source target must be a regular file: {target}")
        current_sha256 = sha256_bytes(target.read_bytes())
        if expected_sha256 is None:
            raise ValueError(
                f"An existing source file ({relative.as_posix()}) requires expected_sha256 "
                f"(current_sha256={current_sha256!r})"
            )
        if not isinstance(expected_sha256, str) or current_sha256 != expected_sha256:
            raise ValueError(
                f"Source SHA-256 mismatch for {relative.as_posix()} "
                f"(expected_sha256={expected_sha256!r}, current_sha256={current_sha256!r}); "
                "file was not changed"
            )

    if not parents_exist:
        parent = _create_source_parents(root, relative)

    # Recheck all project-local parents and the target before atomic replacement.
    parent, parents_now_exist = _check_source_parents(root, relative)
    if not parents_now_exist:
        raise ValueError(
            "Source parent changed during validation; file was not changed"
        )
    _require_real_directory(parent, "Source parent")
    try:
        latest_mode = target.lstat().st_mode
    except FileNotFoundError:
        latest_mode = None
    if latest_mode is not None and stat.S_ISLNK(latest_mode):
        raise ValueError(f"Source target must not be a symlink: {target}")
    if created:
        if latest_mode is not None:
            raise ValueError(
                "Source target changed during validation; file was not changed"
            )
    else:
        if latest_mode is None or not stat.S_ISREG(latest_mode):
            raise ValueError(
                "Source target changed during validation; file was not changed"
            )
        if sha256_bytes(target.read_bytes()) != expected_sha256:
            raise ValueError(
                "Source target changed during validation; file was not changed"
            )

    _atomic_write(target, payload)
    return {
        "path": relative.as_posix(),
        "sha256": sha256_bytes(payload),
        "byte_count": len(payload),
        "created": created,
    }


def write_source(
    project_path: str | Path,
    path: str,
    content: str,
    expected_sha256: str | None = None,
) -> dict[str, Any]:
    """Atomically create or hash-concurrency-check a project Python source file."""
    relative = _source_relative_path(path)
    return _write_validated_file(
        project_path,
        relative,
        content,
        expected_sha256,
        max_bytes=MAX_SOURCE_BYTES,
    )


def write_project_file(
    project_path: str | Path,
    path: str,
    content: str,
    expected_sha256: str | None = None,
) -> dict[str, Any]:
    """Atomically create or hash-concurrency-check an engineering/electronics project file."""
    relative = _project_file_relative_path(path)
    return _write_validated_file(
        project_path,
        relative,
        content,
        expected_sha256,
        max_bytes=MAX_PROJECT_FILE_BYTES,
    )
