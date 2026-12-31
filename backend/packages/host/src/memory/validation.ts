import { isDeepStrictEqual } from "node:util";
import {
  canonicalMemoryRepoRemote,
  HOST_PROTOCOL_VERSION,
  MEMORY_GOAL_TTL_MS,
  MEMORY_MOMENTS,
  memoryScopeKey,
  type MemoryActor,
  type MemoryArtifact,
  type MemoryConfidence,
  type MemoryDetail,
  type MemoryEntryFields,
  type MemoryEvidence,
  type MemoryEvidenceKind,
  type MemoryEntry,
  type MemoryKindField,
  type MemoryMoment,
  type MemoryOrigin,
  type MemoryRevision,
  type MemoryScope,
  type MemoryStatus,
} from "@engbench/protocol/host";

export { memoryScopeKey } from "@engbench/protocol/host";

export const MAX_MEMORY_TEXT = 500;
export const MAX_MEMORY_TOPIC = 60;
export const MAX_MEMORY_DETAILS = 12;
export const MAX_MEMORY_DETAIL_KEY = 40;
export const MAX_MEMORY_DETAIL_VALUE = 200;
export const MAX_MEMORY_EVIDENCE = 20;
export const MAX_MEMORY_SOURCE = 300;
export const MAX_MEMORY_REASON = 1000;
export const MAX_MEMORY_QUERY = 500;
export const MAX_MEMORY_ARTIFACT_NAME = 80;
export const MAX_MEMORY_ARTIFACT_CHARS = 8000;
export const MAX_MEMORY_METADATA_CHARS = 32_768;
export const MAX_MEMORY_LIMIT = 500;
export const DEFAULT_MEMORY_LIMIT = 100;
export const MAX_MEMORY_CUES = 8;
export const MAX_MEMORY_CUE = 40;
export const MAX_MEMORY_LINKS = 20;
export const MAX_MEMORY_LINK = 100;
export const MAX_MEMORY_VISIBILITY = 100;
export const MAX_MEMORY_VISIBILITIES = 50;
export const MAX_MEMORY_AUTHOR_ID = 120;
export const MAX_MEMORY_SOURCE_URL = 500;
export const MAX_MEMORY_SUPERSEDED_BY = 100;

const EVIDENCE_KINDS = new Set<MemoryEvidenceKind>([
  "user-said",
  "command-passed",
  "file-read",
  "transcript",
  "run",
  "other",
]);
const ORIGINS = new Set<MemoryOrigin>(["user", "agent", "tool", "system"]);
const STATUSES = new Set<MemoryStatus>(["active", "stale", "removed"]);
const CONFIDENCE = new Set<MemoryConfidence>(["observed", "inferred"]);
const ENTRY_KINDS = new Set<MemoryKindField>(["fact", "goal"]);
const MOMENTS = new Set<MemoryMoment>(MEMORY_MOMENTS);
const TOPIC = /^[a-z0-9][a-z0-9-]*$/;
const SYSTEM_NAME = /^[a-z0-9][a-z0-9-]*$/;
const ARTIFACT_NAME = /^[\w.-]+$/;

/** The error deliberately identifies only the kind of secret, never its value. */
export class MemorySecretError extends Error {
  constructor(readonly kinds: readonly string[]) {
    super(
      `Not saved: it looks like it contains a secret (${[...kinds].sort().join(", ")}).`,
    );
    this.name = "MemorySecretError";
  }
}

export function cleanMemoryScope(scope: MemoryScope): MemoryScope {
  if (!scope || typeof scope !== "object")
    throw new TypeError("Memory scope is required.");
  if (scope.kind === "user") return { kind: "user" };
  if (scope.kind === "repo") {
    return { kind: "repo", remote: canonicalMemoryRepoRemote(scope.remote) };
  }
  if (scope.kind === "project") {
    return {
      kind: "project",
      projectId: cleanScopeId(scope.projectId, "Project id", 500),
    };
  }
  if (scope.kind === "group") {
    return {
      kind: "group",
      projectId: cleanScopeId(scope.projectId, "Group project id", 500),
      groupId: cleanScopeId(scope.groupId, "Group id", 200),
    };
  }
  if (scope.kind === "system") {
    const name = cleanString(scope.name, "System scope name", 60);
    if (!SYSTEM_NAME.test(name)) {
      throw new TypeError(
        "System scope names are lowercase words joined by -.",
      );
    }
    return { kind: "system", name };
  }
  if (scope.kind === "team" || scope.kind === "org") {
    const label = scope.kind === "team" ? "Team" : "Org";
    const id = cleanString(
      scope.kind === "team" ? scope.teamId : scope.orgId,
      label + " id",
      80,
    );
    if (!SYSTEM_NAME.test(id))
      throw new TypeError(label + " ids are lowercase words joined by -.");
    return scope.kind === "team"
      ? { kind: "team", teamId: id }
      : { kind: "org", orgId: id };
  }
  throw new TypeError("Unsupported memory scope.");
}

export function cleanMemoryOrigin(origin: MemoryOrigin): MemoryOrigin {
  if (!ORIGINS.has(origin)) throw new TypeError("Unsupported memory origin.");
  return origin;
}

export function cleanMemoryStatus(status: MemoryStatus): MemoryStatus {
  if (!STATUSES.has(status)) throw new TypeError("Unsupported memory status.");
  return status;
}

export function cleanMemoryActor(actor: MemoryActor): MemoryActor {
  const value = cleanString(actor, "Memory actor", 200);
  if (
    value !== "user" &&
    value !== "system" &&
    !/^thread:.+/.test(value) &&
    !/^agent:.+/.test(value)
  ) {
    throw new TypeError("Unsupported memory actor.");
  }
  return value as MemoryActor;
}

/** Derive entry provenance only from an authenticated/internal memory actor. */
export function memoryOriginForActor(actor: MemoryActor): MemoryOrigin {
  const cleaned = cleanMemoryActor(actor);
  return cleaned === "user" || cleaned === "system" ? cleaned : "agent";
}

export function cleanMemoryReason(
  reason: string | undefined,
): string | undefined {
  if (reason === undefined) return undefined;
  return cleanString(reason, "Memory reason", MAX_MEMORY_REASON, true);
}

export function cleanMemorySource(
  source: string | undefined,
): string | undefined {
  if (source === undefined) return undefined;
  return cleanString(source, "Memory source", MAX_MEMORY_SOURCE);
}

export function cleanMemoryProjectPath(projectPath: string): string {
  const value = cleanString(projectPath, "Project path", 4096);
  if (value.includes("\0"))
    throw new TypeError("Project path contains a NUL byte.");
  return value;
}

export function cleanMemoryId(id: string, label = "Memory id"): string {
  return cleanString(id, label, 200);
}

export function cleanMemoryLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_MEMORY_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMORY_LIMIT) {
    throw new TypeError(
      `Memory limit must be an integer from 1 to ${MAX_MEMORY_LIMIT}.`,
    );
  }
  return limit;
}

export function cleanMemoryQuery(query: string | undefined): string {
  if (query === undefined) return "";
  return cleanString(query, "Memory query", MAX_MEMORY_QUERY, true)
    .normalize("NFKC")
    .toLowerCase();
}

export function memoryQueryTokens(query: string): string[] {
  return cleanMemoryQuery(query).split(/\s+/).filter(Boolean);
}

export function cleanMemoryDetails(
  details: readonly MemoryDetail[] | undefined,
): MemoryDetail[] | undefined {
  if (details === undefined) return undefined;
  if (!Array.isArray(details) || details.length > MAX_MEMORY_DETAILS) {
    throw new TypeError(
      `Memory details must be an array of at most ${MAX_MEMORY_DETAILS} items.`,
    );
  }
  return details.map((detail) => {
    if (!detail || typeof detail !== "object")
      throw new TypeError("Invalid memory detail.");
    return {
      key: cleanString(detail.key, "Memory detail key", MAX_MEMORY_DETAIL_KEY),
      value: cleanString(
        detail.value,
        "Memory detail value",
        MAX_MEMORY_DETAIL_VALUE,
      ),
    };
  });
}

export function cleanMemoryEvidence(
  evidence: readonly MemoryEvidence[] | undefined,
): MemoryEvidence[] | undefined {
  if (evidence === undefined) return undefined;
  if (!Array.isArray(evidence) || evidence.length > MAX_MEMORY_EVIDENCE) {
    throw new TypeError(
      `Memory evidence must be an array of at most ${MAX_MEMORY_EVIDENCE} items.`,
    );
  }
  return evidence.map((item) => {
    if (!item || typeof item !== "object" || !EVIDENCE_KINDS.has(item.kind)) {
      throw new TypeError("Invalid memory evidence kind.");
    }
    const cleaned: MemoryEvidence = {
      kind: item.kind,
      source: cleanString(
        item.source,
        "Memory evidence source",
        MAX_MEMORY_SOURCE,
      ),
    };
    if (item.note !== undefined)
      cleaned.note = cleanString(item.note, "Memory evidence note", 200, true);
    if (item.threadId !== undefined)
      cleaned.threadId = cleanString(item.threadId, "Memory thread id", 200);
    if (item.runId !== undefined)
      cleaned.runId = cleanString(item.runId, "Memory run id", 200);
    if (item.turn !== undefined) {
      if (!Number.isInteger(item.turn) || item.turn < 1)
        throw new TypeError("Invalid memory evidence turn.");
      cleaned.turn = item.turn;
    }
    if (item.at !== undefined) {
      if (!Number.isFinite(item.at) || item.at < 0)
        throw new TypeError("Invalid memory evidence timestamp.");
      cleaned.at = Math.floor(item.at);
    }
    return cleaned;
  });
}

export function cleanMemoryVisibilities(
  visibilities: readonly string[] | undefined,
): string[] | undefined {
  if (visibilities === undefined) return undefined;
  if (
    !Array.isArray(visibilities) ||
    visibilities.length > MAX_MEMORY_VISIBILITIES
  ) {
    throw new TypeError(
      `Memory visibilities must be an array of at most ${MAX_MEMORY_VISIBILITIES} items.`,
    );
  }
  return visibilities.map((value) =>
    cleanString(value, "Memory visibility", MAX_MEMORY_VISIBILITY),
  );
}

export function cleanMemoryMoments(
  moments: readonly MemoryMoment[] | undefined,
): MemoryMoment[] | undefined {
  if (moments === undefined) return undefined;
  if (
    !Array.isArray(moments) ||
    moments.length > MEMORY_MOMENTS.length ||
    moments.some((moment) => !MOMENTS.has(moment))
  ) {
    throw new TypeError(
      "Memory moments contain an unsupported value or too many items.",
    );
  }
  return [...new Set(moments)];
}

function cleanMemoryTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(label + " must be a positive integer timestamp.");
  }
  return value;
}

function cleanMemoryLinks(
  links: readonly string[] | undefined,
): string[] | undefined {
  if (links === undefined) return undefined;
  if (!Array.isArray(links) || links.length > MAX_MEMORY_LINKS) {
    throw new TypeError(
      `Memory links must be an array of at most ${MAX_MEMORY_LINKS} items.`,
    );
  }
  return links.map((link) => cleanString(link, "Memory link", MAX_MEMORY_LINK));
}

function cleanMemoryCues(
  cues: readonly string[] | undefined,
): string[] | undefined {
  if (cues === undefined) return undefined;
  if (!Array.isArray(cues) || cues.length > MAX_MEMORY_CUES) {
    throw new TypeError(
      `Memory cues must be an array of at most ${MAX_MEMORY_CUES} items.`,
    );
  }
  return cues.map((cue) => {
    const cleaned = cleanString(
      cue,
      "Memory cue",
      MAX_MEMORY_CUE,
    ).toLowerCase();
    if (cleaned.length < 2 || cleaned.length > MAX_MEMORY_CUE) {
      throw new TypeError(
        `Memory cues must contain 2 to ${MAX_MEMORY_CUE} characters.`,
      );
    }
    return cleaned;
  });
}

export function cleanMemoryArtifact(
  artifact: MemoryArtifact | undefined,
): MemoryArtifact | undefined {
  if (artifact === undefined) return undefined;
  if (
    !artifact ||
    typeof artifact !== "object" ||
    Array.isArray(artifact) ||
    typeof artifact.name !== "string" ||
    typeof artifact.body !== "string"
  ) {
    throw new TypeError(
      "Memory artifact must be an object with name and body.",
    );
  }
  const name = cleanString(
    artifact.name,
    "Memory artifact name",
    MAX_MEMORY_ARTIFACT_NAME,
  );
  if (!ARTIFACT_NAME.test(name))
    throw new TypeError("Memory artifact has an invalid file name.");
  if (!artifact.body || artifact.body.length > MAX_MEMORY_ARTIFACT_CHARS) {
    throw new TypeError(
      `Memory artifact body must contain 1 to ${MAX_MEMORY_ARTIFACT_CHARS} characters.`,
    );
  }
  return { name, body: artifact.body };
}

/**
 * Validate and clone the mutable fields. Unknown runtime properties are ignored so they
 * cannot overwrite ids, revisions, timestamps, or the protocol version.
 */
export function cleanMemoryFields(
  fields: Partial<MemoryEntryFields>,
): Partial<MemoryEntryFields> {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new TypeError("Memory fields are required.");
  }
  const cleaned: Partial<MemoryEntryFields> = {};
  if (fields.scope !== undefined)
    cleaned.scope = cleanMemoryScope(fields.scope);
  if (fields.topic !== undefined) {
    const topic = cleanString(fields.topic, "Memory topic", MAX_MEMORY_TOPIC);
    if (!TOPIC.test(topic))
      throw new TypeError("Topics are lowercase words joined by -.");
    cleaned.topic = topic;
  }
  if (fields.text !== undefined)
    cleaned.text = cleanString(fields.text, "Memory text", MAX_MEMORY_TEXT);
  if (fields.details !== undefined)
    cleaned.details = cleanMemoryDetails(fields.details);
  if (fields.evidence !== undefined)
    cleaned.evidence = cleanMemoryEvidence(fields.evidence);
  if (fields.origin !== undefined)
    cleaned.origin = cleanMemoryOrigin(fields.origin);
  if (fields.status !== undefined)
    cleaned.status = cleanMemoryStatus(fields.status);
  if (fields.source !== undefined)
    cleaned.source = cleanMemorySource(fields.source);
  if (fields.metadata !== undefined)
    cleaned.metadata = cleanMemoryMetadata(fields.metadata);
  if (fields.confidence !== undefined) {
    if (!CONFIDENCE.has(fields.confidence))
      throw new TypeError("Unsupported memory confidence.");
    cleaned.confidence = fields.confidence;
  }
  if (fields.pinned !== undefined) {
    if (typeof fields.pinned !== "boolean")
      throw new TypeError("Memory pinned must be boolean.");
    cleaned.pinned = fields.pinned;
  }
  if (fields.expires !== undefined)
    cleaned.expires = cleanMemoryTimestamp(fields.expires, "Memory expiry");
  if (fields.links !== undefined)
    cleaned.links = cleanMemoryLinks(fields.links);
  if (fields.kind !== undefined) {
    if (!ENTRY_KINDS.has(fields.kind))
      throw new TypeError("Unsupported memory entry kind.");
    cleaned.kind = fields.kind;
  }
  if (fields.visibility !== undefined) {
    cleaned.visibility = cleanString(
      fields.visibility,
      "Memory visibility",
      MAX_MEMORY_VISIBILITY,
    );
  }
  if (fields.authorId !== undefined) {
    cleaned.authorId = cleanString(
      fields.authorId,
      "Memory author id",
      MAX_MEMORY_AUTHOR_ID,
    );
  }
  if (fields.sourceUrl !== undefined) {
    cleaned.sourceUrl = cleanString(
      fields.sourceUrl,
      "Memory source URL",
      MAX_MEMORY_SOURCE_URL,
    );
  }
  if (fields.occurredAt !== undefined) {
    cleaned.occurredAt = cleanMemoryTimestamp(
      fields.occurredAt,
      "Memory occurredAt",
    );
  }
  if (fields.supersededBy !== undefined) {
    cleaned.supersededBy = cleanString(
      fields.supersededBy,
      "Memory supersededBy",
      MAX_MEMORY_SUPERSEDED_BY,
    );
  }
  if (fields.cues !== undefined) cleaned.cues = cleanMemoryCues(fields.cues);
  if (fields.when !== undefined) cleaned.when = cleanMemoryMoments(fields.when);
  if (fields.artifact !== undefined)
    cleaned.artifact = cleanMemoryArtifact(fields.artifact);
  return cleaned;
}

const OUTSIDE_MEMORY_WRITE_ERROR =
  "Outside/tool-originated memory requires propose() and explicit approval; it was not saved.";

/** Source fields which carry outside-content provenance into a memory entry. */
export function memoryProvenanceSources(
  value:
    | {
        source?: string;
        sourceUrl?: string;
        evidence?: Array<{ source: string }>;
      }
    | undefined,
): string[] {
  if (!value) return [];
  return [
    value.source,
    value.sourceUrl,
    ...(value.evidence ?? []).map((evidence) => evidence.source),
  ].filter((source): source is string => source !== undefined);
}

/** Shared direct-write policy for applies and historical restores. */
export function assertDirectMemoryWriteAllowed(
  origins: readonly (MemoryOrigin | undefined)[],
  sources: readonly (string | undefined)[],
): void {
  if (
    origins.includes("tool") ||
    sources.some(
      (source) => source !== undefined && /^(?:mcp|web):/i.test(source),
    )
  ) {
    throw new TypeError(OUTSIDE_MEMORY_WRITE_ERROR);
  }
}

export function assertDirectMemoryRestoreAllowed(
  current: MemoryEntry,
  restored: MemoryEntry | null,
): void {
  const entries = restored ? [current, restored] : [current];
  assertDirectMemoryWriteAllowed(
    entries.map((entry) => entry.origin),
    entries.flatMap((entry) => memoryProvenanceSources(entry)),
  );
}

/** Revalidate every mutable field and all identity fields in an immutable snapshot. */
export function cleanMemoryHistoryEntry(value: MemoryEntry): MemoryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Memory history entry is required.");
  }
  if (value.version !== HOST_PROTOCOL_VERSION) {
    throw new Error("Unsupported memory history entry protocol version.");
  }
  const fields = cleanMemoryFields(value);
  if (!fields.scope || !fields.topic || !fields.text || !fields.origin) {
    throw new TypeError(
      "Memory history entry requires scope, topic, text, and origin.",
    );
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) {
    throw new TypeError(
      "Memory history entry revision must be a positive integer.",
    );
  }
  return {
    ...fields,
    version: value.version,
    id: cleanMemoryId(value.id, "Memory entry id"),
    details: fields.details ?? [],
    evidence: fields.evidence ?? [],
    createdAt: cleanMemoryTimestamp(value.createdAt, "Memory entry createdAt"),
    updatedAt: cleanMemoryTimestamp(value.updatedAt, "Memory entry updatedAt"),
    revision: value.revision,
    status: cleanMemoryStatus(value.status),
  } as MemoryEntry;
}

/**
 * Clean and authenticate the shape of an entry's append-only chain. Besides preventing
 * forged restore targets, the adjacent before/after checks detect rewritten history.
 */
export function cleanMemoryHistory(
  records: readonly MemoryRevision[],
  entryId: string,
): MemoryRevision[] {
  const id = cleanMemoryId(entryId, "Memory entry id");
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("Memory entry history not found.");
  }
  const sorted = [...records].sort(
    (a, b) => a.revision - b.revision || a.id.localeCompare(b.id),
  );
  const cleaned: MemoryRevision[] = [];
  const ids = new Set<string>();
  let previous: MemoryEntry | null = null;
  for (let index = 0; index < sorted.length; index++) {
    const record = sorted[index]!;
    const revision = index + 1;
    if (
      !record ||
      typeof record !== "object" ||
      record.version !== HOST_PROTOCOL_VERSION
    ) {
      throw new Error("Unsupported memory history revision protocol version.");
    }
    if (record.revision !== revision) {
      throw new Error(
        "Memory history revisions must be contiguous and start at 1.",
      );
    }
    const recordId = cleanMemoryId(record.id, "Memory revision id");
    if (ids.has(recordId))
      throw new Error("Duplicate memory history revision id.");
    ids.add(recordId);
    if (cleanMemoryId(record.entryId, "Memory history entry id") !== id) {
      throw new Error("Memory history entry id mismatch.");
    }
    const before =
      record.before === null ? null : cleanMemoryHistoryEntry(record.before);
    const after =
      record.after === null ? null : cleanMemoryHistoryEntry(record.after);
    if (!after || after.id !== id || after.revision !== revision) {
      throw new Error(
        "Memory history after-state does not match its revision.",
      );
    }
    if (before && before.id !== id)
      throw new Error("Memory history entry id mismatch.");
    if (revision === 1 ? before !== null : !before) {
      throw new Error(
        "Memory history before-state does not match its revision.",
      );
    }
    if (before && (!previous || !isDeepStrictEqual(before, previous))) {
      throw new Error("Memory history before/after chain is not immutable.");
    }
    const reason = cleanMemoryReason(record.reason);
    cleaned.push({
      version: record.version,
      id: recordId,
      entryId: id,
      revision,
      before,
      after,
      actor: cleanMemoryActor(record.actor),
      ...(reason !== undefined ? { reason } : {}),
      createdAt: cleanMemoryTimestamp(
        record.createdAt,
        "Memory revision createdAt",
      ),
    });
    previous = after;
  }
  return cleaned;
}

export function assertMemoryHistoryCurrent(
  history: readonly MemoryRevision[],
  value: MemoryEntry,
): MemoryEntry {
  const current = cleanMemoryHistoryEntry(value);
  const latest = history.at(-1);
  const latestAfter = latest?.after
    ? cleanMemoryHistoryEntry(latest.after)
    : null;
  if (!latestAfter || !isDeepStrictEqual(latestAfter, current)) {
    throw new Error(
      "Memory entry does not match its latest immutable history state.",
    );
  }
  return current;
}

export interface MemoryRestorePolicyOptions {
  now: number;
  knownSecrets?: Iterable<string>;
}

/** Apply the direct-write provenance, secret, status, supersession, and expiry policy. */
export function assertMemoryRestoreAllowed(
  currentValue: MemoryEntry,
  restoredValue: MemoryEntry,
  options: MemoryRestorePolicyOptions,
): { current: MemoryEntry; restored: MemoryEntry } {
  const current = cleanMemoryHistoryEntry(currentValue);
  const restored = cleanMemoryHistoryEntry(restoredValue);
  const now = cleanRestoreTimestamp(options.now);
  assertNoMemorySecrets({ current, restored }, options.knownSecrets);
  assertDirectMemoryRestoreAllowed(current, restored);
  if (
    current.id !== restored.id ||
    memoryScopeKey(current.scope) !== memoryScopeKey(restored.scope)
  ) {
    throw new Error("Memory restore cannot change entry identity or scope.");
  }
  if (current.createdAt !== restored.createdAt) {
    throw new Error("Memory restore cannot change entry creation time.");
  }
  assertCurrentRestoreTarget(current, now);
  if (restored.status === "removed") {
    throw new Error("Removed memory history states cannot be restored.");
  }
  if (restored.status !== "active") {
    throw new Error("Only active memory history states can be restored.");
  }
  if (restored.supersededBy !== undefined) {
    throw new Error("Superseded memory content cannot be resurrected.");
  }
  // Legacy goals derived expiry from updatedAt. Restoring one would otherwise restart
  // that TTL at the restore time, so fail closed unless the original expiry is explicit.
  if (restored.kind === "goal" && restored.expires === undefined) {
    throw new Error(
      "Legacy goal history without an explicit expiry cannot be restored.",
    );
  }
  const expiry = memoryExpiry(restored);
  if (expiry !== undefined && expiry <= now) {
    throw new Error("Expired memory content cannot be restored.");
  }
  return { current, restored };
}

/** Undoing an add removes content; it never restores the null before-state. */
export function assertMemoryRemovalAllowed(
  currentValue: MemoryEntry,
  options: MemoryRestorePolicyOptions,
): MemoryEntry {
  const current = cleanMemoryHistoryEntry(currentValue);
  assertNoMemorySecrets(current, options.knownSecrets);
  assertDirectMemoryRestoreAllowed(current, null);
  if (current.status === "removed")
    throw new Error("Memory entry is already removed.");
  cleanRestoreTimestamp(options.now);
  return current;
}

function assertCurrentRestoreTarget(current: MemoryEntry, now: number): void {
  if (current.status === "removed")
    throw new Error("Removed memory entries cannot be restored.");
  if (current.supersededBy !== undefined) {
    throw new Error("Superseded memory content cannot be resurrected.");
  }
  const expiry = memoryExpiry(current);
  if (expiry !== undefined && expiry <= now) {
    throw new Error("Expired memory content cannot be restored.");
  }
}

function memoryExpiry(entry: MemoryEntry): number | undefined {
  const expiry =
    entry.expires ??
    (entry.kind === "goal" ? entry.updatedAt + MEMORY_GOAL_TTL_MS : undefined);
  if (expiry !== undefined && !Number.isSafeInteger(expiry)) {
    throw new TypeError("Memory expiry exceeds the supported timestamp range.");
  }
  return expiry;
}

function cleanRestoreTimestamp(value: number): number {
  if (!Number.isFinite(value) || value < 0)
    throw new Error("Memory restore clock is invalid.");
  return Math.floor(value);
}

export function cleanMemoryMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new TypeError("Memory metadata must be an object.");
  }
  const cleaned = cloneMetadata(metadata, "metadata", 0) as Record<
    string,
    unknown
  >;
  let serialized: string;
  try {
    serialized = JSON.stringify(cleaned);
  } catch {
    throw new TypeError("Memory metadata must be JSON-serializable.");
  }
  if (serialized.length > MAX_MEMORY_METADATA_CHARS) {
    throw new TypeError(
      `Memory metadata exceeds ${MAX_MEMORY_METADATA_CHARS} characters.`,
    );
  }
  validateArtifactMetadata(cleaned);
  return cleaned;
}

function cloneMetadata(value: unknown, label: string, depth: number): unknown {
  if (depth > 8) throw new TypeError("Memory metadata is nested too deeply.");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > MAX_MEMORY_ARTIFACT_CHARS) {
      throw new TypeError(
        `${label} exceeds ${MAX_MEMORY_ARTIFACT_CHARS} characters.`,
      );
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError(`${label} must be finite.`);
    return value;
  }
  if (
    value === undefined ||
    typeof value === "bigint" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    throw new TypeError(`${label} must contain only JSON values.`);
  }
  if (Array.isArray(value)) {
    if (value.length > 50) throw new TypeError(`${label} has too many items.`);
    return value.map((item, index) =>
      cloneMetadata(item, `${label}[${index}]`, depth + 1),
    );
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${label} must be a plain object.`);
    }
    const entries = Object.entries(value);
    if (entries.length > 50) throw new TypeError(`${label} has too many keys.`);
    const result: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const [key, item] of entries) {
      if (!key || key.length > MAX_MEMORY_ARTIFACT_NAME) {
        throw new TypeError(`${label} contains an invalid key size.`);
      }
      result[key] = cloneMetadata(item, `${label}.${key}`, depth + 1);
    }
    return result;
  }
  throw new TypeError(`${label} must contain only JSON values.`);
}

function validateArtifactMetadata(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) validateArtifactMetadata(item);
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.artifact !== undefined)
    validateArtifact(record.artifact, "Memory artifact");
  if (record.artifacts !== undefined) {
    if (!Array.isArray(record.artifacts) || record.artifacts.length > 4) {
      throw new TypeError(
        "Memory artifacts must be an array of at most 4 items.",
      );
    }
    record.artifacts.forEach((artifact, index) =>
      validateArtifact(artifact, `Memory artifact ${index}`),
    );
  }
  // Also recognize artifact-shaped objects nested under host-specific metadata keys.
  if (Object.hasOwn(record, "body") && Object.hasOwn(record, "name")) {
    validateArtifact(record, "Memory artifact metadata");
  }
  for (const [key, item] of Object.entries(record)) {
    if (key !== "artifact" && key !== "artifacts")
      validateArtifactMetadata(item);
  }
}

function validateArtifact(value: unknown, label: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object with name and body.`);
  }
  const artifact = value as Record<string, unknown>;
  if (typeof artifact.name !== "string" || typeof artifact.body !== "string") {
    throw new TypeError(`${label} must have string name and body fields.`);
  }
  const name = artifact.name.trim();
  if (
    !name ||
    name.length > MAX_MEMORY_ARTIFACT_NAME ||
    !ARTIFACT_NAME.test(name)
  ) {
    throw new TypeError(`${label} has an invalid file name.`);
  }
  if (!artifact.body || artifact.body.length > MAX_MEMORY_ARTIFACT_CHARS) {
    throw new TypeError(
      `${label} body must contain 1 to ${MAX_MEMORY_ARTIFACT_CHARS} characters.`,
    );
  }
}

function cleanScopeId(value: string, label: string, maximum: number): string {
  const cleaned = cleanString(value, label, maximum);
  if (cleaned.includes(String.fromCharCode(0)))
    throw new TypeError(label + " contains a NUL byte.");
  return cleaned;
}

function cleanString(
  value: string,
  label: string,
  maximum: number,
  allowEmpty = false,
): string {
  if (typeof value !== "string")
    throw new TypeError(`${label} must be a string.`);
  const cleaned = value.trim();
  if ((!allowEmpty && !cleaned) || cleaned.length > maximum) {
    throw new TypeError(
      `${label} must contain ${allowEmpty ? "at most" : "1 to"} ${maximum} characters.`,
    );
  }
  return cleaned;
}

interface SecretPattern {
  kind: string;
  pattern: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: "private-key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  },
  {
    kind: "api-key",
    pattern:
      /\b(?:api[_-]?key|apikey|secret[_-]?key)\b\s*["']?\s*[:=]\s*(["']?)([^\s,;"'}]+)\1/gi,
  },
  {
    kind: "api-token",
    pattern:
      /\b(?:access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|token)\b\s*["']?\s*[:=]\s*(["']?)([^\s,;"'}]+)\1/gi,
  },
  {
    kind: "client-secret",
    pattern:
      /\b(?:client[_-]?secret|secret)\b\s*["']?\s*[:=]\s*(["']?)([^\s,;"'}]+)\1/gi,
  },
  {
    kind: "password",
    pattern:
      /\b(?:password|passwd|pwd)\b\s*["']?\s*[:=]\s*(["']?)([^\s,;"'}]+)\1/gi,
  },
];

/** Scan all persisted strings, including key/value metadata and artifact bodies. */
export function assertNoMemorySecrets(
  value: unknown,
  knownSecrets: Iterable<string> = [],
): void {
  const kinds = new Set<string>();
  const secrets = [...knownSecrets].filter(
    (secret) => typeof secret === "string" && secret.length > 0,
  );
  const seen = new Set<object>();

  const scanString = (text: string) => {
    for (const { kind, pattern } of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        const candidate = match[2] ?? "";
        if (
          !/^(?:redacted|undefined|null|none|\*+|x+|<[^>]+>|\$\{[^}]+\})$/i.test(
            candidate,
          )
        ) {
          kinds.add(kind);
        }
        if (match[0].length === 0) pattern.lastIndex++;
      }
    }
    if (text.includes("-----BEGIN") && /PRIVATE KEY-----/.test(text))
      kinds.add("private-key");
    if (secrets.some((secret) => text.includes(secret)))
      kinds.add("known-secret");
  };

  const visit = (current: unknown) => {
    if (typeof current === "string") {
      scanString(current);
      return;
    }
    if (!current || typeof current !== "object" || seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    for (const [key, item] of Object.entries(current)) {
      scanString(key);
      if (typeof item === "string") scanString(`${key}: ${item}`);
      visit(item);
    }
  };

  visit(value);
  if (kinds.size > 0) throw new MemorySecretError([...kinds]);
}
