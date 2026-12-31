from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Any

import pytest
from eng_core.models import NodeKind
from eng_core.project_files import MAX_SOURCE_BYTES, create_project, write_source
from eng_core.spine import load_spine, validate_project


def _create(project: Path) -> dict[str, Any]:
    return create_project(project, "Example", "Generic project description")


def test_create_project_new_directory_bootstraps_valid_minimal_spine(
    tmp_path: Path,
) -> None:
    project = tmp_path / "new-project"

    result = _create(project)

    assert result["project_path"] == str(project.resolve())
    assert (
        result["spine_sha256"]
        == hashlib.sha256((project / "spine.yaml").read_bytes()).hexdigest()
    )
    assert result["validation"]["valid"] is True
    assert result["validation"]["node_count"] == 1
    assert (project / "scripts").is_dir()
    spine = load_spine(project)
    assert spine.project.name == "Example"
    assert spine.project.description == "Generic project description"
    assert spine.root.id == "root"
    assert spine.root.kind == NodeKind.ASSEMBLY
    assert spine.root.description
    _, report = validate_project(project)
    assert report.valid


def test_create_project_accepts_existing_empty_real_directory(tmp_path: Path) -> None:
    project = tmp_path / "empty"
    project.mkdir()

    result = _create(project)

    assert result["validation"]["valid"] is True
    assert (project / "spine.yaml").is_file()
    assert (project / "scripts").is_dir()


def test_create_project_allows_nonempty_workspace_and_rejects_existing_project(
    tmp_path: Path,
) -> None:
    nonempty = tmp_path / "nonempty"
    nonempty.mkdir()
    marker = nonempty / "README.md"
    marker.write_text("# Existing workspace\n", encoding="utf-8")
    result = _create(nonempty)
    assert result["validation"]["valid"] is True
    assert result["revision_id"].startswith("rev_")
    assert marker.read_text(encoding="utf-8") == "# Existing workspace\n"
    assert (nonempty / ".engbench" / "project.db").is_file()
    assert (nonempty / "spine.yaml").is_file()
    assert (nonempty / "scripts").is_dir()

    # Re-initializing an already-initialized project is rejected
    with pytest.raises(ValueError, match="spine.yaml"):
        _create(nonempty)

    # Existing .engbench/project.db alone (even without spine.yaml) is rejected
    (nonempty / "spine.yaml").unlink()
    with pytest.raises(ValueError, match="project.db"):
        _create(nonempty)

    with_spine = tmp_path / "with-spine"
    with_spine.mkdir()
    spine = with_spine / "spine.yaml"
    spine.write_text("original", encoding="utf-8")
    with pytest.raises(ValueError, match="spine.yaml"):
        _create(with_spine)
    assert spine.read_text(encoding="utf-8") == "original"


def test_create_project_requires_existing_parent_and_rejects_symlink(
    tmp_path: Path,
) -> None:
    with pytest.raises(ValueError, match="parent"):
        _create(tmp_path / "missing" / "project")
    assert not (tmp_path / "missing").exists()

    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        _create(link)
    assert list(real.iterdir()) == []


def test_write_source_creates_nested_utf8_python_atomically(tmp_path: Path) -> None:
    project = tmp_path / "project"
    _create(project)
    content = "# héllo\nVALUE = 42\n"

    result = write_source(project, "scripts/nested/example.py", content)

    target = project / "scripts" / "nested" / "example.py"
    payload = content.encode("utf-8")
    assert result == {
        "path": "scripts/nested/example.py",
        "sha256": hashlib.sha256(payload).hexdigest(),
        "byte_count": len(payload),
        "created": True,
    }
    assert target.read_bytes() == payload
    assert list(target.parent.glob("*.tmp")) == []
    assert list(target.parent.glob(".*.tmp")) == []


@pytest.mark.parametrize(
    "path",
    [
        "../outside.py",
        "scripts/../outside.py",
        "/absolute.py",
        "scripts/readme.txt",
        "other/example.py",
        "spine.yaml",
        "requirements.yaml",
        "runs/example.py",
        "artifacts/example.py",
        ".git/example.py",
        "scripts/.hidden.py",
        "scripts/__pycache__/example.py",
        "scripts\\example.py",
        "scripts/bad\x00name.py",
    ],
)
def test_write_source_rejects_unsafe_paths_without_creating_files(
    tmp_path: Path, path: str
) -> None:
    project = tmp_path / "project"
    _create(project)
    before = (project / "spine.yaml").read_bytes()

    with pytest.raises(ValueError):
        write_source(project, path, "VALUE = 1\n")

    assert (project / "spine.yaml").read_bytes() == before
    assert list((project / "scripts").iterdir()) == []
    assert not (tmp_path / "outside.py").exists()


def test_write_source_rejects_symlinked_project_root(tmp_path: Path) -> None:
    real = tmp_path / "real"
    _create(real)
    link = tmp_path / "linked-project"
    link.symlink_to(real, target_is_directory=True)

    with pytest.raises(ValueError, match="Project root.*symlink"):
        write_source(link, "scripts/example.py", "VALUE = 1\n")
    assert not (real / "scripts" / "example.py").exists()


def test_write_source_rejects_symlinked_parent_and_target(tmp_path: Path) -> None:
    project = tmp_path / "project"
    _create(project)
    outside = tmp_path / "outside"
    outside.mkdir()

    (project / "scripts" / "nested").symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError, match="parent.*symlink"):
        write_source(project, "scripts/nested/escape.py", "VALUE = 1\n")
    assert list(outside.iterdir()) == []
    (project / "scripts" / "nested").unlink()

    original = outside / "original.py"
    original.write_text("ORIGINAL = True\n", encoding="utf-8")
    (project / "scripts" / "target.py").symlink_to(original)
    with pytest.raises(ValueError, match="target.*symlink"):
        write_source(project, "scripts/target.py", "CHANGED = True\n")
    assert original.read_text(encoding="utf-8") == "ORIGINAL = True\n"


def test_write_source_enforces_create_and_overwrite_hash_rules(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    _create(project)
    relative = "scripts/example.py"
    target = project / relative

    with pytest.raises(ValueError, match="omitted"):
        write_source(project, "scripts/new.py", "NEW = True\n", "0" * 64)
    assert not (project / "scripts" / "new.py").exists()

    created = write_source(project, relative, "VALUE = 1\n")
    original = target.read_bytes()
    with pytest.raises(ValueError, match="requires expected_sha256"):
        write_source(project, relative, "VALUE = 2\n")
    assert target.read_bytes() == original

    with pytest.raises(ValueError, match="mismatch"):
        write_source(project, relative, "VALUE = 2\n", "0" * 64)
    assert target.read_bytes() == original

    updated = write_source(project, relative, "VALUE = 2\n", created["sha256"])
    assert updated["created"] is False
    assert updated["sha256"] == hashlib.sha256(b"VALUE = 2\n").hexdigest()
    assert target.read_bytes() == b"VALUE = 2\n"


def test_write_source_failed_atomic_replace_preserves_original_and_cleans_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "project"
    _create(project)
    relative = "scripts/example.py"
    target = project / relative
    created = write_source(project, relative, "ORIGINAL = True\n")
    original = target.read_bytes()

    def fail_replace(
        source: str | os.PathLike[str], destination: str | os.PathLike[str]
    ) -> None:
        raise OSError("simulated replace failure")

    monkeypatch.setattr(os, "replace", fail_replace)
    with pytest.raises(OSError, match="simulated"):
        write_source(project, relative, "CHANGED = True\n", created["sha256"])

    assert target.read_bytes() == original
    assert list(target.parent.glob(".*.tmp")) == []


def test_write_source_enforces_utf8_and_one_mib_limit(tmp_path: Path) -> None:
    project = tmp_path / "project"
    _create(project)

    with pytest.raises(ValueError, match="UTF-8"):
        write_source(project, "scripts/invalid.py", "\ud800")
    with pytest.raises(ValueError, match="limit"):
        write_source(project, "scripts/large.py", "x" * (MAX_SOURCE_BYTES + 1))
    assert list((project / "scripts").iterdir()) == []


def test_write_source_error_messages_include_path_and_hashes(tmp_path: Path) -> None:
    project = tmp_path / "project"
    _create(project)
    created = write_source(project, "scripts/part.py", "X = 1\n")
    current_sha = created["sha256"]

    with pytest.raises(ValueError) as missing_exc:
        write_source(project, "scripts/part.py", "X = 2\n")
    assert "scripts/part.py" in str(missing_exc.value)
    assert current_sha in str(missing_exc.value)

    with pytest.raises(ValueError) as mismatch_exc:
        write_source(project, "scripts/part.py", "X = 2\n", expected_sha256="deadbeef")
    msg = str(mismatch_exc.value)
    assert "scripts/part.py" in msg
    assert "deadbeef" in msg
    assert current_sha in msg
