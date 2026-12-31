import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  MemoryApplyInput,
  MemoryListInput,
  MemoryPort,
  MemoryRecallOptions,
  MemoryRememberOptions,
  MemoryRevertInput,
  MemoryUndoInput,
} from "@engbench/core";
import {
  HOST_PROTOCOL_VERSION,
  MEMORY_GOAL_TTL_MS,
  type MemoryActor,
  type MemoryChange,
  type MemoryEntry,
  type MemoryEntryFields,
  type MemoryHistoryRecord,
  type MemoryProposal,
  type MemoryProposalInput,
  type MemoryProposalStatus,
  type MemoryRevision,
  type MemoryScope,
  type MemoryUndoRecord,
} from "@engbench/protocol/host";
import {
  FileDataBackend,
  RevConflict,
  type Batch,
  type DataBackend,
} from "../storage/backend";
import {
  assertDirectMemoryWriteAllowed,
  assertMemoryHistoryCurrent,
  assertMemoryRemovalAllowed,
  assertMemoryRestoreAllowed,
  assertNoMemorySecrets,
  cleanMemoryActor,
  cleanMemoryHistory,
  cleanMemoryEvidence,
  cleanMemoryFields,
  cleanMemoryId,
  cleanMemoryLimit,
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
  memoryQueryTokens,
  memoryScopeKey,
} from "./validation";

export const MEMORY_COLLECTIONS = {
  entries: "memory.entries",
  revisions: "memory.revisions",
  proposals: "memory.proposals",
  undos: "memory.undos",
} as const;

type EntryRow = MemoryEntry & { rev: number };
type RevisionRow = MemoryRevision & { rev: number };
type ProposalRow = MemoryProposal & { rev: number };
type UndoRow = MemoryUndoRecord & { rev: number };

interface Snapshot {
  entries: EntryRow[];
  revisions: RevisionRow[];
  proposals: ProposalRow[];
  undos: UndoRow[];
}

export type ProjectScopeResolver = (
  projectPath: string,
) =>
  | MemoryScope
  | string
  | null
  | undefined
  | Promise<MemoryScope | string | null | undefined>;

export type AdditionalMemoryScopes = (
  projectPath: string,
) =>
  | readonly MemoryScope[]
  | null
  | undefined
  | Promise<readonly MemoryScope[] | null | undefined>;

export interface FileMemoryPortOptions {
  /** Directory for the default file backend. Required when backend is absent. */
  dataDir?: string;
  /** Existing host storage can be shared with other host ports. */
  backend?: DataBackend;
  /** Defaults to memory.json below dataDir. */
  filename?: string;
  /** Base directory for resolving relative project paths. Defaults to process.cwd(). */
  cwd?: string;
  /** Maps a canonical project path to its stable project, repo, group, or other memory scope (or project id). */
  projectScopeResolver?: ProjectScopeResolver;
  /** Alias for projectScopeResolver. */
  resolveProjectScope?: ProjectScopeResolver;
  /** Extra scopes included only in default recall, not in the default write scope. */
  additionalRecallScopes?: readonly MemoryScope[] | AdditionalMemoryScopes;
  /** Additional host-known values to refuse without ever including them in errors. */
  knownSecrets?: () => Iterable<string>;
  /** Injectable clock and id source for deterministic host tests. */
  now?: () => number;
  idGenerator?: () => string;
  /** Defaults to true for an owned backend and false for an injected shared backend. */
  closeBackend?: boolean;
}

export interface FileMemoryRememberOptions extends MemoryRememberOptions {
  status?: "active" | "stale";
}

export interface FileMemoryListInput extends MemoryListInput {
  /** Singular convenience alias; scopes takes precedence when both are supplied. */
  scope?: MemoryScope;
}

/** Expected entry revision is an adapter extension; the core input does not declare it yet. */
export interface FileMemoryApplyInput extends MemoryApplyInput {
  expectedRev?: number;
}

export interface FileMemoryRevertInput extends MemoryRevertInput {
  expectedRev?: number;
}

export interface FileMemoryUndoInput extends MemoryUndoInput {
  expectedRev?: number;
}

export interface MemoryProposalListInput {
  scopes?: MemoryScope[];
  status?: MemoryProposalStatus;
  limit?: number;
}

export interface MemoryProposalDecisionInput {
  approved: boolean;
  actor: MemoryActor;
  reason?: string;
  /** Optimistic revision of the proposal row itself. */
  expectedRev?: number;
  /** Optimistic revision of the entry changed by an approval. */
  expectedEntryRev?: number;
  /** An approver may supply a replacement change. */
  change?: MemoryChange;
}

export interface MemoryProposalDecisionResult {
  proposal: MemoryProposal;
  entry: MemoryEntry | null;
}

export interface ApproveMemoryProposalOptions {
  reason?: string;
  expectedRev?: number;
  expectedEntryRev?: number;
  change?: MemoryChange;
}

interface PreparedChange {
  batch: Batch;
  result: MemoryEntry | null;
}

interface PreparedRestore extends PreparedChange {
  entryId: string;
  targetRevisionId: string;
  revision: number;
  actor: MemoryActor;
  now: number;
}

/**
 * File-backed long-term memory using the host's atomic DataBackend batches.
 *
 * Removals are tombstones (status="removed"), not deleted rows. Every mutation adds
 * an immutable before/after revision in the same batch as its entry update. Returned
 * values are clones and omit the backend's internal rev concurrency column.
 */
export class FileMemoryPort implements MemoryPort {
  readonly backend: DataBackend;
  private readonly cwd: string | undefined;
  private readonly resolver: ProjectScopeResolver | undefined;
  private readonly additionalRecallScopes: FileMemoryPortOptions["additionalRecallScopes"];
  private readonly knownSecrets: () => Iterable<string>;
  private readonly clock: () => number;
  private readonly makeId: () => string;
  private readonly closeBackend: boolean;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(dataDir: string, options?: FileMemoryPortOptions);
  constructor(options: FileMemoryPortOptions);
  constructor(
    dataDirOrOptions: string | FileMemoryPortOptions,
    additional: FileMemoryPortOptions = {},
  ) {
    const options: FileMemoryPortOptions =
      typeof dataDirOrOptions === "string"
        ? { ...additional, dataDir: dataDirOrOptions }
        : dataDirOrOptions;
    if (!options.backend && !options.dataDir) {
      throw new TypeError("FileMemoryPort requires a dataDir or DataBackend.");
    }
    this.backend =
      options.backend ??
      new FileDataBackend(options.dataDir!, {
        filename: options.filename ?? "memory.json",
      });
    this.cwd = options.cwd;
    this.resolver = options.projectScopeResolver ?? options.resolveProjectScope;
    this.additionalRecallScopes = options.additionalRecallScopes;
    this.knownSecrets = options.knownSecrets ?? (() => []);
    this.clock = options.now ?? Date.now;
    this.makeId = options.idGenerator ?? randomUUID;
    this.closeBackend = options.closeBackend ?? !options.backend;
  }

  async recall(
    query: string,
    projectPath: string,
    options: MemoryRecallOptions = {},
  ): Promise<MemoryEntry[]> {
    return this.run(async () => {
      const normalizedQuery = cleanMemoryQuery(query);
      const tokens = memoryQueryTokens(normalizedQuery);
      const canonicalProjectPath = cleanMemoryProjectPath(projectPath);
      const scopes =
        options.scopes !== undefined
          ? cleanScopes(options.scopes)
          : await this.defaultRecallScopes(canonicalProjectPath);
      const keys = new Set(scopes.map(memoryScopeKey));
      const limit = cleanMemoryLimit(options.limit);
      const visibilities = cleanMemoryVisibilities(options.visibilities);
      const moments = cleanMemoryMoments(options.moments);
      const now = this.timestamp();
      const rows = await this.loadEntries();
      return rows
        .map((row) => effectiveMemoryEntry(toEntry(row), now))
        .filter((entry) => keys.has(memoryScopeKey(entry.scope)))
        .filter(
          (entry) =>
            entry.status === "active" ||
            (options.includeStale === true && entry.status === "stale"),
        )
        .filter((entry) => matchesMemoryVisibility(entry, visibilities))
        .filter((entry) => matchesMemoryMoments(entry, moments))
        .filter((entry) => matchesMemoryQuery(entry, tokens))
        .sort(compareEntries)
        .slice(0, limit);
    });
  }

  async list(input: FileMemoryListInput = {}): Promise<MemoryEntry[]> {
    return this.run(async () => {
      const scopes =
        input.scopes !== undefined
          ? cleanScopes(input.scopes)
          : input.scope !== undefined
            ? [cleanMemoryScope(input.scope)]
            : undefined;
      const keys = scopes && new Set(scopes.map(memoryScopeKey));
      const topic =
        input.topic === undefined
          ? undefined
          : cleanMemoryFields({ topic: input.topic }).topic;
      const status =
        input.status === undefined
          ? undefined
          : cleanMemoryStatus(input.status);
      const tokens = memoryQueryTokens(cleanMemoryQuery(input.query));
      const limit = cleanMemoryLimit(input.limit);
      const visibilities = cleanMemoryVisibilities(input.visibilities);
      const moments = cleanMemoryMoments(input.moments);
      const now = this.timestamp();
      const rows = await this.loadEntries();
      return rows
        .map((row) => effectiveMemoryEntry(toEntry(row), now))
        .filter((entry) => !keys || keys.has(memoryScopeKey(entry.scope)))
        .filter((entry) => topic === undefined || entry.topic === topic)
        .filter((entry) => status === undefined || entry.status === status)
        .filter((entry) => matchesMemoryVisibility(entry, visibilities))
        .filter((entry) => matchesMemoryMoments(entry, moments))
        .filter((entry) => matchesMemoryQuery(entry, tokens))
        .sort(compareEntries)
        .slice(0, limit);
    });
  }

  async get(entryId: string): Promise<MemoryEntry | undefined> {
    return this.run(async () => {
      const id = cleanMemoryId(entryId, "Memory entry id");
      const row = (await this.loadEntries()).find(
        (candidate) => candidate.id === id,
      );
      return row ? toEntry(row) : undefined;
    });
  }

  async remember(
    text: string,
    projectPath: string,
    options: FileMemoryRememberOptions = {},
  ): Promise<MemoryEntry> {
    const canonicalProjectPath = cleanMemoryProjectPath(projectPath);
    const { actor: internalActor, ...rememberOptions } = options;
    const scope =
      rememberOptions.scope !== undefined
        ? cleanMemoryScope(rememberOptions.scope)
        : ((await this.resolveProjectScope(canonicalProjectPath)) ?? {
            kind: "user" as const,
          });
    const requestedOrigin = cleanMemoryOrigin(rememberOptions.origin ?? "user");
    if (requestedOrigin === "tool") {
      throw new TypeError(
        "Tool-originated memory requires propose() and explicit approval; it was not saved.",
      );
    }
    // New internal callers supply an authenticated actor. Legacy direct callers retain
    // the origin-derived identity rather than gaining a new required argument.
    const actor: MemoryActor =
      internalActor === undefined
        ? requestedOrigin === "user" || requestedOrigin === "system"
          ? requestedOrigin
          : "agent:memory"
        : cleanMemoryActor(internalActor);
    const origin =
      internalActor === undefined
        ? requestedOrigin
        : memoryOriginForActor(actor);
    const source = rememberOptions.source ?? actor;
    const fields: MemoryEntryFields = {
      ...rememberOptions,
      scope,
      topic: rememberOptions.topic ?? "general",
      text,
      details: rememberOptions.details ?? [],
      evidence: rememberOptions.evidence ?? [],
      origin,
      source,
      ...(internalActor !== undefined && rememberOptions.authorId === undefined
        ? { authorId: actor }
        : {}),
      status: rememberOptions.status ?? "active",
    };
    const entry = await this.apply({
      scope,
      change: { kind: "add", fields },
      actor,
      origin,
      source,
      reason: "Remembered.",
    });
    if (!entry) throw new Error("Memory add did not return an entry.");
    return entry;
  }

  async propose(input: MemoryProposalInput): Promise<MemoryProposal> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot();
      const scope = cleanMemoryScope(input.scope);
      const change = this.normalizeChange(scope, input.change);
      this.assertChangeTargetExists(snapshot.entries, scope, change);
      const origin = cleanMemoryOrigin(input.origin);
      const evidence = cleanMemoryEvidence(input.evidence) ?? [];
      const source = cleanMemorySource(input.source);
      const reason = cleanMemoryReason(input.reason);
      const now = this.timestamp();
      const proposal: MemoryProposal = {
        version: HOST_PROTOCOL_VERSION,
        id: this.newId("mp"),
        scope,
        change,
        origin,
        evidence,
        ...(source !== undefined ? { source } : {}),
        ...(reason !== undefined ? { reason } : {}),
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
      this.assertSafe(proposal);
      const row = toProposalRow(proposal, 1);
      await this.backend.write({
        [MEMORY_COLLECTIONS.proposals]: { put: [row] },
      });
      return structuredClone(proposal);
    });
  }

  async getProposal(proposalId: string): Promise<MemoryProposal | undefined> {
    return this.run(async () => {
      const id = cleanMemoryId(proposalId, "Memory proposal id");
      const rows = await this.load<ProposalRow>(MEMORY_COLLECTIONS.proposals);
      const row = rows.find((candidate) => candidate.id === id);
      return row ? toProposal(row) : undefined;
    });
  }

  async listProposals(
    input: MemoryProposalListInput = {},
  ): Promise<MemoryProposal[]> {
    return this.run(async () => {
      const scopes =
        input.scopes === undefined ? undefined : cleanScopes(input.scopes);
      const keys = scopes && new Set(scopes.map(memoryScopeKey));
      const status = input.status ?? "pending";
      const limit = cleanMemoryLimit(input.limit);
      const rows = await this.load<ProposalRow>(MEMORY_COLLECTIONS.proposals);
      return rows
        .map((row) => toProposal(row))
        .filter((proposal) => proposal.status === status)
        .filter((proposal) => !keys || keys.has(memoryScopeKey(proposal.scope)))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit);
    });
  }

  /** Additional decision API because MemoryPort currently has no approve/reject method. */
  async decideProposal(
    proposalId: string,
    decision: MemoryProposalDecisionInput,
  ): Promise<MemoryProposalDecisionResult> {
    return this.run(async () => {
      const id = cleanMemoryId(proposalId, "Memory proposal id");
      const actor = cleanMemoryActor(decision.actor);
      const reason = cleanMemoryReason(decision.reason);
      this.assertSafe({ actor, reason });
      const snapshot = await this.loadSnapshot();
      const current = snapshot.proposals.find(
        (candidate) => candidate.id === id,
      );
      if (!current) throw new Error("Memory proposal not found.");
      if (current.status !== "pending")
        throw new Error("Memory proposal was already decided.");
      this.assertExpectedRev(
        MEMORY_COLLECTIONS.proposals,
        id,
        decision.expectedRev,
        current.rev,
      );

      const now = this.timestamp();
      const before = toProposal(current);
      const approved = decision.approved === true;
      if (typeof decision.approved !== "boolean")
        throw new TypeError("Proposal decision must be boolean.");
      let prepared: PreparedChange | undefined;
      let change = current.change;
      if (approved) {
        change =
          decision.change === undefined
            ? current.change
            : this.normalizeChange(current.scope, decision.change);
        prepared = this.prepareApply(
          snapshot,
          {
            scope: current.scope,
            change,
            actor,
            reason: reason ?? current.reason,
            source: current.source,
            origin: current.origin,
            expectedRev: decision.expectedEntryRev,
          },
          current,
        );
      }

      const decided: MemoryProposal = {
        ...before,
        ...(approved && decision.change !== undefined
          ? { change: structuredClone(change) }
          : {}),
        status: approved ? "approved" : "rejected",
        updatedAt: now,
        decidedAt: now,
        decision: {
          version: HOST_PROTOCOL_VERSION,
          requestId: id,
          approved,
          actor,
          ...(reason !== undefined ? { reason } : {}),
          decidedAt: now,
        },
      };
      const proposalRow = toProposalRow(decided, current.rev + 1);
      const batch: Batch = {
        ...(approved && prepared ? prepared.batch : {}),
        [MEMORY_COLLECTIONS.proposals]: {
          put: [proposalRow],
          expectedRev: { [id]: current.rev },
        },
      };
      await this.backend.write(batch);
      return {
        proposal: structuredClone(decided),
        entry: prepared?.result ?? null,
      };
    });
  }

  async approve(
    proposalId: string,
    actor: MemoryActor,
    options: ApproveMemoryProposalOptions = {},
  ): Promise<MemoryEntry | null> {
    const result = await this.decideProposal(proposalId, {
      approved: true,
      actor,
      ...options,
    });
    return result.entry;
  }

  async reject(
    proposalId: string,
    actor: MemoryActor = "user",
    reason?: string,
    expectedRev?: number,
  ): Promise<MemoryProposal> {
    const result = await this.decideProposal(proposalId, {
      approved: false,
      actor,
      reason,
      expectedRev,
    });
    return result.proposal;
  }

  async apply(input: FileMemoryApplyInput): Promise<MemoryEntry | null> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot();
      const prepared = this.prepareApply(snapshot, input);
      await this.backend.write(prepared.batch);
      return prepared.result ? structuredClone(prepared.result) : null;
    });
  }

  async history(entryId: string): Promise<MemoryHistoryRecord[]> {
    return this.run(async () => {
      const id = cleanMemoryId(entryId, "Memory entry id");
      const rows = await this.load<RevisionRow>(MEMORY_COLLECTIONS.revisions);
      return rows
        .filter((row) => row.entryId === id)
        .map((row) => toRevision(row))
        .sort(
          (a, b) =>
            a.revision - b.revision ||
            a.createdAt - b.createdAt ||
            a.id.localeCompare(b.id),
        );
    });
  }

  async revert(input: FileMemoryRevertInput): Promise<MemoryEntry | null> {
    return this.run(async () => {
      const prepared = this.prepareRestore(
        await this.loadSnapshot(),
        input,
        false,
      );
      await this.backend.write(prepared.batch);
      return prepared.result;
    });
  }

  async undo(input: FileMemoryUndoInput): Promise<MemoryEntry | null> {
    return this.run(async () => {
      const prepared = this.prepareRestore(
        await this.loadSnapshot(),
        input,
        true,
      );
      const undo: MemoryUndoRecord = {
        version: HOST_PROTOCOL_VERSION,
        id: this.newId("mu"),
        revisionId: prepared.targetRevisionId,
        entryId: prepared.entryId,
        revision: prepared.revision,
        actor: prepared.actor,
        status: "applied",
        createdAt: prepared.now,
        completedAt: prepared.now,
        result: prepared.result ? structuredClone(prepared.result) : null,
      };
      await this.backend.write({
        ...prepared.batch,
        [MEMORY_COLLECTIONS.undos]: { put: [toUndoRow(undo)] },
      });
      return prepared.result;
    });
  }

  async listUndoRecords(entryId?: string): Promise<MemoryUndoRecord[]> {
    return this.run(async () => {
      const id =
        entryId === undefined
          ? undefined
          : cleanMemoryId(entryId, "Memory entry id");
      const rows = await this.load<UndoRow>(MEMORY_COLLECTIONS.undos);
      return rows
        .map((row) => toUndo(row))
        .filter((record) => id === undefined || record.entryId === id)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    });
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    return this.run(() => this.backend.flush());
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.tail.then(async () => {
      await this.backend.flush();
      if (this.closeBackend) await this.backend.close?.();
      this.closed = true;
    });
    try {
      await this.closePromise;
    } catch (error) {
      this.closing = false;
      this.closePromise = undefined;
      throw error;
    }
  }

  private prepareRestore(
    snapshot: Snapshot,
    input: FileMemoryRevertInput,
    undo: false,
  ): PreparedRestore;
  private prepareRestore(
    snapshot: Snapshot,
    input: FileMemoryUndoInput,
    undo: true,
  ): PreparedRestore;
  private prepareRestore(
    snapshot: Snapshot,
    input: FileMemoryRevertInput | FileMemoryUndoInput,
    undo: boolean,
  ): PreparedRestore {
    const entryId = cleanMemoryId(input.entryId, "Memory entry id");
    const actor = cleanMemoryActor(input.actor);
    const targetRevision = cleanRevisionNumber(input.revision);
    const revisionId =
      "revisionId" in input
        ? cleanMemoryId(input.revisionId, "Memory revision id")
        : undefined;
    const reason =
      cleanMemoryReason(input.reason) ??
      (undo
        ? "Undid revision " + targetRevision + "."
        : "Reverted to revision " + targetRevision + ".");
    this.assertSafe({ actor, reason });
    const currentRow = snapshot.entries.find((row) => row.id === entryId);
    if (!currentRow)
      throw new Error(
        "Memory entry not found; removed entries cannot be restored.",
      );
    this.assertExpectedRev(
      MEMORY_COLLECTIONS.entries,
      entryId,
      input.expectedRev,
      currentRow.rev,
    );
    const history = cleanMemoryHistory(
      snapshot.revisions.filter((row) => row.entryId === entryId),
      entryId,
    );
    const current = assertMemoryHistoryCurrent(history, toEntry(currentRow));
    if (currentRow.rev !== current.revision)
      throw new Error("Invalid memory entry storage revision.");
    const target = history.find(
      (record) =>
        record.revision === targetRevision &&
        (!undo || record.id === revisionId),
    );
    if (!target) throw new Error("Memory revision not found in entry history.");
    // Undo is only safe for the change that produced the current revision. Older
    // changes can still be selected explicitly through revert as a new revision.
    if (undo && current.revision !== target.revision) {
      throw new RevConflict(
        MEMORY_COLLECTIONS.entries,
        entryId,
        target.revision,
        current.revision,
      );
    }

    const restored = undo ? target.before : target.after;
    const now = this.timestamp();
    const policy = { now, knownSecrets: this.knownSecrets() };
    let after: MemoryEntry;
    if (restored === null) {
      if (!undo || target.before !== null) {
        throw new Error("Memory revision has no state to restore.");
      }
      const before = assertMemoryRemovalAllowed(current, policy);
      after = {
        ...before,
        version: HOST_PROTOCOL_VERSION,
        status: "removed",
        revision: current.revision + 1,
        updatedAt: now,
      };
    } else {
      const validated = assertMemoryRestoreAllowed(current, restored, policy);
      after = {
        ...validated.restored,
        version: HOST_PROTOCOL_VERSION,
        id: current.id,
        scope: current.scope,
        createdAt: current.createdAt,
        revision: current.revision + 1,
        updatedAt: now,
      };
    }
    this.assertSafe(after);
    const revision = this.revisionRow(
      entryId,
      after.revision,
      current,
      after,
      actor,
      reason,
      now,
    );
    return {
      entryId,
      targetRevisionId: target.id,
      revision: after.revision,
      actor,
      now,
      result: after.status === "removed" ? null : structuredClone(after),
      batch: {
        [MEMORY_COLLECTIONS.entries]: {
          put: [toEntryRow(after)],
          expectedRev: { [entryId]: currentRow.rev },
        },
        [MEMORY_COLLECTIONS.revisions]: { put: [revision] },
      },
    };
  }

  private prepareApply(
    snapshot: Snapshot,
    input: FileMemoryApplyInput,
    proposal?: ProposalRow,
  ): PreparedChange {
    const scope = cleanMemoryScope(input.scope);
    const actor = cleanMemoryActor(input.actor);
    const reason = cleanMemoryReason(input.reason);
    const change = this.normalizeChange(scope, input.change);
    const candidateFields =
      change.kind === "remove" ? undefined : change.fields;
    const origins = [input.origin, candidateFields?.origin];
    const sources = [
      input.source,
      candidateFields?.source,
      candidateFields?.sourceUrl,
      ...(candidateFields?.evidence ?? []).map((evidence) => evidence.source),
    ];
    if (!proposal && change.kind === "add") {
      assertDirectMemoryWriteAllowed(origins, sources);
    }
    this.assertSafe({ actor, reason });
    const now = this.timestamp();

    if (change.kind === "add") {
      const fields = change.fields;
      const origin = cleanMemoryOrigin(input.origin ?? fields.origin);
      const source = cleanMemorySource(input.source ?? fields.source ?? actor);
      const status = cleanMemoryStatus(fields.status ?? "active");
      if (status === "removed")
        throw new TypeError("A new memory entry cannot start removed.");
      const evidence =
        proposal && proposal.evidence.length > 0
          ? (cleanMemoryEvidence(proposal.evidence) ?? [])
          : (fields.evidence ?? []);
      const entry: MemoryEntry = withGoalExpiry(
        {
          ...structuredClone(fields),
          version: HOST_PROTOCOL_VERSION,
          id: this.newId("mem"),
          scope,
          topic: fields.topic ?? "general",
          text: fields.text,
          details: fields.details ?? [],
          evidence,
          origin,
          confidence: fields.confidence ?? "observed",
          createdAt: now,
          updatedAt: now,
          revision: 1,
          status,
          ...(source !== undefined ? { source } : {}),
          ...(fields.metadata !== undefined
            ? { metadata: structuredClone(fields.metadata) }
            : {}),
        },
        now,
      );
      this.assertSafe(entry);
      const revision = this.revisionRow(
        entry.id,
        1,
        null,
        entry,
        actor,
        reason,
        now,
      );
      return {
        result: entry,
        batch: {
          [MEMORY_COLLECTIONS.entries]: { put: [toEntryRow(entry)] },
          [MEMORY_COLLECTIONS.revisions]: { put: [revision] },
        },
      };
    }

    const entryId = cleanMemoryId(change.entryId, "Memory entry id");
    const current = snapshot.entries.find((row) => row.id === entryId);
    if (!current || memoryScopeKey(current.scope) !== memoryScopeKey(scope)) {
      throw new Error("Memory entry not found in the requested scope.");
    }
    this.assertExpectedRev(
      MEMORY_COLLECTIONS.entries,
      entryId,
      input.expectedRev,
      current.rev,
    );
    if (current.status === "removed")
      throw new Error("Memory entry is already removed.");
    const before = toEntry(current);
    if (!proposal) {
      assertDirectMemoryWriteAllowed(
        [...origins, before.origin],
        [...sources, ...memoryProvenanceSources(before)],
      );
    }

    if (change.kind === "remove") {
      const after: MemoryEntry = {
        ...before,
        version: HOST_PROTOCOL_VERSION,
        status: "removed",
        revision: before.revision + 1,
        updatedAt: now,
      };
      const revision = this.revisionRow(
        entryId,
        after.revision,
        before,
        after,
        actor,
        reason,
        now,
      );
      return {
        result: null,
        batch: {
          [MEMORY_COLLECTIONS.entries]: {
            put: [toEntryRow(after)],
            expectedRev: { [entryId]: current.rev },
          },
          [MEMORY_COLLECTIONS.revisions]: { put: [revision] },
        },
      };
    }

    const fields = change.fields;
    if (Object.keys(fields).length === 0)
      throw new TypeError("Memory update has no fields.");
    if (fields.status === "removed")
      throw new TypeError("Use the remove change to remove a memory entry.");
    const origin = cleanMemoryOrigin(
      input.origin ?? fields.origin ?? before.origin,
    );
    const source = cleanMemorySource(
      input.source ?? fields.source ?? before.source,
    );
    const evidence =
      proposal && proposal.evidence.length > 0 && fields.evidence === undefined
        ? (cleanMemoryEvidence(proposal.evidence) ?? before.evidence)
        : (fields.evidence ?? before.evidence);
    const after: MemoryEntry = withGoalExpiry(
      {
        ...before,
        ...structuredClone(fields),
        version: HOST_PROTOCOL_VERSION,
        id: before.id,
        scope: before.scope,
        createdAt: before.createdAt,
        origin,
        evidence,
        confidence: fields.confidence ?? before.confidence ?? "observed",
        revision: before.revision + 1,
        updatedAt: now,
        status: fields.status ?? before.status,
        ...(source !== undefined ? { source } : {}),
      },
      now,
    );
    this.assertSafe(after);
    const revision = this.revisionRow(
      entryId,
      after.revision,
      before,
      after,
      actor,
      reason,
      now,
    );
    return {
      result: after,
      batch: {
        [MEMORY_COLLECTIONS.entries]: {
          put: [toEntryRow(after)],
          expectedRev: { [entryId]: current.rev },
        },
        [MEMORY_COLLECTIONS.revisions]: { put: [revision] },
      },
    };
  }

  private normalizeChange(
    scope: MemoryScope,
    change: MemoryChange,
  ): MemoryChange {
    if (!change || typeof change !== "object")
      throw new TypeError("Memory change is required.");
    if (change.kind === "remove") {
      return {
        kind: "remove",
        entryId: cleanMemoryId(change.entryId, "Memory entry id"),
      };
    }
    if (change.kind !== "add" && change.kind !== "update")
      throw new TypeError("Unsupported memory change.");
    const fields = cleanMemoryFields(change.fields);
    if (change.kind === "add") {
      if (!fields.scope || !fields.text || !fields.origin) {
        throw new TypeError(
          "Memory add requires scope, text, and origin fields.",
        );
      }
      if (memoryScopeKey(fields.scope) !== memoryScopeKey(scope)) {
        throw new TypeError("Memory change and input scopes do not match.");
      }
      if (fields.status === "removed")
        throw new TypeError("A new memory entry cannot start removed.");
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
    const entryId = cleanMemoryId(change.entryId, "Memory entry id");
    if (Object.keys(fields).length === 0)
      throw new TypeError("Memory update has no fields.");
    if (
      fields.scope &&
      memoryScopeKey(fields.scope) !== memoryScopeKey(scope)
    ) {
      throw new TypeError(
        "Memory updates cannot move an entry to another scope.",
      );
    }
    if (fields.status === "removed")
      throw new TypeError("Use the remove change to remove a memory entry.");
    return { kind: "update", entryId, fields };
  }

  private assertChangeTargetExists(
    entries: readonly EntryRow[],
    scope: MemoryScope,
    change: MemoryChange,
  ): void {
    if (change.kind === "add") return;
    const entry = entries.find((candidate) => candidate.id === change.entryId);
    if (!entry || memoryScopeKey(entry.scope) !== memoryScopeKey(scope)) {
      throw new Error("Memory entry not found in the requested scope.");
    }
    if (entry.status === "removed")
      throw new Error("Memory entry is already removed.");
  }

  private revisionRow(
    entryId: string,
    revision: number,
    before: MemoryEntry | null,
    after: MemoryEntry | null,
    actor: MemoryActor,
    reason: string | undefined,
    createdAt: number,
  ): RevisionRow {
    const record: MemoryRevision = {
      version: HOST_PROTOCOL_VERSION,
      id: this.newId("mrev"),
      entryId,
      revision,
      before: before ? structuredClone(before) : null,
      after: after ? structuredClone(after) : null,
      actor,
      ...(reason !== undefined ? { reason } : {}),
      createdAt,
    };
    return { ...record, rev: 1 };
  }

  private async defaultRecallScopes(
    projectPath: string,
  ): Promise<MemoryScope[]> {
    const primary = await this.resolveProjectScope(projectPath);
    const additional =
      typeof this.additionalRecallScopes === "function"
        ? await this.additionalRecallScopes(projectPath)
        : this.additionalRecallScopes;
    return dedupeScopes([
      { kind: "user" },
      ...(primary ? [primary] : []),
      ...cleanScopes(additional ?? []),
    ]);
  }

  private async resolveProjectScope(
    projectPath: string,
  ): Promise<MemoryScope | undefined> {
    const resolved = this.resolver
      ? await this.resolver(projectPath)
      : {
          kind: "project" as const,
          projectId: this.cwd
            ? path.resolve(this.cwd, projectPath)
            : path.resolve(projectPath),
        };
    if (resolved === null || resolved === undefined) return undefined;
    const scope = cleanMemoryScope(
      typeof resolved === "string"
        ? { kind: "project", projectId: resolved }
        : resolved,
    );
    return scope;
  }

  private assertExpectedRev(
    kind: string,
    id: string,
    expected: number | undefined,
    actual: number | null,
  ): void {
    if (expected === undefined) return;
    if (!Number.isInteger(expected) || expected < 1)
      throw new TypeError("expectedRev must be a positive integer.");
    if (expected !== actual) throw new RevConflict(kind, id, expected, actual);
  }

  private assertSafe(value: unknown): void {
    assertNoMemorySecrets(value, this.knownSecrets());
  }

  private timestamp(): number {
    const value = this.clock();
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Memory clock returned an invalid timestamp.");
    return Math.floor(value);
  }

  private newId(prefix: string): string {
    const id = cleanMemoryId(this.makeId(), "Generated id");
    return cleanMemoryId(`${prefix}_${id}`, "Generated memory record id");
  }

  private async loadEntries(): Promise<EntryRow[]> {
    return this.load<EntryRow>(MEMORY_COLLECTIONS.entries);
  }

  private async loadSnapshot(): Promise<Snapshot> {
    // Sequential loads also rebase a FileDataBackend on the latest complete file.
    const entries = await this.loadEntries();
    const revisions = await this.load<RevisionRow>(
      MEMORY_COLLECTIONS.revisions,
    );
    const proposals = await this.load<ProposalRow>(
      MEMORY_COLLECTIONS.proposals,
    );
    const undos = await this.load<UndoRow>(MEMORY_COLLECTIONS.undos);
    return { entries, revisions, proposals, undos };
  }

  private async load<T extends { id: string; rev: number; version: number }>(
    kind: string,
  ): Promise<T[]> {
    const rows = await this.backend.load<T>(kind);
    for (const row of rows) {
      if (row.version !== HOST_PROTOCOL_VERSION)
        throw new Error("Unsupported memory record protocol version.");
      if (!Number.isInteger(row.rev) || row.rev < 1)
        throw new Error("Invalid memory storage revision.");
    }
    return rows;
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed || this.closing)
      return Promise.reject(new Error("Memory port is closed."));
    const next = this.tail.then(operation);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

function cleanScopes(scopes: readonly MemoryScope[]): MemoryScope[] {
  if (!Array.isArray(scopes) || scopes.length > 50) {
    throw new TypeError("Memory scopes must be an array of at most 50 items.");
  }
  return dedupeScopes(scopes.map((scope) => cleanMemoryScope(scope)));
}

function dedupeScopes(scopes: readonly MemoryScope[]): MemoryScope[] {
  const seen = new Set<string>();
  return scopes.filter((scope) => {
    const key = memoryScopeKey(scope);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function withGoalExpiry(entry: MemoryEntry, now: number): MemoryEntry {
  if (entry.kind !== "goal" || entry.expires !== undefined) return entry;
  const expires = now + MEMORY_GOAL_TTL_MS;
  if (!Number.isSafeInteger(expires))
    throw new TypeError(
      "Memory goal expiry exceeds the supported timestamp range.",
    );
  return { ...entry, expires };
}

/** Expiry and supersession are read-time state; immutable stored history is not rewritten. */
function effectiveMemoryEntry(entry: MemoryEntry, now: number): MemoryEntry {
  // Legacy goals without an explicit expiry use their last update as the deterministic start.
  const expires =
    entry.expires ??
    (entry.kind === "goal" ? entry.updatedAt + MEMORY_GOAL_TTL_MS : undefined);
  if (
    entry.status === "active" &&
    (entry.supersededBy !== undefined ||
      (expires !== undefined && expires <= now))
  ) {
    return { ...entry, status: "stale" };
  }
  return entry;
}

function matchesMemoryVisibility(
  entry: MemoryEntry,
  visibilities: readonly string[] | undefined,
): boolean {
  return (
    visibilities === undefined ||
    (entry.visibility !== undefined && visibilities.includes(entry.visibility))
  );
}

function matchesMemoryMoments(
  entry: MemoryEntry,
  moments: MemoryEntry["when"],
): boolean {
  return (
    moments === undefined ||
    moments.length === 0 ||
    (entry.when !== undefined &&
      moments.some((moment) => entry.when!.includes(moment)))
  );
}

function compareEntries(a: MemoryEntry, b: MemoryEntry): number {
  return (
    Number(!!b.pinned) - Number(!!a.pinned) ||
    b.updatedAt - a.updatedAt ||
    b.revision - a.revision ||
    a.id.localeCompare(b.id)
  );
}

function matchesMemoryQuery(
  entry: MemoryEntry,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
  const haystack = [
    entry.topic,
    entry.text,
    entry.source ?? "",
    entry.sourceUrl ?? "",
    entry.origin,
    entry.confidence ?? "",
    entry.kind ?? "",
    entry.visibility ?? "",
    entry.authorId ?? "",
    entry.supersededBy ?? "",
    ...(entry.links ?? []),
    ...(entry.cues ?? []),
    ...(entry.when ?? []),
    entry.artifact ? `${entry.artifact.name}\n${entry.artifact.body}` : "",
    ...entry.details.flatMap((detail) => [detail.key, detail.value]),
    ...entry.evidence.flatMap((evidence) => [
      evidence.source,
      evidence.note ?? "",
      evidence.threadId ?? "",
      evidence.runId ?? "",
    ]),
    entry.metadata === undefined ? "" : JSON.stringify(entry.metadata),
  ]
    .join("\n")
    .normalize("NFKC")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function cleanRevisionNumber(revision: number): number {
  if (!Number.isInteger(revision) || revision < 1)
    throw new TypeError("Memory revision must be a positive integer.");
  return revision;
}

function toEntry(row: EntryRow): MemoryEntry {
  const { rev: _rev, ...entry } = row;
  void _rev;
  return structuredClone(entry);
}

function toEntryRow(entry: MemoryEntry): EntryRow {
  return { ...structuredClone(entry), rev: entry.revision };
}

function toRevision(row: RevisionRow): MemoryRevision {
  const { rev: _rev, ...revision } = row;
  void _rev;
  return structuredClone(revision);
}

function toProposal(row: ProposalRow): MemoryProposal {
  const { rev: _rev, ...proposal } = row;
  void _rev;
  return structuredClone(proposal);
}

function toProposalRow(proposal: MemoryProposal, rev: number): ProposalRow {
  return { ...structuredClone(proposal), rev };
}

function toUndo(row: UndoRow): MemoryUndoRecord {
  const { rev: _rev, ...undo } = row;
  void _rev;
  return structuredClone(undo);
}

function toUndoRow(undo: MemoryUndoRecord): UndoRow {
  return { ...structuredClone(undo), rev: 1 };
}

export { FileMemoryPort as FileBackedMemoryPort };
