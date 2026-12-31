"""Storage protocol, revision models, and Merkle hashing for engineering projects."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Literal, Protocol

from pydantic import Field

from .hardware.traveler import MeasurementTraveler
from .models import (
    Artifact,
    ContractModel,
    Node,
    RequirementResult,
    RunType,
    SolverRun,
    Spine,
    VerificationStatus,
)


class RevisionConflictError(RuntimeError):
    """Raised when an optimistic concurrency check fails on a branch ref."""

    def __init__(
        self,
        branch: str,
        expected_revision_id: str | None,
        actual_revision_id: str | None,
    ) -> None:
        self.branch = branch
        self.expected_revision_id = expected_revision_id
        self.actual_revision_id = actual_revision_id
        super().__init__(
            f"Revision conflict on {branch!r}: expected {expected_revision_id!r}, "
            f"found {actual_revision_id!r}"
        )


class RefNotFoundError(KeyError):
    """Raised when a branch, tag, or revision reference cannot be resolved."""


class RevisionSummary(ContractModel):
    """Immutable metadata describing one design revision in the DAG."""

    revision_id: str = Field(min_length=1)
    parent_id: str | None = None
    merge_parent_id: str | None = None
    design_hash: str = Field(min_length=1)
    author: str = Field(min_length=1)
    message: str = Field(min_length=1)
    created_at: datetime


class RefRecord(ContractModel):
    """Named pointer (branch or immutable release tag) to a revision."""

    name: str = Field(min_length=1)
    kind: Literal["branch", "tag"]
    revision_id: str = Field(min_length=1)
    updated_at: datetime


class NodeDiff(ContractModel):
    """Per-node structural difference between two revisions."""

    node_id: str = Field(min_length=1)
    change: Literal["added", "removed", "modified"]
    before_hash: str | None = None
    after_hash: str | None = None
    changed_fields: list[str] = Field(default_factory=list)


class NodeVerificationState(ContractModel):
    """Derived verification state for one node at a specific revision."""

    node_id: str = Field(min_length=1)
    subtree_hash: str = Field(min_length=1)
    status: VerificationStatus = VerificationStatus.UNVERIFIED
    stale: bool = False
    last_run_id: str | None = None
    evidence: list[str] = Field(default_factory=list)


@dataclass(frozen=True)
class HashedNode:
    """Content-addressed representation of a Node and its hashed children."""

    node_id: str
    kind: str
    self_hash: str
    subtree_hash: str
    payload_json: str
    child_hashes: tuple[str, ...]
    children: tuple[HashedNode, ...]


def canonical_json(value: Any) -> str:
    """Serialize a JSON-compatible value into deterministic canonical form."""
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _strip_node_design_payload(node: Node) -> dict[str, Any]:
    """Return a Node's own design fields without children or mutable verification."""
    raw = node.model_dump(mode="json", exclude_none=True)
    raw.pop("children", None)
    raw.pop("verification", None)
    requirements = raw.get("requirements")
    if isinstance(requirements, list):
        cleaned_reqs: list[dict[str, Any]] = []
        for req in requirements:
            if isinstance(req, dict):
                cleaned = {k: v for k, v in req.items() if k != "verification"}
                cleaned_reqs.append(cleaned)
        raw["requirements"] = cleaned_reqs
    return raw


def hash_node_tree(node: Node) -> HashedNode:
    """Compute Merkle-tree hashes (self_hash and subtree_hash) for a Node tree."""
    hashed_children = tuple(hash_node_tree(child) for child in node.children)
    child_hashes = tuple(child.subtree_hash for child in hashed_children)
    payload_json = canonical_json(_strip_node_design_payload(node))
    self_hash = sha256_text(payload_json)
    subtree_envelope = canonical_json(
        {"self": self_hash, "children": list(child_hashes)}
    )
    subtree_hash = sha256_text(subtree_envelope)
    return HashedNode(
        node_id=node.id,
        kind=node.kind.value,
        self_hash=self_hash,
        subtree_hash=subtree_hash,
        payload_json=payload_json,
        child_hashes=child_hashes,
        children=hashed_children,
    )


def hash_spine_design(spine: Spine) -> tuple[str, HashedNode]:
    """Compute the project-level design hash and root Merkle tree."""
    root_hashed = hash_node_tree(spine.root)
    project_payload = spine.project.model_dump(mode="json", exclude_none=True)
    design_envelope = canonical_json(
        {
            "schema_version": spine.schema_version,
            "project": project_payload,
            "root_subtree_hash": root_hashed.subtree_hash,
            "metadata": spine.metadata,
        }
    )
    return sha256_text(design_envelope), root_hashed


class ProjectStore(Protocol):
    """Authoritative storage contract for versioned engineering projects."""

    # Lifecycle & migration
    def initialize(
        self,
        spine: Spine,
        *,
        author: str = "system",
        message: str = "Initial revision",
    ) -> RevisionSummary: ...

    def migrate_from_yaml(
        self,
        *,
        import_runs: bool = True,
        author: str = "migration",
    ) -> RevisionSummary: ...

    def close(self) -> None: ...

    # Revisions & design reads
    def head(self) -> tuple[str, RevisionSummary]: ...

    def resolve_ref(self, ref: str = "HEAD") -> RevisionSummary: ...

    def load_spine(
        self,
        ref: str = "HEAD",
        *,
        hydrate_verification: bool = True,
    ) -> Spine: ...

    def get_node_hashes(self, ref: str = "HEAD") -> dict[str, str]: ...

    def list_revisions(
        self,
        ref: str = "HEAD",
        *,
        limit: int = 50,
    ) -> list[RevisionSummary]: ...

    def diff_revisions(self, from_ref: str, to_ref: str) -> list[NodeDiff]: ...

    # Atomic design writes (with optimistic concurrency)
    def commit_spine(
        self,
        spine: Spine,
        *,
        author: str,
        message: str,
        branch: str | None = None,
        expected_revision_id: str | None = None,
    ) -> RevisionSummary: ...

    # Branches, tags & non-destructive rollback
    def list_refs(self) -> list[RefRecord]: ...

    def create_branch(self, name: str, from_ref: str = "HEAD") -> RefRecord: ...

    def checkout(self, ref: str) -> RevisionSummary: ...

    def create_tag(self, name: str, ref: str = "HEAD") -> RefRecord: ...

    def rollback(
        self,
        to_ref: str,
        *,
        author: str,
        message: str | None = None,
    ) -> RevisionSummary: ...

    # Runs & verification evidence
    def save_run(
        self,
        run: SolverRun,
        *,
        revision_id: str | None = None,
    ) -> None: ...

    def get_run(self, run_id: str) -> SolverRun: ...

    def list_runs(
        self,
        *,
        run_type: RunType | None = None,
        adapter: str | None = None,
        limit: int = 50,
    ) -> list[SolverRun]: ...

    def record_requirement_results(
        self,
        run_id: str,
        results: list[RequirementResult],
        *,
        revision_id: str | None = None,
    ) -> None: ...

    def verification_state(
        self,
        ref: str = "HEAD",
    ) -> dict[str, NodeVerificationState]: ...

    # Content-addressed artifact blobs
    def put_blob(
        self,
        source_path: Path,
        *,
        logical_path: str,
        role: str,
        media_type: str,
    ) -> Artifact: ...

    def blob_path(self, sha256: str) -> Path: ...

    def materialize_latest(self, run_id: str) -> list[str]: ...

    # Travelers
    def save_traveler(
        self,
        traveler: MeasurementTraveler,
        *,
        revision_id: str | None = None,
    ) -> None: ...

    def get_traveler(self, traveler_id: str) -> MeasurementTraveler: ...

    # Deterministic YAML bridge
    def export_yaml(
        self,
        ref: str = "HEAD",
        *,
        include_verification: bool = False,
        write_requirements: bool = True,
    ) -> Path: ...

    def import_yaml(
        self,
        path: Path | None = None,
        *,
        author: str = "import",
        message: str = "Import from spine.yaml",
        branch: str | None = None,
    ) -> RevisionSummary | None: ...
