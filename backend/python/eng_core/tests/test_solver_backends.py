"""Fail-closed backend regression tests for FEA/CFD/EM adapter specifications."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from eng_core.adapters.calculix_adapter import CALCULIX_SPEC
from eng_core.adapters.elmer_adapter import ELMER_SPEC
from eng_core.adapters.gmsh_adapter import GMSH_SPEC
from eng_core.adapters.kicad_adapter import KICAD_SPEC
from eng_core.adapters.nec2_adapter import NEC2_SPEC
from eng_core.adapters.openems_adapter import OPENEMS_SPEC
from eng_core.adapters.openfoam_adapter import OPENFOAM_DOCKER_IMAGE, OPENFOAM_SPEC
from eng_core.adapters.runtime import ExecutionRuntime
from eng_core.adapters.spice_adapter import SPICE_SPEC
from eng_core.adapters.su2_adapter import SU2_SPEC


def test_unverified_solver_images_are_disabled() -> None:
    for spec in (
        CALCULIX_SPEC,
        ELMER_SPEC,
        GMSH_SPEC,
        SU2_SPEC,
        OPENEMS_SPEC,
        NEC2_SPEC,
        SPICE_SPEC,
        KICAD_SPEC,
    ):
        assert spec.docker_image is None, spec.adapter
        hint = spec.install_hint.lower()
        assert "no verified docker image" in hint or "no unverified substitute" in hint


def test_nec2_does_not_claim_pynec_is_executable() -> None:
    assert NEC2_SPEC.python_packages == ()
    assert "PyNEC alone is insufficient" in NEC2_SPEC.install_hint


def test_openfoam_uses_pinned_multiarch_image() -> None:
    assert OPENFOAM_DOCKER_IMAGE == (
        "opencfd/openfoam-default"
        "@sha256:33fb575aa9980d2bc42fd58c75ae698c489293ba30c991380fe3f899c622f319"
    )
    assert OPENFOAM_SPEC.docker_image == OPENFOAM_DOCKER_IMAGE
    assert OPENFOAM_SPEC.docker_platforms == ("linux/amd64", "linux/arm64")


def test_openfoam_probe_requires_local_pinned_arm64_image() -> None:
    def runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        if len(cmd) >= 2 and cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|arm64|29.0.0\n", stderr=""
            )
        if len(cmd) >= 3 and cmd[1:3] == ["image", "inspect"]:
            assert cmd[-1] == OPENFOAM_DOCKER_IMAGE
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout=(
                    "linux|arm64|sha256:24205c9677d39c95221eb903988094dd7a228fc41a2054df3eaa13f80e465fcb|"
                    f"{OPENFOAM_DOCKER_IMAGE}\n"
                ),
                stderr="",
            )
        if len(cmd) == 2 and cmd[1] == "--version":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="Docker version 29.0.0\n", stderr=""
            )
        raise AssertionError(f"unexpected command: {cmd}")

    runtime = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=runner,
    )
    availability = runtime.probe(OPENFOAM_SPEC, backend="docker")
    assert availability.available is True
    assert availability.backend == "docker"
    assert availability.docker_platform == "linux/arm64"
    assert availability.docker_digest == OPENFOAM_DOCKER_IMAGE


def test_binary_version_skips_punctuation_only_banner_lines() -> None:
    runtime = ExecutionRuntime(
        runner=lambda cmd, **kwargs: subprocess.CompletedProcess(
            cmd, 0, stdout="******\nngspice-47\n", stderr=""
        )
    )
    assert (
        runtime._binary_version("/opt/homebrew/bin/ngspice", ("--version",))
        == "ngspice-47"
    )


def test_openems_probe_requires_successful_python_imports() -> None:
    def runtime_with(returncode: int) -> ExecutionRuntime:
        return ExecutionRuntime(
            which=lambda name: (
                "/mock/openems-python" if name == "openems-python" else None
            ),
            import_checker=lambda _: (False, None),
            runner=lambda cmd, **kwargs: subprocess.CompletedProcess(
                cmd,
                returncode,
                stdout="openEMS==0.37.0\nCSXCAD==0.8.0\n" if returncode == 0 else "",
                stderr="" if returncode == 0 else "ModuleNotFoundError: CSXCAD\n",
            ),
        )

    available = runtime_with(0).probe(OPENEMS_SPEC, backend="native")
    assert available.available is True
    assert available.version == "openEMS==0.37.0"

    unavailable = runtime_with(1).probe(OPENEMS_SPEC, backend="native")
    assert unavailable.available is False
    assert unavailable.backend == "unavailable"
    assert (
        unavailable.unavailable_reason
        and "version/import check" in unavailable.unavailable_reason
    )


def test_binary_version_runs_in_isolated_temp_cwd() -> None:
    caller_cwd = Path.cwd().resolve()
    seen_cwds: list[Path] = []

    def runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        cwd = kwargs.get("cwd")
        assert isinstance(cwd, Path)
        assert cwd.exists()
        assert cwd.resolve() != caller_cwd
        seen_cwds.append(cwd)
        (cwd / "spooles.out").write_text("temp output", encoding="utf-8")
        (cwd / "-h.sta").write_text("temp status", encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="CalculiX 2.21\n", stderr="")

    runtime = ExecutionRuntime(runner=runner)
    version = runtime._binary_version("/usr/local/bin/ccx", ("-v",))
    assert version == "CalculiX 2.21"
    assert len(seen_cwds) == 1
    assert not seen_cwds[0].exists()
    assert not (caller_cwd / "spooles.out").exists()
    assert not (caller_cwd / "-h.sta").exists()


def test_runtime_execute_uses_utf8_replace_and_catches_oserror(
    tmp_path: Path,
) -> None:
    from eng_core.adapters.runtime import (
        ExecutionSpec,
        format_execution_error,
        read_json_report,
        resolve_backend,
        safe_project_path,
    )

    spec = ExecutionSpec(
        adapter="dummy_tool",
        domain="test",
        native_binaries=("dummy",),
        version_args=("--version",),
    )
    seen_kwargs: list[dict[str, object]] = []

    def runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        if cmd[1:] == ["--version"]:
            return subprocess.CompletedProcess(cmd, 0, stdout="dummy 1.0\n", stderr="")
        seen_kwargs.append(dict(kwargs))
        raise OSError("permission denied")

    rt = ExecutionRuntime(
        which=lambda name: "/mock/dummy" if name == "dummy" else None,
        import_checker=lambda _: (False, None),
        runner=runner,
    )
    outcome = rt.execute(spec, ["run"], run_dir=tmp_path / "run", backend="native")
    assert seen_kwargs and seen_kwargs[0]["encoding"] == "utf-8"
    assert seen_kwargs[0]["errors"] == "replace"
    assert outcome.available is True
    assert outcome.succeeded is False
    assert outcome.returncode == -1
    assert outcome.stderr_path is not None and outcome.stderr_path.is_file()
    assert "permission denied" in outcome.stderr

    msg = format_execution_error("dummy_tool", outcome, max_chars=80)
    assert "dummy_tool failed with exit code -1 (native backend)" in msg
    assert "dummy_tool.stderr.log" in msg

    # Timeout formatting
    timeout_outcome = rt.execute(
        spec,
        ["slow"],
        run_dir=tmp_path / "run_timeout",
        backend="native",
    )
    timeout_outcome.stderr = "partial\nTimeoutExpired after 5.0s"
    tmsg = format_execution_error("dummy_tool", timeout_outcome)
    assert "timed out" in tmsg

    # read_json_report missing / invalid / non-object / valid
    from eng_core.adapters.base import AdapterError

    with pytest.raises(
        AdapterError, match="exited without writing expected JSON report"
    ):
        read_json_report(tmp_path / "missing.json", "dummy_tool", outcome)

    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not valid", encoding="utf-8")
    with pytest.raises(AdapterError, match="failed to parse JSON report"):
        read_json_report(bad_json, "dummy_tool", outcome)

    list_json = tmp_path / "list.json"
    list_json.write_text("[1, 2]", encoding="utf-8")
    with pytest.raises(AdapterError, match="must be a JSON object"):
        read_json_report(list_json, "dummy_tool")

    good_json = tmp_path / "good.json"
    good_json.write_text('{"ok": true}', encoding="utf-8")
    assert read_json_report(good_json, "dummy_tool") == {"ok": True}

    # probe() auto mode explains version check failure instead of "not found"
    rt_bad_ver = ExecutionRuntime(
        which=lambda name: "/mock/openems-python" if name == "openems-python" else None,
        import_checker=lambda _: (False, None),
        runner=lambda cmd, **kw: subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="ImportError"
        ),
    )
    av_auto = rt_bad_ver.probe(OPENEMS_SPEC, backend="auto")
    assert av_auto.available is False
    assert av_auto.unavailable_reason is not None
    assert "version/import check" in av_auto.unavailable_reason
    assert "not found" not in av_auto.unavailable_reason.lower()

    # safe_project_path hides absolute host paths on symlink escape
    proj = tmp_path / "proj"
    proj.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("secret", encoding="utf-8")
    (proj / "link.txt").symlink_to(outside)
    with pytest.raises(ValueError, match="escapes project directory") as exc_info:
        safe_project_path(proj, "link.txt")
    assert str(tmp_path) not in str(exc_info.value)

    # resolve_backend rejects invalid/non-string backend
    with pytest.raises(ValueError, match="Unsupported backend"):
        resolve_backend({"backend": 123})
