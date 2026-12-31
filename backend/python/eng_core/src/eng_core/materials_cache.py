"""Persistent, repo-stored Materials Project summary snapshots.

The cache deliberately stores summary data separately from curated material
properties. Refreshing it never overwrites manufacturer or project catalog
values, and credentials are never part of the cache schema.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import Field, model_validator

from .models import ContractModel

REPO_MATERIALS_PROJECT_CACHE_PATH = (
    Path(__file__).resolve().parent / "data" / "materials_project_cache.yaml"
)
_MP_ID_PATTERN = r"^mp-(?:[0-9]+|[a-z]+)$"


class MaterialsProjectSnapshot(ContractModel):
    """One authenticated API response, retained without request headers."""

    requested_material_id: str = Field(min_length=1, pattern=_MP_ID_PATTERN)
    material_id: str = Field(min_length=1, pattern=_MP_ID_PATTERN)
    retrieved_at: str = Field(min_length=1)
    api_version: str | None = None
    fields: list[str] = Field(default_factory=list)
    summary: dict[str, Any] = Field(default_factory=dict)


class MaterialsProjectCache(ContractModel):
    """A versioned permanent cache stored in the eng_core repository."""

    schema_version: Literal[1] = 1
    id: str = "repo-materials-project-cache"
    storage: Literal["repo"] = "repo"
    cache: Literal["permanent"] = "permanent"
    description: str = Field(min_length=1)
    snapshots: list[MaterialsProjectSnapshot] = Field(default_factory=list)

    @model_validator(mode="after")
    def unique_requested_ids(self) -> MaterialsProjectCache:
        seen: set[str] = set()
        for snapshot in self.snapshots:
            key = snapshot.requested_material_id.casefold()
            if key in seen:
                raise ValueError(
                    f"Duplicate cached Materials Project request {snapshot.requested_material_id!r}"
                )
            seen.add(key)
        return self


def load_materials_project_cache(
    path: Path, *, missing_ok: bool = False
) -> MaterialsProjectCache:
    """Load a cache without executing YAML or reading any credentials."""
    if not path.is_file():
        if missing_ok:
            return MaterialsProjectCache(
                description="Permanent repo-stored Materials Project summary snapshots."
            )
        raise ValueError(f"Materials Project cache does not exist: {path}")
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Materials Project cache must contain a mapping")
    return MaterialsProjectCache.model_validate(raw)


def save_materials_project_cache(path: Path, cache: MaterialsProjectCache) -> None:
    """Atomically save validated, credential-free cache data."""
    validated = MaterialsProjectCache.model_validate(cache.model_dump(mode="json"))
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(
        yaml.safe_dump(
            validated.model_dump(mode="json"), sort_keys=False, allow_unicode=True
        ),
        encoding="utf-8",
    )
    os.replace(temporary, path)


def upsert_materials_project_snapshot(
    cache: MaterialsProjectCache, snapshot: MaterialsProjectSnapshot
) -> MaterialsProjectCache:
    """Replace the same requested ID while retaining all other snapshots."""
    retained = [
        item
        for item in cache.snapshots
        if item.requested_material_id.casefold()
        != snapshot.requested_material_id.casefold()
    ]
    return MaterialsProjectCache.model_validate(
        {
            **cache.model_dump(mode="json"),
            "snapshots": [
                *retained,
                snapshot,
            ],
        }
    )


def find_materials_project_snapshot(
    cache: MaterialsProjectCache, material_id: str
) -> MaterialsProjectSnapshot | None:
    """Find by requested ID first, then by the currently returned MP ID."""
    key = material_id.casefold()
    for snapshot in cache.snapshots:
        if snapshot.requested_material_id.casefold() == key:
            return snapshot
    for snapshot in cache.snapshots:
        if snapshot.material_id.casefold() == key:
            return snapshot
    return None
