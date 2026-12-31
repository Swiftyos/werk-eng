"""Standard CAD part models, project manifest persistence, safe extraction, and loader generation."""

from __future__ import annotations

import io
import re
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import Field

from .models import ContractModel
from .spine import sha256_file

StandardPartFormat = Literal[
    "step", "iges", "stl", "obj", "gltf", "glb", "zip", "unknown"
]

DEFAULT_PARTS_DIR = "parts"
DEFAULT_MANIFEST_FILENAME = "manifest.yaml"
DEFAULT_SCRIPTS_DIR = "scripts"
MAX_EXTRACTED_CAD_BYTES = 128 * 1024 * 1024  # 128 MiB safety cap

_EXT_TO_FORMAT: dict[str, StandardPartFormat] = {
    ".step": "step",
    ".stp": "step",
    ".iges": "iges",
    ".igs": "iges",
    ".stl": "stl",
    ".obj": "obj",
    ".gltf": "gltf",
    ".glb": "glb",
    ".zip": "zip",
}

_FORMAT_TO_EXT: dict[StandardPartFormat, str] = {
    "step": ".step",
    "iges": ".iges",
    "stl": ".stl",
    "obj": ".obj",
    "gltf": ".gltf",
    "glb": ".glb",
    "zip": ".zip",
    "unknown": ".bin",
}

_FORMAT_PRIORITY: dict[StandardPartFormat, int] = {
    "step": 0,
    "iges": 1,
    "stl": 2,
    "obj": 3,
    "gltf": 4,
    "glb": 5,
    "zip": 6,
    "unknown": 99,
}

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def slugify_part_id(value: str) -> str:
    """Return a deterministic, filesystem-safe lowercase slug for a part ID."""
    cleaned = _SLUG_RE.sub("_", value.strip().casefold()).strip("_")
    return cleaned or "standard_part"


def infer_cad_format(
    filename: str | None = None,
    *,
    content_type: str | None = None,
    data: bytes | None = None,
) -> StandardPartFormat:
    """Infer CAD file format from filename extension, content type, or magic bytes."""
    if filename:
        ext = Path(filename).suffix.casefold()
        if ext in _EXT_TO_FORMAT:
            return _EXT_TO_FORMAT[ext]
    if data:
        head = data[:2048]
        if head.startswith(b"PK\x03\x04"):
            return "zip"
        text_head = head.decode("utf-8", errors="ignore")
        if "ISO-10303-21" in text_head:
            return "step"
        if text_head.lstrip().startswith("solid "):
            return "stl"
    if content_type:
        ct = content_type.casefold()
        if "zip" in ct:
            return "zip"
        if "step" in ct or "p21" in ct:
            return "step"
        if "iges" in ct:
            return "iges"
        if "stl" in ct:
            return "stl"
    return "unknown"


def validate_cad_payload(fmt: StandardPartFormat, data: bytes) -> None:
    """Validate that a downloaded CAD payload is non-empty and not an HTML error/login page."""
    if not data:
        raise ValueError("Downloaded CAD payload is empty")
    head_text = data[:1024].decode("utf-8", errors="ignore").lstrip().casefold()
    if head_text.startswith(("<!doctype html", "<html", "<head", "<body")):
        raise ValueError(
            "Downloaded payload is HTML rather than a CAD file "
            "(likely a login redirect or WAF challenge)"
        )
    if fmt == "step":
        step_header = data[:4096].decode("utf-8", errors="ignore")
        if "ISO-10303-21" not in step_header:
            raise ValueError("STEP payload does not contain an ISO-10303-21 header")


def extract_cad_from_zip(
    archive_bytes: bytes,
    *,
    preferred_format: StandardPartFormat = "step",
    max_bytes: int = MAX_EXTRACTED_CAD_BYTES,
) -> tuple[str, StandardPartFormat, bytes]:
    """Safely extract the best matching CAD file from a ZIP archive with zip-slip checks."""
    try:
        zf = zipfile.ZipFile(io.BytesIO(archive_bytes))
    except zipfile.BadZipFile as exc:
        raise ValueError(f"Invalid ZIP archive: {exc}") from exc

    with zf:
        candidates: list[tuple[int, int, str, StandardPartFormat, zipfile.ZipInfo]] = []
        for info in zf.infolist():
            if info.is_dir():
                continue
            member_path = Path(info.filename)
            if member_path.is_absolute() or ".." in member_path.parts:
                raise ValueError(f"Unsafe path in CAD archive: {info.filename!r}")
            if info.file_size > max_bytes:
                raise ValueError(
                    f"Archive member {info.filename!r} exceeds size limit ({max_bytes} bytes)"
                )
            fmt = infer_cad_format(info.filename)
            if fmt in ("unknown", "zip"):
                continue
            pref_rank = 0 if fmt == preferred_format else 1
            prio = _FORMAT_PRIORITY.get(fmt, 99)
            candidates.append((pref_rank, prio, info.filename, fmt, info))

        if not candidates:
            raise ValueError(
                "ZIP archive does not contain a supported CAD file "
                "(.step, .stp, .iges, .igs, .stl, .obj, .gltf, .glb)"
            )

        candidates.sort(key=lambda item: (item[0], item[1], item[2]))
        _, _, member_name, fmt, chosen = candidates[0]
        raw = zf.read(chosen)
        if len(raw) > max_bytes:
            raise ValueError(
                f"Extracted CAD member {member_name!r} exceeds size limit ({max_bytes} bytes)"
            )
        validate_cad_payload(fmt, raw)
        return Path(member_name).name, fmt, raw


class StandardPartDownload(ContractModel):
    url: str = Field(min_length=1)
    format: StandardPartFormat = "step"
    filename: str | None = None
    requires_auth: bool = False
    content_type: str | None = None


class StandardPartRecord(ContractModel):
    part_id: str = Field(min_length=1)
    provider: str = Field(min_length=1)
    title: str = Field(min_length=1)
    manufacturer: str | None = None
    part_number: str | None = None
    category: str | None = None
    description: str | None = None
    source_url: str | None = None
    license: str | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)
    downloads: list[StandardPartDownload] = Field(default_factory=list)


class ImportedStandardPart(ContractModel):
    part_id: str = Field(min_length=1)
    provider: str = Field(min_length=1)
    title: str = Field(min_length=1)
    part_number: str | None = None
    manufacturer: str | None = None
    source_url: str | None = None
    license: str | None = None
    download_url: str | None = None
    format: StandardPartFormat = "step"
    cad_path: str = Field(min_length=1)
    cad_sha256: str = Field(min_length=64, max_length=64)
    byte_size: int = Field(ge=1)
    loader_script: str | None = None
    loader_sha256: str | None = None
    fetched_at: str = Field(default_factory=lambda: datetime.now(UTC).isoformat())
    extracted_from_archive: str | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)


class StandardPartsManifest(ContractModel):
    schema_version: Literal[1] = 1
    storage: Literal["project"] = "project"
    parts: list[ImportedStandardPart] = Field(default_factory=list)

    def find(
        self,
        *,
        part_id: str | None = None,
        provider: str | None = None,
        part_number: str | None = None,
    ) -> ImportedStandardPart | None:
        for entry in self.parts:
            if provider and entry.provider.casefold() != provider.casefold():
                continue
            if part_id and entry.part_id.casefold() == part_id.casefold():
                return entry
            if (
                part_number
                and entry.part_number
                and entry.part_number.casefold() == part_number.casefold()
            ):
                return entry
        return None


def load_standard_parts_manifest(path: Path) -> StandardPartsManifest:
    if not path.is_file():
        return StandardPartsManifest()
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if raw is None:
        return StandardPartsManifest()
    if not isinstance(raw, dict):
        raise ValueError(f"Standard parts manifest {path} must be a YAML mapping")
    return StandardPartsManifest.model_validate(raw)


def save_standard_parts_manifest(path: Path, manifest: StandardPartsManifest) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    ordered = StandardPartsManifest(
        schema_version=manifest.schema_version,
        storage=manifest.storage,
        parts=sorted(
            manifest.parts,
            key=lambda item: (item.provider.casefold(), item.part_id.casefold()),
        ),
    )
    payload = yaml.safe_dump(
        ordered.model_dump(mode="json", exclude_none=True),
        sort_keys=False,
        allow_unicode=False,
    )
    path.write_text(payload, encoding="utf-8")
    return path


def upsert_imported_part(
    manifest: StandardPartsManifest, entry: ImportedStandardPart
) -> StandardPartsManifest:
    remaining = [
        item
        for item in manifest.parts
        if not (
            item.provider.casefold() == entry.provider.casefold()
            and item.part_id.casefold() == entry.part_id.casefold()
        )
    ]
    remaining.append(entry)
    return StandardPartsManifest(
        schema_version=manifest.schema_version,
        storage=manifest.storage,
        parts=remaining,
    )


def extension_for_format(fmt: StandardPartFormat) -> str:
    return _FORMAT_TO_EXT.get(fmt, ".bin")


def render_step_loader_script(
    *,
    part_id: str,
    title: str,
    provider: str,
    cad_rel_path: str,
    cad_sha256: str,
    source_url: str | None = None,
) -> str:
    """Render a project-owned Python loader script compatible with SolidCraft and CadQuery."""
    body_name = slugify_part_id(part_id)
    source_line = f"# Source: {source_url}\n" if source_url else ""
    return (
        f'"""Imported standard CAD part loader for {part_id} ({title})."""\n\n'
        f"# Provider: {provider}\n"
        f"{source_line}"
        f"# CAD file: {cad_rel_path} (sha256: {cad_sha256})\n\n"
        "from __future__ import annotations\n\n"
        "from pathlib import Path\n"
        "from typing import Any\n\n"
        f'CAD_RELATIVE_PATH = "{cad_rel_path}"\n'
        f'BODY_NAME = "{body_name}"\n'
        "IDENTITY_MATRIX = [\n"
        "    1.0, 0.0, 0.0, 0.0,\n"
        "    0.0, 1.0, 0.0, 0.0,\n"
        "    0.0, 0.0, 1.0, 0.0,\n"
        "    0.0, 0.0, 0.0, 1.0,\n"
        "]\n\n\n"
        "def build(parameters: dict[str, Any], design: Any | None = None) -> Any:\n"
        '    """Load the imported standard STEP part into SolidCraft or CadQuery."""\n'
        "    del parameters\n"
        "    step_path = (Path(__file__).resolve().parents[1] / CAD_RELATIVE_PATH).resolve()\n"
        "    if not step_path.is_file():\n"
        '        raise FileNotFoundError(f"Imported standard part STEP file not found: {step_path}")\n'
        "    if design is not None:\n"
        "        design.call(\n"
        '            "file.insert_step",\n'
        "            path=str(step_path),\n"
        "            name=BODY_NAME,\n"
        "            matrix=IDENTITY_MATRIX,\n"
        "        )\n"
        "        return None\n"
        "    import cadquery as cq  # type: ignore[import-not-found]\n\n"
        "    return cq.importers.importStep(str(step_path))\n"
    )


def verify_cached_part(project_dir: Path, entry: ImportedStandardPart) -> bool:
    """Return True if the imported CAD file exists and matches its recorded SHA-256."""
    cad_file = project_dir / entry.cad_path
    if not cad_file.is_file():
        return False
    return sha256_file(cad_file) == entry.cad_sha256
