#!/usr/bin/env python3
"""Install pinned prebuilt tools for the engineering adapters.

Standard-library only; dependency manifests are never edited. Direct downloads
use pinned SHA-256 values. Homebrew and conda-forge perform their own package
verification. Python requirements are exact pins, but transitive dependencies
are not fully hash-locked; the KiBot, trimesh, and python-fcl main wheels below
are checked explicitly before being passed to uv.

Examples:
    python3 scripts/install_engineering_tools.py dfm --dry-run
    python3 scripts/install_engineering_tools.py solvers --project-root "$PWD"
    python3 scripts/install_engineering_tools.py all

Dry run executes no commands, opens no network connections, and creates no
files. Planned, skipped, and failed entries are never reported as installed.
Exit status is 1 if any requested entry is skipped or fails, 0 if all are
installed, already present, or planned in a dry run; usage errors use 2.
"""

import argparse
import hashlib
import json
import os
import platform as host_platform
import re
import shlex
import shutil
import subprocess
import tempfile
import urllib.request
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol
from urllib.parse import quote, urlparse

DEFAULT_TOOLS_DIR = Path.home() / ".local" / "share" / "eng-bench" / "tools"
DEFAULT_BIN_DIR = Path.home() / ".local" / "bin"

PRUSA_VERSION = "2.9.8"
PRUSA_SHA256 = "5197755e24f3f11d354b8920b95dbaed20049ad4cea70656d2a7f7e98171a2c3"
KICAD_VERSION = "10.0.9"
KIBOT_VERSION = "1.9.1"
KIBOT_SHA256 = "0945eb540d85ff205105445308975a2cc958b7d0f84636a2f7ed8af3236689c5"
LXML_VERSION = "6.2.1"
TRIMESH_VERSION = "5.2.6"
TRIMESH_SHA256 = "157a7a72b69928e3664e308635e9ab70cd494fa49d6dbaab8882b6d1e65a7ae4"
PYTHON_FCL_VERSION = "0.7.0.11"
PYTHON_FCL_SHA256 = "47238454103b8e5e66ca285aae84aa9c2386ae4fe3f2d392f1cbabe24bd69b1a"

# Formula pins are checked before and after installation. Homebrew verifies
# formula bottle checksums; no unverified bottle hash is duplicated here.
GMSH_VERSION = "5.0.0"  # Homebrew CLI; checked against the formula stable pin
GMSH_PYTHON_VERSION = "5.0.0"  # Explicit Python binding pin, independent of the CLI
NGSPICE_VERSION = "47"
MICROMAMBA_VERSION = "2.10.0"
MESHIO_VERSION = "5.3.5"
SCIKIT_RF_VERSION = "2.3.0"
SOLIDCRAFT_VERSION = "0.80.0"
MCP_VERSION = "2.4.1"
MUJOCO_VERSION = "4.2.0"  # Project dependency managed by Update all
CALCULIX_VERSION = "2.24"

OPENFOAM_DIGEST = (
    "sha256:33fb575aa9980d2bc42fd58c75ae698c489293ba30c991380fe3f899c622f319"
)
OPENFOAM_IMAGE = f"opencfd/openfoam-default@{OPENFOAM_DIGEST}"
OPENFOAM_PLATFORM = "linux/arm64"


class _UrlResponse(Protocol):
    def read(self, size: int = -1) -> bytes: ...

    def close(self) -> None: ...


_Opener = Callable[..., _UrlResponse]

KICAD_APP = Path("/Applications/KiCad/KiCad.app")
KICAD_PYTHON = (
    KICAD_APP
    / "Contents"
    / "Frameworks"
    / "Python.framework"
    / "Versions"
    / "3.9"
    / "bin"
    / "python3.9"
)
KICAD_PATH = KICAD_APP / "Contents" / "SharedSupport"


class InstallError(RuntimeError):
    """An installation step could not be completed safely."""


class ChecksumMismatch(InstallError):
    """A file does not have its pinned SHA-256."""


@dataclass(frozen=True)
class WheelPin:
    package: str
    version: str
    sha256: str
    filename: str | None = None
    tags: tuple[str, ...] = ()


KIBOT_WHEEL = WheelPin(
    "kibot", KIBOT_VERSION, KIBOT_SHA256, f"kibot-{KIBOT_VERSION}-py3-none-any.whl"
)
TRIMESH_WHEEL = WheelPin(
    "trimesh",
    TRIMESH_VERSION,
    TRIMESH_SHA256,
    f"trimesh-{TRIMESH_VERSION}-py3-none-any.whl",
)
PYTHON_FCL_WHEEL = WheelPin(
    "python-fcl",
    PYTHON_FCL_VERSION,
    PYTHON_FCL_SHA256,
    tags=("cp312", "macosx", "arm64"),
)


@dataclass(frozen=True)
class ToolResult:
    name: str
    status: str  # installed, existing, planned, skipped, or failed
    detail: str

    @property
    def incomplete(self) -> bool:
        return self.status in {"skipped", "failed"}


def verify_sha256(path: str | os.PathLike[str], expected: str) -> str:
    """Return the actual digest or raise ChecksumMismatch."""
    expected = expected.lower()
    if not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError(
            "expected SHA-256 must contain exactly 64 hexadecimal characters"
        )
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual != expected:
        raise ChecksumMismatch(
            f"SHA-256 mismatch for {path}: expected {expected}, got {actual}"
        )
    return actual


def verify_checksum(path: str | os.PathLike[str], expected: str) -> str:
    return verify_sha256(path, expected)


def _https_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise InstallError(f"Refusing non-HTTPS or malformed download URL: {url!r}")


def download_file(
    url: str,
    destination: str | os.PathLike[str],
    expected_sha256: str,
    *,
    opener: _Opener | None = None,
) -> Path:
    """Download to a sibling temporary file, verify it, then atomically rename."""
    _https_url(url)
    opener = opener or urllib.request.urlopen
    target = Path(destination)
    if target.exists():
        verify_sha256(target, expected_sha256)
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(
        prefix=target.name + ".", suffix=".part", dir=target.parent
    )
    temporary = Path(temporary_name)
    try:
        response = opener(url, timeout=60)
        try:
            with os.fdopen(fd, "wb") as output:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    output.write(chunk)
        finally:
            response.close()
        verify_sha256(temporary, expected_sha256)
        os.replace(temporary, target)
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        temporary.unlink(missing_ok=True)
        raise
    return target


def resolve_pypi_wheel(
    pin: WheelPin, *, opener: _Opener | None = None
) -> tuple[str, str]:
    """Resolve an exact wheel through official PyPI JSON metadata.

    Published metadata digests and downloaded bytes are both checked. No
    alternate version or unverified substitute wheel is silently selected.
    """
    opener = opener or urllib.request.urlopen
    api_url = f"https://pypi.org/pypi/{quote(pin.package, safe='')}/{quote(pin.version, safe='')}/json"
    try:
        response = opener(api_url, timeout=30)
        try:
            payload = json.load(response)
        finally:
            response.close()
    except Exception as exc:
        raise InstallError(
            f"Could not read official PyPI metadata for {pin.package}=={pin.version}: {exc}"
        ) from exc
    candidates = []
    for item in payload.get("urls", []):
        if item.get("packagetype") != "bdist_wheel":
            continue
        filename = str(item.get("filename", ""))
        if pin.filename and filename != pin.filename:
            continue
        if any(tag not in filename for tag in pin.tags):
            continue
        digest = str(item.get("digests", {}).get("sha256", "")).lower()
        if digest and digest != pin.sha256:
            continue
        url = str(item.get("url", ""))
        _https_url(url)
        if urlparse(url).hostname != "files.pythonhosted.org":
            raise InstallError(f"PyPI returned a non-official wheel host: {url!r}")
        candidates.append((url, filename, digest))
    for url, filename, digest in candidates:
        if digest == pin.sha256:
            return url, filename
    if len(candidates) == 1:
        # Some metadata mirrors omit digests; download_file still checks bytes.
        return candidates[0][0], candidates[0][1]
    raise InstallError(
        f"No unique official PyPI wheel for {pin.package}=={pin.version} matching "
        f"tags {pin.tags or ('any',)} and SHA-256 {pin.sha256}"
    )


def openfoam_commands() -> list[list[str]]:
    """Return the pinned pull and mandatory post-pull inspections."""
    return [
        ["docker", "pull", "--platform", OPENFOAM_PLATFORM, OPENFOAM_IMAGE],
        [
            "docker",
            "image",
            "inspect",
            "--format",
            "{{json .RepoDigests}}",
            OPENFOAM_IMAGE,
        ],
        [
            "docker",
            "image",
            "inspect",
            "--format",
            "{{.Os}}/{{.Architecture}}",
            OPENFOAM_IMAGE,
        ],
    ]


def openfoam_pull_command() -> list[str]:
    return openfoam_commands()[0]


def _version_in_text(text: str, version: str) -> bool:
    return (
        re.search(r"(?<![0-9.])" + re.escape(version) + r"(?![0-9.])", text) is not None
    )


def _normalise_machine(machine: str) -> str:
    value = machine.strip().lower()
    return {"aarch64": "arm64", "amd64": "x86_64"}.get(value, value)


class Installer:
    """Execute one group, with injectable platform and process/network I/O."""

    def __init__(
        self,
        *,
        project_root: str | os.PathLike[str],
        tools_dir: str | os.PathLike[str] = DEFAULT_TOOLS_DIR,
        bin_dir: str | os.PathLike[str] = DEFAULT_BIN_DIR,
        dry_run: bool = False,
        system: str | None = None,
        machine: str | None = None,
        runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
        opener: _Opener | None = None,
    ) -> None:
        self.project_root = Path(project_root).expanduser().resolve()
        self.tools_dir = Path(tools_dir).expanduser().resolve()
        self.bin_dir = Path(bin_dir).expanduser().resolve()
        self.project_python = self.project_root / ".venv" / "bin" / "python"
        self.download_dir = self.tools_dir / "downloads"
        self.dry_run = dry_run
        self.system = (system or host_platform.system()).strip().lower()
        self.machine = _normalise_machine(machine or host_platform.machine())
        self.runner = runner or subprocess.run
        self.opener = opener or urllib.request.urlopen
        self.kicad_app = Path(os.environ.get("KICAD_APP", str(KICAD_APP)))
        self.kicad_python = (
            self.kicad_app
            / "Contents"
            / "Frameworks"
            / "Python.framework"
            / "Versions"
            / "3.9"
            / "bin"
            / "python3.9"
        )
        self.kicad_path = Path(
            os.environ.get(
                "KICAD_PATH", str(self.kicad_app / "Contents" / "SharedSupport")
            )
        )

    @property
    def platform_name(self) -> str:
        return f"{self.system}/{self.machine}"

    @property
    def is_macos_arm64(self) -> bool:
        return self.system == "darwin" and self.machine == "arm64"

    @property
    def brew_bin_dir(self) -> str:
        return (
            "/opt/homebrew/bin"
            if self.system == "darwin"
            else "/home/linuxbrew/.linuxbrew/bin"
        )

    def _command_text(self, command: Sequence[object]) -> str:
        return shlex.join([str(part) for part in command])

    def _run(
        self, command: Sequence[object], *, check: bool = True, timeout: int = 600
    ) -> subprocess.CompletedProcess[str]:
        args = [str(part) for part in command]
        print("+ " + shlex.join(args), flush=True)
        try:
            completed = self.runner(
                args, capture_output=True, text=True, timeout=timeout, check=False
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise InstallError(f"Could not execute {shlex.join(args)}: {exc}") from exc
        if check and completed.returncode != 0:
            output = (
                completed.stdout or completed.stderr or "no diagnostic output"
            ).strip()
            raise InstallError(
                f"Command failed ({completed.returncode}): {shlex.join(args)}\n{output}"
            )
        return completed

    def _plan(
        self, name: str, commands: Iterable[Sequence[object]], notes: Iterable[str] = ()
    ) -> ToolResult:
        print(f"DRY-RUN {name}: no changes made; this entry is planned, not installed.")
        for command in commands:
            print("  would run: " + self._command_text(command))
        for note in notes:
            print("  " + note)
        return ToolResult(name, "planned", "dry-run only; not installed")

    def _skip(self, name: str, detail: str) -> ToolResult:
        return ToolResult(name, "skipped", detail)

    def _symlink(self, target: Path, link: Path) -> None:
        self.bin_dir.mkdir(parents=True, exist_ok=True)
        if link.is_symlink():
            if link.resolve() == target:
                return
            raise InstallError(
                f"Refusing to replace existing symlink {link}; it points elsewhere"
            )
        if link.exists():
            raise InstallError(f"Refusing to replace existing non-symlink {link}")
        link.symlink_to(target)

    def _cask_metadata(
        self, cask: str, version: str, sha256: str | None = None
    ) -> dict[str, object]:
        completed = self._run(["brew", "info", "--cask", "--json=v2", cask], timeout=60)
        try:
            metadata: dict[str, object] = json.loads(completed.stdout)["casks"][0]
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise InstallError(
                f"Could not parse Homebrew cask metadata for {cask}"
            ) from exc
        if str(metadata.get("version")) != version:
            raise InstallError(
                f"Homebrew cask {cask} offers {metadata.get('version')!r}, not pinned {version}; nothing installed"
            )
        if sha256 is not None and str(metadata.get("sha256", "")).lower() != sha256:
            raise InstallError(
                f"Homebrew cask {cask} SHA-256 does not match pinned {sha256}; nothing installed"
            )
        return metadata

    def _formula_stable_version(self, formula: str) -> str:
        completed = self._run(["brew", "info", "--json=v2", formula], timeout=60)
        try:
            return str(
                json.loads(completed.stdout)["formulae"][0]["versions"]["stable"]
            )
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise InstallError(
                f"Could not parse Homebrew formula metadata for {formula}"
            ) from exc

    def _project_python_version(self) -> tuple[int, int]:
        if not self.project_python.is_file():
            raise InstallError(
                f"Project interpreter not found: {self.project_python}. Run 'uv sync --all-packages' first; "
                "the installer will not edit dependency manifests."
            )
        completed = self._run(
            [
                self.project_python,
                "-c",
                "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')",
            ],
            timeout=30,
        )
        try:
            major, minor = completed.stdout.strip().split(".", 1)
            return int(major), int(minor)
        except ValueError as exc:
            raise InstallError(
                "Could not determine the project .venv Python version"
            ) from exc

    def _check_executable_version(
        self,
        executable: str | Path,
        version: str,
        args: Sequence[str] = ("--version",),
        *,
        allowed_returncodes: Sequence[int] = (0,),
    ) -> None:
        completed = self._run([executable, *args], check=False, timeout=60)
        text = "\n".join((completed.stdout or "", completed.stderr or ""))
        if completed.returncode not in allowed_returncodes or not _version_in_text(
            text, version
        ):
            raise InstallError(
                f"{executable} did not report exact version {version} (status {completed.returncode}): {text.strip()}"
            )

    def _download_pypi_wheel(self, pin: WheelPin) -> Path:
        url, filename = resolve_pypi_wheel(pin, opener=self.opener)
        return download_file(
            url, self.download_dir / filename, pin.sha256, opener=self.opener
        )

    def _install_wheel(
        self,
        name: str,
        pin: WheelPin,
        python: Path,
        *,
        extra_requirements: Sequence[str] = (),
    ) -> ToolResult:
        if self.dry_run:
            return self._plan(
                name,
                [
                    [
                        "uv",
                        "pip",
                        "install",
                        "--python",
                        python,
                        f"{pin.package}=={pin.version}",
                        *extra_requirements,
                    ]
                ],
                [
                    f"A real run resolves the official PyPI wheel, verifies SHA-256 {pin.sha256}, and passes that local wheel to uv.",
                    "Transitive dependencies are resolved by uv but are not fully hash-locked.",
                ],
            )
        if python.is_file():
            existing = self._run(
                [
                    python,
                    "-c",
                    f"import importlib.metadata as m; print(m.version('{pin.package}'))",
                ],
                check=False,
                timeout=30,
            )
            if existing.returncode == 0 and existing.stdout.strip() == pin.version:
                return ToolResult(
                    name,
                    "existing",
                    f"{pin.package}=={pin.version} already installed for {python}",
                )
        wheel = self._download_pypi_wheel(pin)
        self._run(
            ["uv", "pip", "install", "--python", python, wheel, *extra_requirements]
        )
        self._check_executable_version(
            python,
            pin.version,
            (
                "-c",
                f"import importlib.metadata as m; print(m.version('{pin.package}'))",
            ),
        )
        return ToolResult(
            name, "installed", f"{pin.package}=={pin.version} installed for {python}"
        )

    # DFM tools
    def install_kicad(self) -> ToolResult:
        name = "kicad"
        if self.dry_run:
            commands = [["kicad-cli", "--version"]]
            if self.system == "darwin":
                commands = [
                    ["brew", "info", "--cask", "--json=v2", "kicad"],
                    ["brew", "install", "--cask", "kicad"],
                    ["kicad-cli", "--version"],
                ]
            return self._plan(
                name,
                commands,
                [
                    f"Required prerequisite: KiCad {KICAD_VERSION}; existing installations are checked first in a real run."
                ],
            )
        candidates = [
            shutil.which("kicad-cli"),
            self.kicad_app / "Contents" / "MacOS" / "kicad-cli",
        ]
        executable = next(
            (Path(item) for item in candidates if item and Path(item).is_file()), None
        )
        if executable is not None:
            self._check_executable_version(executable, KICAD_VERSION)
            return ToolResult(
                name, "existing", f"KiCad {KICAD_VERSION} found at {executable}"
            )
        if self.system != "darwin":
            return self._skip(
                name,
                f"KiCad {KICAD_VERSION} was not found on {self.platform_name}; install the official prerequisite manually",
            )
        metadata = self._cask_metadata("kicad", KICAD_VERSION)
        _https_url(str(metadata.get("url", "")))
        self._run(["brew", "install", "--cask", "kicad"], timeout=1200)
        executable = self.kicad_app / "Contents" / "MacOS" / "kicad-cli"
        if not executable.is_file():
            found = shutil.which("kicad-cli")
            executable = Path(found) if found else executable
        self._check_executable_version(executable, KICAD_VERSION)
        return ToolResult(
            name,
            "installed",
            f"KiCad {KICAD_VERSION} installed from the official Homebrew cask",
        )

    def install_prusa(self) -> ToolResult:
        name = "prusaslicer"
        app = self.tools_dir / f"PrusaSlicer-{PRUSA_VERSION}" / "PrusaSlicer.app"
        executable = app / "Contents" / "MacOS" / "PrusaSlicer"
        link = self.bin_dir / "prusa-slicer"
        mount = self.tools_dir / f"prusa-{PRUSA_VERSION}-mount"
        if self.system != "darwin":
            return self._skip(
                name,
                f"PrusaSlicer {PRUSA_VERSION} universal DMG is supported here only on macOS; {self.platform_name} requires a manual official build",
            )
        if self.dry_run:
            return self._plan(
                name,
                [
                    ["brew", "info", "--cask", "--json=v2", "prusaslicer"],
                    [
                        "hdiutil",
                        "attach",
                        "-nobrowse",
                        "-readonly",
                        "-mountpoint",
                        mount,
                        self.download_dir / f"PrusaSlicer-{PRUSA_VERSION}.dmg",
                    ],
                    ["ditto", mount / "PrusaSlicer.app", app],
                    ["hdiutil", "detach", mount],
                    ["ln", "-s", executable, link],
                ],
                [
                    f"Download the official prusaslicer cask URL only for version {PRUSA_VERSION} and SHA-256 {PRUSA_SHA256}.",
                    f"App executable: {executable}; symlink: {link}",
                ],
            )
        existing_on_path = shutil.which("prusa-slicer")
        if existing_on_path:
            self._check_executable_version(existing_on_path, PRUSA_VERSION, ("--help",))
            return ToolResult(
                name,
                "existing",
                f"PrusaSlicer {PRUSA_VERSION} already available at {existing_on_path}",
            )
        existing_app = next(
            (
                candidate
                for candidate in (
                    executable,
                    Path("/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer"),
                )
                if candidate.is_file()
            ),
            None,
        )
        if existing_app is not None:
            self._check_executable_version(existing_app, PRUSA_VERSION, ("--help",))
            self._symlink(existing_app, link)
            return ToolResult(
                name,
                "installed",
                f"PrusaSlicer {PRUSA_VERSION} linked from {existing_app} to {link}",
            )
        if app.exists() or app.is_symlink() or link.exists() or link.is_symlink():
            raise InstallError(
                f"Existing PrusaSlicer files at {app} or {link} were left unchanged; repair them manually"
            )
        metadata = self._cask_metadata("prusaslicer", PRUSA_VERSION, PRUSA_SHA256)
        url = str(metadata.get("url", ""))
        _https_url(url)
        parsed = urlparse(url)
        official_host = parsed.hostname in {
            "dl.prusa3d.com",
            "download.prusa3d.com",
        } or (
            parsed.hostname == "github.com"
            and parsed.path.lower().startswith("/prusa3d/prusaslicer/")
        )
        if not official_host:
            raise InstallError(
                f"Refusing non-official PrusaSlicer download host: {url!r}"
            )
        dmg = download_file(
            url,
            self.download_dir / f"PrusaSlicer-{PRUSA_VERSION}.dmg",
            PRUSA_SHA256,
            opener=self.opener,
        )
        app.parent.mkdir(parents=True, exist_ok=True)
        mount.mkdir(parents=True, exist_ok=True)
        try:
            self._run(
                [
                    "hdiutil",
                    "attach",
                    "-nobrowse",
                    "-readonly",
                    "-mountpoint",
                    mount,
                    dmg,
                ],
                timeout=300,
            )
            source_app = mount / "PrusaSlicer.app"
            if not source_app.is_dir():
                raise InstallError(
                    f"PrusaSlicer.app was not found in the verified DMG at {mount}"
                )
            self._run(["ditto", source_app, app], timeout=600)
        finally:
            if mount.exists():
                self._run(["hdiutil", "detach", mount], check=False, timeout=120)
        if not executable.is_file():
            raise InstallError(
                f"PrusaSlicer app executable was not installed at {executable}"
            )
        self._symlink(executable, link)
        self._check_executable_version(executable, PRUSA_VERSION, ("--help",))
        return ToolResult(
            name, "installed", f"PrusaSlicer {PRUSA_VERSION} installed; use {link}"
        )

    def install_kibot(self) -> ToolResult:
        name = "kibot"
        venv = self.tools_dir / f"kibot-{KIBOT_VERSION}-venv"
        venv_python = venv / "bin" / "python"
        wrapper = self.tools_dir / f"kibot-{KIBOT_VERSION}-wrapper.sh"
        link = self.bin_dir / "kibot"
        if self.system != "darwin":
            return self._skip(
                name,
                f"KiBot's dedicated KiCad bundled Python 3.9 layout is not configured for {self.platform_name}; manual/source setup required",
            )
        if self.dry_run:
            return self._plan(
                name,
                [
                    [self.kicad_python, "-m", "venv", "--system-site-packages", venv],
                    [
                        "uv",
                        "pip",
                        "install",
                        "--python",
                        venv_python,
                        f"kibot=={KIBOT_VERSION}",
                        f"lxml=={LXML_VERSION}",
                    ],
                    ["ln", "-s", wrapper, link],
                ],
                [
                    f"A real run verifies KiBot wheel SHA-256 {KIBOT_SHA256} before uv installs it.",
                    f"Wrapper exports KICAD_PATH={self.kicad_path}, prepends KiCad's MacOS directory to PATH, and executes {venv / 'bin' / 'kibot'}",
                    f"KiCad {KICAD_VERSION} and bundled Python 3.9 are prerequisites; transitive dependencies are not fully hash-locked.",
                ],
            )
        existing_on_path = shutil.which("kibot")
        if existing_on_path:
            self._check_executable_version(existing_on_path, KIBOT_VERSION)
            return ToolResult(
                name,
                "existing",
                f"KiBot {KIBOT_VERSION} already available at {existing_on_path}",
            )
        if not self.kicad_python.is_file():
            raise InstallError(
                f"KiCad bundled Python 3.9 not found at {self.kicad_python}; install KiCad {KICAD_VERSION} first"
            )
        version = self._run(
            [
                self.kicad_python,
                "-c",
                "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')",
            ],
            timeout=30,
        ).stdout.strip()
        if version != "3.9":
            raise InstallError(
                f"KiCad bundled interpreter must be Python 3.9, got {version!r}; KiBot was not installed"
            )
        if (
            (venv / "bin" / "kibot").is_file()
            and link.is_symlink()
            and link.resolve() == wrapper
        ):
            self._check_executable_version(
                venv_python,
                KIBOT_VERSION,
                ("-c", "import importlib.metadata as m; print(m.version('kibot'))"),
            )
            return ToolResult(
                name, "existing", f"KiBot {KIBOT_VERSION} already available at {link}"
            )
        if venv.exists() or wrapper.exists() or link.exists() or link.is_symlink():
            raise InstallError(
                f"Existing KiBot files at {venv}, {wrapper}, or {link} were left unchanged; repair them manually"
            )
        self._run(
            [self.kicad_python, "-m", "venv", "--system-site-packages", venv],
            timeout=300,
        )
        wheel = self._download_pypi_wheel(KIBOT_WHEEL)
        self._run(
            [
                "uv",
                "pip",
                "install",
                "--python",
                venv_python,
                wheel,
                f"lxml=={LXML_VERSION}",
            ],
            timeout=1200,
        )
        kibot_exe = venv / "bin" / "kibot"
        self._check_executable_version(
            venv_python,
            KIBOT_VERSION,
            ("-c", "import importlib.metadata as m; print(m.version('kibot'))"),
        )
        wrapper.write_text(
            "#!/bin/sh\n"
            f"export KICAD_PATH={shlex.quote(str(self.kicad_path))}\n"
            f"export PATH={shlex.quote(str(self.kicad_app / 'Contents' / 'MacOS'))}:$PATH\n"
            f'exec {shlex.quote(str(kibot_exe))} "$@"\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        self._symlink(wrapper, link)
        return ToolResult(
            name,
            "installed",
            f"KiBot {KIBOT_VERSION} installed in a dedicated venv; wrapper {link} sets KICAD_PATH",
        )

    def install_trimesh(self) -> ToolResult:
        return self._install_wheel("trimesh", TRIMESH_WHEEL, self.project_python)

    def install_python_fcl(self) -> ToolResult:
        name = "python-fcl"
        if not self.is_macos_arm64:
            return self._skip(
                name,
                f"The pinned python-fcl {PYTHON_FCL_VERSION} cp312 macOS/arm64 wheel is unavailable on {self.platform_name}; no substitute wheel is claimed",
            )
        if self.dry_run:
            return self._install_wheel(name, PYTHON_FCL_WHEEL, self.project_python)
        if self._project_python_version() != (3, 12):
            return self._skip(
                name,
                f"python-fcl {PYTHON_FCL_VERSION} requires project .venv Python 3.12 (cp312); found a different interpreter",
            )
        return self._install_wheel(name, PYTHON_FCL_WHEEL, self.project_python)

    def install_analysis_situs(self) -> ToolResult:
        name = "analysis-situs"
        if self.is_macos_arm64:
            return self._skip(
                name,
                "Analysis Situs is explicitly unavailable on macOS/arm64; skipped/source-build-required. No placeholder container or binary is used",
            )
        return self._skip(
            name,
            f"No verified prebuilt Analysis Situs package is configured for {self.platform_name}; skipped/source-build-required",
        )

    # Solver tools
    def _install_homebrew_formula(self, formula: str, version: str) -> ToolResult:
        version_args = ("-version",) if formula == "gmsh" else ("--version",)
        if self.dry_run:
            return self._plan(
                formula,
                [
                    ["brew", "info", "--json=v2", formula],
                    ["brew", "install", formula],
                    [formula, *version_args],
                ],
                [
                    f"Require exact version {version}; Homebrew verifies bottle checksums. Wrong existing versions are left unchanged and reported failed."
                ],
            )
        if shutil.which("brew") is None:
            raise InstallError(
                f"Homebrew is required for {formula}=={version}; install Homebrew and ensure {self.brew_bin_dir} is on PATH"
            )
        installed = self._run(
            ["brew", "list", "--versions", formula], check=False, timeout=60
        )
        if installed.returncode == 0 and _version_in_text(installed.stdout, version):
            self._check_executable_version(formula, version, version_args)
            return ToolResult(
                formula,
                "existing",
                f"{formula} {version} already installed by Homebrew",
            )
        if installed.returncode == 0:
            raise InstallError(
                f"{formula} is already installed at a different version; expected exactly {version}; left unchanged"
            )
        offered = self._formula_stable_version(formula)
        if offered != version:
            raise InstallError(
                f"Homebrew offers {formula} {offered}, not pinned {version}; refusing an unpinned substitute"
            )
        self._run(["brew", "install", formula], timeout=1200)
        self._check_executable_version(formula, version, version_args)
        return ToolResult(
            formula, "installed", f"{formula} {version} installed and version-checked"
        )

    def install_gmsh(self) -> ToolResult:
        return self._install_homebrew_formula("gmsh", GMSH_VERSION)

    def install_ngspice(self) -> ToolResult:
        return self._install_homebrew_formula("ngspice", NGSPICE_VERSION)

    def _install_python_requirement(self, package: str, version: str) -> ToolResult:
        name = f"python-{package}" if package == "gmsh" else package
        requirement = f"{package}=={version}"
        if self.dry_run:
            return self._plan(
                name,
                [
                    [
                        "uv",
                        "pip",
                        "install",
                        "--python",
                        self.project_python,
                        requirement,
                    ]
                ],
                [
                    "Installed into project .venv without editing pyproject.toml or uv.lock; transitive dependencies are not fully hash-locked."
                ],
            )
        self._project_python_version()
        existing = self._run(
            [
                self.project_python,
                "-c",
                f"import importlib.metadata as m; print(m.version('{package}'))",
            ],
            check=False,
            timeout=30,
        )
        if existing.returncode == 0 and existing.stdout.strip() == version:
            return ToolResult(
                name,
                "existing",
                f"{requirement} already installed in {self.project_root / '.venv'}",
            )
        self._run(
            ["uv", "pip", "install", "--python", self.project_python, requirement],
            timeout=1200,
        )
        self._check_executable_version(
            self.project_python,
            version,
            ("-c", f"import importlib.metadata as m; print(m.version('{package}'))"),
        )
        return ToolResult(
            name,
            "installed",
            f"{requirement} installed in {self.project_root / '.venv'}",
        )

    def install_solidcraft(self) -> ToolResult:
        return self._install_python_requirement("solidcraft", SOLIDCRAFT_VERSION)

    def install_mcp(self) -> ToolResult:
        return self._install_python_requirement("mcp", MCP_VERSION)

    def install_python_gmsh(self) -> ToolResult:
        return self._install_python_requirement("gmsh", GMSH_PYTHON_VERSION)

    def install_meshio(self) -> ToolResult:
        return self._install_python_requirement("meshio", MESHIO_VERSION)

    def install_scikit_rf(self) -> ToolResult:
        return self._install_python_requirement("scikit-rf", SCIKIT_RF_VERSION)

    def _conda_platform(self) -> str | None:
        if self.system == "darwin" and self.machine == "arm64":
            return "osx-arm64"
        if self.system == "linux" and self.machine == "arm64":
            return "linux-aarch64"
        return None

    def install_calculix(self) -> ToolResult:
        name = "calculix"
        conda_platform = self._conda_platform()
        if conda_platform is None:
            return self._skip(
                name,
                f"CalculiX {CALCULIX_VERSION} prebuilt conda-forge packages are configured only for osx-arm64/linux-aarch64, not {self.platform_name}; source-build-required",
            )
        environment = self.tools_dir / f"calculix-{CALCULIX_VERSION}"
        ccx = environment / "bin" / "ccx"
        link = self.bin_dir / "ccx"
        create = [
            "micromamba",
            "create",
            "--yes",
            "--prefix",
            environment,
            "--channel",
            "conda-forge",
            "--override-channels",
            "--platform",
            conda_platform,
            f"calculix={CALCULIX_VERSION}",
        ]
        if self.dry_run:
            return self._plan(
                name,
                [create, [ccx, "-v"], ["ln", "-s", ccx, link]],
                [
                    "Uses only conda-forge and checks ccx reports exactly 2.24 afterwards.",
                    "If micromamba is absent on macOS, the real run uses 'brew install micromamba'; otherwise it fails with prerequisite instructions.",
                ],
            )
        micromamba = shutil.which("micromamba")
        if (
            micromamba is None
            and self.system == "darwin"
            and shutil.which("brew") is not None
        ):
            offered = self._formula_stable_version("micromamba")
            if offered != MICROMAMBA_VERSION:
                raise InstallError(
                    f"Homebrew offers micromamba {offered}, not pinned {MICROMAMBA_VERSION}; CalculiX was not installed"
                )
            self._run(["brew", "install", "micromamba"], timeout=1200)
            micromamba = shutil.which("micromamba") or "/opt/homebrew/bin/micromamba"
            self._check_executable_version(micromamba, MICROMAMBA_VERSION)
        if micromamba is None:
            raise InstallError(
                "micromamba is required for CalculiX; install it from the official mamba project or Homebrew, then rerun (CalculiX was not installed)"
            )
        if ccx.is_file():
            self._check_executable_version(
                ccx, CALCULIX_VERSION, ("-v",), allowed_returncodes=(0, 201)
            )
            self._symlink(ccx, link)
            return ToolResult(
                name,
                "existing",
                f"CalculiX {CALCULIX_VERSION} already present at {ccx}",
            )
        if environment.exists():
            raise InstallError(
                f"Refusing to overwrite existing CalculiX environment {environment}"
            )
        self._run([micromamba, *create[1:]], timeout=1800)
        self._check_executable_version(
            ccx, CALCULIX_VERSION, ("-v",), allowed_returncodes=(0, 201)
        )
        self._symlink(ccx, link)
        return ToolResult(
            name,
            "installed",
            f"CalculiX {CALCULIX_VERSION} installed from conda-forge ({conda_platform}); use {link}",
        )

    def install_openfoam(self) -> ToolResult:
        name = "openfoam"
        if self.machine != "arm64" or self.system not in {"darwin", "linux"}:
            return self._skip(
                name,
                f"The pinned OpenFOAM pull is for {OPENFOAM_PLATFORM}, not {self.platform_name}; no other image or platform is claimed",
            )
        commands = openfoam_commands()
        if self.dry_run:
            return self._plan(
                name,
                commands,
                [
                    f"Post-pull inspection must confirm {OPENFOAM_DIGEST} and {OPENFOAM_PLATFORM}."
                ],
            )
        if shutil.which("docker") is None:
            raise InstallError(
                "Docker is required for OpenFOAM; install/start Docker and rerun (OpenFOAM was not installed)"
            )
        self._run(commands[0], timeout=1800)
        digest_result = self._run(commands[1], timeout=60)
        try:
            repo_digests = json.loads(digest_result.stdout)
        except ValueError as exc:
            raise InstallError(
                "Docker post-pull inspect did not return JSON RepoDigests"
            ) from exc
        if not isinstance(repo_digests, list) or not any(
            OPENFOAM_DIGEST in str(item) for item in repo_digests
        ):
            raise InstallError(
                f"Docker image digest inspection did not confirm pinned {OPENFOAM_DIGEST}: {repo_digests!r}"
            )
        platform_result = self._run(commands[2], timeout=60)
        if platform_result.stdout.strip() != OPENFOAM_PLATFORM:
            raise InstallError(
                f"Docker image platform inspection expected {OPENFOAM_PLATFORM}, got {platform_result.stdout.strip()!r}"
            )
        return ToolResult(
            name,
            "installed",
            f"Pulled and inspected {OPENFOAM_IMAGE} for {OPENFOAM_PLATFORM}; configure the adapter to use this exact digest",
        )

    def _source_only(self, name: str, detail: str) -> ToolResult:
        suffix = (
            " on macOS/arm64" if self.is_macos_arm64 else f" on {self.platform_name}"
        )
        return self._skip(
            name,
            f"{detail}{suffix}; skipped/source-build-required; no prebuilt installation is claimed",
        )

    def _reuse_source_executable(
        self,
        name: str,
        relative_path: str,
        *,
        version_args: Sequence[str],
        required_text: str,
        allowed_returncodes: Sequence[int] = (0,),
        missing_detail: str,
    ) -> ToolResult:
        target = self.tools_dir / relative_path
        link = self.bin_dir / target.name
        if not target.is_file():
            return self._source_only(name, missing_detail)
        if self.dry_run:
            return self._plan(
                name,
                [[target, *version_args], ["ln", "-s", target, link]],
                [
                    "Reuses an existing source build only after an identity check; no source download or build is implied."
                ],
            )
        if not os.access(target, os.X_OK):
            raise InstallError(
                f"Existing source-built tool is not executable: {target}"
            )
        completed = self._run([target, *version_args], check=False, timeout=60)
        text = "\n".join((completed.stdout or "", completed.stderr or "")).strip()
        if completed.returncode not in allowed_returncodes or required_text not in text:
            raise InstallError(
                f"Existing {name} binary failed its identity check (status {completed.returncode}): {text}"
            )
        self._symlink(target, link)
        identity = next(
            (line.strip() for line in text.splitlines() if line.strip()), target.name
        )
        return ToolResult(
            name,
            "existing",
            f"Reused source-built {target}; identity check: {identity[:120]}",
        )

    def install_elmer(self) -> ToolResult:
        return self._reuse_source_executable(
            "elmer",
            "elmer-source/bin/ElmerSolver",
            version_args=("--version",),
            required_text="ELMER SOLVER",
            allowed_returncodes=(0, 1),
            missing_detail="Elmer/ElmerSolver has no verified prebuilt package in this installer",
        )

    def install_su2(self) -> ToolResult:
        return self._reuse_source_executable(
            "su2",
            "su2-source/bin/SU2_CFD",
            version_args=("--help",),
            required_text="SU2 v",
            missing_detail="SU2_CFD has no verified prebuilt package in this installer",
        )

    def install_openems(self) -> ToolResult:
        name = "openems"
        python = self.tools_dir / "openems-source" / "venv" / "bin" / "python"
        wrapper = self.tools_dir / "openems-source-wrapper.sh"
        link = self.bin_dir / "openems-python"
        missing_detail = "openEMS requires a native build and dedicated Python bindings; CSXCAD Python bindings alone do not make the adapter runnable"
        if not python.is_file():
            return self._source_only(name, missing_detail)
        check_code = (
            "from CSXCAD import ContinuousStructure; from openEMS import openEMS; "
            "import importlib.metadata as m; "
            "print('openEMS==' + m.version('openEMS')); print('CSXCAD==' + m.version('CSXCAD'))"
        )
        if self.dry_run:
            return self._plan(
                name,
                [[python, "-c", check_code], ["ln", "-s", wrapper, link]],
                [
                    f"Writes {wrapper} to exec {python} so the dedicated venv package paths are preserved."
                ],
            )
        completed = self._run([python, "-c", check_code], check=False, timeout=60)
        text = "\n".join((completed.stdout or "", completed.stderr or "")).strip()
        if completed.returncode != 0:
            raise InstallError(
                f"Existing openEMS Python bindings failed their import check: {text}"
            )
        content = f'#!/bin/sh\nexec {shlex.quote(str(python))} "$@"\n'
        if wrapper.exists() and (
            not wrapper.is_file() or wrapper.read_text(encoding="utf-8") != content
        ):
            raise InstallError(
                f"Refusing to replace existing openEMS wrapper {wrapper}"
            )
        if not wrapper.exists():
            wrapper.write_text(content, encoding="utf-8")
            wrapper.chmod(0o755)
        self._symlink(wrapper, link)
        self._run([link, "-c", check_code], timeout=60)
        identity = next(
            (line.strip() for line in text.splitlines() if line.strip()), "openEMS"
        )
        return ToolResult(
            name,
            "existing",
            f"Reused openEMS source build and dedicated bindings; {identity[:120]}; wrapper {link}",
        )

    def install_nec2c(self) -> ToolResult:
        return self._reuse_source_executable(
            "nec2c",
            "nec2-source/bin/nec2c",
            version_args=("-v",),
            required_text="nec2c",
            missing_detail="Native nec2c requires a source build; optional PyNEC is insufficient for current nec2 adapter execution",
        )

    def run_group(self, group: str, tool: str | None = None) -> list[ToolResult]:
        if group not in {"dfm", "solvers", "all"}:
            raise ValueError(f"unknown group {group!r}")
        dfm = [
            ("solidcraft", self.install_solidcraft),
            ("mcp", self.install_mcp),
            ("kicad", self.install_kicad),
            ("prusaslicer", self.install_prusa),
            ("kibot", self.install_kibot),
            ("trimesh", self.install_trimesh),
            ("python-fcl", self.install_python_fcl),
            ("analysis-situs", self.install_analysis_situs),
        ]
        solvers = [
            ("gmsh", self.install_gmsh),
            ("ngspice", self.install_ngspice),
            ("python-gmsh", self.install_python_gmsh),
            ("meshio", self.install_meshio),
            ("scikit-rf", self.install_scikit_rf),
            ("calculix", self.install_calculix),
            ("openfoam", self.install_openfoam),
            ("elmer", self.install_elmer),
            ("su2", self.install_su2),
            ("openems", self.install_openems),
            ("nec2c", self.install_nec2c),
        ]
        selected = (
            dfm if group == "dfm" else solvers if group == "solvers" else dfm + solvers
        )
        if tool is not None:
            selected = [entry for entry in selected if entry[0] == tool]
            if not selected:
                raise ValueError(f"unknown tool for {group}: {tool}")
        results: list[ToolResult] = []
        for name, operation in selected:
            try:
                result = operation()
            except Exception as exc:
                # Keep the CLI fail-closed and report every requested entry.
                result = ToolResult(name, "failed", str(exc))
            results.append(result)
            print(f"[{result.status}] {name}: {result.detail}")
        self._print_configuration()
        return results

    def _print_configuration(self) -> None:
        project_bin = self.project_root / ".venv" / "bin"
        path_value = f"{shlex.quote(str(project_bin))}:{shlex.quote(str(self.bin_dir))}:{self.brew_bin_dir}:$PATH"
        print("\nRequired PATH/configuration (copy exactly for this invocation):")
        print(f"export PATH={path_value}")
        print(f"# Project Python: {self.project_python}")
        print(f"# Tools directory: {self.tools_dir}")
        if self.system == "darwin":
            print(f"export KICAD_PATH={shlex.quote(str(self.kicad_path))}")
            print(f"# KiBot wrapper: {self.bin_dir / 'kibot'} (sets KICAD_PATH itself)")
        print(f"# OpenFOAM image: {OPENFOAM_IMAGE}")
        print(f"# OpenFOAM platform: {OPENFOAM_PLATFORM}")
        print(
            "# OpenFOAM adapter configuration must reference that exact image digest; this script does not rewrite adapter source."
        )
        print(
            "# uv pip --python is used for Python packages; dependency manifests are not edited."
        )
        print(
            "# KiBot/trimesh/python-fcl wheel hashes are verified; other Python pins and transitive dependencies are not fully hash-locked."
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "group", nargs="?", choices=("dfm", "solvers", "all"), default="all"
    )
    parser.add_argument(
        "--group",
        dest="group_option",
        choices=("dfm", "solvers", "all"),
        help="named alternative to the positional group",
    )
    parser.add_argument("--tool", help="install only this tool from the selected group")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print plans only; execute no commands, downloads, or writes",
    )
    parser.add_argument(
        "--project-root",
        type=Path,
        default=Path.cwd(),
        help="project containing .venv (default: current directory)",
    )
    parser.add_argument(
        "--tools-dir",
        type=Path,
        default=DEFAULT_TOOLS_DIR,
        help=f"tool storage (default: {DEFAULT_TOOLS_DIR})",
    )
    parser.add_argument(
        "--bin-dir",
        type=Path,
        default=DEFAULT_BIN_DIR,
        help=f"symlink/wrapper directory (default: {DEFAULT_BIN_DIR})",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.group_option and args.group != "all" and args.group_option != args.group:
        parser.error("positional group and --group disagree")
    group = args.group_option or args.group
    installer = Installer(
        project_root=args.project_root,
        tools_dir=args.tools_dir,
        bin_dir=args.bin_dir,
        dry_run=args.dry_run,
    )
    try:
        results = installer.run_group(group, args.tool)
    except ValueError as exc:
        parser.error(str(exc))
    incomplete = [result for result in results if result.incomplete]
    if args.dry_run:
        print(
            "DRY RUN COMPLETE: no commands, downloads, or file writes were performed; planned entries are not installed."
        )
    if incomplete:
        print(
            f"INCOMPLETE: {len(incomplete)} requested tool(s) were skipped or failed; exit status 1."
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
