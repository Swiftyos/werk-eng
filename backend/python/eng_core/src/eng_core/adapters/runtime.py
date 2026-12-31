"""Shared native and Docker execution runtime for solver adapters.

Provides deterministic run-directory staging, native binary/Python package detection,
Docker fallback with image digest recording, stdout/stderr capture, and structured
unavailable diagnostics without crashing.
"""

from __future__ import annotations

import hashlib
import importlib.metadata
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import time
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

from ..models import Artifact, Quantity, RequirementResult, Spine
from ..spine import requirement_rows, sha256_file
from ..verification import evaluate_requirement, summarize_status
from .base import AdapterError, AdapterResult

BackendMode = Literal["auto", "native", "docker"]
ResolvedBackend = Literal["native", "docker", "unavailable"]


def validate_backend(backend: str) -> BackendMode:
    if backend == "auto":
        return "auto"
    if backend == "native":
        return "native"
    if backend == "docker":
        return "docker"
    raise ValueError(
        f"Unsupported backend {backend!r}; expected 'auto', 'native', or 'docker'"
    )


@dataclass(frozen=True)
class AdapterAvailability:
    adapter: str
    domain: str
    available: bool
    backend: ResolvedBackend
    binary_or_package: str
    version: str | None = None
    docker_image: str | None = None
    docker_digest: str | None = None
    content_path: str | None = None
    content_sha256: str | None = None
    install_hint: str = ""
    docker_platform: str | None = None
    unavailable_reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def native_only_availability(
    *,
    adapter: str,
    domain: str,
    binary_or_package: str,
    version: str | None,
    install_hint: str,
    backend: str = "auto",
) -> AdapterAvailability:
    """Return availability for built-in native-only adapters with no verified Docker image."""
    if backend not in ("auto", "native", "docker"):
        raise ValueError(
            f"Unsupported backend {backend!r}; expected 'auto', 'native', or 'docker'"
        )
    if backend == "docker":
        return AdapterAvailability(
            adapter=adapter,
            domain=domain,
            available=False,
            backend="unavailable",
            binary_or_package=binary_or_package,
            version=None,
            docker_image=None,
            install_hint=install_hint,
            unavailable_reason=(
                f"Adapter '{adapter}' is native-only and has no verified Docker image; "
                "use backend='native' or backend='auto'."
            ),
        )
    return AdapterAvailability(
        adapter=adapter,
        domain=domain,
        available=True,
        backend="native",
        binary_or_package=binary_or_package,
        version=version,
        docker_image=None,
        install_hint=install_hint,
    )


@dataclass(frozen=True)
class ExecutionSpec:
    adapter: str
    domain: str
    native_binaries: tuple[str, ...] = ()
    python_packages: tuple[str, ...] = ()
    docker_image: str | None = None
    docker_platforms: tuple[str, ...] = ()
    version_args: tuple[str, ...] = ("--version",)
    version_required: bool = False
    install_hint: str = ""
    timeout_seconds: float = 120.0
    docker_workdir: str = "/work"
    # Explicit native files are tried before PATH entries.  This is used by
    # optional toolchains with target/release and target/debug binaries.
    native_paths: tuple[str, ...] = ()


@dataclass
class ExecutionOutcome:
    available: bool
    succeeded: bool
    backend: ResolvedBackend
    command: list[str] = field(default_factory=list)
    returncode: int | None = None
    stdout: str = ""
    stderr: str = ""
    tool_version: str | None = None
    docker_image: str | None = None
    docker_digest: str | None = None
    input_hash: str = ""
    duration_seconds: float = 0.0
    unavailable_reason: str | None = None
    install_hint: str | None = None
    stdout_path: Path | None = None
    stderr_path: Path | None = None


def _default_import_checker(package: str) -> tuple[bool, str | None]:
    if importlib.util.find_spec(package) is None:
        return False, None
    try:
        return True, importlib.metadata.version(package)
    except importlib.metadata.PackageNotFoundError:
        return True, "installed"


def compute_directory_hash(directory: Path) -> str:
    """Compute a deterministic SHA-256 over all files under directory."""
    digest = hashlib.sha256()
    if not directory.exists():
        return digest.hexdigest()
    for file_path in sorted(p for p in directory.rglob("*") if p.is_file()):
        rel = file_path.relative_to(directory).as_posix()
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        digest.update(file_path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def optional_content_sha256(path: str | Path) -> str | None:
    """Hash probe content when available without breaking availability checks."""
    try:
        candidate = Path(path)
        return sha256_file(candidate) if candidate.is_file() else None
    except OSError:
        return None


def python_package_content(package: str) -> tuple[str | None, str | None]:
    """Return a stable content identity for an imported Python package."""
    try:
        spec = importlib.util.find_spec(package)
    except (ImportError, ValueError):
        return None, None
    if spec is None:
        return None, None
    locations = list(spec.submodule_search_locations or [])
    if locations:
        path = Path(locations[0]).resolve()
        try:
            return str(path), compute_directory_hash(path)
        except OSError:
            return str(path), None
    if spec.origin and spec.origin not in ("built-in", "frozen"):
        path = Path(spec.origin).resolve()
        if path.is_file():
            return str(path), sha256_file(path)
    return None, None


class ExecutionRuntime:
    """Reusable native/Docker execution runtime with injectable probes for testing."""

    def __init__(
        self,
        *,
        which: Callable[[str], str | None] = shutil.which,
        import_checker: Callable[
            [str], tuple[bool, str | None]
        ] = _default_import_checker,
        runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    ) -> None:
        self._which = which
        self._import_checker = import_checker
        self._runner = runner

    def _binary_version(
        self,
        binary_path: str,
        version_args: tuple[str, ...],
        *,
        require_success: bool = False,
    ) -> str | None:
        if not version_args:
            return None
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                proc = self._runner(
                    [binary_path, *version_args],
                    cwd=Path(tmpdir),
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
            if require_success and proc.returncode != 0:
                return None
            text = (proc.stdout or proc.stderr or "").strip()
            if not text:
                return None
            for line in text.splitlines():
                candidate = line.strip()
                if candidate and any(character.isalnum() for character in candidate):
                    return candidate[:120]
            return None
        except Exception:
            return None

    @staticmethod
    def _normalize_arch(arch: str) -> str:
        raw = arch.strip().lower()
        mapping = {
            "x86_64": "amd64",
            "amd64": "amd64",
            "aarch64": "arm64",
            "arm64": "arm64",
            "arm64/v8": "arm64",
            "armv7l": "arm",
            "arm/v7": "arm",
        }
        return mapping.get(raw, raw)

    @staticmethod
    def _normalize_os(os_name: str) -> str:
        return os_name.strip().lower()

    @staticmethod
    def _pinned_digest(image: str) -> str | None:
        if "@sha256:" not in image:
            return None
        digest = image.split("@", 1)[1].strip()
        return digest if digest.startswith("sha256:") and len(digest) > 7 else None

    def _docker_daemon_info(
        self, docker_bin: str
    ) -> tuple[bool, str | None, str | None, str | None, str | None]:
        """Return (ok, os_type, arch, server_version, error_reason). Fails closed."""
        try:
            proc = self._runner(
                [
                    docker_bin,
                    "info",
                    "--format",
                    "{{.OSType}}|{{.Architecture}}|{{.ServerVersion}}",
                ],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
        except Exception as exc:
            return False, None, None, None, f"Docker daemon probe failed: {exc}"
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip().splitlines()
            msg = detail[0] if detail else f"exit code {proc.returncode}"
            return False, None, None, None, f"Docker daemon is not usable: {msg}"
        raw = (proc.stdout or "").strip()
        parts = [p.strip() for p in raw.split("|")]
        if len(parts) < 2 or not parts[0] or not parts[1] or "<no value>" in raw:
            return (
                False,
                None,
                None,
                None,
                "Docker daemon returned invalid platform info.",
            )
        daemon_os = self._normalize_os(parts[0])
        daemon_arch = self._normalize_arch(parts[1])
        server_ver = parts[2] if len(parts) > 2 and parts[2] else None
        return True, daemon_os, daemon_arch, server_ver, None

    def _docker_image_info(
        self, docker_bin: str, image: str
    ) -> tuple[bool, str | None, str | None, str | None, str | None]:
        """Return (ok, img_os, img_arch, digest, error_reason). Fails closed."""
        try:
            proc = self._runner(
                [
                    docker_bin,
                    "image",
                    "inspect",
                    "--format",
                    "{{.Os}}|{{.Architecture}}|{{.Id}}|{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}",
                    image,
                ],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
        except Exception as exc:
            return (
                False,
                None,
                None,
                None,
                f"Docker image inspect failed for {image!r}: {exc}",
            )
        if proc.returncode != 0:
            return (
                False,
                None,
                None,
                None,
                f"Docker image {image!r} is not present locally.",
            )
        raw = (proc.stdout or "").strip()
        if not raw or "<no value>" in raw:
            return (
                False,
                None,
                None,
                None,
                f"Docker image {image!r} returned invalid inspect metadata.",
            )
        parts = [p.strip() for p in raw.split("|")]
        if len(parts) < 3 or not parts[0] or not parts[1]:
            return (
                False,
                None,
                None,
                None,
                f"Docker image {image!r} is missing OS/architecture metadata.",
            )
        img_os = self._normalize_os(parts[0])
        img_arch = self._normalize_arch(parts[1])
        img_id = parts[2] if parts[2] else None
        repo_digest = parts[3] if len(parts) > 3 and parts[3] else None
        digest = repo_digest or img_id
        if not digest or "sha256:" not in digest:
            return (
                False,
                img_os,
                img_arch,
                None,
                f"Docker image {image!r} has no verifiable sha256 digest.",
            )
        return True, img_os, img_arch, digest, None

    def _docker_digest(self, docker_bin: str, image: str) -> str | None:
        ok, _os, _arch, digest, _err = self._docker_image_info(docker_bin, image)
        return digest if ok else None

    def _probe_docker(
        self, spec: ExecutionSpec
    ) -> tuple[bool, str | None, str | None, str | None, str | None]:
        """Verify Docker daemon, local image existence, platform match, and digest.

        Returns (available, version, digest, platform, unavailable_reason).
        """
        if not spec.docker_image:
            return (
                False,
                None,
                None,
                None,
                f"No verified Docker image is configured for {spec.adapter!r}.",
            )
        docker_bin = self._which("docker")
        if not docker_bin:
            return False, None, None, None, "Docker CLI was not found on PATH."

        daemon_ok, daemon_os, daemon_arch, server_ver, daemon_err = (
            self._docker_daemon_info(docker_bin)
        )
        if not daemon_ok or not daemon_os or not daemon_arch:
            return (
                False,
                None,
                None,
                None,
                daemon_err or "Docker daemon is not running.",
            )

        host_platform = f"{daemon_os}/{daemon_arch}"
        if spec.docker_platforms:
            normalized_allowed = tuple(
                f"{self._normalize_os(p.split('/', 1)[0])}/{self._normalize_arch(p.split('/', 1)[1])}"
                for p in spec.docker_platforms
                if "/" in p
            )
            if host_platform not in normalized_allowed:
                return (
                    False,
                    None,
                    None,
                    host_platform,
                    f"Docker image {spec.docker_image!r} supports {', '.join(normalized_allowed)} only; "
                    f"Docker daemon platform is {host_platform}.",
                )

        img_ok, img_os, img_arch, digest, img_err = self._docker_image_info(
            docker_bin, spec.docker_image
        )
        if not img_ok or not img_os or not img_arch or not digest:
            return (
                False,
                None,
                None,
                host_platform,
                img_err or f"Docker image {spec.docker_image!r} is unavailable.",
            )

        img_platform = f"{img_os}/{img_arch}"
        if img_os != daemon_os or img_arch != daemon_arch:
            return (
                False,
                None,
                digest,
                img_platform,
                f"Docker image {spec.docker_image!r} platform ({img_platform}) does not match "
                f"Docker daemon platform ({host_platform}).",
            )

        pinned = self._pinned_digest(spec.docker_image)
        if pinned is not None:
            actual_sha = digest.split("@", 1)[-1] if "@" in digest else digest
            if actual_sha != pinned:
                return (
                    False,
                    None,
                    digest,
                    img_platform,
                    f"Docker image {spec.docker_image!r} digest ({actual_sha}) does not match pinned digest ({pinned}).",
                )

        docker_ver = self._binary_version(docker_bin, ("--version",)) or (
            f"Docker {server_ver}" if server_ver else None
        )
        return True, docker_ver, digest, img_platform, None

    def find_native_binary(self, spec: ExecutionSpec) -> str | None:
        for candidate in spec.native_paths:
            path = Path(candidate).expanduser()
            if path.is_file():
                return str(path.resolve())
        for candidate in spec.native_binaries:
            found = self._which(candidate)
            if found:
                return found
        return None

    def find_python_package(self, spec: ExecutionSpec) -> tuple[str | None, str | None]:
        for pkg in spec.python_packages:
            ok, version = self._import_checker(pkg)
            if ok:
                return pkg, version
        return None, None

    def probe(
        self, spec: ExecutionSpec, backend: BackendMode = "auto"
    ) -> AdapterAvailability:
        if backend not in ("auto", "native", "docker"):
            raise ValueError(
                f"Unsupported backend {backend!r}; expected 'auto', 'native', or 'docker'"
            )

        primary_name = (
            spec.native_binaries[0]
            if spec.native_binaries
            else (spec.python_packages[0] if spec.python_packages else spec.adapter)
        )

        version_failed_binary: str | None = None
        if backend in ("auto", "native"):
            binary = self.find_native_binary(spec)
            if binary:
                version = self._binary_version(
                    binary,
                    spec.version_args,
                    require_success=spec.version_required,
                )
                if not spec.version_required or version is not None:
                    return AdapterAvailability(
                        adapter=spec.adapter,
                        domain=spec.domain,
                        available=True,
                        backend="native",
                        binary_or_package=Path(binary).name,
                        version=version,
                        docker_image=spec.docker_image,
                        content_path=str(Path(binary).resolve()),
                        content_sha256=optional_content_sha256(binary),
                        install_hint=spec.install_hint,
                    )
                version_failed_binary = Path(binary).name
            pkg, pkg_version = self.find_python_package(spec)
            if pkg:
                content_path, content_sha256 = python_package_content(pkg)
                return AdapterAvailability(
                    adapter=spec.adapter,
                    domain=spec.domain,
                    available=True,
                    backend="native",
                    binary_or_package=pkg,
                    version=pkg_version,
                    docker_image=spec.docker_image,
                    content_path=content_path,
                    content_sha256=content_sha256,
                    install_hint=spec.install_hint,
                )

        docker_reason: str | None = None
        docker_platform: str | None = None
        if backend in ("auto", "docker"):
            if spec.docker_image:
                docker_ok, docker_ver, docker_digest, docker_platform, docker_reason = (
                    self._probe_docker(spec)
                )
                if docker_ok:
                    return AdapterAvailability(
                        adapter=spec.adapter,
                        domain=spec.domain,
                        available=True,
                        backend="docker",
                        binary_or_package=spec.docker_image,
                        version=docker_ver,
                        docker_image=spec.docker_image,
                        install_hint=spec.install_hint,
                        docker_digest=docker_digest,
                        docker_platform=docker_platform,
                    )
            else:
                docker_reason = (
                    f"No verified Docker image is configured for {spec.adapter!r}."
                )

        if backend == "native":
            if version_failed_binary is not None:
                reason = (
                    f"Native binary {version_failed_binary!r} was found but failed its "
                    f"required version/import check for {spec.adapter!r}."
                )
            else:
                reason = (
                    f"Native binary/package ({', '.join(spec.native_binaries or spec.python_packages or (spec.adapter,))}) "
                    f"was not found for {spec.adapter!r}."
                )
        elif backend == "docker":
            reason = (
                docker_reason or f"Docker backend is unavailable for {spec.adapter!r}."
            )
        else:
            if version_failed_binary is not None:
                native_reason = (
                    f"Native binary {version_failed_binary!r} was found but failed its "
                    f"required version/import check"
                )
            else:
                native_part = ", ".join(
                    spec.native_binaries or spec.python_packages or (spec.adapter,)
                )
                native_reason = f"Native ({native_part}) not found"
            reason = (
                f"{native_reason}; {docker_reason or 'Docker backend unavailable.'}"
            )

        return AdapterAvailability(
            adapter=spec.adapter,
            domain=spec.domain,
            available=False,
            backend="unavailable",
            binary_or_package=primary_name,
            version=None,
            docker_image=spec.docker_image,
            install_hint=spec.install_hint,
            docker_platform=docker_platform,
            unavailable_reason=reason,
        )

    def stage_files(
        self, stage_dir: Path, files: Mapping[str, str | bytes]
    ) -> tuple[Path, str]:
        """Deterministically write staged case files and return (stage_dir, sha256)."""
        stage_dir.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        for rel_path in sorted(files):
            rel = Path(rel_path)
            if rel.is_absolute() or ".." in rel.parts:
                raise ValueError(f"Unsafe staged file path: {rel_path!r}")
            target = stage_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            content = files[rel_path]
            raw = (
                content.encode("utf-8") if isinstance(content, str) else bytes(content)
            )
            target.write_bytes(raw)
            digest.update(rel.as_posix().encode("utf-8"))
            digest.update(b"\0")
            digest.update(raw)
            digest.update(b"\0")
        return stage_dir, digest.hexdigest()

    def execute(
        self,
        spec: ExecutionSpec,
        args: list[str],
        *,
        run_dir: Path,
        work_dir: Path | None = None,
        backend: BackendMode = "auto",
        timeout_seconds: float | None = None,
        env: dict[str, str] | None = None,
        docker_command: list[str] | None = None,
        docker_entrypoint: str | None = None,
        input_hash: str = "",
    ) -> ExecutionOutcome:
        """Execute a native binary or Docker container with provenance capture.

        Never raises when the backend is unavailable; returns a structured
        ExecutionOutcome with available=False and actionable install guidance.
        """
        run_dir.mkdir(parents=True, exist_ok=True)
        effective_work_dir = (work_dir or run_dir).resolve()
        effective_work_dir.mkdir(parents=True, exist_ok=True)
        effective_timeout = float(
            timeout_seconds if timeout_seconds is not None else spec.timeout_seconds
        )
        effective_hash = input_hash or compute_directory_hash(effective_work_dir)

        availability = self.probe(spec, backend=backend)
        if not availability.available:
            reason = availability.unavailable_reason or (
                f"Adapter {spec.adapter!r} is unavailable for backend={backend!r}: "
                f"neither native ({', '.join((*spec.native_paths, *spec.native_binaries) or spec.python_packages or (spec.adapter,))}) "
                f"nor Docker ({spec.docker_image or 'no image configured'}) was found."
            )
            return ExecutionOutcome(
                available=False,
                succeeded=False,
                backend="unavailable",
                input_hash=effective_hash,
                docker_image=spec.docker_image,
                unavailable_reason=reason,
                install_hint=spec.install_hint,
            )

        stdout_path = run_dir / f"{spec.adapter}.stdout.log"
        stderr_path = run_dir / f"{spec.adapter}.stderr.log"
        run_env = os.environ.copy()
        if env:
            run_env.update(env)

        docker_digest: str | None = None
        if availability.backend == "native":
            binary = self.find_native_binary(spec)
            if not binary:
                return ExecutionOutcome(
                    available=False,
                    succeeded=False,
                    backend="unavailable",
                    input_hash=effective_hash,
                    docker_image=spec.docker_image,
                    unavailable_reason=f"Native binary for {spec.adapter!r} not found in explicit paths or on PATH.",
                    install_hint=spec.install_hint,
                )
            command = [binary, *args]
            tool_version = availability.version
        else:
            docker_bin = self._which("docker")
            if not docker_bin or not spec.docker_image:
                return ExecutionOutcome(
                    available=False,
                    succeeded=False,
                    backend="unavailable",
                    input_hash=effective_hash,
                    docker_image=spec.docker_image,
                    unavailable_reason=f"Docker binary or image missing for {spec.adapter!r}.",
                    install_hint=spec.install_hint,
                )
            docker_digest = availability.docker_digest or self._docker_digest(
                docker_bin, spec.docker_image
            )
            container_args = docker_command if docker_command is not None else args
            command = [
                docker_bin,
                "run",
                "--rm",
                "-v",
                f"{effective_work_dir}:{spec.docker_workdir}",
                "-w",
                spec.docker_workdir,
            ]
            if docker_entrypoint is not None:
                command.extend(["--entrypoint", docker_entrypoint])
            command.append(spec.docker_image)
            command.extend(container_args)
            tool_version = availability.version

        start = time.monotonic()
        try:
            completed = self._runner(
                command,
                cwd=effective_work_dir,
                env=run_env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=effective_timeout,
                check=False,
            )
            duration = time.monotonic() - start
            stdout_text = completed.stdout or ""
            stderr_text = completed.stderr or ""
            stdout_path.write_text(stdout_text, encoding="utf-8")
            stderr_path.write_text(stderr_text, encoding="utf-8")
            return ExecutionOutcome(
                available=True,
                succeeded=completed.returncode == 0,
                backend=availability.backend,
                command=command,
                returncode=completed.returncode,
                stdout=stdout_text,
                stderr=stderr_text,
                tool_version=tool_version,
                docker_image=spec.docker_image
                if availability.backend == "docker"
                else None,
                docker_digest=docker_digest,
                input_hash=effective_hash,
                duration_seconds=round(duration, 4),
                stdout_path=stdout_path,
                stderr_path=stderr_path,
            )
        except subprocess.TimeoutExpired as exc:
            duration = time.monotonic() - start
            stdout_text = (
                exc.stdout
                if isinstance(exc.stdout, str)
                else (exc.stdout.decode("utf-8", "replace") if exc.stdout else "")
            )
            stderr_text = (
                exc.stderr
                if isinstance(exc.stderr, str)
                else (exc.stderr.decode("utf-8", "replace") if exc.stderr else "")
            )
            stderr_text = (
                stderr_text + f"\nTimeoutExpired after {effective_timeout}s"
            ).strip()
            stdout_path.write_text(stdout_text, encoding="utf-8")
            stderr_path.write_text(stderr_text, encoding="utf-8")
            return ExecutionOutcome(
                available=True,
                succeeded=False,
                backend=availability.backend,
                command=command,
                returncode=-1,
                stdout=stdout_text,
                stderr=stderr_text,
                tool_version=tool_version,
                docker_image=spec.docker_image
                if availability.backend == "docker"
                else None,
                docker_digest=docker_digest,
                input_hash=effective_hash,
                duration_seconds=round(duration, 4),
                stdout_path=stdout_path,
                stderr_path=stderr_path,
            )
        except OSError as exc:
            duration = time.monotonic() - start
            stderr_text = f"OSError launching {Path(command[0]).name!r}: {exc}"
            stdout_path.write_text("", encoding="utf-8")
            stderr_path.write_text(stderr_text, encoding="utf-8")
            return ExecutionOutcome(
                available=True,
                succeeded=False,
                backend=availability.backend,
                command=command,
                returncode=-1,
                stdout="",
                stderr=stderr_text,
                tool_version=tool_version,
                docker_image=spec.docker_image
                if availability.backend == "docker"
                else None,
                docker_digest=docker_digest,
                input_hash=effective_hash,
                duration_seconds=round(duration, 4),
                stdout_path=stdout_path,
                stderr_path=stderr_path,
            )


def make_artifact(
    path: Path, project_dir: Path, role: str, media_type: str
) -> Artifact:
    return Artifact(
        path=path.resolve().relative_to(project_dir.resolve()).as_posix(),
        sha256=sha256_file(path),
        media_type=media_type,
        role=role,
    )


def format_execution_error(
    adapter_name: str,
    outcome: ExecutionOutcome,
    *,
    max_chars: int = 1500,
) -> str:
    """Format a concise, bounded failure summary for an ExecutionOutcome."""
    stderr_text = (outcome.stderr or "").strip()
    stdout_text = (outcome.stdout or "").strip()
    is_timeout = outcome.returncode == -1 and "TimeoutExpired" in stderr_text
    if is_timeout:
        header = f"{adapter_name} timed out ({outcome.backend} backend)"
    else:
        header = (
            f"{adapter_name} failed with exit code {outcome.returncode} "
            f"({outcome.backend} backend)"
        )

    parts = [header]
    limit = max(64, max_chars)
    detail_label = "stderr" if stderr_text else ("stdout" if stdout_text else "")
    detail_raw = stderr_text or stdout_text
    if detail_raw:
        if len(detail_raw) > limit:
            detail = "..." + detail_raw[-(limit - 3) :]
        else:
            detail = detail_raw
        parts.append(f"{detail_label}: {detail}")

    log_path = (
        outcome.stderr_path
        if stderr_text
        else (outcome.stderr_path or outcome.stdout_path)
    )
    if log_path is not None:
        parts.append(f"log: {log_path.name}")
    return " | ".join(parts)


def read_json_report(
    path: Path,
    adapter_name: str,
    outcome: ExecutionOutcome | None = None,
) -> dict[str, Any]:
    """Read and parse a JSON report file, raising AdapterError with context on failure."""
    context_suffix = (
        f" ({format_execution_error(adapter_name, outcome)})"
        if outcome is not None
        else ""
    )
    if not path.is_file():
        raise AdapterError(
            f"{adapter_name} exited without writing expected JSON report {path.name!r}.{context_suffix}"
        )
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
        parsed = json.loads(raw)
    except (OSError, json.JSONDecodeError) as exc:
        raise AdapterError(
            f"{adapter_name} failed to parse JSON report {path.name!r}: {exc}.{context_suffix}"
        ) from exc
    if not isinstance(parsed, dict):
        raise AdapterError(
            f"{adapter_name} JSON report {path.name!r} must be a JSON object, "
            f"got {type(parsed).__name__}.{context_suffix}"
        )
    return parsed


def resolve_backend(
    parameters: dict[str, Any], config: dict[str, Any] | None = None
) -> BackendMode:
    raw = parameters.get("backend")
    if raw is None and config is not None:
        raw = config.get("backend")
    if raw is None:
        return "auto"
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(
            f"Unsupported backend {raw!r}; expected 'auto', 'native', or 'docker'"
        )
    return validate_backend(raw.strip().lower())


def adapter_config(
    spine: Spine, adapter_name: str, parameters: dict[str, Any]
) -> dict[str, Any]:
    """Merge configuration using only the exact functional adapter name."""
    merged: dict[str, Any] = {}
    for source in (
        spine.metadata.get(adapter_name),
        spine.root.metadata.get(adapter_name),
        parameters.get(adapter_name)
        if isinstance(parameters.get(adapter_name), dict)
        else None,
    ):
        if isinstance(source, dict):
            merged.update(source)
    for key, value in parameters.items():
        if key not in ("build_run_id", "workshop_path", adapter_name):
            merged[key] = value
    return merged


def safe_project_path(project_dir: Path, raw_path: str) -> Path:
    """Resolve a project-relative file path safely inside project_dir."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError("Path must be a non-empty project-relative string.")
    rel = Path(raw_path)
    if rel.is_absolute() or ".." in rel.parts:
        raise ValueError(f"Path must be project-relative without '..': {raw_path!r}")
    project_root = project_dir.resolve()
    resolved = (project_root / rel).resolve()
    try:
        resolved.relative_to(project_root)
    except ValueError as exc:
        raise ValueError(f"Path escapes project directory: {raw_path!r}") from exc
    return resolved


def requirement_matches_adapter(row: dict[str, Any], adapter_name: str) -> bool:
    """Return whether a requirement exactly matches the functional adapter."""
    raw_adapter = row.get("adapter", "geometry_check")
    return isinstance(raw_adapter, str) and raw_adapter == adapter_name


def evaluate_adapter_requirements(
    spine: Spine,
    adapter_name: str,
    metrics: dict[str, Quantity],
    evidence: list[str],
) -> tuple[list[RequirementResult], str]:
    metric_dicts = {
        key: value.model_dump(mode="json") for key, value in metrics.items()
    }
    rows = [
        row
        for row in requirement_rows(spine)
        if requirement_matches_adapter(row, adapter_name)
    ]
    results = [
        RequirementResult.model_validate(
            evaluate_requirement(row, metric_dicts, evidence)
        )
        for row in rows
    ]
    status = (
        summarize_status([r.model_dump(mode="json") for r in results])
        if results
        else "unverified"
    )
    return results, status


def provenance_metadata(
    outcome: ExecutionOutcome,
    verification_status: str,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "verification_status": verification_status,
        "available": outcome.available,
        "backend": outcome.backend,
        "tool_version": outcome.tool_version,
        "docker_image": outcome.docker_image,
        "docker_digest": outcome.docker_digest,
        "input_hash": outcome.input_hash,
        "duration_seconds": outcome.duration_seconds,
    }
    if outcome.unavailable_reason:
        data["unavailable_reason"] = outcome.unavailable_reason
    if outcome.install_hint:
        data["install_hint"] = outcome.install_hint
    if extra:
        data.update(extra)
    return data


def build_unavailable_result(
    adapter_name: str,
    outcome: ExecutionOutcome,
    run_dir: Path,
    project_dir: Path,
    inputs: list[Artifact],
    extra_metadata: dict[str, Any] | None = None,
) -> AdapterResult:
    """Return a non-crashing AdapterResult with actionable install/container guidance."""
    report_path = run_dir / f"{adapter_name}-unavailable.json"
    payload = {
        "adapter": adapter_name,
        "available": False,
        "backend": "unavailable",
        "reason": outcome.unavailable_reason,
        "docker_image": outcome.docker_image,
        "install_hint": outcome.install_hint,
        "input_hash": outcome.input_hash,
    }
    report_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    artifact = make_artifact(
        report_path, project_dir, "solver-unavailable", "application/json"
    )
    return AdapterResult(
        metrics={},
        requirement_results=[],
        artifacts=[artifact],
        inputs=inputs,
        metadata=provenance_metadata(outcome, "unverified", extra_metadata),
        command=[],
    )
