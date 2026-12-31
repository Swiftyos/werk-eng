import type { EngineeringMethod } from "@engbench/protocol";

const DEFAULT_RECENT_RUN_LIMIT = 8;
const MAX_RUN_LIMIT = 50;
const DEFAULT_RUNS_SECTION_LIMIT = 20;
const MAX_SUMMARY_ARTIFACTS = 25;
const MAX_ARTIFACTS_SECTION = 100;
const MAX_ISSUES = 30;
const MAX_SUMMARY_ISSUES = 20;
const MAX_DESCRIPTION_CHARS = 180;
const MAX_TOOL_SUMMARY_CHARS = 140;
const MAX_INSTALL_HINT_CHARS = 160;
const MAX_ERROR_CHARS = 500;
const MAX_STDIO_CHARS = 2_000;
const MAX_REQUIREMENT_RESULTS = 40;
const MAX_DFM_FINDINGS = 40;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 20) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function firstSentence(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const match = /^(.{20,}?[.!?])(?:\s|$)/.exec(normalized);
  if (match?.[1] && match[1].length <= maxChars) return match[1];
  return truncateText(normalized, maxChars);
}

function trimHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 40) / 2);
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n… [omitted ${omitted} chars] …\n${text.slice(-half)}`;
}

/** Recursively removes null, undefined, empty arrays, and empty objects. */
function compactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return undefined;
  if (depth > 14) return value;
  if (typeof value === "string") return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const compacted = compactValue(item, depth + 1);
      if (compacted !== undefined) out.push(compacted);
    }
    return out.length > 0 ? out : undefined;
  }
  const out: JsonRecord = {};
  for (const [key, entry] of Object.entries(value)) {
    const compacted = compactValue(entry, depth + 1);
    if (compacted !== undefined) out[key] = compacted;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactRunSummary(run: unknown): JsonRecord | undefined {
  if (!isRecord(run)) return undefined;
  const out: JsonRecord = {};
  for (const key of [
    "run_id",
    "run_type",
    "adapter",
    "status",
    "verification_status",
    "stale",
    "created_at",
  ]) {
    if (run[key] !== undefined && run[key] !== null) {
      out[key] = run[key];
    }
  }
  if (typeof run.error === "string" && run.error.length > 0) {
    out.error = truncateText(run.error, MAX_ERROR_CHARS);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactValidation(
  validation: unknown,
  maxIssues = MAX_SUMMARY_ISSUES,
): JsonRecord | undefined {
  if (!isRecord(validation)) return undefined;
  const issues = Array.isArray(validation.issues) ? validation.issues : [];
  const out: JsonRecord = {
    valid: Boolean(validation.valid),
  };
  if (typeof validation.node_count === "number") {
    out.node_count = validation.node_count;
  }
  if (typeof validation.spine_sha256 === "string") {
    out.spine_sha256 = validation.spine_sha256;
  }
  if (typeof validation.workshop_sha256 === "string") {
    out.workshop_sha256 = validation.workshop_sha256;
  }
  if (typeof validation.workshop_id === "string") {
    out.workshop_id = validation.workshop_id;
  }
  if (typeof validation.fabrication_count === "number") {
    out.fabrication_count = validation.fabrication_count;
  }
  if (typeof validation.instrument_count === "number") {
    out.instrument_count = validation.instrument_count;
  }
  if (issues.length > 0) {
    out.issue_count = issues.length;
    out.issues = issues.slice(0, maxIssues).map((issue) => compactValue(issue));
    if (issues.length > maxIssues) {
      out.omitted_issue_count = issues.length - maxIssues;
    }
  }
  return out;
}

function compactPort(port: unknown): JsonRecord | undefined {
  if (!isRecord(port)) return undefined;
  const out: JsonRecord = {};
  if (typeof port.id === "string") out.id = port.id;
  if (typeof port.kind === "string") out.kind = port.kind;
  if (typeof port.direction === "string") out.direction = port.direction;
  if (isRecord(port.interface) && typeof port.interface.standard === "string") {
    out.standard = port.interface.standard;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactRequirement(req: unknown): JsonRecord | undefined {
  if (!isRecord(req)) return undefined;
  const out: JsonRecord = {};
  if (typeof req.id === "string") out.id = req.id;
  if (typeof req.adapter === "string") out.adapter = req.adapter;
  if (typeof req.metric === "string") out.metric = req.metric;
  if (typeof req.operator === "string") out.operator = req.operator;
  if (req.target !== undefined && req.target !== null) out.target = req.target;
  if (req.tolerance !== undefined && req.tolerance !== null) {
    out.tolerance = req.tolerance;
  }
  if (isRecord(req.verification) && typeof req.verification.status === "string") {
    out.status = req.verification.status;
  }
  if (typeof req.description === "string" && req.description.length > 0) {
    out.description = truncateText(req.description, 120);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactSpineNode(
  node: unknown,
  mode: "summary" | "spine",
): JsonRecord | undefined {
  if (!isRecord(node)) return undefined;
  const out: JsonRecord = {};
  if (typeof node.id === "string") out.id = node.id;
  if (typeof node.kind === "string") out.kind = node.kind;
  if (typeof node.description === "string" && node.description.length > 0) {
    out.description = truncateText(node.description, MAX_DESCRIPTION_CHARS);
  }
  if (isRecord(node.source) && typeof node.source.script === "string") {
    out.source =
      mode === "spine" ? compactValue(node.source) : node.source.script;
  }
  if (isRecord(node.parameters) && Object.keys(node.parameters).length > 0) {
    out.parameters = compactValue(node.parameters);
  }
  if (Array.isArray(node.ports) && node.ports.length > 0) {
    out.ports =
      mode === "spine"
        ? compactValue(node.ports)
        : node.ports.map(compactPort).filter(Boolean);
  }
  if (Array.isArray(node.connections) && node.connections.length > 0) {
    out.connections =
      mode === "spine"
        ? compactValue(node.connections)
        : node.connections.length;
  }
  if (Array.isArray(node.requirements) && node.requirements.length > 0) {
    out.requirements = node.requirements
      .map(compactRequirement)
      .filter(Boolean);
  }
  if (
    isRecord(node.verification) &&
    typeof node.verification.status === "string"
  ) {
    out.verification_status = node.verification.status;
    if (typeof node.verification.last_run_id === "string") {
      out.last_run_id = node.verification.last_run_id;
    }
  }
  if (mode === "spine" && isRecord(node.transform)) {
    const compactedTransform = compactValue(node.transform);
    if (compactedTransform !== undefined) out.transform = compactedTransform;
  }
  if (typeof node.active_variant === "string") {
    out.active_variant = node.active_variant;
  }
  if (Array.isArray(node.children) && node.children.length > 0) {
    const children = node.children
      .map((child) => compactSpineNode(child, mode))
      .filter((child): child is JsonRecord => child !== undefined);
    if (children.length > 0) out.children = children;
  }
  return out;
}

function findNodeById(node: unknown, targetId: string): JsonRecord | undefined {
  if (!isRecord(node)) return undefined;
  if (node.id === targetId) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findNodeById(child, targetId);
      if (found) return found;
    }
  }
  return undefined;
}

function collectNodeIds(node: unknown, ids: string[] = []): string[] {
  if (!isRecord(node)) return ids;
  if (typeof node.id === "string") ids.push(node.id);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectNodeIds(child, ids);
  }
  return ids;
}

function filterArtifacts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => {
    if (typeof item !== "string") return false;
    const base = item.split("/").pop() ?? item;
    return !base.startsWith(".");
  });
}

function clampRunLimit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(MAX_RUN_LIMIT, Math.trunc(value)));
}

function optimizeInspect(raw: JsonRecord, viewArgs: JsonRecord): JsonRecord {
  const looksLikeInspection =
    isRecord(raw.spine) ||
    Array.isArray(raw.runs) ||
    isRecord(raw.validation) ||
    Array.isArray(raw.artifacts);
  if (!looksLikeInspection) {
    return (compactValue(raw) as JsonRecord | undefined) ?? raw;
  }
  const spine = isRecord(raw.spine) ? raw.spine : undefined;
  const root = spine && isRecord(spine.root) ? spine.root : undefined;
  const validation = compactValidation(raw.validation, MAX_SUMMARY_ISSUES);
  const project = isRecord(raw.project)
    ? compactValue({
        name: raw.project.name,
        description:
          typeof raw.project.description === "string"
            ? truncateText(raw.project.description, MAX_DESCRIPTION_CHARS)
            : undefined,
        default_length_unit: raw.project.default_length_unit,
      })
    : undefined;

  const nodeId =
    typeof viewArgs.node_id === "string" && viewArgs.node_id.trim().length > 0
      ? viewArgs.node_id.trim()
      : undefined;
  if (nodeId) {
    const matched = findNodeById(root, nodeId);
    if (!matched) {
      return {
        error: `Node '${nodeId}' not found in spine.`,
        available_node_ids: collectNodeIds(root),
      };
    }
    return {
      ...(project ? { project } : {}),
      ...(validation ? { validation } : {}),
      node: compactValue(matched),
    };
  }

  const section =
    typeof viewArgs.section === "string" ? viewArgs.section : "summary";
  const allRuns = Array.isArray(raw.runs) ? raw.runs : [];
  const artifacts = filterArtifacts(raw.artifacts);

  if (section === "spine") {
    return {
      ...(project ? { project } : {}),
      ...(validation ? { validation } : {}),
      stale: Boolean(raw.stale),
      root: compactSpineNode(root, "spine"),
    };
  }

  if (section === "runs") {
    const limit = clampRunLimit(viewArgs.run_limit, DEFAULT_RUNS_SECTION_LIMIT);
    const recent = allRuns
      .slice(-limit)
      .reverse()
      .map(compactRunSummary)
      .filter(Boolean);
    return {
      total_runs: allRuns.length,
      showing: recent.length,
      latest_build: compactRunSummary(raw.latest_build),
      latest_solver: compactRunSummary(raw.latest_solver),
      runs: recent,
      hint: "Call solver_get_run({ run_id }) for full metrics and artifacts of a specific run.",
    };
  }

  if (section === "artifacts") {
    const listed = artifacts.slice(0, MAX_ARTIFACTS_SECTION);
    return {
      total_artifacts: artifacts.length,
      artifacts: listed,
      ...(artifacts.length > listed.length
        ? { omitted_count: artifacts.length - listed.length }
        : {}),
    };
  }

  // Default: compact summary (~2-5 KB instead of ~470 KB)
  const runLimit = clampRunLimit(viewArgs.run_limit, DEFAULT_RECENT_RUN_LIMIT);
  const recentRuns = allRuns
    .slice(-runLimit)
    .reverse()
    .map(compactRunSummary)
    .filter(Boolean);
  const latestArtifacts = artifacts.filter((p) =>
    p.startsWith("artifacts/latest/"),
  );
  const shownArtifacts = (
    latestArtifacts.length > 0 ? latestArtifacts : artifacts
  ).slice(0, MAX_SUMMARY_ARTIFACTS);

  const out: JsonRecord = {
    ...(project ? { project } : {}),
    ...(validation ? { validation } : {}),
    stale: Boolean(raw.stale),
  };
  const latestBuild = compactRunSummary(raw.latest_build);
  if (latestBuild) out.latest_build = latestBuild;
  const latestSolver = compactRunSummary(raw.latest_solver);
  if (latestSolver) out.latest_solver = latestSolver;
  const compactRoot = compactSpineNode(root, "summary");
  if (compactRoot) out.root = compactRoot;
  out.runs = {
    total: allRuns.length,
    showing: recentRuns.length,
    recent: recentRuns,
  };
  if (artifacts.length > 0) {
    out.artifacts = {
      total: artifacts.length,
      latest: shownArtifacts,
      ...(artifacts.length > shownArtifacts.length
        ? { omitted_count: artifacts.length - shownArtifacts.length }
        : {}),
    };
  }
  if (Array.isArray(raw.hardware_drivers) && raw.hardware_drivers.length > 0) {
    out.hardware_drivers = raw.hardware_drivers;
  }
  out.hint =
    "Use project_inspect({ node_id }) for full single-node detail, section:'runs'|'spine'|'artifacts' for expanded views, or solver_get_run({ run_id }) for full run metrics.";
  return out;
}

function optimizeUpdateNode(
  raw: JsonRecord,
  viewArgs: JsonRecord,
): JsonRecord {
  const spine = isRecord(raw.spine) ? raw.spine : undefined;
  const root = spine && isRecord(spine.root) ? spine.root : undefined;
  const nodeId =
    typeof viewArgs.node_id === "string" ? viewArgs.node_id : undefined;
  const updatedNode = nodeId ? findNodeById(root, nodeId) : undefined;
  const validation = compactValidation(raw.validation, 15);
  return {
    ...(nodeId ? { updated_node_id: nodeId } : {}),
    ...(updatedNode ? { node: compactSpineNode(updatedNode, "summary") } : {}),
    ...(validation ? { validation } : {}),
    stale: Boolean(raw.stale),
  };
}

function optimizeCadListTools(
  raw: JsonRecord,
  viewArgs: JsonRecord,
): JsonRecord {
  const tools = Array.isArray(raw.tools) ? raw.tools : [];
  const meta: JsonRecord = {};
  if (typeof raw.server_version === "string") {
    meta.server_version = raw.server_version;
  }
  if (typeof raw.protocol_version === "string") {
    meta.protocol_version = raw.protocol_version;
  }

  const requestedTool =
    typeof viewArgs.tool_name === "string" && viewArgs.tool_name.trim().length > 0
      ? viewArgs.tool_name.trim()
      : undefined;
  if (requestedTool) {
    const match = tools.find(
      (item) => isRecord(item) && item.name === requestedTool,
    );
    if (match) {
      return {
        ...meta,
        tool: compactValue(match),
      };
    }
    const lower = requestedTool.toLowerCase();
    const suggestions = tools
      .filter(
        (item): item is JsonRecord =>
          isRecord(item) &&
          typeof item.name === "string" &&
          item.name.toLowerCase().includes(lower),
      )
      .map((item) => item.name)
      .slice(0, 12);
    return {
      ...meta,
      error: `CAD MCP tool '${requestedTool}' not found.`,
      ...(suggestions.length > 0
        ? { matching_tools: suggestions }
        : {
            available_tools: tools
              .map((item) => (isRecord(item) ? item.name : undefined))
              .filter(Boolean),
          }),
    };
  }

  const filter =
    typeof viewArgs.filter === "string" && viewArgs.filter.trim().length > 0
      ? viewArgs.filter.trim().toLowerCase()
      : undefined;
  const filtered = filter
    ? tools.filter((item) => {
        if (!isRecord(item)) return false;
        const name = typeof item.name === "string" ? item.name.toLowerCase() : "";
        const desc =
          typeof item.description === "string"
            ? item.description.toLowerCase()
            : "";
        return name.includes(filter) || desc.includes(filter);
      })
    : tools;

  const compactTools = filtered.map((item) => {
    if (!isRecord(item)) return item;
    const schema = isRecord(item.input_schema) ? item.input_schema : undefined;
    const props =
      schema && isRecord(schema.properties) ? Object.keys(schema.properties) : [];
    const required =
      schema && Array.isArray(schema.required)
        ? schema.required.filter((k): k is string => typeof k === "string")
        : [];
    const requiredSet = new Set(required);
    const optional = props.filter((p) => !requiredSet.has(p));
    const entry: JsonRecord = {
      name: item.name,
      summary:
        typeof item.description === "string"
          ? firstSentence(item.description, MAX_TOOL_SUMMARY_CHARS)
          : "",
    };
    if (required.length > 0) entry.required_args = required;
    if (optional.length > 0) entry.optional_args = optional;
    return entry;
  });

  return {
    ...meta,
    total_tools: tools.length,
    returned_tools: compactTools.length,
    tools: compactTools,
    hint: "Call cad_list_tools({ tool_name: '<name>' }) to inspect the full input schema for a specific tool.",
  };
}

function hasReadyRustCapability(adapter: JsonRecord): boolean {
  if (isRecord(adapter.rust) && adapter.rust.ready === true) return true;
  if (Array.isArray(adapter.rust_capabilities)) {
    return adapter.rust_capabilities.some(
      (cap) => isRecord(cap) && cap.ready === true,
    );
  }
  return false;
}

function optimizeProbeAdapters(
  raw: JsonRecord,
  viewArgs: JsonRecord,
): JsonRecord {
  const adapters = Array.isArray(raw.adapters) ? raw.adapters : [];
  const requestedAdapter =
    typeof viewArgs.adapter === "string" && viewArgs.adapter.trim().length > 0
      ? viewArgs.adapter.trim()
      : undefined;

  if (requestedAdapter) {
    const match = adapters.find(
      (item) => isRecord(item) && item.adapter === requestedAdapter,
    );
    if (!match || !isRecord(match)) {
      return {
        error: `Adapter '${requestedAdapter}' not found.`,
        available_adapters: adapters
          .map((item) => (isRecord(item) ? item.adapter : undefined))
          .filter(Boolean),
      };
    }
    const detail: JsonRecord = {};
    for (const [k, v] of Object.entries(match)) {
      if (k === "content_sha256" || k === "docker_digest") continue;
      const compacted = compactValue(v);
      if (compacted !== undefined) detail[k] = compacted;
    }
    return { adapter: detail };
  }

  const availableOnly = viewArgs.available_only === true;
  const filtered = availableOnly
    ? adapters.filter((item) => isRecord(item) && item.available === true)
    : adapters;

  const compactAdapters = filtered.map((item) => {
    if (!isRecord(item)) return item;
    const entry: JsonRecord = {
      adapter: item.adapter,
      domain: item.domain,
      available: Boolean(item.available),
      backend: item.backend,
    };
    if (typeof item.binary_or_package === "string" && item.binary_or_package) {
      entry.binary_or_package = item.binary_or_package;
    }
    if (typeof item.version === "string" && item.version) {
      entry.version = truncateText(item.version, 80);
    }
    if (!item.available) {
      if (typeof item.unavailable_reason === "string" && item.unavailable_reason) {
        entry.unavailable_reason = truncateText(item.unavailable_reason, 160);
      }
      if (typeof item.install_hint === "string" && item.install_hint) {
        entry.install_hint = truncateText(item.install_hint, MAX_INSTALL_HINT_CHARS);
      }
    }
    if (hasReadyRustCapability(item)) {
      entry.rust_ready = true;
    }
    return entry;
  });

  const availableCount = adapters.filter(
    (item) => isRecord(item) && item.available === true,
  ).length;

  return {
    total_adapters: adapters.length,
    available_count: availableCount,
    adapters: compactAdapters,
    hint: "Call solver_probe_adapters({ adapter: '<name>' }) for full backend/Rust capability details of a single adapter.",
  };
}

function compactArtifactList(raw: unknown): unknown {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map((item) => {
      if (typeof item === "string") {
        const base = item.split("/").pop() ?? item;
        return base.startsWith(".") ? undefined : item;
      }
      if (!isRecord(item)) return item;
      const out: JsonRecord = {};
      if (typeof item.path === "string") out.path = item.path;
      if (typeof item.role === "string") out.role = item.role;
      if (typeof item.media_type === "string") out.media_type = item.media_type;
      return Object.keys(out).length > 0 ? out : undefined;
    })
    .filter((item) => item !== undefined);
  return items.length > 0 ? items : undefined;
}

function compactRequirementResults(raw: unknown): unknown {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const statusWeight = (entry: unknown): number => {
    if (!isRecord(entry)) return 3;
    if (entry.status === "fail" || entry.status === "error") return 0;
    if (entry.status === "stale") return 1;
    if (entry.status === "unverified") return 2;
    return 3;
  };
  const sorted = [...raw].sort((a, b) => statusWeight(a) - statusWeight(b));
  const compacted = sorted
    .slice(0, MAX_REQUIREMENT_RESULTS)
    .map((entry) => compactValue(entry));
  if (raw.length <= MAX_REQUIREMENT_RESULTS) return compacted;
  return {
    total: raw.length,
    showing: compacted.length,
    omitted_count: raw.length - compacted.length,
    items: compacted,
  };
}

function optimizeRunLike(raw: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "project_path") continue;
    if (key === "artifacts" || key === "outputs") {
      const compact = compactArtifactList(value);
      if (compact !== undefined) out[key] = compact;
      continue;
    }
    if (key === "requirement_results") {
      const compact = compactRequirementResults(value);
      if (compact !== undefined) out[key] = compact;
      continue;
    }
    if (key === "findings" && Array.isArray(value) && value.length > MAX_DFM_FINDINGS) {
      out.findings = value.slice(0, MAX_DFM_FINDINGS).map((f) => compactValue(f));
      out.omitted_finding_count = value.length - MAX_DFM_FINDINGS;
      continue;
    }
    if ((key === "stdout" || key === "stderr") && typeof value === "string") {
      if (value.trim().length > 0) {
        out[key] = trimHeadTail(value, MAX_STDIO_CHARS);
      }
      continue;
    }
    if (key === "metadata" && isRecord(value)) {
      const meta: JsonRecord = {};
      for (const [mk, mv] of Object.entries(value)) {
        if ((mk === "stdout" || mk === "stderr") && typeof mv === "string") {
          if (mv.trim().length > 0) meta[mk] = trimHeadTail(mv, MAX_STDIO_CHARS);
        } else {
          const compacted = compactValue(mv);
          if (compacted !== undefined) meta[mk] = compacted;
        }
      }
      if (Object.keys(meta).length > 0) out.metadata = meta;
      continue;
    }
    const compacted = compactValue(value);
    if (compacted !== undefined) out[key] = compacted;
  }
  return out;
}

/**
 * Optimizes an engineering RPC tool response for LLM token efficiency while
 * preserving all actionable fields (IDs, validation errors, metrics, statuses,
 * and paths).
 */
export function optimizeEngineeringToolResponse(
  method: EngineeringMethod,
  rawOutput: unknown,
  viewArgs: Record<string, unknown> = {},
): unknown {
  if (!isRecord(rawOutput)) return rawOutput;

  switch (method) {
    case "eng_inspect":
      return optimizeInspect(rawOutput, viewArgs);
    case "eng_update_node":
      return optimizeUpdateNode(rawOutput, viewArgs);
    case "eng_cad_mcp_list_tools":
      return optimizeCadListTools(rawOutput, viewArgs);
    case "eng_probe_adapters":
      return optimizeProbeAdapters(rawOutput, viewArgs);
    case "eng_validate":
    case "eng_validate_workshop":
      return compactValidation(rawOutput, MAX_ISSUES) ?? rawOutput;
    case "eng_run":
    case "eng_get_run":
    case "eng_build":
    case "eng_evaluate_workshop":
      return optimizeRunLike(rawOutput);
    case "eng_write_source":
      // Preserve exact sha256 required for expected_sha256 concurrency checks.
      return compactValue(rawOutput) ?? rawOutput;
    default:
      return compactValue(rawOutput) ?? rawOutput;
  }
}
