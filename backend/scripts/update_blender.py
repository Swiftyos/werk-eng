"""Update a standalone Apple Silicon Blender installation, preserving the old app."""

import argparse
import ctypes
import hashlib
import os
import platform
import plistlib
import subprocess
import tempfile
from pathlib import Path

VERSION = "5.3.1"
SHA256 = "06033f8b57a87dc29cd93ad0046cb9b8aabfdcc7f03414bf31d652670da7288f"
URL = (
    f"https://download.blender.org/release/Blender5.3/blender-{VERSION}-macos-arm64.dmg"
)
APP = Path("/Applications/Blender.app")


def version(app: Path) -> str:
    with (app / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    if info["CFBundleIdentifier"] != "org.blenderfoundation.blender":
        raise RuntimeError("Unexpected bundle identifier")
    return info["CFBundleShortVersionString"]


def preflight() -> str:
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise RuntimeError("Requires macOS on Apple Silicon")
    if APP.is_symlink() or Path("/opt/homebrew/Caskroom/blender").exists():
        raise RuntimeError("Use the package manager for this Blender installation")
    current = version(APP)
    if tuple(map(int, current.split("."))) >= tuple(map(int, VERSION.split("."))):
        raise RuntimeError("Blender is already current or newer")
    if subprocess.run(["/usr/bin/pgrep", "-ix", "blender"]).returncode != 1:
        raise RuntimeError("Save your work and quit Blender before updating")
    return current


def swap(a: Path, b: Path) -> None:
    # macOS RENAME_SWAP: interruption cannot leave /Applications without Blender.
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    if rename(os.fsencode(a), os.fsencode(b), 2) != 0:
        raise OSError(ctypes.get_errno(), "Could not swap Blender bundles")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--preflight", action="store_true")
    args = parser.parse_args()
    current = preflight()
    if args.preflight:
        return
    with tempfile.TemporaryDirectory() as tmp:
        image = Path(tmp) / "blender.dmg"
        mount = Path(tmp) / "volume"
        subprocess.run(
            [
                "/usr/bin/curl",
                "-q",
                "-fSL",
                "--proto",
                "=https",
                "--max-time",
                "900",
                "-o",
                image,
                URL,
            ],
            check=True,
        )
        with image.open("rb") as stream:
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != SHA256:
            raise RuntimeError("Blender download checksum mismatch")
        subprocess.run(
            [
                "/usr/bin/hdiutil",
                "attach",
                "-readonly",
                "-nobrowse",
                "-mountpoint",
                mount,
                image,
            ],
            check=True,
        )
        try:
            source = mount / "Blender.app"
            if version(source) != VERSION:
                raise RuntimeError("Unexpected Blender version")
            requirement = (
                '=anchor apple generic and certificate leaf[subject.OU] = "68UA947AUU"'
            )
            verify = [
                "/usr/bin/codesign",
                "--verify",
                "--deep",
                "--strict",
                "-R",
                requirement,
            ]
            subprocess.run([*verify, source], check=True)
            subprocess.run(
                [
                    source / "Contents/MacOS/Blender",
                    "--background",
                    "--factory-startup",
                    "--python-exit-code",
                    "1",
                    "--python-expr",
                    "import bpy; print(bpy.app.version_string)",
                ],
                check=True,
                timeout=90,
            )
            if args.verify_only:
                return
            backup = (
                Path(tempfile.mkdtemp(prefix="Blender backup ", dir=APP.parent))
                / "Blender.app"
            )
            subprocess.run(["/usr/bin/ditto", source, backup], check=True)
            subprocess.run([*verify, backup], check=True)
            if preflight() != current:
                raise RuntimeError("Blender changed during download")
            swap(APP, backup)
            print(f"Blender {VERSION} installed. Previous app: {backup}")
        finally:
            subprocess.run(["/usr/bin/hdiutil", "detach", mount], check=True)


if __name__ == "__main__":
    main()
