"""Material catalog contracts and the shared repo-stored catalog."""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import Field, field_validator, model_validator

from .models import ContractModel, Quantity

REPO_MATERIALS_CATALOG_PATH = (
    Path(__file__).resolve().parent / "data" / "materials.yaml"
)


def normalize_material_key(value: str) -> str:
    """Normalize IDs and aliases without conflating punctuation such as 12.9."""
    return re.sub(
        r"-+", "-", value.strip().casefold().replace("_", "-").replace(" ", "-")
    )


def _validate_property_tree(value: Any, path: str) -> None:
    if isinstance(value, dict) and "value" in value and "unit" in value:
        if set(value) != {"value", "unit"}:
            raise ValueError(f"{path} must contain only value and unit")
        if isinstance(value["value"], bool) or not math.isfinite(float(value["value"])):
            raise ValueError(f"{path}.value must be a finite number")
        Quantity.model_validate(value)
        return
    if not isinstance(value, dict) or not value:
        raise ValueError(
            f"{path} must be a quantity or a non-empty mapping of quantities"
        )
    for key, item in value.items():
        _validate_property_tree(item, f"{path}.{key}")


class MaterialSource(ContractModel):
    title: str = Field(min_length=1)
    url: str = Field(min_length=1)
    note: str | None = None

    @field_validator("url")
    @classmethod
    def https_url(cls, value: str) -> str:
        if not value.startswith("https://"):
            raise ValueError("material source URLs must use HTTPS")
        return value


class MaterialEntry(ContractModel):
    id: str = Field(min_length=1, pattern=r"^[a-z0-9][a-z0-9.-]*$")
    name: str = Field(min_length=1)
    aliases: list[str] = Field(default_factory=list)
    categories: list[str] = Field(default_factory=list)
    forms: list[str] = Field(default_factory=list)
    composition: str = Field(min_length=1)
    description: str | None = None
    properties: dict[str, Any] = Field(default_factory=dict)
    property_notes: dict[str, str] = Field(default_factory=dict)
    sources: list[MaterialSource] = Field(default_factory=list)
    materials_project_id: str | None = Field(
        default=None, pattern=r"^mp-(?:[0-9]+|[a-z]+)$"
    )
    notes: str | None = None

    @field_validator("properties")
    @classmethod
    def properties_are_quantities(cls, value: dict[str, Any]) -> dict[str, Any]:
        for key, item in value.items():
            _validate_property_tree(item, f"properties.{key}")
        return value


class MaterialsCatalog(ContractModel):
    schema_version: Literal[1] = 1
    storage: Literal["repo", "project"] = "project"
    id: str = Field(min_length=1, pattern=r"^[a-z0-9][a-z0-9.-]*$")
    version: str = Field(min_length=1)
    description: str = Field(min_length=1)
    materials: list[MaterialEntry]

    @model_validator(mode="after")
    def unique_ids_and_aliases(self) -> MaterialsCatalog:
        seen: dict[str, str] = {}
        project_ids: dict[str, str] = {}
        for entry in self.materials:
            for key in (entry.id, *entry.aliases):
                normalized = normalize_material_key(key)
                if not normalized:
                    raise ValueError("Material IDs and aliases must not be empty")
                if normalized in seen:
                    raise ValueError(
                        f"Duplicate material ID or alias {key!r}: {seen[normalized]!r} and {entry.id!r}"
                    )
                seen[normalized] = entry.id
            if entry.materials_project_id:
                previous = project_ids.get(entry.materials_project_id)
                if previous is not None:
                    raise ValueError(
                        f"Duplicate Materials Project ID {entry.materials_project_id!r}: "
                        f"{previous!r} and {entry.id!r}"
                    )
                project_ids[entry.materials_project_id] = entry.id
        return self


def load_materials_catalog(path: Path) -> MaterialsCatalog:
    """Load one trusted YAML catalog without executing code."""
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Material catalog must contain a mapping")
    return MaterialsCatalog.model_validate(raw)


def load_repo_materials_catalog(
    path: Path | None = None,
) -> MaterialsCatalog:
    """Load the shared catalog shipped in the eng_core repository/package."""
    catalog = load_materials_catalog(path or REPO_MATERIALS_CATALOG_PATH)
    if catalog.storage != "repo":
        raise ValueError(
            "The shared eng_core material catalog must declare storage: repo"
        )
    return catalog
