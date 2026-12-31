import type {
  MemoryApplyInput,
  MemoryListInput,
  MemoryProposalDecisionInput,
  MemoryRecallOptions,
  MemoryRememberOptions,
} from "@engbench/core";
import {
  memoryScopeKey,
  type MemoryActor,
  type MemoryChange,
  type MemoryEntry,
  type MemoryEntryFields,
  type MemoryOrigin,
  type MemoryProposal,
  type MemoryProposalInput,
  type MemoryScope,
  type MemoryStatus,
} from "@engbench/protocol/host";
import {
  assertDirectMemoryWriteAllowed,
  cleanMemoryEvidence,
  cleanMemoryFields,
  cleanMemoryId,
  cleanMemoryMoments,
  cleanMemoryOrigin,
  cleanMemoryProjectPath,
  cleanMemoryQuery,
  cleanMemoryReason,
  cleanMemoryScope,
  cleanMemorySource,
  cleanMemoryStatus,
  cleanMemoryVisibilities,
  memoryOriginForActor,
  memoryProvenanceSources,
} from "../memory/validation";
import {
  optionalBoolean,
  optionalInteger,
  optionalString,
  requiredBoolean,
  requiredRecord,
  requiredString,
  requiredText,
  type HostParams,
} from "./validation";

export interface MemoryRememberWireInput {
  text: string;
  projectPath: string;
  options: MemoryRememberOptions;
}

export interface MemoryRecallWireInput {
  query: string;
  projectPath: string;
  options: MemoryRecallOptions;
}

export type MemoryApplyWireInput = Omit<MemoryApplyInput, "actor">;
export type MemoryProposalDecisionWireInput = Omit<
  MemoryProposalDecisionInput,
  "actor"
>;

export interface AuthenticatedMemoryActor {
  id: string;
  memoryActor: MemoryActor;
}

export function cleanWireMemoryScope(value: unknown): MemoryScope {
  return cleanMemoryScope(value as MemoryScope);
}

export function cleanWireMemoryScopes(
  value: unknown,
): MemoryScope[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) {
    throw new TypeError("Memory scopes must be an array of at most 50 items.");
  }
  const seen = new Set<string>();
  const scopes: MemoryScope[] = [];
  for (const item of value) {
    const scope = cleanWireMemoryScope(item);
    const key = memoryScopeKey(scope);
    if (!seen.has(key)) {
      seen.add(key);
      scopes.push(scope);
    }
  }
  return scopes;
}

export function cleanWireMemoryId(value: unknown, label = "Memory id"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(label + " must be a non-empty string.");
  }
  return cleanMemoryId(value, label);
}

export function validateMemoryRecall(
  params: HostParams,
): MemoryRecallWireInput {
  const query = cleanMemoryQuery(requiredText(params, "query"));
  const projectPath = cleanMemoryProjectPath(
    requiredString(params, "projectPath"),
  );
  const options: MemoryRecallOptions = {
    scopes: cleanWireMemoryScopes(params.scopes),
    limit: optionalInteger(params, "limit", { min: 1, max: 500 }),
    includeStale: optionalBoolean(params, "includeStale"),
    visibilities: cleanMemoryVisibilities(
      params.visibilities as string[] | undefined,
    ),
    moments: cleanMemoryMoments(
      params.moments as MemoryRecallOptions["moments"],
    ),
  };
  return { query, projectPath, options };
}

export function validateMemoryList(params: HostParams): MemoryListInput {
  const topic =
    params.topic === undefined
      ? undefined
      : cleanMemoryFields({ topic: optionalString(params, "topic") as string })
          .topic;
  const query =
    params.query === undefined
      ? undefined
      : cleanMemoryQuery(optionalString(params, "query") as string);
  const status =
    params.status === undefined
      ? undefined
      : cleanMemoryStatus(optionalString(params, "status") as MemoryStatus);
  return {
    scopes: cleanWireMemoryScopes(params.scopes),
    scope:
      params.scope === undefined
        ? undefined
        : cleanWireMemoryScope(params.scope),
    topic,
    query,
    status,
    limit: optionalInteger(params, "limit", { min: 1, max: 500 }),
    visibilities: cleanMemoryVisibilities(
      params.visibilities as string[] | undefined,
    ),
    moments: cleanMemoryMoments(params.moments as MemoryListInput["moments"]),
  };
}

export function validateMemoryRemember(
  params: HostParams,
): MemoryRememberWireInput {
  requiredString(params, "text");
  const projectPath = cleanMemoryProjectPath(
    requiredString(params, "projectPath"),
  );
  // Unknown wire properties (notably actor) are deliberately not forwarded.
  const fields = cleanMemoryFields({
    ...params,
    text: params.text,
  } as unknown as Partial<MemoryEntryFields>);
  if (fields.status === "removed") {
    throw new TypeError("memory.remember status must be active or stale.");
  }
  const text = fields.text!;
  delete fields.text;
  return { text, projectPath, options: fields as MemoryRememberOptions };
}

export function validateMemoryProposal(
  params: HostParams,
): MemoryProposalInput {
  const scope = cleanWireMemoryScope(requiredRecord(params, "scope"));
  const change = cleanMemoryChange(requiredRecord(params, "change"), scope);
  const origin = cleanMemoryOrigin(
    requiredString(params, "origin") as MemoryOrigin,
  );
  return {
    scope,
    change,
    origin,
    evidence: cleanMemoryEvidence(
      params.evidence as MemoryProposalInput["evidence"],
    ),
    source: cleanMemorySource(optionalString(params, "source")),
    reason: cleanMemoryReason(optionalString(params, "reason")),
  };
}

export function validateMemoryApply(params: HostParams): MemoryApplyWireInput {
  const scope = cleanWireMemoryScope(requiredRecord(params, "scope"));
  return {
    scope,
    change: cleanMemoryChange(requiredRecord(params, "change"), scope),
    reason: cleanMemoryReason(optionalString(params, "reason")),
    source: cleanMemorySource(optionalString(params, "source")),
    origin:
      params.origin === undefined
        ? undefined
        : cleanMemoryOrigin(optionalString(params, "origin") as MemoryOrigin),
    expectedRev: optionalInteger(params, "expectedRev", { min: 1 }),
  };
}

/** Direct writes derive all identity/provenance fields from the authenticated actor. */
export function authenticateMemoryRemember(
  options: MemoryRememberOptions,
  actor: AuthenticatedMemoryActor,
): MemoryRememberOptions {
  const identity = authenticatedMemoryIdentity(actor);
  return {
    ...options,
    actor: actor.memoryActor,
    origin: memoryOriginForActor(actor.memoryActor),
    source: identity.source,
    authorId: identity.authorId,
  };
}

export function authenticateMemoryApply(
  input: MemoryApplyWireInput,
  actor: AuthenticatedMemoryActor,
): MemoryApplyInput {
  const identity = authenticatedMemoryIdentity(actor);
  const origin = memoryOriginForActor(actor.memoryActor);
  const change =
    input.change.kind === "remove"
      ? input.change
      : ({
          ...input.change,
          fields: {
            ...input.change.fields,
            origin,
            source: identity.source,
            authorId: identity.authorId,
          },
        } as MemoryChange);
  return {
    ...input,
    actor: actor.memoryActor,
    origin,
    source: identity.source,
    change,
  };
}

/** Proposal content can be reported for review, but its reporter identity cannot be spoofed. */
export function authenticateMemoryProposal(
  input: MemoryProposalInput,
  actor: AuthenticatedMemoryActor,
): MemoryProposalInput {
  assertProposalOriginClaim(input.origin, actor.memoryActor);
  if (
    input.change.kind !== "remove" &&
    input.change.fields.origin !== undefined
  ) {
    assertProposalOriginClaim(input.change.fields.origin, actor.memoryActor);
  }
  const identity = authenticatedMemoryIdentity(actor);
  const change =
    input.change.kind === "remove"
      ? input.change
      : ({
          ...input.change,
          fields: {
            ...input.change.fields,
            origin: input.origin,
            source: identity.source,
            authorId: identity.authorId,
          },
        } as MemoryChange);
  return {
    ...input,
    change,
    source: identity.source,
  };
}

function authenticatedMemoryIdentity(actor: AuthenticatedMemoryActor): {
  source: string;
  authorId: string;
} {
  const source = cleanMemorySource(actor.id);
  const authorId = cleanMemoryFields({ authorId: actor.id }).authorId;
  if (source === undefined || authorId === undefined) {
    throw new TypeError("Authenticated actor id must be non-empty.");
  }
  return { source, authorId };
}

function assertProposalOriginClaim(
  origin: MemoryOrigin,
  actor: MemoryActor,
): void {
  if (
    (origin === "user" || origin === "system") &&
    origin !== memoryOriginForActor(actor)
  ) {
    throw new TypeError(
      `Memory proposal origin ${origin} does not match the authenticated memory actor.`,
    );
  }
}

export function validateMemoryProposalDecision(params: HostParams): {
  proposalId: string;
  decision: MemoryProposalDecisionWireInput;
} {
  const proposalId = cleanWireMemoryId(
    requiredString(params, "proposalId"),
    "Memory proposal id",
  );
  const decision: MemoryProposalDecisionWireInput = {
    approved: requiredBoolean(params, "approved"),
    reason: cleanMemoryReason(optionalString(params, "reason")),
    expectedRev: optionalInteger(params, "expectedRev", { min: 1 }),
    expectedEntryRev: optionalInteger(params, "expectedEntryRev", { min: 1 }),
    change:
      params.change === undefined
        ? undefined
        : cleanMemoryChange(requiredRecord(params, "change")),
  };
  return { proposalId, decision };
}

export function validateMemoryProposalList(params: HostParams) {
  return {
    scopes: cleanWireMemoryScopes(params.scopes),
    status:
      params.status === undefined
        ? undefined
        : optionalString(params, "status"),
    limit: optionalInteger(params, "limit", { min: 1, max: 500 }),
  };
}

export function cleanMemoryChange(
  value: unknown,
  scope?: MemoryScope,
): MemoryChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Memory change is required.");
  }
  const record = value as HostParams;
  const kind = requiredString(record, "kind");
  if (kind === "remove") {
    return {
      kind: "remove",
      entryId: cleanWireMemoryId(
        requiredString(record, "entryId"),
        "Memory entry id",
      ),
    };
  }
  if (kind !== "add" && kind !== "update")
    throw new TypeError("Unsupported memory change.");
  const fields = cleanMemoryFields(
    requiredRecord(record, "fields") as Partial<MemoryEntryFields>,
  );
  if (fields.status === "removed") {
    throw new TypeError("Use the remove change to remove a memory entry.");
  }
  if (
    scope &&
    fields.scope &&
    memoryScopeKey(fields.scope) !== memoryScopeKey(scope)
  ) {
    throw new TypeError("Memory change and input scopes do not match.");
  }
  if (kind === "add") {
    if (!fields.scope || !fields.text || !fields.origin) {
      throw new TypeError(
        "Memory add requires scope, text, and origin fields.",
      );
    }
    if (scope && memoryScopeKey(fields.scope) !== memoryScopeKey(scope)) {
      throw new TypeError("Memory change and input scopes do not match.");
    }
    return {
      kind: "add",
      fields: {
        ...fields,
        scope: fields.scope,
        text: fields.text,
        origin: fields.origin,
        topic: fields.topic ?? "general",
        details: fields.details ?? [],
        evidence: fields.evidence ?? [],
        confidence: fields.confidence ?? "observed",
        status: fields.status ?? "active",
      } as MemoryEntryFields,
    };
  }
  const entryId = cleanWireMemoryId(
    requiredString(record, "entryId"),
    "Memory entry id",
  );
  if (Object.keys(fields).length === 0)
    throw new TypeError("Memory update has no fields.");
  return { kind: "update", entryId, fields };
}

export function assertDirectMemoryRememberAllowed(
  options: MemoryRememberOptions,
): void {
  assertDirectMemoryWrite([options.origin ?? "user"], memorySources(options));
}

export function assertDirectMemoryApplyAllowed(
  input: MemoryApplyWireInput,
  before?: MemoryEntry,
): void {
  const fields =
    input.change.kind === "remove" ? undefined : input.change.fields;
  const origins = [input.origin, fields?.origin, before?.origin].filter(
    (origin): origin is MemoryOrigin => origin !== undefined,
  );
  const sources = [
    ...memorySources(input),
    ...memorySources(fields),
    ...memorySources(before),
  ];
  assertDirectMemoryWrite(origins, sources);
}

/** Keep an approver's content revisions from laundering the reviewed provenance. */
export function preserveMemoryProposalProvenance(
  proposal: MemoryProposal,
  change: MemoryChange,
): MemoryChange {
  if (change.kind === "remove") return change;
  const original =
    proposal.change.kind === "remove" ? undefined : proposal.change.fields;
  const fields = { ...change.fields };
  fields.origin = proposal.origin;
  preserveField(fields, "source", proposal.source ?? original?.source);
  preserveField(fields, "sourceUrl", original?.sourceUrl);
  preserveField(fields, "authorId", original?.authorId);
  preserveField(fields, "occurredAt", original?.occurredAt);
  const evidence =
    proposal.evidence.length > 0 ? proposal.evidence : original?.evidence;
  if (evidence === undefined) delete fields.evidence;
  else fields.evidence = structuredClone(evidence);
  return change.kind === "add"
    ? { kind: "add", fields: fields as MemoryEntryFields }
    : { kind: "update", entryId: change.entryId, fields };
}

function preserveField(
  fields: Partial<MemoryEntryFields>,
  key: "source" | "sourceUrl" | "authorId" | "occurredAt",
  value: string | number | undefined,
): void {
  // Absence means inheritance on update and omission on add. The reviewed value,
  // never a revised wire value, wins.
  if (value === undefined) delete fields[key];
  else Object.assign(fields, { [key]: value });
}

function memorySources(
  value:
    | {
        source?: string;
        sourceUrl?: string;
        evidence?: Array<{ source: string }>;
      }
    | undefined,
): string[] {
  return memoryProvenanceSources(value);
}

function assertDirectMemoryWrite(
  origins: MemoryOrigin[],
  sources: string[],
): void {
  assertDirectMemoryWriteAllowed(origins, sources);
}
