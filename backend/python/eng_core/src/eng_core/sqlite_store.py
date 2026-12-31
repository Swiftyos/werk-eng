"""SQLite-backed ProjectStore with content-addressed revisions and YAML export."""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

import yaml

from .hardware.traveler import MeasurementTraveler
from .models import (
    Artifact,
    Node,
    Project,
    Quantity,
    RequirementResult,
    RunStatus,
    RunType,
    SolverRun,
    Spine,
    Verification,
    VerificationStatus,
)
from .spine import dump_spine, requirement_rows, sha256_file
from .store import (
    HashedNode,
    NodeDiff,
    NodeVerificationState,
    RefNotFoundError,
    RefRecord,
    RevisionConflictError,
    RevisionSummary,
    canonical_json,
    hash_spine_design,
)
from .verification import summarize_status

CURRENT_SCHEMA_VERSION = 1
DEFAULT_BRANCH = "refs/heads/main"
_REF_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")

_SCHEMA_V1 = """
CREATE TABLE project_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE node_objects (
  subtree_hash  TEXT PRIMARY KEY,
  self_hash     TEXT NOT NULL,
  node_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  children_json TEXT NOT NULL
);

CREATE TABLE revisions (
  revision_id       TEXT PRIMARY KEY,
  parent_id         TEXT REFERENCES revisions(revision_id),
  merge_parent_id   TEXT REFERENCES revisions(revision_id),
  design_hash       TEXT NOT NULL,
  root_subtree_hash TEXT NOT NULL REFERENCES node_objects(subtree_hash),
  project_json      TEXT NOT NULL,
  metadata_json     TEXT NOT NULL,
  author            TEXT NOT NULL,
  message           TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX idx_revisions_parent ON revisions(parent_id);
CREATE INDEX idx_revisions_design ON revisions(design_hash);

CREATE TABLE revision_nodes (
  revision_id    TEXT NOT NULL REFERENCES revisions(revision_id) ON DELETE CASCADE,
  node_id        TEXT NOT NULL,
  parent_node_id TEXT,
  subtree_hash   TEXT NOT NULL REFERENCES node_objects(subtree_hash),
  self_hash      TEXT NOT NULL,
  depth          INTEGER NOT NULL,
  PRIMARY KEY (revision_id, node_id)
);
CREATE INDEX idx_revision_nodes_hash ON revision_nodes(node_id, subtree_hash);

CREATE TABLE refs (
  name        TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('branch', 'tag')),
  revision_id TEXT NOT NULL REFERENCES revisions(revision_id),
  updated_at  TEXT NOT NULL
);

CREATE TABLE blobs (
  sha256     TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE runs (
  run_id              TEXT PRIMARY KEY,
  revision_id         TEXT REFERENCES revisions(revision_id),
  design_hash         TEXT NOT NULL,
  spine_sha256        TEXT NOT NULL,
  run_type            TEXT NOT NULL,
  adapter             TEXT NOT NULL,
  adapter_version     TEXT NOT NULL,
  status              TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  workshop_sha256     TEXT,
  source_hashes_json  TEXT NOT NULL,
  command_json        TEXT NOT NULL,
  metrics_json        TEXT NOT NULL,
  metadata_json       TEXT NOT NULL,
  error               TEXT,
  created_at          TEXT NOT NULL,
  started_at          TEXT,
  finished_at         TEXT
);
CREATE INDEX idx_runs_created ON runs(created_at DESC);
CREATE INDEX idx_runs_type_created ON runs(run_type, created_at DESC);
CREATE INDEX idx_runs_design ON runs(design_hash);

CREATE TABLE run_artifacts (
  run_id       TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  direction    TEXT NOT NULL CHECK (direction IN ('input', 'output')),
  logical_path TEXT NOT NULL,
  role         TEXT NOT NULL,
  blob_sha256  TEXT NOT NULL REFERENCES blobs(sha256),
  media_type   TEXT NOT NULL,
  PRIMARY KEY (run_id, direction, logical_path)
);

CREATE TABLE requirement_results (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id            TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  revision_id       TEXT REFERENCES revisions(revision_id),
  node_id           TEXT NOT NULL,
  node_subtree_hash TEXT,
  requirement_id    TEXT NOT NULL,
  status            TEXT NOT NULL,
  actual_json       TEXT,
  target_json       TEXT,
  message           TEXT NOT NULL,
  evidence_json     TEXT NOT NULL,
  recorded_at       TEXT NOT NULL
);
CREATE INDEX idx_req_results_lookup
  ON requirement_results(node_id, requirement_id, recorded_at DESC);
CREATE INDEX idx_req_results_run ON requirement_results(run_id);

CREATE TABLE travelers (
  traveler_id     TEXT PRIMARY KEY,
  revision_id     TEXT REFERENCES revisions(revision_id),
  design_hash     TEXT NOT NULL,
  workshop_id     TEXT NOT NULL,
  workshop_sha256 TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
"""


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _format_dt(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _parse_dt(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _atomic_write_bytes(target: Path, payload: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.",
        suffix=".tmp",
        dir=target.parent,
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            fd = -1
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, target)
    except Exception:
        if fd >= 0:
            os.close(fd)
        tmp_path.unlink(missing_ok=True)
        raise


def _normalize_ref_name(name: str, kind: Literal["branch", "tag"]) -> str:
    prefix = "refs/heads/" if kind == "branch" else "refs/tags/"
    stripped = name[len(prefix) :] if name.startswith(prefix) else name
    if (
        not stripped
        or stripped.startswith("/")
        or stripped.endswith("/")
        or ".." in stripped
        or not _REF_SEGMENT_RE.fullmatch(stripped)
    ):
        raise ValueError(f"Invalid {kind} name: {name!r}")
    return f"{prefix}{stripped}"


def _new_revision_id(now: datetime) -> str:
    return f"rev_{now.strftime('%Y%m%dT%H%M%S%fZ')}_{uuid4().hex[:8]}"


def _row_to_revision(row: sqlite3.Row) -> RevisionSummary:
    return RevisionSummary(
        revision_id=str(row["revision_id"]),
        parent_id=row["parent_id"],
        merge_parent_id=row["merge_parent_id"],
        design_hash=str(row["design_hash"]),
        author=str(row["author"]),
        message=str(row["message"]),
        created_at=_parse_dt(str(row["created_at"])),
    )


def _row_to_ref(row: sqlite3.Row) -> RefRecord:
    kind_val = str(row["kind"])
    kind: Literal["branch", "tag"] = "tag" if kind_val == "tag" else "branch"
    return RefRecord(
        name=str(row["name"]),
        kind=kind,
        revision_id=str(row["revision_id"]),
        updated_at=_parse_dt(str(row["updated_at"])),
    )


class SqliteProjectStore:
    """SQLite implementation of ProjectStore with Merkle-hashed revisions."""

    def __init__(self, project_dir: str | Path) -> None:
        self.project_dir = Path(project_dir).expanduser().resolve()
        self.state_dir = self.project_dir / ".engbench"
        self.db_path = self.state_dir / "project.db"
        self.blobs_dir = self.state_dir / "blobs"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.blobs_dir.mkdir(parents=True, exist_ok=True)

        self._conn = sqlite3.connect(self.db_path, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode = WAL")
        self._conn.execute("PRAGMA foreign_keys = ON")
        self._conn.execute("PRAGMA busy_timeout = 5000")
        self._conn.execute("PRAGMA synchronous = NORMAL")
        self._ensure_schema()

    def __enter__(self) -> SqliteProjectStore:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._conn.close()

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            yield self._conn
            self._conn.execute("COMMIT")
        except Exception:
            if self._conn.in_transaction:
                self._conn.execute("ROLLBACK")
            raise

    def _ensure_schema(self) -> None:
        version = int(self._conn.execute("PRAGMA user_version").fetchone()[0])
        if version == CURRENT_SCHEMA_VERSION:
            return
        if version > CURRENT_SCHEMA_VERSION:
            raise RuntimeError(
                f"Unsupported project.db schema version {version} "
                f"(max supported: {CURRENT_SCHEMA_VERSION})"
            )
        if version == 0:
            with self._transaction() as conn:
                for statement in _SCHEMA_V1.split(";"):
                    stmt = statement.strip()
                    if stmt:
                        conn.execute(stmt)
                conn.execute(f"PRAGMA user_version = {CURRENT_SCHEMA_VERSION}")

    # ------------------------------------------------------------------
    # Lifecycle & migration
    # ------------------------------------------------------------------

    def is_initialized(self) -> bool:
        row = self._conn.execute(
            "SELECT value FROM project_meta WHERE key = 'head_ref'"
        ).fetchone()
        return row is not None

    def last_exported_spine_sha256(self) -> str | None:
        row = self._conn.execute(
            "SELECT value FROM project_meta WHERE key = 'last_exported_spine_sha256'"
        ).fetchone()
        return str(row["value"]) if row is not None else None

    def record_exported_spine_sha256(self, digest: str) -> None:
        with self._transaction() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)",
                ("last_exported_spine_sha256", digest),
            )

    def initialize(
        self,
        spine: Spine,
        *,
        author: str = "system",
        message: str = "Initial revision",
    ) -> RevisionSummary:
        with self._transaction() as conn:
            existing = conn.execute(
                "SELECT value FROM project_meta WHERE key = 'head_ref'"
            ).fetchone()
            if existing is not None:
                raise ValueError(
                    f"Project store is already initialized at {self.db_path}"
                )
            now = _now_utc()
            rev = self._insert_revision(
                conn,
                spine=spine,
                parent_id=None,
                merge_parent_id=None,
                author=author,
                message=message,
                now=now,
            )
            now_iso = _format_dt(now)
            conn.execute(
                "INSERT INTO refs (name, kind, revision_id, updated_at) "
                "VALUES (?, 'branch', ?, ?)",
                (DEFAULT_BRANCH, rev.revision_id, now_iso),
            )
            conn.executemany(
                "INSERT INTO project_meta (key, value) VALUES (?, ?)",
                [
                    ("head_ref", DEFAULT_BRANCH),
                    ("project_name", spine.project.name),
                    ("schema_version", str(CURRENT_SCHEMA_VERSION)),
                    ("created_at", now_iso),
                ],
            )
            return rev

    def migrate_from_yaml(
        self,
        *,
        import_runs: bool = True,
        author: str = "migration",
    ) -> RevisionSummary:
        yaml_path = self.project_dir / "spine.yaml"
        if not yaml_path.is_file():
            raise FileNotFoundError(f"Cannot migrate: {yaml_path} does not exist")
        raw = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("spine.yaml must contain a mapping")
        spine = Spine.model_validate(raw)
        yaml_sha = sha256_file(yaml_path)

        if self.is_initialized():
            rev = self.commit_spine(
                spine,
                author=author,
                message="Migrated from spine.yaml",
            )
        else:
            rev = self.initialize(
                spine,
                author=author,
                message="Migrated from spine.yaml",
            )

        if import_runs:
            runs_dir = self.project_dir / "runs"
            if runs_dir.is_dir():
                for manifest_path in sorted(runs_dir.glob("*/run.json")):
                    try:
                        run_data = json.loads(manifest_path.read_text(encoding="utf-8"))
                        run = SolverRun.model_validate(run_data)
                    except (OSError, ValueError, json.JSONDecodeError):
                        continue
                    self._import_legacy_run(run, fallback_revision_id=rev.revision_id)

        self.record_exported_spine_sha256(yaml_sha)
        return rev

    def _import_legacy_run(
        self,
        run: SolverRun,
        *,
        fallback_revision_id: str,
    ) -> None:
        # Ingest any existing local artifact files into the content-addressed blob store.
        for artifact in (*run.inputs, *run.outputs):
            candidate = (self.project_dir / artifact.path).resolve()
            try:
                candidate.relative_to(self.project_dir)
            except ValueError:
                continue
            if candidate.is_file():
                self.put_blob(
                    candidate,
                    logical_path=artifact.path,
                    role=artifact.role,
                    media_type=artifact.media_type,
                )
        matched_rev = self._conn.execute(
            "SELECT revision_id FROM revisions WHERE design_hash = ? LIMIT 1",
            (str(run.metadata.get("design_sha256", "")),),
        ).fetchone()
        rev_id = (
            str(matched_rev["revision_id"])
            if matched_rev is not None
            else fallback_revision_id
        )
        self.save_run(run, revision_id=rev_id)

    # ------------------------------------------------------------------
    # Revisions & design reads
    # ------------------------------------------------------------------

    def head(self) -> tuple[str, RevisionSummary]:
        row = self._conn.execute(
            "SELECT value FROM project_meta WHERE key = 'head_ref'"
        ).fetchone()
        if row is None:
            raise RefNotFoundError("Project store is not initialized (no HEAD)")
        head_ref = str(row["value"])
        return head_ref, self.resolve_ref(head_ref)

    def resolve_ref(self, ref: str = "HEAD") -> RevisionSummary:
        if ref == "HEAD":
            row = self._conn.execute(
                "SELECT value FROM project_meta WHERE key = 'head_ref'"
            ).fetchone()
            if row is None:
                raise RefNotFoundError("Project store is not initialized (no HEAD)")
            ref = str(row["value"])

        # 1. Exact ref match, then branch short name, then tag short name
        for candidate in (ref, f"refs/heads/{ref}", f"refs/tags/{ref}"):
            ref_row = self._conn.execute(
                "SELECT revision_id FROM refs WHERE name = ?", (candidate,)
            ).fetchone()
            if ref_row is not None:
                return self._get_revision_row(str(ref_row["revision_id"]))

        # 2. Exact revision_id match
        rev_row = self._conn.execute(
            "SELECT * FROM revisions WHERE revision_id = ?", (ref,)
        ).fetchone()
        if rev_row is not None:
            return _row_to_revision(rev_row)

        # 3. Unique revision_id prefix match
        prefix_rows = self._conn.execute(
            "SELECT * FROM revisions WHERE revision_id LIKE ? LIMIT 2",
            (f"{ref}%",),
        ).fetchall()
        if len(prefix_rows) == 1:
            return _row_to_revision(prefix_rows[0])

        raise RefNotFoundError(f"Unknown ref or revision: {ref!r}")

    def _get_revision_row(self, revision_id: str) -> RevisionSummary:
        row = self._conn.execute(
            "SELECT * FROM revisions WHERE revision_id = ?", (revision_id,)
        ).fetchone()
        if row is None:
            raise RefNotFoundError(f"Unknown revision: {revision_id!r}")
        return _row_to_revision(row)

    def load_spine(
        self,
        ref: str = "HEAD",
        *,
        hydrate_verification: bool = True,
    ) -> Spine:
        rev = self.resolve_ref(ref)
        row = self._conn.execute(
            "SELECT root_subtree_hash, project_json, metadata_json "
            "FROM revisions WHERE revision_id = ?",
            (rev.revision_id,),
        ).fetchone()
        if row is None:
            raise RefNotFoundError(f"Unknown revision: {rev.revision_id!r}")

        verification_by_node: dict[str, NodeVerificationState] = {}
        req_verifications: dict[tuple[str, str], Verification] = {}
        if hydrate_verification:
            verification_by_node = self.verification_state(rev.revision_id)
            req_verifications = self._latest_requirement_verifications(rev.revision_id)

        root = self._reconstruct_node(
            str(row["root_subtree_hash"]),
            verification_by_node=verification_by_node,
            req_verifications=req_verifications,
            hydrate_verification=hydrate_verification,
        )
        return Spine(
            schema_version=1,
            project=Project.model_validate(json.loads(str(row["project_json"]))),
            root=root,
            metadata=json.loads(str(row["metadata_json"])),
        )

    def _reconstruct_node(
        self,
        subtree_hash: str,
        *,
        verification_by_node: dict[str, NodeVerificationState],
        req_verifications: dict[tuple[str, str], Verification],
        hydrate_verification: bool,
    ) -> Node:
        row = self._conn.execute(
            "SELECT payload_json, children_json FROM node_objects "
            "WHERE subtree_hash = ?",
            (subtree_hash,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"Missing node_object for subtree_hash {subtree_hash!r}")
        data: dict[str, Any] = json.loads(str(row["payload_json"]))
        child_hashes: list[str] = json.loads(str(row["children_json"]))
        children = [
            self._reconstruct_node(
                ch,
                verification_by_node=verification_by_node,
                req_verifications=req_verifications,
                hydrate_verification=hydrate_verification,
            )
            for ch in child_hashes
        ]
        node_id = str(data["id"])
        if hydrate_verification:
            nv = verification_by_node.get(node_id)
            if nv is not None:
                data["verification"] = Verification(
                    status=nv.status,
                    evidence=list(nv.evidence),
                    last_run_id=nv.last_run_id,
                ).model_dump(mode="json", exclude_none=True)
            reqs = data.get("requirements")
            if isinstance(reqs, list):
                for req in reqs:
                    if isinstance(req, dict) and "id" in req:
                        rv = req_verifications.get((node_id, str(req["id"])))
                        if rv is not None:
                            req["verification"] = rv.model_dump(
                                mode="json", exclude_none=True
                            )
        data["children"] = [
            c.model_dump(mode="json", exclude_none=True) for c in children
        ]
        return Node.model_validate(data)

    def get_node_hashes(self, ref: str = "HEAD") -> dict[str, str]:
        rev = self.resolve_ref(ref)
        rows = self._conn.execute(
            "SELECT node_id, subtree_hash FROM revision_nodes WHERE revision_id = ?",
            (rev.revision_id,),
        ).fetchall()
        return {str(r["node_id"]): str(r["subtree_hash"]) for r in rows}

    def list_revisions(
        self,
        ref: str = "HEAD",
        *,
        limit: int = 50,
    ) -> list[RevisionSummary]:
        if limit <= 0:
            return []
        current = self.resolve_ref(ref)
        history: list[RevisionSummary] = [current]
        seen: set[str] = {current.revision_id}
        while len(history) < limit and current.parent_id is not None:
            if current.parent_id in seen:
                break
            current = self._get_revision_row(current.parent_id)
            seen.add(current.revision_id)
            history.append(current)
        return history

    def diff_revisions(self, from_ref: str, to_ref: str) -> list[NodeDiff]:
        from_rev = self.resolve_ref(from_ref)
        to_rev = self.resolve_ref(to_ref)

        from_rows = {
            str(r["node_id"]): (str(r["subtree_hash"]), str(r["self_hash"]))
            for r in self._conn.execute(
                "SELECT node_id, subtree_hash, self_hash "
                "FROM revision_nodes WHERE revision_id = ?",
                (from_rev.revision_id,),
            ).fetchall()
        }
        to_rows = {
            str(r["node_id"]): (str(r["subtree_hash"]), str(r["self_hash"]))
            for r in self._conn.execute(
                "SELECT node_id, subtree_hash, self_hash "
                "FROM revision_nodes WHERE revision_id = ?",
                (to_rev.revision_id,),
            ).fetchall()
        }

        diffs: list[NodeDiff] = []
        for node_id in sorted(set(from_rows) | set(to_rows)):
            before = from_rows.get(node_id)
            after = to_rows.get(node_id)
            if before is None and after is not None:
                diffs.append(
                    NodeDiff(
                        node_id=node_id,
                        change="added",
                        before_hash=None,
                        after_hash=after[0],
                    )
                )
            elif before is not None and after is None:
                diffs.append(
                    NodeDiff(
                        node_id=node_id,
                        change="removed",
                        before_hash=before[0],
                        after_hash=None,
                    )
                )
            elif before is not None and after is not None and before[0] != after[0]:
                changed_fields = self._diff_node_objects(before[0], after[0])
                diffs.append(
                    NodeDiff(
                        node_id=node_id,
                        change="modified",
                        before_hash=before[0],
                        after_hash=after[0],
                        changed_fields=changed_fields,
                    )
                )
        return diffs

    def _diff_node_objects(self, before_hash: str, after_hash: str) -> list[str]:
        before_row = self._conn.execute(
            "SELECT payload_json, children_json FROM node_objects "
            "WHERE subtree_hash = ?",
            (before_hash,),
        ).fetchone()
        after_row = self._conn.execute(
            "SELECT payload_json, children_json FROM node_objects "
            "WHERE subtree_hash = ?",
            (after_hash,),
        ).fetchone()
        if before_row is None or after_row is None:
            return []
        before_payload: dict[str, Any] = json.loads(str(before_row["payload_json"]))
        after_payload: dict[str, Any] = json.loads(str(after_row["payload_json"]))
        fields = [
            key
            for key in sorted(set(before_payload) | set(after_payload))
            if before_payload.get(key) != after_payload.get(key)
        ]
        if str(before_row["children_json"]) != str(after_row["children_json"]):
            fields.append("children")
        return fields

    # ------------------------------------------------------------------
    # Atomic design writes
    # ------------------------------------------------------------------

    def commit_spine(
        self,
        spine: Spine,
        *,
        author: str,
        message: str,
        branch: str | None = None,
        expected_revision_id: str | None = None,
    ) -> RevisionSummary:
        with self._transaction() as conn:
            if branch is not None:
                target_ref = _normalize_ref_name(branch, "branch")
            else:
                head_row = conn.execute(
                    "SELECT value FROM project_meta WHERE key = 'head_ref'"
                ).fetchone()
                if head_row is None:
                    raise RefNotFoundError(
                        "Project store is not initialized; call initialize() first"
                    )
                target_ref = str(head_row["value"])
                if not target_ref.startswith("refs/heads/"):
                    raise ValueError(
                        f"Cannot commit on detached HEAD ({target_ref!r}); "
                        "pass branch=... or checkout a branch first"
                    )

            ref_row = conn.execute(
                "SELECT revision_id FROM refs WHERE name = ? AND kind = 'branch'",
                (target_ref,),
            ).fetchone()
            if ref_row is None:
                raise RefNotFoundError(f"Unknown branch: {target_ref!r}")
            current_rev_id = str(ref_row["revision_id"])

            if (
                expected_revision_id is not None
                and current_rev_id != expected_revision_id
            ):
                raise RevisionConflictError(
                    target_ref, expected_revision_id, current_rev_id
                )

            now = _now_utc()
            rev = self._insert_revision(
                conn,
                spine=spine,
                parent_id=current_rev_id,
                merge_parent_id=None,
                author=author,
                message=message,
                now=now,
            )
            conn.execute(
                "UPDATE refs SET revision_id = ?, updated_at = ? WHERE name = ?",
                (rev.revision_id, _format_dt(now), target_ref),
            )
            conn.execute(
                "INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)",
                ("project_name", spine.project.name),
            )
            return rev

    def _insert_revision(
        self,
        conn: sqlite3.Connection,
        *,
        spine: Spine,
        parent_id: str | None,
        merge_parent_id: str | None,
        author: str,
        message: str,
        now: datetime,
    ) -> RevisionSummary:
        design_hash, root_hashed = hash_spine_design(spine)
        rev_id = _new_revision_id(now)
        now_iso = _format_dt(now)

        # Persist content-addressed node objects (deduplicated by subtree_hash)
        node_index_rows: list[tuple[str, str, str | None, str, str, int]] = []
        seen_ids: set[str] = set()

        def persist_node(
            hnode: HashedNode, parent_node_id: str | None, depth: int
        ) -> None:
            if hnode.node_id in seen_ids:
                raise ValueError(f"Duplicate node id in spine: {hnode.node_id!r}")
            seen_ids.add(hnode.node_id)
            for child in hnode.children:
                persist_node(child, hnode.node_id, depth + 1)
            conn.execute(
                "INSERT OR IGNORE INTO node_objects "
                "(subtree_hash, self_hash, node_id, kind, payload_json, children_json) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    hnode.subtree_hash,
                    hnode.self_hash,
                    hnode.node_id,
                    hnode.kind,
                    hnode.payload_json,
                    canonical_json(list(hnode.child_hashes)),
                ),
            )
            node_index_rows.append(
                (
                    rev_id,
                    hnode.node_id,
                    parent_node_id,
                    hnode.subtree_hash,
                    hnode.self_hash,
                    depth,
                )
            )

        persist_node(root_hashed, None, 0)

        project_json = canonical_json(
            spine.project.model_dump(mode="json", exclude_none=True)
        )
        metadata_json = canonical_json(spine.metadata)
        conn.execute(
            "INSERT INTO revisions "
            "(revision_id, parent_id, merge_parent_id, design_hash, root_subtree_hash, "
            "project_json, metadata_json, author, message, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                rev_id,
                parent_id,
                merge_parent_id,
                design_hash,
                root_hashed.subtree_hash,
                project_json,
                metadata_json,
                author,
                message,
                now_iso,
            ),
        )
        conn.executemany(
            "INSERT INTO revision_nodes "
            "(revision_id, node_id, parent_node_id, subtree_hash, self_hash, depth) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            node_index_rows,
        )
        return RevisionSummary(
            revision_id=rev_id,
            parent_id=parent_id,
            merge_parent_id=merge_parent_id,
            design_hash=design_hash,
            author=author,
            message=message,
            created_at=now,
        )

    # ------------------------------------------------------------------
    # Branches, tags & rollback
    # ------------------------------------------------------------------

    def list_refs(self) -> list[RefRecord]:
        rows = self._conn.execute(
            "SELECT name, kind, revision_id, updated_at FROM refs ORDER BY kind, name"
        ).fetchall()
        return [_row_to_ref(r) for r in rows]

    def create_branch(self, name: str, from_ref: str = "HEAD") -> RefRecord:
        branch_name = _normalize_ref_name(name, "branch")
        base_rev = self.resolve_ref(from_ref)
        now = _now_utc()
        now_iso = _format_dt(now)
        with self._transaction() as conn:
            existing = conn.execute(
                "SELECT 1 FROM refs WHERE name = ?", (branch_name,)
            ).fetchone()
            if existing is not None:
                raise ValueError(f"Branch already exists: {branch_name!r}")
            conn.execute(
                "INSERT INTO refs (name, kind, revision_id, updated_at) "
                "VALUES (?, 'branch', ?, ?)",
                (branch_name, base_rev.revision_id, now_iso),
            )
        return RefRecord(
            name=branch_name,
            kind="branch",
            revision_id=base_rev.revision_id,
            updated_at=now,
        )

    def checkout(self, ref: str) -> RevisionSummary:
        rev = self.resolve_ref(ref)
        # Prefer attaching HEAD to a branch if the caller named a branch.
        head_value = rev.revision_id
        for candidate in (ref, f"refs/heads/{ref}"):
            row = self._conn.execute(
                "SELECT name FROM refs WHERE name = ? AND kind = 'branch'",
                (candidate,),
            ).fetchone()
            if row is not None:
                head_value = str(row["name"])
                break
        with self._transaction() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO project_meta (key, value) VALUES ('head_ref', ?)",
                (head_value,),
            )
        return rev

    def create_tag(self, name: str, ref: str = "HEAD") -> RefRecord:
        tag_name = _normalize_ref_name(name, "tag")
        target_rev = self.resolve_ref(ref)
        now = _now_utc()
        now_iso = _format_dt(now)
        with self._transaction() as conn:
            existing = conn.execute(
                "SELECT 1 FROM refs WHERE name = ?", (tag_name,)
            ).fetchone()
            if existing is not None:
                raise ValueError(f"Tag already exists and is immutable: {tag_name!r}")
            conn.execute(
                "INSERT INTO refs (name, kind, revision_id, updated_at) "
                "VALUES (?, 'tag', ?, ?)",
                (tag_name, target_rev.revision_id, now_iso),
            )
        return RefRecord(
            name=tag_name,
            kind="tag",
            revision_id=target_rev.revision_id,
            updated_at=now,
        )

    def rollback(
        self,
        to_ref: str,
        *,
        author: str,
        message: str | None = None,
    ) -> RevisionSummary:
        target_rev = self.resolve_ref(to_ref)
        target_spine = self.load_spine(
            target_rev.revision_id, hydrate_verification=False
        )
        commit_message = message or f"Rollback to {target_rev.revision_id}"
        return self.commit_spine(
            target_spine,
            author=author,
            message=commit_message,
        )

    # ------------------------------------------------------------------
    # Runs & verification evidence
    # ------------------------------------------------------------------

    def save_run(
        self,
        run: SolverRun,
        *,
        revision_id: str | None = None,
    ) -> None:
        resolved_rev_id = revision_id
        if resolved_rev_id is None and self.is_initialized():
            _, head_rev = self.head()
            resolved_rev_id = head_rev.revision_id

        design_hash = str(run.metadata.get("design_sha256") or run.spine_sha256)
        now_iso = _format_dt(_now_utc())
        metrics_payload = {k: v.model_dump(mode="json") for k, v in run.metrics.items()}

        with self._transaction() as conn:
            conn.execute(
                "INSERT INTO runs "
                "(run_id, revision_id, design_hash, spine_sha256, run_type, adapter, "
                "adapter_version, status, verification_status, workshop_sha256, "
                "source_hashes_json, command_json, metrics_json, metadata_json, error, "
                "created_at, started_at, finished_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(run_id) DO UPDATE SET "
                "revision_id = excluded.revision_id, "
                "design_hash = excluded.design_hash, "
                "spine_sha256 = excluded.spine_sha256, "
                "status = excluded.status, "
                "verification_status = excluded.verification_status, "
                "workshop_sha256 = excluded.workshop_sha256, "
                "source_hashes_json = excluded.source_hashes_json, "
                "command_json = excluded.command_json, "
                "metrics_json = excluded.metrics_json, "
                "metadata_json = excluded.metadata_json, "
                "error = excluded.error, "
                "started_at = excluded.started_at, "
                "finished_at = excluded.finished_at",
                (
                    run.run_id,
                    resolved_rev_id,
                    design_hash,
                    run.spine_sha256,
                    run.run_type.value,
                    run.adapter,
                    run.adapter_version,
                    run.status.value,
                    run.verification_status.value,
                    run.workshop_sha256,
                    canonical_json(run.source_hashes),
                    canonical_json(run.command),
                    canonical_json(metrics_payload),
                    canonical_json(run.metadata),
                    run.error,
                    _format_dt(run.created_at),
                    _format_dt(run.started_at) if run.started_at else None,
                    _format_dt(run.finished_at) if run.finished_at else None,
                ),
            )

            conn.execute("DELETE FROM run_artifacts WHERE run_id = ?", (run.run_id,))
            for direction, items in (("input", run.inputs), ("output", run.outputs)):
                for art in items:
                    conn.execute(
                        "INSERT OR IGNORE INTO blobs "
                        "(sha256, size_bytes, media_type, created_at) "
                        "VALUES (?, ?, ?, ?)",
                        (art.sha256, 0, art.media_type, now_iso),
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO run_artifacts "
                        "(run_id, direction, logical_path, role, blob_sha256, media_type) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            run.run_id,
                            direction,
                            art.path,
                            art.role,
                            art.sha256,
                            art.media_type,
                        ),
                    )

            if run.requirement_results:
                self._insert_requirement_results(
                    conn,
                    run_id=run.run_id,
                    results=run.requirement_results,
                    revision_id=resolved_rev_id,
                    recorded_at=run.finished_at or run.created_at,
                )

    def get_run(self, run_id: str) -> SolverRun:
        row = self._conn.execute(
            "SELECT * FROM runs WHERE run_id = ?", (run_id,)
        ).fetchone()
        if row is None:
            raise ValueError(f"Unknown run {run_id!r}")
        return self._hydrate_run(row)

    def list_runs(
        self,
        *,
        run_type: RunType | None = None,
        adapter: str | None = None,
        limit: int = 50,
    ) -> list[SolverRun]:
        if limit <= 0:
            return []
        clauses: list[str] = []
        params: list[Any] = []
        if run_type is not None:
            clauses.append("run_type = ?")
            params.append(run_type.value)
        if adapter is not None:
            clauses.append("adapter = ?")
            params.append(adapter)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)
        rows = self._conn.execute(
            f"SELECT * FROM runs {where} ORDER BY created_at DESC LIMIT ?",
            params,
        ).fetchall()
        return [self._hydrate_run(r) for r in rows]

    def _hydrate_run(self, row: sqlite3.Row) -> SolverRun:
        run_id = str(row["run_id"])
        art_rows = self._conn.execute(
            "SELECT direction, logical_path, role, blob_sha256, media_type "
            "FROM run_artifacts WHERE run_id = ? ORDER BY direction, logical_path",
            (run_id,),
        ).fetchall()
        inputs: list[Artifact] = []
        outputs: list[Artifact] = []
        for art_row in art_rows:
            artifact = Artifact(
                path=str(art_row["logical_path"]),
                sha256=str(art_row["blob_sha256"]),
                media_type=str(art_row["media_type"]),
                role=str(art_row["role"]),
            )
            if str(art_row["direction"]) == "input":
                inputs.append(artifact)
            else:
                outputs.append(artifact)

        req_rows = self._conn.execute(
            "SELECT requirement_id, node_id, status, actual_json, target_json, "
            "message, evidence_json FROM requirement_results "
            "WHERE run_id = ? ORDER BY id",
            (run_id,),
        ).fetchall()
        req_results = [
            RequirementResult(
                requirement_id=str(rr["requirement_id"]),
                node_id=str(rr["node_id"]),
                status=VerificationStatus(str(rr["status"])),
                actual=(
                    Quantity.model_validate(json.loads(str(rr["actual_json"])))
                    if rr["actual_json"] is not None
                    else None
                ),
                target=(
                    Quantity.model_validate(json.loads(str(rr["target_json"])))
                    if rr["target_json"] is not None
                    else None
                ),
                message=str(rr["message"]),
                evidence=json.loads(str(rr["evidence_json"])),
            )
            for rr in req_rows
        ]

        raw_metrics: dict[str, Any] = json.loads(str(row["metrics_json"]))
        metrics = {k: Quantity.model_validate(v) for k, v in raw_metrics.items()}
        return SolverRun(
            schema_version=1,
            run_id=run_id,
            run_type=RunType(str(row["run_type"])),
            adapter=str(row["adapter"]),
            adapter_version=str(row["adapter_version"]),
            status=RunStatus(str(row["status"])),
            verification_status=VerificationStatus(str(row["verification_status"])),
            created_at=_parse_dt(str(row["created_at"])),
            started_at=(
                _parse_dt(str(row["started_at"])) if row["started_at"] else None
            ),
            finished_at=(
                _parse_dt(str(row["finished_at"])) if row["finished_at"] else None
            ),
            project=self._project_name(),
            spine_sha256=str(row["spine_sha256"]),
            workshop_sha256=row["workshop_sha256"],
            source_hashes=json.loads(str(row["source_hashes_json"])),
            command=json.loads(str(row["command_json"])),
            inputs=inputs,
            outputs=outputs,
            metrics=metrics,
            requirement_results=req_results,
            error=row["error"],
            metadata=json.loads(str(row["metadata_json"])),
        )

    def _project_name(self) -> str:
        row = self._conn.execute(
            "SELECT value FROM project_meta WHERE key = 'project_name'"
        ).fetchone()
        return str(row["value"]) if row is not None else self.project_dir.name

    def record_requirement_results(
        self,
        run_id: str,
        results: list[RequirementResult],
        *,
        revision_id: str | None = None,
    ) -> None:
        resolved_rev_id = revision_id
        if resolved_rev_id is None:
            row = self._conn.execute(
                "SELECT revision_id FROM runs WHERE run_id = ?", (run_id,)
            ).fetchone()
            if row is not None and row["revision_id"] is not None:
                resolved_rev_id = str(row["revision_id"])
            elif self.is_initialized():
                _, head_rev = self.head()
                resolved_rev_id = head_rev.revision_id

        with self._transaction() as conn:
            self._insert_requirement_results(
                conn,
                run_id=run_id,
                results=results,
                revision_id=resolved_rev_id,
                recorded_at=_now_utc(),
            )

    def _insert_requirement_results(
        self,
        conn: sqlite3.Connection,
        *,
        run_id: str,
        results: list[RequirementResult],
        revision_id: str | None,
        recorded_at: datetime,
    ) -> None:
        node_hashes: dict[str, str] = {}
        if revision_id is not None:
            rows = conn.execute(
                "SELECT node_id, subtree_hash FROM revision_nodes "
                "WHERE revision_id = ?",
                (revision_id,),
            ).fetchall()
            node_hashes = {str(r["node_id"]): str(r["subtree_hash"]) for r in rows}

        conn.execute("DELETE FROM requirement_results WHERE run_id = ?", (run_id,))
        recorded_iso = _format_dt(recorded_at)
        conn.executemany(
            "INSERT INTO requirement_results "
            "(run_id, revision_id, node_id, node_subtree_hash, requirement_id, "
            "status, actual_json, target_json, message, evidence_json, recorded_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (
                    run_id,
                    revision_id,
                    res.node_id,
                    node_hashes.get(res.node_id),
                    res.requirement_id,
                    res.status.value,
                    (
                        canonical_json(res.actual.model_dump(mode="json"))
                        if res.actual is not None
                        else None
                    ),
                    (
                        canonical_json(res.target.model_dump(mode="json"))
                        if res.target is not None
                        else None
                    ),
                    res.message,
                    canonical_json(res.evidence),
                    recorded_iso,
                )
                for res in results
            ],
        )

    def _latest_requirement_verifications(
        self,
        revision_id: str,
    ) -> dict[tuple[str, str], Verification]:
        current_hashes = self.get_node_hashes(revision_id)
        rows = self._conn.execute(
            "SELECT rr.node_id, rr.requirement_id, rr.status, rr.node_subtree_hash, "
            "rr.run_id, rr.evidence_json "
            "FROM requirement_results rr "
            "INNER JOIN ("
            "  SELECT node_id, requirement_id, MAX(id) AS max_id "
            "  FROM requirement_results "
            "  GROUP BY node_id, requirement_id"
            ") latest ON rr.id = latest.max_id"
        ).fetchall()

        verifications: dict[tuple[str, str], Verification] = {}
        for r in rows:
            node_id = str(r["node_id"])
            req_id = str(r["requirement_id"])
            current_hash = current_hashes.get(node_id)
            if current_hash is None:
                continue
            recorded_hash = r["node_subtree_hash"]
            is_stale = recorded_hash is None or str(recorded_hash) != current_hash
            raw_status = VerificationStatus(str(r["status"]))
            effective_status = (
                VerificationStatus.STALE
                if is_stale and raw_status != VerificationStatus.UNVERIFIED
                else raw_status
            )
            verifications[(node_id, req_id)] = Verification(
                status=effective_status,
                evidence=json.loads(str(r["evidence_json"])),
                last_run_id=str(r["run_id"]),
            )
        return verifications

    def verification_state(
        self,
        ref: str = "HEAD",
    ) -> dict[str, NodeVerificationState]:
        rev = self.resolve_ref(ref)
        current_hashes = self.get_node_hashes(rev.revision_id)
        req_verifs = self._latest_requirement_verifications(rev.revision_id)

        # Group requirement verifications by node_id
        by_node: dict[str, list[Verification]] = {}
        for (node_id, _req_id), verif in req_verifs.items():
            by_node.setdefault(node_id, []).append(verif)

        states: dict[str, NodeVerificationState] = {}
        for node_id, subtree_hash in current_hashes.items():
            entries = by_node.get(node_id, [])
            if not entries:
                states[node_id] = NodeVerificationState(
                    node_id=node_id,
                    subtree_hash=subtree_hash,
                    status=VerificationStatus.UNVERIFIED,
                    stale=False,
                )
                continue

            has_stale = any(e.status == VerificationStatus.STALE for e in entries)
            non_stale = [e for e in entries if e.status != VerificationStatus.STALE]
            if has_stale and not non_stale:
                node_status = VerificationStatus.STALE
            elif has_stale:
                summary = summarize_status(
                    [{"status": e.status.value} for e in non_stale]
                )
                node_status = (
                    VerificationStatus(summary)
                    if summary
                    in {VerificationStatus.ERROR.value, VerificationStatus.FAIL.value}
                    else VerificationStatus.STALE
                )
            else:
                node_status = VerificationStatus(
                    summarize_status([{"status": e.status.value} for e in entries])
                )

            merged_evidence = sorted({ev for e in entries for ev in e.evidence})
            last_run_id = entries[-1].last_run_id
            states[node_id] = NodeVerificationState(
                node_id=node_id,
                subtree_hash=subtree_hash,
                status=node_status,
                stale=has_stale,
                last_run_id=last_run_id,
                evidence=merged_evidence,
            )
        return states

    # ------------------------------------------------------------------
    # Content-addressed artifact blobs
    # ------------------------------------------------------------------

    def blob_path(self, sha256: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{64}", sha256):
            raise ValueError(f"Invalid sha256 digest: {sha256!r}")
        return self.blobs_dir / sha256[:2] / sha256

    def put_blob(
        self,
        source_path: Path,
        *,
        logical_path: str,
        role: str,
        media_type: str,
    ) -> Artifact:
        src = Path(source_path).resolve()
        if not src.is_file():
            raise FileNotFoundError(f"Blob source does not exist: {src}")
        digest = sha256_file(src)
        dest = self.blob_path(digest)
        size_bytes = src.stat().st_size
        if not dest.is_file():
            _atomic_write_bytes(dest, src.read_bytes())

        with self._transaction() as conn:
            conn.execute(
                "INSERT INTO blobs (sha256, size_bytes, media_type, created_at) "
                "VALUES (?, ?, ?, ?) "
                "ON CONFLICT(sha256) DO UPDATE SET "
                "size_bytes = CASE WHEN blobs.size_bytes = 0 THEN excluded.size_bytes ELSE blobs.size_bytes END",
                (digest, size_bytes, media_type, _format_dt(_now_utc())),
            )
        return Artifact(
            path=logical_path,
            sha256=digest,
            media_type=media_type,
            role=role,
        )

    def materialize_latest(self, run_id: str) -> list[str]:
        run = self.get_run(run_id)
        artifacts_root = self.project_dir / "artifacts"
        artifacts_root.mkdir(parents=True, exist_ok=True)
        latest = artifacts_root / "latest"
        staging = Path(
            tempfile.mkdtemp(prefix=".latest.", suffix=".tmp", dir=artifacts_root)
        )
        materialized: list[str] = []
        backup: Path | None = None
        try:
            for artifact in run.outputs:
                src_blob = self.blob_path(artifact.sha256)
                if not src_blob.is_file():
                    continue
                rel_name = Path(artifact.path).name
                dest = staging / rel_name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_blob, dest)
                materialized.append(
                    (Path("artifacts") / "latest" / rel_name).as_posix()
                )
            if latest.exists() or latest.is_symlink():
                backup = artifacts_root / f".latest.bak.{uuid4().hex[:8]}"
                latest.rename(backup)
            try:
                staging.rename(latest)
            except Exception:
                if backup is not None and backup.exists() and not latest.exists():
                    backup.rename(latest)
                raise
            if backup is not None:
                shutil.rmtree(backup, ignore_errors=True)
        except Exception:
            if staging.exists():
                shutil.rmtree(staging, ignore_errors=True)
            raise
        return sorted(materialized)

    # ------------------------------------------------------------------
    # Travelers
    # ------------------------------------------------------------------

    def save_traveler(
        self,
        traveler: MeasurementTraveler,
        *,
        revision_id: str | None = None,
    ) -> None:
        resolved_rev_id = revision_id
        if resolved_rev_id is None and self.is_initialized():
            _, head_rev = self.head()
            resolved_rev_id = head_rev.revision_id
            design_hash = head_rev.design_hash
        else:
            design_hash = traveler.spine_sha256

        payload = canonical_json(traveler.model_dump(mode="json", exclude_none=True))
        with self._transaction() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO travelers "
                "(traveler_id, revision_id, design_hash, workshop_id, workshop_sha256, "
                "payload_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    traveler.traveler_id,
                    resolved_rev_id,
                    design_hash,
                    traveler.workshop_id,
                    traveler.workshop_sha256,
                    payload,
                    _format_dt(traveler.created_at),
                ),
            )

    def get_traveler(self, traveler_id: str) -> MeasurementTraveler:
        row = self._conn.execute(
            "SELECT payload_json FROM travelers WHERE traveler_id = ?",
            (traveler_id,),
        ).fetchone()
        if row is None:
            raise ValueError(f"Unknown traveler {traveler_id!r}")
        return MeasurementTraveler.model_validate(json.loads(str(row["payload_json"])))

    # ------------------------------------------------------------------
    # Deterministic YAML bridge
    # ------------------------------------------------------------------

    def export_yaml(
        self,
        ref: str = "HEAD",
        *,
        include_verification: bool = False,
        write_requirements: bool = True,
    ) -> Path:
        rev = self.resolve_ref(ref)
        spine = self.load_spine(
            rev.revision_id, hydrate_verification=include_verification
        )
        header = (
            f"# Exported from .engbench/project.db "
            f"(revision: {rev.revision_id}, design_hash: {rev.design_hash})\n"
        )
        spine_target = self.project_dir / "spine.yaml"
        payload = (header + dump_spine(spine)).encode("utf-8")
        _atomic_write_bytes(spine_target, payload)
        self.record_exported_spine_sha256(sha256_file(spine_target))

        if write_requirements:
            req_spine = (
                spine
                if include_verification
                else self.load_spine(rev.revision_id, hydrate_verification=True)
            )
            rows = requirement_rows(req_spine)
            req_content = (
                "# Generated from .engbench/project.db; do not edit this review view.\n"
                + yaml.safe_dump(
                    {
                        "schema_version": 1,
                        "source": "spine.yaml",
                        "revision_id": rev.revision_id,
                        "requirements": rows,
                    },
                    sort_keys=False,
                    allow_unicode=True,
                )
            )
            _atomic_write_bytes(
                self.project_dir / "requirements.yaml",
                req_content.encode("utf-8"),
            )
        return spine_target

    def import_yaml(
        self,
        path: Path | None = None,
        *,
        author: str = "import",
        message: str = "Import from spine.yaml",
        branch: str | None = None,
    ) -> RevisionSummary | None:
        source = path or (self.project_dir / "spine.yaml")
        raw = yaml.safe_load(source.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError(f"{source} must contain a YAML mapping")
        spine = Spine.model_validate(raw)

        if not self.is_initialized():
            return self.initialize(spine, author=author, message=message)

        new_design_hash, _ = hash_spine_design(spine)
        target_ref = (
            _normalize_ref_name(branch, "branch") if branch is not None else "HEAD"
        )
        current_rev = self.resolve_ref(target_ref)
        if current_rev.design_hash == new_design_hash:
            if source.resolve() == (self.project_dir / "spine.yaml").resolve():
                self.record_exported_spine_sha256(sha256_file(source))
            return None

        rev = self.commit_spine(
            spine,
            author=author,
            message=message,
            branch=branch,
            expected_revision_id=current_rev.revision_id,
        )
        if source.resolve() == (self.project_dir / "spine.yaml").resolve():
            self.record_exported_spine_sha256(sha256_file(source))
        return rev
