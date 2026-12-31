"""Unit tests for SqliteProjectStore, Merkle hashing, and YAML export/import."""

from __future__ import annotations

import shutil
from datetime import UTC, datetime
from pathlib import Path

import pytest
from eng_core.hardware.traveler import MeasurementTraveler, TravelerStep
from eng_core.models import (
    ComparisonOperator,
    Node,
    NodeKind,
    Project,
    Quantity,
    Requirement,
    RequirementResult,
    RunStatus,
    RunType,
    SolverRun,
    Spine,
    VerificationStatus,
)
from eng_core.sqlite_store import CURRENT_SCHEMA_VERSION, SqliteProjectStore
from eng_core.store import (
    RefNotFoundError,
    RevisionConflictError,
    hash_spine_design,
)


def _sample_spine(
    *,
    bracket_thickness: float = 5.0,
    cover_thickness: float = 3.0,
    include_extra_part: bool = False,
) -> Spine:
    children = [
        Node(
            id="bracket",
            kind=NodeKind.PART,
            description="Mounting bracket",
            parameters={
                "length": Quantity(value=80.0, unit="mm"),
                "thickness": Quantity(value=bracket_thickness, unit="mm"),
            },
            requirements=[
                Requirement(
                    id="bracket_max_mass",
                    description="Bracket mass budget",
                    category="performance",
                    metric="mass",
                    operator=ComparisonOperator.LE,
                    target=Quantity(value=120.0, unit="g"),
                )
            ],
        ),
        Node(
            id="cover",
            kind=NodeKind.PART,
            description="Top cover",
            parameters={
                "thickness": Quantity(value=cover_thickness, unit="mm"),
            },
            requirements=[
                Requirement(
                    id="cover_max_mass",
                    description="Cover mass budget",
                    category="performance",
                    metric="mass",
                    operator=ComparisonOperator.LE,
                    target=Quantity(value=60.0, unit="g"),
                )
            ],
        ),
    ]
    if include_extra_part:
        children.append(
            Node(
                id="gasket",
                kind=NodeKind.PART,
                description="Sealing gasket",
                parameters={"thickness": Quantity(value=1.5, unit="mm")},
            )
        )
    return Spine(
        project=Project(
            name="demo_assembly",
            description="Two-part test assembly",
            default_length_unit="mm",
        ),
        root=Node(
            id="root_assembly",
            kind=NodeKind.ASSEMBLY,
            description="Top-level assembly",
            children=children,
        ),
    )


def test_initialize_merkle_hashing_and_node_deduplication(tmp_path: Path) -> None:
    spine_v1 = _sample_spine(bracket_thickness=5.0, cover_thickness=3.0)
    spine_v2 = _sample_spine(bracket_thickness=5.0, cover_thickness=4.0)

    with SqliteProjectStore(tmp_path) as store:
        assert not store.is_initialized()
        rev1 = store.initialize(spine_v1, author="user", message="Initial design")
        assert store.is_initialized()

        version = int(store._conn.execute("PRAGMA user_version").fetchone()[0])
        assert version == CURRENT_SCHEMA_VERSION

        head_ref, head_rev = store.head()
        assert head_ref == "refs/heads/main"
        assert head_rev.revision_id == rev1.revision_id

        hashes_v1 = store.get_node_hashes("HEAD")
        rev2 = store.commit_spine(
            spine_v2,
            author="agent",
            message="Thicken cover to 4mm",
            expected_revision_id=rev1.revision_id,
        )
        assert rev2.parent_id == rev1.revision_id

        hashes_v2 = store.get_node_hashes("HEAD")
        # Unchanged sibling part keeps identical Merkle subtree hash
        assert hashes_v1["bracket"] == hashes_v2["bracket"]
        # Modified part and its ancestor assembly get new subtree hashes
        assert hashes_v1["cover"] != hashes_v2["cover"]
        assert hashes_v1["root_assembly"] != hashes_v2["root_assembly"]

        # Content-addressed deduplication: 3 objects in v1 + 2 new objects in v2 = 5 total
        obj_count = int(
            store._conn.execute("SELECT COUNT(*) FROM node_objects").fetchone()[0]
        )
        assert obj_count == 5

        # Revision history order (newest first)
        history = store.list_revisions("HEAD")
        assert [r.revision_id for r in history] == [rev2.revision_id, rev1.revision_id]

        # Unique prefix resolution works; ambiguous prefix is rejected
        assert store.resolve_ref(rev1.revision_id[:-4]).revision_id == rev1.revision_id
        with pytest.raises(RefNotFoundError):
            store.resolve_ref("rev_")


def test_optimistic_concurrency_conflict(tmp_path: Path) -> None:
    with SqliteProjectStore(tmp_path) as store:
        rev1 = store.initialize(_sample_spine(), author="user", message="v1")
        rev2 = store.commit_spine(
            _sample_spine(cover_thickness=4.0),
            author="user",
            message="v2",
            expected_revision_id=rev1.revision_id,
        )

        with pytest.raises(RevisionConflictError) as exc_info:
            store.commit_spine(
                _sample_spine(cover_thickness=5.0),
                author="agent",
                message="stale write",
                expected_revision_id=rev1.revision_id,
            )
        assert exc_info.value.expected_revision_id == rev1.revision_id
        assert exc_info.value.actual_revision_id == rev2.revision_id


def test_diff_branches_tags_checkout_and_rollback(tmp_path: Path) -> None:
    with SqliteProjectStore(tmp_path) as store:
        rev1 = store.initialize(_sample_spine(), author="user", message="v1")
        tag = store.create_tag("v1.0", rev1.revision_id)
        assert tag.name == "refs/tags/v1.0"

        # Tags are immutable
        with pytest.raises(ValueError, match="immutable"):
            store.create_tag("v1.0", rev1.revision_id)

        # Trade-study branch adds a gasket and changes cover
        branch = store.create_branch("trade/lightweight", from_ref="v1.0")
        assert branch.name == "refs/heads/trade/lightweight"
        store.checkout("trade/lightweight")
        rev_trade = store.commit_spine(
            _sample_spine(cover_thickness=2.0, include_extra_part=True),
            author="agent",
            message="Lightweight cover + gasket",
        )

        diffs = store.diff_revisions("v1.0", "trade/lightweight")
        by_node = {d.node_id: d for d in diffs}
        assert set(by_node) == {"cover", "gasket", "root_assembly"}
        assert by_node["gasket"].change == "added"
        assert by_node["cover"].change == "modified"
        assert "parameters" in by_node["cover"].changed_fields
        assert by_node["root_assembly"].change == "modified"
        assert "children" in by_node["root_assembly"].changed_fields

        # Detached HEAD blocks unqualified commit
        store.checkout(rev1.revision_id)
        with pytest.raises(ValueError, match="detached HEAD"):
            store.commit_spine(_sample_spine(), author="user", message="blocked")

        # Non-destructive rollback on branch creates a new commit restoring v1.0
        store.checkout("trade/lightweight")
        rev_rollback = store.rollback("v1.0", author="user")
        assert rev_rollback.parent_id == rev_trade.revision_id
        assert rev_rollback.design_hash == rev1.design_hash
        assert store.diff_revisions("v1.0", "HEAD") == []

        with pytest.raises(RefNotFoundError):
            store.resolve_ref("does-not-exist")


def test_per_node_staleness_and_run_indexing(tmp_path: Path) -> None:
    with SqliteProjectStore(tmp_path) as store:
        rev1 = store.initialize(_sample_spine(), author="user", message="v1")

        run1 = SolverRun(
            run_id="20261231T100000000000Z-aaaa1111",
            run_type=RunType.SOLVER,
            adapter="geometry_check",
            adapter_version="0.1.0",
            status=RunStatus.SUCCEEDED,
            verification_status=VerificationStatus.PASS,
            project="demo_assembly",
            spine_sha256=rev1.design_hash,
            metrics={"mass": Quantity(value=150.0, unit="g")},
            requirement_results=[
                RequirementResult(
                    requirement_id="bracket_max_mass",
                    node_id="bracket",
                    status=VerificationStatus.PASS,
                    actual=Quantity(value=95.0, unit="g"),
                    target=Quantity(value=120.0, unit="g"),
                    message="Within budget",
                    evidence=["runs/r1/report.json"],
                ),
                RequirementResult(
                    requirement_id="cover_max_mass",
                    node_id="cover",
                    status=VerificationStatus.PASS,
                    actual=Quantity(value=55.0, unit="g"),
                    target=Quantity(value=60.0, unit="g"),
                    message="Within budget",
                    evidence=["runs/r1/report.json"],
                ),
            ],
            metadata={"design_sha256": rev1.design_hash},
        )
        store.save_run(run1, revision_id=rev1.revision_id)

        loaded_run = store.get_run(run1.run_id)
        assert loaded_run.run_id == run1.run_id
        assert len(loaded_run.requirement_results) == 2
        assert loaded_run.metrics["mass"].value == 150.0
        assert (
            len(store.list_runs(run_type=RunType.SOLVER, adapter="geometry_check")) == 1
        )

        # At rev1, both bracket and cover are PASS and fresh
        state_v1 = store.verification_state("HEAD")
        assert state_v1["bracket"].status == VerificationStatus.PASS
        assert state_v1["bracket"].stale is False
        assert state_v1["cover"].status == VerificationStatus.PASS
        assert state_v1["cover"].stale is False

        # Edit ONLY cover in rev2
        store.commit_spine(
            _sample_spine(bracket_thickness=5.0, cover_thickness=4.5),
            author="user",
            message="Thicken cover only",
        )

        # Per-node staleness: bracket stays PASS, cover becomes STALE
        state_v2 = store.verification_state("HEAD")
        assert state_v2["bracket"].status == VerificationStatus.PASS
        assert state_v2["bracket"].stale is False
        assert state_v2["cover"].status == VerificationStatus.STALE
        assert state_v2["cover"].stale is True

        # Hydrated spine reflects per-node and per-requirement verification status
        hydrated = store.load_spine("HEAD", hydrate_verification=True)
        nodes = {c.id: c for c in hydrated.root.children}
        assert nodes["bracket"].verification.status == VerificationStatus.PASS
        assert (
            nodes["bracket"].requirements[0].verification.status
            == VerificationStatus.PASS
        )
        assert nodes["cover"].verification.status == VerificationStatus.STALE
        assert (
            nodes["cover"].requirements[0].verification.status
            == VerificationStatus.STALE
        )

        # Unhydrated spine keeps clean design state (no verification noise)
        clean = store.load_spine("HEAD", hydrate_verification=False)
        clean_nodes = {c.id: c for c in clean.root.children}
        assert (
            clean_nodes["bracket"].verification.status == VerificationStatus.UNVERIFIED
        )


def test_blob_deduplication_and_materialize_latest(tmp_path: Path) -> None:
    src_a = tmp_path / "a.step"
    src_b = tmp_path / "b.step"
    src_a.write_bytes(b"ISO-10303-21;SAME-CONTENT;")
    src_b.write_bytes(b"ISO-10303-21;SAME-CONTENT;")

    with SqliteProjectStore(tmp_path) as store:
        rev1 = store.initialize(_sample_spine(), author="user", message="v1")
        art_a = store.put_blob(
            src_a,
            logical_path="artifacts/r1/bracket.step",
            role="step-ap242",
            media_type="application/step",
        )
        art_b = store.put_blob(
            src_b,
            logical_path="artifacts/r2/bracket.step",
            role="step-ap242",
            media_type="application/step",
        )
        assert art_a.sha256 == art_b.sha256
        assert store.blob_path(art_a.sha256).is_file()

        blob_rows = int(store._conn.execute("SELECT COUNT(*) FROM blobs").fetchone()[0])
        assert blob_rows == 1

        run = SolverRun(
            run_id="20261231T100100000000Z-bbbb2222",
            run_type=RunType.BUILD,
            adapter="solidcraft",
            adapter_version="0.1.0",
            status=RunStatus.SUCCEEDED,
            project="demo_assembly",
            spine_sha256=rev1.design_hash,
            outputs=[art_a],
            metadata={"design_sha256": rev1.design_hash},
        )
        store.save_run(run, revision_id=rev1.revision_id)

        materialized = store.materialize_latest(run.run_id)
        assert materialized == ["artifacts/latest/bracket.step"]
        assert (tmp_path / "artifacts" / "latest" / "bracket.step").read_bytes() == (
            b"ISO-10303-21;SAME-CONTENT;"
        )


def test_traveler_roundtrip(tmp_path: Path) -> None:
    with SqliteProjectStore(tmp_path) as store:
        rev = store.initialize(_sample_spine(), author="user", message="v1")
        traveler = MeasurementTraveler(
            traveler_id="trav-001",
            project="demo_assembly",
            spine_sha256=rev.design_hash,
            workshop_id="starter-lab",
            workshop_sha256="a" * 64,
            created_at=datetime.now(UTC),
            steps=[
                TravelerStep(
                    step_id="step-1",
                    requirement_id="bracket_max_mass",
                    node_id="bracket",
                    description="Weigh bracket",
                    metric="mass",
                    operator=ComparisonOperator.LE,
                    target=Quantity(value=120.0, unit="g"),
                    instructions="Place bracket on calibrated scale.",
                )
            ],
        )
        store.save_traveler(traveler)
        loaded = store.get_traveler("trav-001")
        assert loaded.traveler_id == "trav-001"
        assert len(loaded.steps) == 1
        assert loaded.steps[0].node_id == "bracket"


def test_yaml_export_and_idempotent_import(tmp_path: Path) -> None:
    with SqliteProjectStore(tmp_path) as store:
        rev1 = store.initialize(_sample_spine(), author="user", message="v1")
        exported = store.export_yaml("HEAD")
        assert exported == tmp_path / "spine.yaml"
        assert (tmp_path / "requirements.yaml").is_file()
        assert rev1.revision_id in exported.read_text(encoding="utf-8")

        # Re-importing an unchanged spine.yaml is a no-op
        assert store.import_yaml() is None

        # Editing spine.yaml and importing creates a new revision
        text = exported.read_text(encoding="utf-8").replace(
            "value: 80.0", "value: 95.0"
        )
        exported.write_text(text, encoding="utf-8")
        rev2 = store.import_yaml(author="user", message="Stretch bracket to 95mm")
        assert rev2 is not None
        assert rev2.parent_id == rev1.revision_id
        reloaded = store.load_spine("HEAD", hydrate_verification=False)
        expected_hash, _ = hash_spine_design(reloaded)
        assert rev2.design_hash == expected_hash


def test_migrate_from_real_bracket_assembly_example(tmp_path: Path) -> None:
    example_src = Path(__file__).resolve().parents[3] / "examples" / "bracket_assembly"
    assert (example_src / "spine.yaml").is_file()
    project_copy = tmp_path / "bracket_assembly"
    shutil.copytree(example_src, project_copy, ignore=shutil.ignore_patterns(".engbench"))

    with SqliteProjectStore(project_copy) as store:
        rev = store.migrate_from_yaml(import_runs=True)
        assert rev.parent_id is None
        spine = store.load_spine("HEAD", hydrate_verification=False)
        assert spine.project.name == "bracket_assembly"
        assert spine.root.id == "plate_assembly"

        runs = store.list_runs(limit=100)
        expected_run_files = list((project_copy / "runs").glob("*/run.json"))
        assert len(runs) == len(expected_run_files)
        assert len(runs) > 0


def test_engineering_service_auto_bootstraps_and_versions_edits(tmp_path: Path) -> None:
    from eng_core.service import EngineeringService

    example_src = Path(__file__).resolve().parents[3] / "examples" / "bracket_assembly"
    project_copy = tmp_path / "worktree_checkout"
    shutil.copytree(example_src, project_copy, ignore=shutil.ignore_patterns(".engbench"))
    assert not (project_copy / ".engbench" / "project.db").exists()

    with EngineeringService(project_copy) as svc:
        # Opening a YAML-only checkout auto-bootstraps .engbench/project.db
        info = svc.inspect()
        assert (project_copy / ".engbench" / "project.db").is_file()
        assert info["project"]["name"] == "bracket_assembly"
        assert info["head_ref"] == "refs/heads/main"
        rev1_id = info["revision_id"]
        assert isinstance(rev1_id, str) and rev1_id.startswith("rev_")

        # update_node commits a new revision and auto-exports spine.yaml
        updated = svc.update_node(
            "cover",
            {"description": "Updated cover description"},
            expected_revision_id=rev1_id,
            author="agent",
            message="Update cover description",
        )
        rev2_id = updated["revision_id"]
        assert rev2_id != rev1_id
        assert rev2_id in (project_copy / "spine.yaml").read_text(encoding="utf-8")

        # Stale expected_revision_id fails with RevisionConflictError
        with pytest.raises(RevisionConflictError):
            svc.update_node(
                "cover",
                {"description": "Conflicting edit"},
                expected_revision_id=rev1_id,
            )

        # Branching, checkout, diff, and rollback work end-to-end
        svc.create_branch("trade-study", from_ref=rev1_id)
        svc.checkout("trade-study")
        svc.update_node("bracket", {"description": "Lightweight bracket"})

        diff = svc.diff("main", "trade-study")
        changed_nodes = {c["node_id"] for c in diff["changes"]}
        assert "bracket" in changed_nodes
        assert "cover" in changed_nodes

        rb = svc.rollback(rev1_id, author="user")
        assert rb["revision"]["design_hash"] == info["design_hash"]

        # External manual edit to spine.yaml auto-syncs into SQLite on next inspect
        yaml_path = project_copy / "spine.yaml"
        yaml_path.write_text(
            yaml_path.read_text(encoding="utf-8").replace(
                "Two parametric plates", "Externally edited plates"
            ),
            encoding="utf-8",
        )
        synced = svc.inspect()
        assert synced["revision_id"] != rb["revision"]["revision_id"]
        assert "Externally edited plates" in synced["project"]["description"]
