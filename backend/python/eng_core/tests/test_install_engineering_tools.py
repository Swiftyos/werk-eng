from __future__ import annotations

import hashlib
import importlib.util
import io
import subprocess
import sys
from pathlib import Path
from typing import NoReturn, Protocol, cast

import pytest

SCRIPT_PATH = (
    Path(__file__).resolve().parents[3] / "scripts" / "install_engineering_tools.py"
)
SPEC = importlib.util.spec_from_file_location(
    "eng_bench_install_engineering_tools", SCRIPT_PATH
)
assert SPEC is not None and SPEC.loader is not None
installer = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = installer
SPEC.loader.exec_module(installer)


def _paths(tmp_path: Path) -> tuple[Path, Path, Path]:
    return tmp_path / "project", tmp_path / "tools", tmp_path / "bin"


class _ToolResult(Protocol):
    status: str
    detail: str


class _Installer(Protocol):
    def install_solidcraft(self) -> _ToolResult: ...
    def install_mcp(self) -> _ToolResult: ...
    def install_analysis_situs(self) -> _ToolResult: ...
    def install_elmer(self) -> _ToolResult: ...
    def install_su2(self) -> _ToolResult: ...
    def install_openems(self) -> _ToolResult: ...
    def install_nec2c(self) -> _ToolResult: ...


def _dry_installer(tmp_path: Path, **kwargs: object) -> _Installer:
    project, tools, bin_dir = _paths(tmp_path)
    return cast(
        _Installer,
        installer.Installer(
            project_root=project,
            tools_dir=tools,
            bin_dir=bin_dir,
            dry_run=True,
            system="Darwin",
            machine="arm64",
            **kwargs,
        ),
    )


def test_dry_run_has_no_writes_downloads_or_processes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    project, tools, bin_dir = _paths(tmp_path)
    calls: list[tuple[tuple[object, ...], dict[str, object]]] = []

    def forbidden(*args: object, **kwargs: object) -> NoReturn:
        calls.append((args, kwargs))
        raise AssertionError("dry-run attempted process or network I/O")

    monkeypatch.setattr(installer.host_platform, "system", lambda: "Darwin")
    monkeypatch.setattr(installer.host_platform, "machine", lambda: "arm64")
    monkeypatch.setattr(installer.subprocess, "run", forbidden)
    monkeypatch.setattr(installer.urllib.request, "urlopen", forbidden)

    status = installer.main(
        [
            "all",
            "--dry-run",
            "--project-root",
            str(project),
            "--tools-dir",
            str(tools),
            "--bin-dir",
            str(bin_dir),
        ]
    )

    # Source-only and explicitly unavailable entries make the request incomplete.
    assert status == 1
    assert calls == []
    assert not project.exists()
    assert not tools.exists()
    assert not bin_dir.exists()
    output = capsys.readouterr().out
    assert "DRY RUN COMPLETE" in output
    assert "planned, not installed" in output
    assert "skipped/source-build-required" in output
    assert "export PATH=" in output
    assert "/opt/homebrew/bin" in output
    assert str(bin_dir) in output
    assert "--system-site-packages" in output
    assert "lxml==6.2.1" in output
    assert "solidcraft==0.80.0" in output
    assert "mcp==2.4.1" in output
    assert "KICAD_PATH=" in output
    assert "gmsh==5.0.0" in output
    assert "gmsh -version" in output
    assert "gmsh --version" not in output


def test_single_tool_dry_run(capsys: pytest.CaptureFixture[str]) -> None:
    assert installer.main(["--dry-run", "--tool", "solidcraft"]) == 0
    output = capsys.readouterr().out
    assert "[planned] solidcraft:" in output
    assert output.count("[planned]") == 1
    with pytest.raises(SystemExit) as error:
        installer.main(["solvers", "--tool", "solidcraft", "--dry-run"])
    assert error.value.code == 2


def test_unsupported_platform_and_source_only_reporting(tmp_path: Path) -> None:
    mac = _dry_installer(tmp_path)
    analysis = mac.install_analysis_situs()
    assert analysis.status == "skipped"
    assert "unavailable on macOS/arm64" in analysis.detail
    assert "placeholder" in analysis.detail

    for operation in (
        mac.install_elmer,
        mac.install_su2,
        mac.install_openems,
        mac.install_nec2c,
    ):
        result = operation()
        assert result.status == "skipped"
        assert "source-build-required" in result.detail
    assert "CSXCAD" in mac.install_openems().detail
    assert "PyNEC" in mac.install_nec2c().detail
    assert "insufficient" in mac.install_nec2c().detail

    other = installer.Installer(
        project_root=tmp_path / "other-project",
        tools_dir=tmp_path / "other-tools",
        bin_dir=tmp_path / "other-bin",
        dry_run=True,
        system="Linux",
        machine="x86_64",
    )
    assert other.install_prusa().status == "skipped"
    assert other.install_python_fcl().status == "skipped"
    assert other.install_calculix().status == "skipped"
    assert other.install_openfoam().status == "skipped"


def test_checksum_mismatch_fails_and_removes_partial_download(tmp_path: Path) -> None:
    payload = tmp_path / "payload.whl"
    payload.write_bytes(b"actual bytes")
    with pytest.raises(installer.ChecksumMismatch, match="SHA-256 mismatch"):
        installer.verify_sha256(payload, "0" * 64)

    expected = hashlib.sha256(b"expected bytes").hexdigest()
    target = tmp_path / "download.whl"

    def fake_opener(url: str, timeout: float) -> io.BytesIO:
        assert url.startswith("https://files.pythonhosted.org/")
        return io.BytesIO(b"corrupt bytes")

    with pytest.raises(installer.ChecksumMismatch):
        installer.download_file(
            "https://files.pythonhosted.org/packages/example.whl",
            target,
            expected,
            opener=fake_opener,
        )
    assert not target.exists()
    assert list(tmp_path.glob("download.whl.*.part")) == []


def test_openfoam_command_is_pinned_and_inspected() -> None:
    commands = installer.openfoam_commands()
    assert commands[0] == [
        "docker",
        "pull",
        "--platform",
        "linux/arm64",
        installer.OPENFOAM_IMAGE,
    ]
    assert installer.OPENFOAM_IMAGE.endswith(installer.OPENFOAM_DIGEST)
    assert commands[1][:4] == ["docker", "image", "inspect", "--format"]
    assert commands[2][:4] == ["docker", "image", "inspect", "--format"]
    assert all(installer.OPENFOAM_IMAGE in command for command in commands)
    assert installer.openfoam_pull_command() == commands[0]


def test_existing_dfm_tools_are_reused_with_real_version_flags(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project, tools, bin_dir = _paths(tmp_path)
    commands: list[list[str]] = []

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        commands.append(cmd)
        if "--help" in cmd:
            return subprocess.CompletedProcess(
                cmd, 0, stdout="PrusaSlicer-2.9.8 based on Slic3r\n", stderr=""
            )
        return subprocess.CompletedProcess(cmd, 0, stdout="KiBot 1.9.1\n", stderr="")

    monkeypatch.setattr(
        installer.shutil,
        "which",
        lambda name: (
            f"/opt/homebrew/bin/{name}" if name in {"prusa-slicer", "kibot"} else None
        ),
    )
    real = installer.Installer(
        project_root=project,
        tools_dir=tools,
        bin_dir=bin_dir,
        dry_run=False,
        system="Darwin",
        machine="arm64",
        runner=fake_run,
    )
    assert real.install_prusa().status == "existing"
    assert real.install_kibot().status == "existing"
    assert any("--help" in command for command in commands)
    assert not tools.exists()
    assert not bin_dir.exists()


def test_no_placeholder_or_unpinned_images_and_main_wheel_pins() -> None:
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    for forbidden in (
        "ghcr.io/eng-bench",
        "unifem",
        "elmerfem",
        "opencax",
        "su2code",
        ":latest",
    ):
        assert forbidden not in source
    assert (
        installer.PRUSA_SHA256
        == "5197755e24f3f11d354b8920b95dbaed20049ad4cea70656d2a7f7e98171a2c3"
    )
    assert (
        installer.KIBOT_WHEEL.sha256
        == "0945eb540d85ff205105445308975a2cc958b7d0f84636a2f7ed8af3236689c5"
    )
    assert (
        installer.TRIMESH_WHEEL.sha256
        == "157a7a72b69928e3664e308635e9ab70cd494fa49d6dbaab8882b6d1e65a7ae4"
    )
    assert (
        installer.PYTHON_FCL_WHEEL.sha256
        == "47238454103b8e5e66ca285aae84aa9c2386ae4fe3f2d392f1cbabe24bd69b1a"
    )
    assert installer.PYTHON_FCL_WHEEL.tags == ("cp312", "macosx", "arm64")


def test_calculix_existing_install_accepts_documented_version_exit_201(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project, tools, bin_dir = _paths(tmp_path)
    ccx = tools / "calculix-2.24" / "bin" / "ccx"
    ccx.parent.mkdir(parents=True)
    ccx.write_text("#!/bin/sh\nexit 201\n", encoding="utf-8")
    ccx.chmod(0o755)

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        assert cmd[-1] == "-v"
        return subprocess.CompletedProcess(
            cmd, 201, stdout="This is Version 2.24\n", stderr=""
        )

    monkeypatch.setattr(
        installer.shutil,
        "which",
        lambda name: "/opt/homebrew/bin/micromamba" if name == "micromamba" else None,
    )
    real = installer.Installer(
        project_root=project,
        tools_dir=tools,
        bin_dir=bin_dir,
        dry_run=False,
        system="Darwin",
        machine="arm64",
        runner=fake_run,
    )
    result = real.install_calculix()
    assert result.status == "existing"
    assert (bin_dir / "ccx").is_symlink()
    assert (bin_dir / "ccx").resolve() == ccx.resolve()


def test_existing_source_builds_are_reused_with_identity_and_import_checks(
    tmp_path: Path,
) -> None:
    project, tools, bin_dir = _paths(tmp_path)
    targets = {
        "elmer": tools / "elmer-source" / "bin" / "ElmerSolver",
        "su2": tools / "su2-source" / "bin" / "SU2_CFD",
        "nec2c": tools / "nec2-source" / "bin" / "nec2c",
        "openems": tools / "openems-source" / "venv" / "bin" / "python",
    }
    for target in targets.values():
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        target.chmod(0o755)

    commands: list[list[str]] = []

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        commands.append(cmd)
        executable = Path(cmd[0]).name
        if executable == "ElmerSolver":
            return subprocess.CompletedProcess(
                cmd, 1, stdout="ELMER SOLVER (v 26.2)\n", stderr=""
            )
        if executable == "SU2_CFD":
            return subprocess.CompletedProcess(cmd, 0, stdout="SU2 v8.6.0\n", stderr="")
        if executable == "nec2c":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="nec2c 1.3.1\n", stderr=""
            )
        if "-c" in cmd:
            return subprocess.CompletedProcess(
                cmd, 0, stdout="openEMS==0.37.0\nCSXCAD==0.8.0\n", stderr=""
            )
        raise AssertionError(f"unexpected command: {cmd}")

    real = installer.Installer(
        project_root=project,
        tools_dir=tools,
        bin_dir=bin_dir,
        dry_run=False,
        system="Darwin",
        machine="arm64",
        runner=fake_run,
    )
    assert real.install_elmer().status == "existing"
    assert real.install_su2().status == "existing"
    assert real.install_nec2c().status == "existing"
    assert real.install_openems().status == "existing"

    for name in ("elmer", "su2", "nec2c"):
        assert (bin_dir / targets[name].name).resolve() == targets[name].resolve()
    wrapper = tools / "openems-source-wrapper.sh"
    assert (bin_dir / "openems-python").resolve() == wrapper.resolve()
    assert str(targets["openems"]) in wrapper.read_text(encoding="utf-8")
    assert any(cmd[0] == str(bin_dir / "openems-python") for cmd in commands)


def test_openems_import_failure_does_not_create_wrapper(tmp_path: Path) -> None:
    project, tools, bin_dir = _paths(tmp_path)
    python = tools / "openems-source" / "venv" / "bin" / "python"
    python.parent.mkdir(parents=True)
    python.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
    python.chmod(0o755)
    real = installer.Installer(
        project_root=project,
        tools_dir=tools,
        bin_dir=bin_dir,
        dry_run=False,
        system="Darwin",
        machine="arm64",
        runner=lambda cmd, **kwargs: subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="ModuleNotFoundError: CSXCAD\n"
        ),
    )
    with pytest.raises(installer.InstallError, match="import check"):
        real.install_openems()
    assert not (tools / "openems-source-wrapper.sh").exists()
    assert not bin_dir.exists()
