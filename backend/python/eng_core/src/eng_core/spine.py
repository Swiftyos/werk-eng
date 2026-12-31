"""Loading, validation, and safe editing of project spine files."""

from __future__ import annotations

import copy
import hashlib
import os
import re
import tempfile
from collections.abc import Iterator, Mapping
from pathlib import Path

import yaml
from pydantic import ValidationError

from .models import (
    PATH_SAFE_ID_PATTERN,
    Node,
    NodeKind,
    Port,
    PortDirection,
    Quantity,
    Spine,
    ValidationIssue,
    ValidationReport,
    VerificationStatus,
)
from .units import as_quantity, convertible

_PATH_SAFE_ID_RE = re.compile(PATH_SAFE_ID_PATTERN)

ALLOWED_CHILDREN: dict[NodeKind, tuple[NodeKind, ...]] = {
    NodeKind.PART: (),
    NodeKind.ASSEMBLY: (NodeKind.PART, NodeKind.ASSEMBLY),
    NodeKind.SYSTEM: (NodeKind.PART, NodeKind.ASSEMBLY, NodeKind.SYSTEM),
    NodeKind.WORKCELL: (
        NodeKind.PART,
        NodeKind.ASSEMBLY,
        NodeKind.SYSTEM,
        NodeKind.WORKCELL,
    ),
    NodeKind.LINE: (
        NodeKind.PART,
        NodeKind.ASSEMBLY,
        NodeKind.SYSTEM,
        NodeKind.WORKCELL,
        NodeKind.LINE,
    ),
    NodeKind.PLANT: (
        NodeKind.PART,
        NodeKind.ASSEMBLY,
        NodeKind.SYSTEM,
        NodeKind.WORKCELL,
        NodeKind.LINE,
        NodeKind.PLANT,
    ),
}


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def spine_path(project_dir: Path) -> Path:
    return project_dir.resolve() / "spine.yaml"


def load_spine(project_dir: Path) -> Spine:
    path = spine_path(project_dir)
    with path.open("r", encoding="utf-8") as stream:
        raw = yaml.safe_load(stream)
    if not isinstance(raw, dict):
        raise ValueError("spine.yaml must contain a mapping")
    return Spine.model_validate(raw)


def dump_spine(spine: Spine) -> str:
    return yaml.safe_dump(
        spine.model_dump(mode="json", exclude_none=True),
        sort_keys=False,
        allow_unicode=True,
    )


def write_spine(project_dir: Path, spine: Spine) -> None:
    """Atomically replace spine.yaml after the caller has validated the edit."""
    path = spine_path(project_dir)
    payload = dump_spine(spine).encode("utf-8")
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            descriptor = -1
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except Exception:
        if descriptor >= 0:
            os.close(descriptor)
        temporary.unlink(missing_ok=True)
        raise


def walk_nodes(
    root: Node, parent: Node | None = None
) -> Iterator[tuple[Node, Node | None]]:
    yield root, parent
    for child in root.children:
        yield from walk_nodes(child, root)


def find_node(root: Node, node_id: str) -> Node | None:
    return next((node for node, _ in walk_nodes(root) if node.id == node_id), None)


def source_scripts(spine: Spine) -> Iterator[tuple[Node, str]]:
    for node, _ in walk_nodes(spine.root):
        if node.source is not None:
            yield node, node.source.script


def _safe_project_file(project_dir: Path, relative: str) -> Path | None:
    root = project_dir.resolve()
    candidate = (root / relative).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        return None
    return candidate


def _validation_error(path: str, message: str) -> ValidationIssue:
    return ValidationIssue(path=path, message=message)


def _validation_warning(path: str, message: str) -> ValidationIssue:
    return ValidationIssue(path=path, message=message, severity="warning")


def _is_quantity_value(value: object) -> bool:
    if isinstance(value, Quantity):
        return True
    return isinstance(value, Mapping) and set(value.keys()) == {"value", "unit"}


def _is_plain_mapping(value: object) -> bool:
    return isinstance(value, Mapping) and not _is_quantity_value(value)


def _deep_merge_parameter(base: object, override: object) -> object:
    if _is_plain_mapping(base) and _is_plain_mapping(override):
        assert isinstance(base, Mapping) and isinstance(override, Mapping)
        merged: dict[str, object] = {
            str(key): copy.deepcopy(item) for key, item in base.items()
        }
        for key, value in override.items():
            key_str = str(key)
            if key_str in merged:
                merged[key_str] = _deep_merge_parameter(merged[key_str], value)
            else:
                merged[key_str] = copy.deepcopy(value)
        return merged
    return copy.deepcopy(override)


def _validate_variant_overrides(
    base: Mapping[str, object],
    overrides: Mapping[str, object],
    path: str,
    variant_id: str,
    issues: list[ValidationIssue],
    prefix: str = "",
) -> None:
    for key, override_value in overrides.items():
        full_key = f"{prefix}.{key}" if prefix else key
        override_path = f"{path}.variants.{variant_id}.{full_key}"
        if key not in base:
            available = ", ".join(sorted(str(k) for k in base)) or "none"
            issues.append(
                _validation_error(
                    path,
                    f"Variant {variant_id!r} overrides unknown parameter {full_key!r} "
                    f"(available base parameters: {available})",
                )
            )
            continue
        base_value = base[key]
        base_is_qty = _is_quantity_value(base_value)
        override_is_qty = _is_quantity_value(override_value)
        if base_is_qty and override_is_qty:
            try:
                as_quantity(base_value)
                as_quantity(override_value)
            except ValueError:
                continue
            if not convertible(override_value, base_value):
                issues.append(
                    _validation_error(
                        override_path,
                        f"Variant {variant_id!r} override for {full_key!r} has incompatible unit dimension",
                    )
                )
        elif base_is_qty != override_is_qty:
            issues.append(
                _validation_error(
                    override_path,
                    f"Variant {variant_id!r} override for {full_key!r} has incompatible quantity type",
                )
            )
        elif _is_plain_mapping(base_value) and _is_plain_mapping(override_value):
            assert isinstance(base_value, Mapping) and isinstance(
                override_value, Mapping
            )
            _validate_variant_overrides(
                base_value,
                override_value,
                path,
                variant_id,
                issues,
                prefix=full_key,
            )
        elif _is_plain_mapping(base_value) != _is_plain_mapping(override_value):
            issues.append(
                _validation_error(
                    override_path,
                    f"Variant {variant_id!r} override for {full_key!r} has incompatible parameter structure",
                )
            )


def _is_ancestor(
    ancestor_id: str, descendant_id: str, parent_by_id: Mapping[str, str | None]
) -> bool:
    current = parent_by_id.get(descendant_id)
    seen: set[str] = set()
    while current is not None and current not in seen:
        if current == ancestor_id:
            return True
        seen.add(current)
        current = parent_by_id.get(current)
    return False


def _validate_port_directions(
    connection_path: str,
    connection_id: str,
    source_node_id: str,
    source_port: Port,
    target_node_id: str,
    target_port: Port,
    parent_by_id: Mapping[str, str | None],
    issues: list[ValidationIssue],
) -> None:
    source_is_ancestor = _is_ancestor(source_node_id, target_node_id, parent_by_id)
    target_is_ancestor = _is_ancestor(target_node_id, source_node_id, parent_by_id)
    if source_is_ancestor:
        if (
            target_port.direction == PortDirection.OUTPUT
            and source_port.direction != PortDirection.BIDIRECTIONAL
        ):
            issues.append(
                _validation_error(
                    connection_path,
                    f"Connection {connection_id!r} cannot delegate {source_port.direction.value} "
                    f"port {source_node_id}.{source_port.id} to output port {target_node_id}.{target_port.id}",
                )
            )
        return
    if target_is_ancestor:
        if (
            source_port.direction == PortDirection.INPUT
            and target_port.direction != PortDirection.BIDIRECTIONAL
        ):
            issues.append(
                _validation_error(
                    connection_path,
                    f"Connection {connection_id!r} cannot delegate input port "
                    f"{source_node_id}.{source_port.id} to {target_port.direction.value} "
                    f"port {target_node_id}.{target_port.id}",
                )
            )
        return
    if source_port.direction == PortDirection.INPUT:
        issues.append(
            _validation_error(
                connection_path,
                f"Connection {connection_id!r} source port {source_node_id}.{source_port.id} "
                "has direction 'input'",
            )
        )
    if target_port.direction == PortDirection.OUTPUT:
        issues.append(
            _validation_error(
                connection_path,
                f"Connection {connection_id!r} target port {target_node_id}.{target_port.id} "
                "has direction 'output'",
            )
        )


def _validate_port_interfaces(
    connection_path: str,
    connection_id: str,
    source_port: Port,
    target_port: Port,
    issues: list[ValidationIssue],
) -> None:
    src_iface = source_port.interface
    tgt_iface = target_port.interface
    if src_iface is None and tgt_iface is None:
        return
    if src_iface is None or tgt_iface is None:
        issues.append(
            _validation_warning(
                connection_path,
                f"Connection {connection_id!r} has an interface declared on only one endpoint",
            )
        )
        return
    if src_iface.standard.strip() != tgt_iface.standard.strip():
        issues.append(
            _validation_error(
                connection_path,
                f"Connection {connection_id!r} connects incompatible interface standards: "
                f"{src_iface.standard!r} and {tgt_iface.standard!r}",
            )
        )
    shared_keys = set(src_iface.metadata).intersection(tgt_iface.metadata)
    for key in sorted(shared_keys):
        src_val = src_iface.metadata[key]
        tgt_val = tgt_iface.metadata[key]
        if _is_quantity_value(src_val) and _is_quantity_value(tgt_val):
            try:
                as_quantity(src_val)
                as_quantity(tgt_val)
            except ValueError:
                continue
            if not convertible(src_val, tgt_val):
                issues.append(
                    _validation_error(
                        f"{connection_path}.interface.{key}",
                        f"Connection {connection_id!r} interface metadata {key!r} has incompatible unit dimensions",
                    )
                )


def _validate_quantity_value(
    value: object, path: str, issues: list[ValidationIssue]
) -> None:
    """Parse every quantity-shaped value, including nested parameter structures."""
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    if isinstance(value, dict):
        if "unit" in value:
            try:
                as_quantity(value)
            except Exception as exc:
                issues.append(_validation_error(path, f"Invalid quantity: {exc}"))
        skip_keys = {"value", "unit"} if "unit" in value else set()
        for key, item in value.items():
            if key not in skip_keys:
                _validate_quantity_value(item, f"{path}.{key}", issues)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _validate_quantity_value(item, f"{path}[{index}]", issues)


def validate_spine(
    spine: Spine, project_dir: Path, spine_hash: str | None = None
) -> ValidationReport:
    """Validate graph semantics in addition to Pydantic's shape validation."""
    issues: list[ValidationIssue] = []
    nodes = list(walk_nodes(spine.root))
    by_id: dict[str, Node] = {}
    parent_by_id: dict[str, str | None] = {}
    requirement_ids: set[str] = set()
    connection_ids: set[str] = set()

    for node, parent in nodes:
        path = f"root.{node.id}"
        if not _PATH_SAFE_ID_RE.fullmatch(node.id):
            issues.append(
                _validation_error(
                    path,
                    f"Node id {node.id!r} must be path-safe and match {PATH_SAFE_ID_PATTERN}",
                )
            )
        if node.id in by_id:
            issues.append(_validation_error(path, f"Duplicate node id {node.id!r}"))
        by_id[node.id] = node
        parent_by_id[node.id] = parent.id if parent is not None else None
        if parent is not None and node.kind not in ALLOWED_CHILDREN[parent.kind]:
            allowed = (
                ", ".join(kind.value for kind in ALLOWED_CHILDREN[parent.kind])
                or "none"
            )
            issues.append(
                _validation_error(
                    path,
                    f"{parent.kind.value} cannot contain {node.kind.value} "
                    f"(allowed child kinds: {allowed})",
                )
            )
        port_ids = [port.id for port in node.ports]
        if len(port_ids) != len(set(port_ids)):
            issues.append(
                _validation_error(path, "Port ids must be unique within a node")
            )
        for port in node.ports:
            if port.interface is not None:
                _validate_quantity_value(
                    port.interface.metadata,
                    f"{path}.ports.{port.id}.interface.metadata",
                    issues,
                )
        variant_ids = [variant.id for variant in node.variants]
        if len(variant_ids) != len(set(variant_ids)):
            issues.append(
                _validation_error(path, "Variant ids must be unique within a node")
            )
        if node.active_variant is not None and node.active_variant not in set(
            variant_ids
        ):
            valid_variants = ", ".join(variant_ids) or "none"
            issues.append(
                _validation_error(
                    f"{path}.active_variant",
                    f"Unknown active_variant {node.active_variant!r} on node {node.id!r} "
                    f"(defined variants: {valid_variants})",
                )
            )
        for name, value in node.parameters.items():
            _validate_quantity_value(value, f"{path}.parameters.{name}", issues)
        for variant in node.variants:
            for key, value in variant.parameter_overrides.items():
                _validate_quantity_value(
                    value, f"{path}.variants.{variant.id}.{key}", issues
                )
            _validate_variant_overrides(
                node.parameters,
                variant.parameter_overrides,
                path,
                variant.id,
                issues,
            )
        for requirement in node.requirements:
            if requirement.id in requirement_ids:
                issues.append(
                    _validation_error(
                        path, f"Duplicate requirement id {requirement.id!r}"
                    )
                )
            requirement_ids.add(requirement.id)
            if requirement.target is not None:
                _validate_quantity_value(
                    requirement.target,
                    f"{path}.requirements.{requirement.id}.target",
                    issues,
                )
            if requirement.tolerance is not None:
                _validate_quantity_value(
                    requirement.tolerance,
                    f"{path}.requirements.{requirement.id}.tolerance",
                    issues,
                )
            status = requirement.verification.status
            if (
                status in {VerificationStatus.PASS, VerificationStatus.FAIL}
                and not requirement.verification.evidence
            ):
                issues.append(
                    _validation_error(
                        path,
                        f"Requirement {requirement.id!r} has {status.value} status without evidence",
                    )
                )
        if (
            node.verification.status
            in {VerificationStatus.PASS, VerificationStatus.FAIL}
            and not node.verification.evidence
        ):
            issues.append(
                _validation_error(
                    path, f"Node {node.id!r} has verification status without evidence"
                )
            )
        if node.source is not None:
            script = _safe_project_file(project_dir, node.source.script)
            if script is None:
                issues.append(
                    _validation_error(
                        path,
                        f"Source script path escapes project directory: {node.source.script}",
                    )
                )
            elif not script.is_file():
                issues.append(
                    _validation_error(
                        path,
                        f"Source script file not found: {node.source.script} "
                        "(create it with eng_write_source)",
                    )
                )
        for connection in node.connections:
            if connection.id in connection_ids:
                issues.append(
                    _validation_error(
                        path, f"Duplicate connection id {connection.id!r}"
                    )
                )
            connection_ids.add(connection.id)
            for label, endpoint in (
                ("source", connection.source),
                ("target", connection.target),
            ):
                endpoint_node = by_id.get(endpoint.node)
                # Connections may point forward, so resolve against the complete list below.
                if endpoint_node is None and endpoint.node not in {
                    n.id for n, _ in nodes
                }:
                    issues.append(
                        _validation_error(
                            path,
                            f"Connection {connection.id!r} has unknown {label} node {endpoint.node!r}",
                        )
                    )

    # Resolve ports after all nodes have been collected, allowing forward references.
    for node, _ in nodes:
        for connection in node.connections:
            connection_path = f"root.{node.id}.{connection.id}"
            if (
                connection.source.node == connection.target.node
                and connection.source.port == connection.target.port
            ):
                issues.append(
                    _validation_error(
                        connection_path,
                        f"Connection {connection.id!r} cannot connect port "
                        f"{connection.source.node}.{connection.source.port} to itself",
                    )
                )
            resolved_ports: dict[str, Port] = {}
            for label, endpoint in (
                ("source", connection.source),
                ("target", connection.target),
            ):
                endpoint_node = by_id.get(endpoint.node)
                if endpoint_node is None:
                    continue
                matched_port: Port | None = next(
                    (
                        candidate
                        for candidate in endpoint_node.ports
                        if candidate.id == endpoint.port
                    ),
                    None,
                )
                if matched_port is None:
                    available_ports = (
                        ", ".join(p.id for p in endpoint_node.ports) or "none"
                    )
                    issues.append(
                        _validation_error(
                            connection_path,
                            f"Unknown {label} port {endpoint.node}.{endpoint.port} "
                            f"(available ports on {endpoint.node!r}: {available_ports})",
                        )
                    )
                elif matched_port.kind != connection.kind:
                    issues.append(
                        _validation_error(
                            connection_path,
                            f"Connection kind {connection.kind.value} does not match port kind {matched_port.kind.value}",
                        )
                    )
                else:
                    resolved_ports[label] = matched_port
            if "source" in resolved_ports and "target" in resolved_ports:
                _validate_port_directions(
                    connection_path,
                    connection.id,
                    connection.source.node,
                    resolved_ports["source"],
                    connection.target.node,
                    resolved_ports["target"],
                    parent_by_id,
                    issues,
                )
                _validate_port_interfaces(
                    connection_path,
                    connection.id,
                    resolved_ports["source"],
                    resolved_ports["target"],
                    issues,
                )

    digest = spine_hash or sha256_bytes(dump_spine(spine).encode("utf-8"))
    return ValidationReport(
        valid=not any(issue.severity == "error" for issue in issues),
        node_count=len(nodes),
        spine_sha256=digest,
        issues=issues,
    )


def validate_project(project_dir: Path) -> tuple[Spine | None, ValidationReport]:
    path = spine_path(project_dir)
    if not path.is_file():
        return None, ValidationReport(
            valid=False,
            node_count=0,
            spine_sha256=sha256_bytes(b""),
            issues=[
                _validation_error(
                    "spine.yaml",
                    f"spine.yaml not found in {project_dir.resolve()} "
                    "(create a project with eng_create_project)",
                )
            ],
        )
    digest = sha256_file(path)
    try:
        spine = load_spine(project_dir)
    except ValidationError as exc:
        issues = [
            _validation_error(
                ".".join(str(part) for part in err["loc"]) or "spine.yaml",
                str(err["msg"]),
            )
            for err in exc.errors(include_url=False)
        ]
        return None, ValidationReport(
            valid=False,
            node_count=0,
            spine_sha256=digest,
            issues=issues or [_validation_error("spine.yaml", str(exc))],
        )
    except (OSError, ValueError, yaml.YAMLError) as exc:
        return None, ValidationReport(
            valid=False,
            node_count=0,
            spine_sha256=digest,
            issues=[_validation_error("spine.yaml", str(exc))],
        )
    return spine, validate_spine(spine, project_dir, digest)


def merged_parameters(node: Node, variant_id: str | None = None) -> dict[str, object]:
    values: dict[str, object] = {
        key: copy.deepcopy(value) for key, value in node.parameters.items()
    }
    selected = variant_id if variant_id is not None else node.active_variant
    if selected is not None:
        variant = next((v for v in node.variants if v.id == selected), None)
        if variant is None:
            raise ValueError(f"Unknown variant {selected!r} on node {node.id!r}")
        for key, override_value in variant.parameter_overrides.items():
            if key in values:
                values[key] = _deep_merge_parameter(values[key], override_value)
            else:
                values[key] = copy.deepcopy(override_value)
    return values


def requirement_rows(spine: Spine) -> list[dict[str, object]]:
    """Create a review view; spine.yaml remains the authoritative requirement store."""
    rows: list[dict[str, object]] = []
    for node, _ in walk_nodes(spine.root):
        for requirement in node.requirements:
            row = requirement.model_dump(mode="json", exclude_none=True)
            row["node_id"] = node.id
            rows.append(row)
    return rows
