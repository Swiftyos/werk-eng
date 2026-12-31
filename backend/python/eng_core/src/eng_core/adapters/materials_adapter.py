"""Repo material catalog, permanent MP cache, and live summary adapter."""

from __future__ import annotations

import difflib
import json
import os
import re
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from ..materials import (
    REPO_MATERIALS_CATALOG_PATH,
    MaterialEntry,
    MaterialsCatalog,
    load_materials_catalog,
    load_repo_materials_catalog,
    normalize_material_key,
)
from ..materials_cache import (
    REPO_MATERIALS_PROJECT_CACHE_PATH,
    MaterialsProjectCache,
    MaterialsProjectSnapshot,
    find_materials_project_snapshot,
    load_materials_project_cache,
    save_materials_project_cache,
    upsert_materials_project_snapshot,
)
from ..models import Quantity, RequirementResult, Spine
from ..spine import merged_parameters, requirement_rows, sha256_file, walk_nodes
from ..verification import evaluate_requirement, summarize_status
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    adapter_config,
    make_artifact,
    native_only_availability,
    safe_project_path,
)

MATERIALS_PROJECT_WEBSITE = "https://next-gen.materialsproject.org/"
MATERIALS_PROJECT_SUMMARY_URL = "https://api.materialsproject.org/materials/summary/"
REPO_CATALOG = "repo"
REPO_CATALOG_URI = "repo://eng_core/data/materials.yaml"
REPO_CACHE_URI = "repo://eng_core/data/materials_project_cache.yaml"
CACHE_SOURCE = "materials_project_cache"

_FIELD_UNITS: dict[str, str] = {
    "density": "g/cm^3",
    "volume": "angstrom^3",
    "band_gap": "eV",
    "efermi": "eV",
    "weighted_surface_energy": "J/m^2",
    "weighted_work_function": "eV",
    "homogeneous_poisson": "dimensionless",
    "bulk_modulus": "GPa",
    "shear_modulus": "GPa",
    "shape_factor": "dimensionless",
    "universal_anisotropy": "dimensionless",
    "n": "dimensionless",
    "e_total": "dimensionless",
    "nsites": "count",
    "nelements": "count",
}
_IDENTITY_FIELDS = (
    "material_id",
    "formula_pretty",
    "chemsys",
    "is_stable",
    "theoretical",
    "deprecated",
    "last_updated",
)
DEFAULT_MATERIALS_PROJECT_FIELDS = (
    *_IDENTITY_FIELDS,
    "density",
    "volume",
    "band_gap",
    "bulk_modulus",
    "shear_modulus",
    "homogeneous_poisson",
)
SUPPORTED_MATERIALS_PROJECT_FIELDS = frozenset((*_IDENTITY_FIELDS, *_FIELD_UNITS))
_MP_ID = re.compile(r"^mp-(?:[0-9]+|[a-z]+)$", re.IGNORECASE)

Transport = Callable[[str, Mapping[str, str], float], object]


def _redact(text: str, secrets: tuple[str, ...]) -> str:
    redacted = text
    for secret in secrets:
        if secret:
            redacted = redacted.replace(secret, "<redacted>")
    return redacted


def _https_transport(url: str, headers: Mapping[str, str], timeout: float) -> object:
    request = Request(url, headers=dict(headers), method="GET")
    secret = headers.get("X-API-KEY", "")
    try:
        with urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed HTTPS endpoint
            body = response.read()
    except HTTPError as exc:
        detail = _redact(exc.read().decode("utf-8", "replace")[:300], (secret,))
        raise AdapterError(f"Materials Project HTTP {exc.code}: {detail}") from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise AdapterError(
            f"Materials Project request failed: {_redact(str(exc), (secret,))}"
        ) from exc
    try:
        return json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AdapterError("Materials Project returned invalid JSON") from exc


class MaterialsProjectClient:
    """Minimal client for the official summary API powering the next-gen website."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        timeout_seconds: float = 20.0,
        transport: Transport | None = None,
    ) -> None:
        self._api_key = api_key
        self._timeout_seconds = timeout_seconds
        self._transport = transport or _https_transport

    def summary(
        self, material_id: str, fields: tuple[str, ...]
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        if not _MP_ID.fullmatch(material_id):
            raise AdapterError(
                f"Invalid Materials Project ID {material_id!r}; expected mp-149 or an alphabetical mp- ID"
            )
        api_key = (
            self._api_key
            or os.environ.get("MATERIALS_PROJECT_API_KEY")
            or os.environ.get("MP_API_KEY")
        )
        if not api_key:
            raise AdapterError(
                "Materials Project lookup requires MATERIALS_PROJECT_API_KEY in the environment; "
                "repo/project catalog and permanent cache lookups do not require a key"
            )
        requested_fields = tuple(dict.fromkeys(("material_id", *fields)))
        query = urlencode(
            {
                "material_ids": material_id,
                "_fields": ",".join(requested_fields),
            }
        )
        url = f"{MATERIALS_PROJECT_SUMMARY_URL}?{query}"
        headers = {
            "X-API-KEY": api_key,
            "Accept": "application/json",
            "User-Agent": "eng-bench-materials/0.1",
        }
        try:
            payload = self._transport(url, headers, self._timeout_seconds)
        except Exception as exc:
            if isinstance(exc, AdapterError):
                message = str(exc)
            else:
                message = f"Materials Project request failed: {exc}"
            raise AdapterError(_redact(message, (api_key,))) from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
            raise AdapterError("Materials Project response must contain a data list")
        rows = payload["data"]
        if len(rows) != 1 or not isinstance(rows[0], dict):
            raise AdapterError(
                f"Materials Project expected one summary for {material_id}, received {len(rows)}"
            )
        raw_meta = payload.get("meta")
        meta = raw_meta if isinstance(raw_meta, dict) else {}
        return (
            cast(dict[str, Any], rows[0]),
            cast(dict[str, Any], meta),
            cast(dict[str, Any], payload),
        )


def _quantity_tree(value: Any, prefix: str = "") -> dict[str, Quantity]:
    metrics: dict[str, Quantity] = {}
    for key, item in value.items():
        name = f"{prefix}.{key}" if prefix else key
        if isinstance(item, dict) and "value" in item and "unit" in item:
            metrics[name] = Quantity.model_validate(item)
        elif isinstance(item, dict):
            metrics.update(_quantity_tree(item, name))
        else:
            raise AdapterError(f"Material property {name!r} is not a quantity")
    return metrics


def _remote_metrics(
    row: Mapping[str, Any], fields: tuple[str, ...]
) -> dict[str, Quantity]:
    metrics: dict[str, Quantity] = {}
    for field in fields:
        value = row.get(field)
        unit = _FIELD_UNITS.get(field)
        if value is None or unit is None:
            continue
        if field in ("bulk_modulus", "shear_modulus"):
            if not isinstance(value, dict):
                raise AdapterError(
                    f"Materials Project field {field!r} must be an object or null"
                )
            for average, number in value.items():
                if isinstance(number, (int, float)) and not isinstance(number, bool):
                    metrics[f"{field}.{average}"] = Quantity(
                        value=float(number), unit=unit
                    )
        elif isinstance(value, (int, float)) and not isinstance(value, bool):
            metrics[field] = Quantity(value=float(value), unit=unit)
        else:
            raise AdapterError(
                f"Materials Project field {field!r} must be numeric or null"
            )
    return metrics


def _json_dump(value: Any) -> str:
    return json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n"


def refresh_materials_project_cache(
    client: MaterialsProjectClient,
    material_ids: list[str] | tuple[str, ...],
    *,
    fields: tuple[str, ...] = DEFAULT_MATERIALS_PROJECT_FIELDS,
    cache_path: Path | None = None,
) -> MaterialsProjectCache:
    """Fetch summaries and atomically update the permanent repo cache.

    This is intentionally a separate explicit operation. Engineering runs never
    rewrite the repository as a side effect, and curated catalog properties are
    never replaced by computed Materials Project values.
    """
    if not material_ids:
        raise AdapterError(
            "refresh-materials requires at least one Materials Project ID"
        )
    if not fields:
        raise AdapterError("refresh-materials requires at least one summary field")
    unsupported = set(fields) - SUPPORTED_MATERIALS_PROJECT_FIELDS
    if unsupported:
        raise AdapterError(
            f"Unsupported Materials Project summary fields: {', '.join(sorted(unsupported))}"
        )
    path = cache_path or REPO_MATERIALS_PROJECT_CACHE_PATH
    cache = load_materials_project_cache(path, missing_ok=True)
    for requested_id in dict.fromkeys(material_ids):
        row, meta, _ = client.summary(requested_id, fields)
        returned_id = row.get("material_id")
        if not isinstance(returned_id, str) or not _MP_ID.fullmatch(returned_id):
            raise AdapterError(
                f"Materials Project response for {requested_id!r} has no valid returned ID"
            )
        version = meta.get("api_version")
        snapshot = MaterialsProjectSnapshot(
            requested_material_id=requested_id,
            material_id=returned_id,
            retrieved_at=datetime.now(UTC).isoformat(),
            api_version=version if isinstance(version, str) else None,
            fields=list(fields),
            summary=row,
        )
        cache = upsert_materials_project_snapshot(cache, snapshot)
    save_materials_project_cache(path, cache)
    return cache


class MaterialsAdapter:
    name = "materials"
    implementation_name = "materials_project"
    version = "0.1.0"
    domain = "materials"
    requires_build = False

    def __init__(
        self,
        client: MaterialsProjectClient | None = None,
        *,
        repo_catalog_path: Path | None = None,
        repo_cache_path: Path | None = None,
    ) -> None:
        self._client = client
        self._repo_catalog_path = repo_catalog_path or REPO_MATERIALS_CATALOG_PATH
        self._repo_cache_path = repo_cache_path or REPO_MATERIALS_PROJECT_CACHE_PATH

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package="eng-core repo materials catalog/cache / Materials Project HTTPS API",
            version=self.version,
            install_hint=(
                "Repo catalog and permanent cache are built in. Set MATERIALS_PROJECT_API_KEY "
                "only for explicit live lookups or refresh-materials; probing never uses the network."
            ),
            backend=backend,
        )

    def source_paths(
        self,
        spine: Spine,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> list[str]:
        config = adapter_config(spine, self.name, parameters or {})
        catalog = config.get("catalog", REPO_CATALOG)
        if not isinstance(catalog, str) or not catalog:
            return []
        if catalog == REPO_CATALOG:
            return []
        default_source = str(config.get("source", "local")).strip().casefold()
        for node, _ in walk_nodes(spine.root):
            node_parameters = merged_parameters(node)
            if "material" not in node_parameters:
                continue
            source = (
                str(node_parameters.get("material_source", default_source))
                .strip()
                .casefold()
            )
            if source in ("local", "auto"):
                return [catalog]
        return []

    def external_source_hashes(
        self,
        spine: Spine,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> dict[str, str]:
        """Hash repo-owned inputs without pretending they are project files."""
        config = adapter_config(spine, self.name, parameters or {})
        catalog = config.get("catalog", REPO_CATALOG)
        default_source = str(config.get("source", "local")).strip().casefold()
        if not any(
            "material" in merged_parameters(node) for node, _ in walk_nodes(spine.root)
        ):
            return {}
        assignments = self._assignments(spine, default_source)
        hashes: dict[str, str] = {}
        if catalog == REPO_CATALOG and any(
            item["source"] in ("local", "auto") for item in assignments
        ):
            hashes[REPO_CATALOG_URI] = sha256_file(self._repo_catalog_path)
        if any(item["source"] in (CACHE_SOURCE, "auto") for item in assignments):
            hashes[REPO_CACHE_URI] = sha256_file(self._repo_cache_path)
        return hashes

    def preflight(
        self,
        *,
        parameters: dict[str, Any],
        spine: Spine,
        project_dir: str | Path,
    ) -> None:
        """Reject credentials before the service creates a run record."""
        config = adapter_config(spine, self.name, parameters)
        sensitive = {"api_key", "apikey", "token", "secret", "password"}
        if sensitive.intersection(key.casefold() for key in config):
            raise AdapterError(
                "Materials credentials must use MATERIALS_PROJECT_API_KEY in the environment, "
                "not spine or run parameters"
            )

    def _config(
        self, context: AdapterContext
    ) -> tuple[dict[str, Any], str, str, tuple[str, ...], float]:
        config = adapter_config(context.spine, self.name, context.parameters)
        sensitive = {"api_key", "apikey", "token", "secret", "password"}
        if sensitive.intersection(key.casefold() for key in config):
            raise AdapterError(
                "Materials credentials must use MATERIALS_PROJECT_API_KEY in the environment, "
                "not spine or run parameters"
            )
        catalog = config.get("catalog", REPO_CATALOG)
        if not isinstance(catalog, str) or not catalog:
            raise AdapterError(
                "materials.catalog must be repo or a project-relative YAML path"
            )
        if catalog != REPO_CATALOG:
            safe_project_path(context.project_dir, catalog)
        source = str(config.get("source", "local")).strip().casefold()
        if source not in ("local", "materials_project", CACHE_SOURCE, "auto"):
            raise AdapterError(
                "materials.source must be local, materials_project, "
                "materials_project_cache, or auto"
            )
        raw_fields = config.get("fields", DEFAULT_MATERIALS_PROJECT_FIELDS)
        if (
            not isinstance(raw_fields, (list, tuple))
            or not raw_fields
            or any(not isinstance(field, str) for field in raw_fields)
        ):
            raise AdapterError(
                "materials.fields must be a non-empty list of summary field names"
            )
        fields = tuple(dict.fromkeys(raw_fields))
        unsupported = set(fields) - SUPPORTED_MATERIALS_PROJECT_FIELDS
        if unsupported:
            raise AdapterError(
                f"Unsupported Materials Project summary fields: {', '.join(sorted(unsupported))}"
            )
        try:
            timeout = float(config.get("timeout_seconds", 20.0))
        except (TypeError, ValueError) as exc:
            raise AdapterError("materials.timeout_seconds must be numeric") from exc
        if not 0.1 <= timeout <= 60.0:
            raise AdapterError("materials.timeout_seconds must be between 0.1 and 60")
        return config, catalog, source, fields, timeout

    def _assignments(self, spine: Spine, default_source: str) -> list[dict[str, str]]:
        assignments: list[dict[str, str]] = []
        for node, _ in walk_nodes(spine.root):
            parameters = merged_parameters(node)
            if "material" not in parameters:
                continue
            material = parameters["material"]
            if not isinstance(material, str) or not material.strip():
                raise AdapterError(
                    f"Node {node.id!r} parameters.material must be a non-empty string"
                )
            source = (
                str(parameters.get("material_source", default_source))
                .strip()
                .casefold()
            )
            if source not in ("local", "materials_project", CACHE_SOURCE, "auto"):
                raise AdapterError(
                    f"Node {node.id!r} material_source must be local, materials_project, "
                    "materials_project_cache, or auto"
                )
            assignments.append(
                {
                    "node_id": node.id,
                    "material": material.strip(),
                    "source": source,
                }
            )
        if not assignments:
            raise AdapterError(
                "materials requires at least one node with parameters.material"
            )
        return assignments

    @staticmethod
    def _catalog_index(catalog: MaterialsCatalog) -> dict[str, MaterialEntry]:
        index: dict[str, MaterialEntry] = {}
        for entry in catalog.materials:
            for key in (entry.id, *entry.aliases):
                index[normalize_material_key(key)] = entry
        return index

    @staticmethod
    def _local_record(
        node_id: str, entry: MaterialEntry, metrics: dict[str, Quantity]
    ) -> dict[str, Any]:
        return {
            "node_id": node_id,
            "source": "local",
            "material_id": entry.id,
            "name": entry.name,
            "categories": entry.categories,
            "forms": entry.forms,
            "composition": entry.composition,
            "description": entry.description,
            "properties": {
                key: value.model_dump(mode="json") for key, value in metrics.items()
            },
            "property_notes": entry.property_notes,
            "sources": [source.model_dump(mode="json") for source in entry.sources],
            "materials_project_id": entry.materials_project_id,
            "notes": entry.notes,
        }

    def run(self, context: AdapterContext) -> AdapterResult:
        config, catalog_name, default_source, fields, timeout = self._config(context)
        assignments = self._assignments(context.spine, default_source)
        context.run_dir.mkdir(parents=True, exist_ok=True)
        catalog_storage = "repo" if catalog_name == REPO_CATALOG else "project"
        request_path = context.run_dir / "materials-request.json"
        request_path.write_text(
            _json_dump(
                {
                    "adapter": self.name,
                    "catalog": catalog_name,
                    "catalog_storage": catalog_storage,
                    "repo_catalog_uri": (
                        REPO_CATALOG_URI if catalog_name == REPO_CATALOG else None
                    ),
                    "repo_cache_uri": REPO_CACHE_URI,
                    "cache_refresh": "explicit eng-core refresh-materials; runs never write repo data",
                    "default_source": default_source,
                    "fields": list(fields),
                    "materials_project_website": MATERIALS_PROJECT_WEBSITE,
                    "assignments": assignments,
                    "credential": "environment:MATERIALS_PROJECT_API_KEY (value never recorded)",
                }
            ),
            encoding="utf-8",
        )

        catalog: MaterialsCatalog | None = None
        catalog_path: Path | None = None
        catalog_evidence_path: Path | None = None
        catalog_evidence: str | None = None
        if any(item["source"] in ("local", "auto") for item in assignments):
            try:
                if catalog_name == REPO_CATALOG:
                    catalog_path = self._repo_catalog_path
                    catalog = load_repo_materials_catalog(catalog_path)
                else:
                    catalog_path = safe_project_path(context.project_dir, catalog_name)
                    catalog = load_materials_catalog(catalog_path)
            except Exception as exc:
                raise AdapterError(
                    f"Could not load material catalog {catalog_name!r}: {exc}"
                ) from exc
            if catalog_storage == "repo":
                catalog_evidence_path = (
                    context.run_dir / "inputs" / "repo-materials.yaml"
                )
                catalog_evidence_path.parent.mkdir(parents=True, exist_ok=True)
                catalog_evidence_path.write_bytes(catalog_path.read_bytes())
                catalog_evidence = (
                    catalog_evidence_path.resolve()
                    .relative_to(context.project_dir.resolve())
                    .as_posix()
                )
            else:
                catalog_evidence_path = catalog_path
                catalog_evidence = catalog_name
        catalog_index = self._catalog_index(catalog) if catalog is not None else {}

        cache: MaterialsProjectCache | None = None
        cache_path: Path | None = None
        cache_evidence_path: Path | None = None
        cache_evidence: str | None = None
        if any(item["source"] in (CACHE_SOURCE, "auto") for item in assignments):
            cache_path = self._repo_cache_path
            try:
                cache = load_materials_project_cache(cache_path)
            except Exception as exc:
                raise AdapterError(
                    f"Could not load repo Materials Project cache: {exc}"
                ) from exc
            cache_evidence_path = (
                context.run_dir / "inputs" / "repo-materials-project-cache.yaml"
            )
            cache_evidence_path.parent.mkdir(parents=True, exist_ok=True)
            cache_evidence_path.write_bytes(cache_path.read_bytes())
            cache_evidence = (
                cache_evidence_path.resolve()
                .relative_to(context.project_dir.resolve())
                .as_posix()
            )

        records: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        node_metrics: dict[str, dict[str, Quantity]] = {}
        evidence_by_node: dict[str, list[str]] = {}
        raw_artifacts = []
        api_versions: set[str] = set()
        client = self._client
        remote_count = 0
        cache_count = 0
        local_count = 0

        for index, assignment in enumerate(assignments):
            node_id = assignment["node_id"]
            material = assignment["material"]
            source = assignment["source"]
            try:
                entry = catalog_index.get(normalize_material_key(material))
                snapshot = (
                    find_materials_project_snapshot(cache, material)
                    if cache is not None
                    else None
                )
                resolved_source = source
                if source == "auto":
                    resolved_source = (
                        "local"
                        if entry is not None
                        else (
                            CACHE_SOURCE
                            if snapshot is not None
                            else (
                                "materials_project"
                                if _MP_ID.fullmatch(material)
                                else "local"
                            )
                        )
                    )
                if resolved_source == "local":
                    if entry is None:
                        close_keys = difflib.get_close_matches(
                            normalize_material_key(material),
                            list(catalog_index.keys()),
                            n=5,
                            cutoff=0.5,
                        )
                        suggested_ids = list(
                            dict.fromkeys(catalog_index[key].id for key in close_keys)
                        )
                        if suggested_ids:
                            hint = f" Did you mean: {', '.join(suggested_ids)}?"
                        elif catalog is not None and catalog.materials:
                            sample = ", ".join(
                                item.id for item in catalog.materials[:8]
                            )
                            hint = f" Sample catalog IDs: {sample}."
                        else:
                            hint = ""
                        raise AdapterError(
                            f"Material {material!r} is not in {catalog_name}; add it or use an explicit "
                            f"materials_project ID.{hint}"
                        )
                    metrics = _quantity_tree(entry.properties)
                    record = self._local_record(node_id, entry, metrics)
                    record["catalog"] = catalog_name
                    record["catalog_storage"] = catalog_storage
                    records.append(record)
                    node_metrics[node_id] = metrics
                    evidence_by_node[node_id] = (
                        [catalog_evidence] if catalog_evidence is not None else []
                    )
                    local_count += 1
                    continue

                if not _MP_ID.fullmatch(material):
                    raise AdapterError(
                        f"Remote material {material!r} must be a Materials Project ID, not a catalog alias"
                    )
                if resolved_source == CACHE_SOURCE:
                    if snapshot is None:
                        raise AdapterError(
                            f"Material {material!r} is not in the permanent repo cache; "
                            "run eng-core refresh-materials with its Materials Project ID"
                        )
                    metrics = _remote_metrics(snapshot.summary, fields)
                    version = snapshot.api_version
                    if version is not None:
                        api_versions.add(version)
                    records.append(
                        {
                            "node_id": node_id,
                            "source": CACHE_SOURCE,
                            "requested_material_id": snapshot.requested_material_id,
                            "material_id": snapshot.material_id,
                            "formula": snapshot.summary.get("formula_pretty"),
                            "chemsys": snapshot.summary.get("chemsys"),
                            "is_stable": snapshot.summary.get("is_stable"),
                            "theoretical": snapshot.summary.get("theoretical"),
                            "last_updated": snapshot.summary.get("last_updated"),
                            "api_version": version,
                            "website": MATERIALS_PROJECT_WEBSITE,
                            "properties": {
                                key: value.model_dump(mode="json")
                                for key, value in metrics.items()
                            },
                            "cache": "repo",
                            "cache_storage": "repo",
                            "cache_persistence": "permanent",
                            "cache_artifact": cache_evidence,
                            "retrieved_at": snapshot.retrieved_at,
                        }
                    )
                    node_metrics[node_id] = metrics
                    evidence_by_node[node_id] = (
                        [cache_evidence] if cache_evidence is not None else []
                    )
                    cache_count += 1
                    continue

                if client is None:
                    client = MaterialsProjectClient(timeout_seconds=timeout)
                row, meta, payload = client.summary(material, fields)
                metrics = _remote_metrics(row, fields)
                raw_path = (
                    context.run_dir
                    / "materials-project"
                    / f"{index:03d}-{node_id}.json"
                )
                if (
                    raw_path.name != f"{index:03d}-{node_id}.json"
                    or "/" in node_id
                    or "\\" in node_id
                ):
                    raise AdapterError(
                        f"Node ID {node_id!r} cannot be used in an artifact filename"
                    )
                raw_path.parent.mkdir(parents=True, exist_ok=True)
                raw_path.write_text(_json_dump(payload), encoding="utf-8")
                raw_artifact = make_artifact(
                    raw_path,
                    context.project_dir,
                    "materials-project-raw",
                    "application/json",
                )
                raw_artifacts.append(raw_artifact)
                raw_relative = raw_artifact.path
                version = meta.get("api_version")
                if isinstance(version, str):
                    api_versions.add(version)
                records.append(
                    {
                        "node_id": node_id,
                        "source": "materials_project",
                        "requested_material_id": material,
                        "material_id": row.get("material_id") or material,
                        "formula": row.get("formula_pretty"),
                        "chemsys": row.get("chemsys"),
                        "is_stable": row.get("is_stable"),
                        "theoretical": row.get("theoretical"),
                        "last_updated": row.get("last_updated"),
                        "api_version": version,
                        "website": MATERIALS_PROJECT_WEBSITE,
                        "properties": {
                            key: value.model_dump(mode="json")
                            for key, value in metrics.items()
                        },
                        "raw_artifact": raw_relative,
                        "retrieved_at": datetime.now(UTC).isoformat(),
                        "permanent_cache_updated": False,
                    }
                )
                node_metrics[node_id] = metrics
                evidence_by_node[node_id] = [raw_relative]
                remote_count += 1
            except Exception as exc:
                message = _redact(
                    str(exc),
                    (
                        os.environ.get("MATERIALS_PROJECT_API_KEY", ""),
                        os.environ.get("MP_API_KEY", ""),
                    ),
                )
                errors.append(
                    {
                        "node_id": node_id,
                        "material": material,
                        "source": source,
                        "message": message,
                    }
                )

        aggregate: dict[str, Quantity] = {
            "material_count": Quantity(
                value=local_count + remote_count + cache_count, unit="count"
            ),
            "local_material_count": Quantity(value=local_count, unit="count"),
            "materials_project_material_count": Quantity(
                value=remote_count, unit="count"
            ),
            "materials_project_cache_material_count": Quantity(
                value=cache_count, unit="count"
            ),
            "material_error_count": Quantity(value=len(errors), unit="count"),
        }
        root_id = context.spine.root.id
        root_metrics = {**aggregate, **node_metrics.get(root_id, {})}
        report_path = context.run_dir / "materials-report.json"
        report_relative = (
            report_path.resolve().relative_to(context.project_dir.resolve()).as_posix()
        )
        requirement_results: list[RequirementResult] = []
        for row in requirement_rows(context.spine):
            if row.get("adapter") != self.name:
                continue
            node_id = str(row["node_id"])
            selected_metrics = (
                root_metrics if node_id == root_id else node_metrics.get(node_id, {})
            )
            evaluation_metrics = {
                key: value.model_dump(mode="json")
                for key, value in selected_metrics.items()
            }
            evidence = [report_relative, *evidence_by_node.get(node_id, [])]
            evaluated = evaluate_requirement(row, evaluation_metrics, evidence)
            lookup_error = next(
                (item for item in errors if item["node_id"] == node_id), None
            )
            if lookup_error is not None:
                evaluated["status"] = "error"
                evaluated["actual"] = None
                evaluated["message"] = (
                    f"Material lookup failed: {lookup_error['message']}"
                )
            requirement_results.append(RequirementResult.model_validate(evaluated))

        status = (
            "error"
            if errors
            else (
                summarize_status(
                    [result.model_dump(mode="json") for result in requirement_results]
                )
                if requirement_results
                else "unverified"
            )
        )
        report = {
            "adapter": self.name,
            "adapter_version": self.version,
            "verification_status": status,
            "metrics": {
                key: value.model_dump(mode="json")
                for key, value in root_metrics.items()
            },
            "node_metrics": {
                node: {
                    key: value.model_dump(mode="json") for key, value in metrics.items()
                }
                for node, metrics in node_metrics.items()
            },
            "materials": records,
            "errors": errors,
            "requirement_results": [
                result.model_dump(mode="json") for result in requirement_results
            ],
            "catalog": catalog_name if catalog is not None else None,
            "catalog_storage": catalog_storage if catalog is not None else None,
            "repo_data": {
                "catalog_uri": (
                    REPO_CATALOG_URI
                    if catalog is not None and catalog_storage == "repo"
                    else None
                ),
                "cache_uri": REPO_CACHE_URI if cache is not None else None,
                "cache_storage": "repo" if cache is not None else None,
                "cache_persistence": "permanent" if cache is not None else None,
                "cache_refresh_command": "eng-core refresh-materials",
            },
            "materials_project": {
                "website": MATERIALS_PROJECT_WEBSITE,
                "summary_endpoint": MATERIALS_PROJECT_SUMMARY_URL,
                "api_versions": sorted(api_versions),
            },
            "value_warning": (
                "Catalog values are typical or standard-declared values, not supplier batch certification. "
                "Materials Project values, including permanent cache snapshots, are computed crystal data, "
                "not bulk engineering allowables."
            ),
        }
        report_path.write_text(_json_dump(report), encoding="utf-8")
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        inputs = [
            make_artifact(
                request_path, context.project_dir, "solver-request", "application/json"
            )
        ]
        catalog_sha256 = None
        if catalog_evidence_path is not None:
            catalog_artifact = make_artifact(
                catalog_evidence_path,
                context.project_dir,
                "materials-catalog",
                "application/yaml",
            )
            inputs.append(catalog_artifact)
            catalog_sha256 = catalog_artifact.sha256
        cache_sha256 = None
        if cache_evidence_path is not None:
            cache_artifact = make_artifact(
                cache_evidence_path,
                context.project_dir,
                "materials-project-cache",
                "application/yaml",
            )
            inputs.append(cache_artifact)
            cache_sha256 = cache_artifact.sha256
        return AdapterResult(
            metrics=root_metrics,
            requirement_results=requirement_results,
            artifacts=[report_artifact, *raw_artifacts],
            inputs=inputs,
            metadata={
                "verification_status": status,
                "available": True,
                "backend": "native",
                "tool_version": self.version,
                "node_metrics": report["node_metrics"],
                "materials": records,
                "errors": errors,
                "catalog_path": catalog_name if catalog is not None else None,
                "catalog_storage": catalog_storage if catalog is not None else None,
                "catalog_uri": (
                    REPO_CATALOG_URI
                    if catalog is not None and catalog_storage == "repo"
                    else None
                ),
                "catalog_sha256": catalog_sha256,
                "repo_cache_uri": REPO_CACHE_URI if cache is not None else None,
                "repo_cache_sha256": cache_sha256,
                "permanent_cache_updated": False,
                "materials_project_api_versions": sorted(api_versions),
                "local_lookup_count": local_count,
                "remote_lookup_count": remote_count,
                "cache_lookup_count": cache_count,
                "value_warning": report["value_warning"],
            },
        )
