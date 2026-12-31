import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ThreadAppendInput,
  ThreadArchiveInput,
  ThreadEventInput,
  ThreadListInput,
  ThreadPort,
  ThreadRecoverInput,
  ThreadResumeInput,
  ThreadResumeResult,
  ThreadRewindInput,
  ThreadStartInput,
  WorkspacePort,
} from "@engbench/core";
import {
  HOST_PROTOCOL_VERSION,
  THREAD_IDEMPOTENCY_KEY_PATTERN,
  THREAD_IDEMPOTENCY_METADATA_KEY,
  THREAD_ROLES,
  type HostPushEvent,
  type ThreadEvent as ProtocolThreadEvent,
  type ThreadForkInput,
  type ThreadForkResult,
  type ThreadInfo,
  type ThreadMessage,
  type ThreadOwner,
  type ThreadRole,
} from "@engbench/protocol";
import {
  RevConflict,
  StaleWriterError,
  type DataBackend,
  type ThreadLockStrategy,
  type ThreadLog,
  type ThreadEvent as StorageThreadEvent,
} from "../storage/index";

export const THREAD_COLLECTION = "threads";
export const THREAD_REWIND_COLLECTION = "thread-rewinds";

interface StoredThreadInfo extends ThreadInfo {
  rev: number;
}

type StoredMessage = ThreadMessage & { recordKind: "message" };
type StoredEvent = ProtocolThreadEvent & { recordKind: "event" };
type StoredRecord = StoredMessage | StoredEvent;

interface AppendRecordInput {
  kind: "message" | "event";
  idempotencyKey?: string;
  type?: string;
  role: ThreadRole;
  content: string;
  turn?: number;
  data?: Record<string, unknown>;
  toolCall?: ThreadAppendInput["toolCall"];
  toolResult?: ThreadAppendInput["toolResult"];
  metadata?: Record<string, unknown>;
}

export type ThreadRewindTarget =
  { turn: number } | { seq: number } | { messageId: string };

export interface ThreadRewindJournal {
  version: 1;
  id: string;
  threadId: string;
  target: ThreadRewindTarget;
  removed: Array<ThreadMessage | ProtocolThreadEvent>;
  createdAt: number;
}

interface StoredRewindJournal extends Omit<ThreadRewindJournal, "removed"> {
  rev: number;
  removed: StoredRecord[];
}

export interface FileThreadAdapterOptions {
  /** Shared metadata backend, normally the same backend used by the workspace adapter. */
  backend: DataBackend;
  /** Shared per-thread snapshot/journal log, normally FileStorage.threadLog. */
  threadLog: ThreadLog;
  /** Required for ThreadLog implementations that do not expose their own strategy. */
  lockStrategy?: ThreadLockStrategy;
  /** Required only when start() receives projectPath without workspaceId. */
  workspaces?: Pick<WorkspacePort, "open">;
  now?: () => number;
  /** Close the shared backend from close(); defaults to false. */
  closeBackend?: boolean;
  /** Optional push event callback for real-time thread record and metadata updates. */
  onEvent?: (event: HostPushEvent) => void;
}

interface ThreadReadState {
  all: StoredRecord[];
  active: StoredRecord[];
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** @deprecated Legacy input/persistence location retained for backward compatibility. */
export { THREAD_IDEMPOTENCY_METADATA_KEY };

export class ThreadIdempotencyConflictError extends Error {
  constructor(
    readonly idempotencyKey: string,
    message?: string,
  ) {
    super(
      message ??
        `Thread idempotency key ${idempotencyKey} was already used for a different request.`,
    );
    this.name = "ThreadIdempotencyConflictError";
  }
}

function assertId(value: string, label: string): void {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new TypeError(
      label + " must be 1-128 safe characters (letters, digits, ., _, -).",
    );
  }
}

function assertRole(value: ThreadRole): void {
  if (!(THREAD_ROLES as readonly string[]).includes(value)) {
    throw new TypeError("Invalid thread role: " + String(value));
  }
}

function assertContent(value: string, label = "content"): void {
  if (typeof value !== "string")
    throw new TypeError(label + " must be a string.");
}

function assertRecordObject(
  value: Record<string, unknown> | undefined,
  label: string,
): void {
  if (
    value !== undefined &&
    (!value || typeof value !== "object" || Array.isArray(value))
  ) {
    throw new TypeError(label + " must be an object.");
  }
}

function assertIdempotencyKey(
  value: unknown,
  label = "idempotencyKey",
): string {
  if (
    typeof value !== "string" ||
    !THREAD_IDEMPOTENCY_KEY_PATTERN.test(value)
  ) {
    throw new TypeError(
      label + " must be 1-128 safe characters (letters, digits, ., _, -).",
    );
  }
  return value;
}

function readIdempotencyKey(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (
    metadata === undefined ||
    !Object.hasOwn(metadata, THREAD_IDEMPOTENCY_METADATA_KEY)
  ) {
    return undefined;
  }
  return assertIdempotencyKey(
    metadata[THREAD_IDEMPOTENCY_METADATA_KEY],
    THREAD_IDEMPOTENCY_METADATA_KEY,
  );
}

function resolveIdempotencyKey(
  topLevel: unknown,
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const key =
    topLevel === undefined ? undefined : assertIdempotencyKey(topLevel);
  const legacy = readIdempotencyKey(metadata);
  if (key !== undefined && legacy !== undefined && key !== legacy) {
    throw new TypeError(
      "idempotencyKey and " +
        THREAD_IDEMPOTENCY_METADATA_KEY +
        " must match when both are supplied.",
    );
  }
  return key ?? legacy;
}

function withoutIdempotencyKey(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (metadata === undefined) return undefined;
  const cleaned = structuredClone(metadata);
  delete cleaned[THREAD_IDEMPOTENCY_METADATA_KEY];
  return cleaned;
}

function assertTurn(value: number, label = "turn"): void {
  if (!Number.isInteger(value) || value < 1)
    throw new RangeError(label + " must be a positive integer.");
}

function assertLimit(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new RangeError("limit must be a non-negative integer.");
  }
}

function assertOwner(owner: ThreadOwner | undefined): ThreadOwner {
  const resolved = owner ?? ({ kind: "user" } as ThreadOwner);
  if (!resolved || !["user", "bot", "system"].includes(resolved.kind)) {
    throw new TypeError("Invalid thread owner kind.");
  }
  if (resolved.id !== undefined) assertId(resolved.id, "owner.id");
  return structuredClone(resolved);
}

function conflict(error: unknown): boolean {
  return (
    error instanceof RevConflict ||
    error instanceof StaleWriterError ||
    (error instanceof Error &&
      (error.name === "RevConflict" || error.name === "StaleWriterError"))
  );
}

function parseRecord(value: StorageThreadEvent): StoredRecord {
  const candidate = value as unknown as Record<string, unknown>;
  if (
    candidate.version !== HOST_PROTOCOL_VERSION ||
    typeof candidate.id !== "string" ||
    !candidate.id ||
    typeof candidate.threadId !== "string" ||
    !candidate.threadId ||
    !Number.isInteger(candidate.seq) ||
    (candidate.seq as number) < 1 ||
    !Number.isInteger(candidate.turn) ||
    (candidate.turn as number) < 1 ||
    typeof candidate.role !== "string" ||
    !(THREAD_ROLES as readonly string[]).includes(candidate.role) ||
    typeof candidate.content !== "string" ||
    typeof candidate.createdAt !== "number" ||
    !Number.isFinite(candidate.createdAt) ||
    (candidate.recordKind !== "message" && candidate.recordKind !== "event")
  ) {
    throw new Error("Invalid persisted thread record.");
  }
  if (
    candidate.recordKind === "event" &&
    (typeof candidate.type !== "string" || !candidate.type)
  ) {
    throw new Error("Invalid persisted thread event.");
  }
  const record = structuredClone(value) as unknown as StoredRecord;
  const normalized = record as unknown as Record<string, unknown>;
  if (normalized.metadata !== undefined) {
    assertRecordObject(
      normalized.metadata as Record<string, unknown>,
      "persisted metadata",
    );
  }
  const idempotencyKey = resolveIdempotencyKey(
    normalized.idempotencyKey,
    normalized.metadata as Record<string, unknown> | undefined,
  );
  // Legacy log records remain readable, while every in-memory/public view exposes
  // the same top-level wire shape as newly persisted records.
  if (idempotencyKey !== undefined) normalized.idempotencyKey = idempotencyKey;
  return record;
}

function publicRecord(
  record: StoredRecord,
): ThreadMessage | ProtocolThreadEvent {
  const { recordKind: _recordKind, ...value } = record;
  void _recordKind;
  const candidate = value as unknown as Record<string, unknown>;
  if (candidate.metadata !== undefined) {
    assertRecordObject(
      candidate.metadata as Record<string, unknown>,
      "persisted metadata",
    );
  }
  const idempotencyKey = resolveIdempotencyKey(
    candidate.idempotencyKey,
    candidate.metadata as Record<string, unknown> | undefined,
  );
  if (idempotencyKey !== undefined) candidate.idempotencyKey = idempotencyKey;
  if (candidate.metadata !== undefined) {
    candidate.metadata = withoutIdempotencyKey(
      candidate.metadata as Record<string, unknown>,
    );
  }
  return structuredClone(value) as ThreadMessage | ProtocolThreadEvent;
}

function persistedJsonValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  const serialized = JSON.stringify(value);
  return serialized === undefined ? undefined : JSON.parse(serialized);
}

function sameIdempotentRequest(
  record: StoredRecord,
  input: AppendRecordInput,
): boolean {
  const candidate = record as unknown as Record<string, unknown>;
  return (
    candidate.recordKind === input.kind &&
    candidate.role === input.role &&
    candidate.content === input.content &&
    candidate.type === input.type &&
    (input.turn === undefined || candidate.turn === input.turn) &&
    isDeepStrictEqual(
      persistedJsonValue(candidate.data),
      persistedJsonValue(input.data),
    ) &&
    isDeepStrictEqual(
      persistedJsonValue(candidate.toolCall),
      persistedJsonValue(input.toolCall),
    ) &&
    isDeepStrictEqual(
      persistedJsonValue(candidate.toolResult),
      persistedJsonValue(input.toolResult),
    ) &&
    isDeepStrictEqual(
      persistedJsonValue(
        withoutIdempotencyKey(
          candidate.metadata as Record<string, unknown> | undefined,
        ),
      ),
      persistedJsonValue(withoutIdempotencyKey(input.metadata)),
    )
  );
}

function publicThread(stored: StoredThreadInfo): ThreadInfo {
  const { rev: _rev, ...thread } = stored;
  void _rev;
  return structuredClone(thread);
}

function publicJournal(stored: StoredRewindJournal): ThreadRewindJournal {
  const { rev: _rev, ...journal } = stored;
  void _rev;
  return {
    ...structuredClone(journal),
    removed: journal.removed.map(publicRecord),
  };
}

/** Persistent thread metadata plus a shared, sequenced message/event journal. */
export class FileThreadAdapter implements ThreadPort {
  private readonly backend: DataBackend;
  private readonly threadLog: ThreadLog;
  private readonly lockStrategy: ThreadLockStrategy;
  private readonly workspaces: Pick<WorkspacePort, "open"> | undefined;
  private readonly now: () => number;
  private readonly closeBackend: boolean;
  private readonly onEvent: ((event: HostPushEvent) => void) | undefined;

  constructor(options: FileThreadAdapterOptions) {
    if (!options?.backend || !options.threadLog) {
      throw new TypeError(
        "FileThreadAdapter requires both a DataBackend and a ThreadLog.",
      );
    }
    this.backend = options.backend;
    this.threadLog = options.threadLog;
    const lockStrategy = options.lockStrategy ?? options.threadLog.lockStrategy;
    if (!lockStrategy) {
      throw new TypeError(
        "FileThreadAdapter requires an explicit lockStrategy for this ThreadLog.",
      );
    }
    this.lockStrategy = lockStrategy;
    this.workspaces = options.workspaces;
    this.now = options.now ?? Date.now;
    this.closeBackend = options.closeBackend ?? false;
    this.onEvent = options.onEvent;
  }

  private lock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    assertId(threadId, "threadId");
    // The strategy makes turn validation + append + metadata revision one critical
    // section. File logs use flock; database compositions inject their DB strategy.
    return this.lockStrategy.runExclusive(threadId, task);
  }

  private async storedThreads(): Promise<StoredThreadInfo[]> {
    const records =
      await this.backend.load<StoredThreadInfo>(THREAD_COLLECTION);
    for (const thread of records) {
      if (
        thread.version !== HOST_PROTOCOL_VERSION ||
        !Number.isInteger(thread.rev) ||
        thread.rev < 1
      ) {
        throw new Error("Invalid persisted thread metadata: " + thread.id);
      }
    }
    return records;
  }

  private async requiredThread(threadId: string): Promise<StoredThreadInfo> {
    assertId(threadId, "threadId");
    const thread = (await this.storedThreads()).find(
      (candidate) => candidate.id === threadId,
    );
    if (!thread) throw new Error("Thread not found: " + threadId);
    return thread;
  }

  private async readState(threadId: string): Promise<ThreadReadState> {
    const data = await this.threadLog.read(threadId);
    const journals = await this.backend.load<StoredRewindJournal>(
      THREAD_REWIND_COLLECTION,
    );
    const all = data.events
      .map(parseRecord)
      .filter((record) => record.threadId === threadId);
    all.sort((a, b) => a.seq - b.seq);
    let previousSeq = 0;
    let previousTurn = 0;
    for (const record of all) {
      if (record.seq <= previousSeq)
        throw new Error("Duplicate or non-monotonic thread sequence.");
      if (record.turn < previousTurn)
        throw new Error("Persisted thread turns are not monotonic.");
      previousSeq = record.seq;
      previousTurn = record.turn;
    }
    const removed = new Set(
      journals
        .filter((journal) => journal.threadId === threadId)
        .flatMap((journal) => journal.removed.map((record) => record.id)),
    );
    return { all, active: all.filter((record) => !removed.has(record.id)) };
  }

  async list(input: ThreadListInput = {}): Promise<ThreadInfo[]> {
    assertLimit(input.limit);
    if (input.workspaceId !== undefined)
      assertId(input.workspaceId, "workspaceId");
    const owner =
      input.owner === undefined ? undefined : assertOwner(input.owner);
    return (await this.storedThreads())
      .filter(
        (thread) =>
          input.workspaceId === undefined ||
          thread.workspaceId === input.workspaceId,
      )
      .filter(
        (thread) =>
          !owner ||
          (thread.owner.kind === owner.kind &&
            (owner.id === undefined || thread.owner.id === owner.id)),
      )
      .filter(
        (thread) =>
          input.archived === undefined ||
          (input.archived
            ? thread.archivedAt !== null
            : thread.archivedAt === null),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, input.limit)
      .map(publicThread);
  }

  async get(threadId: string): Promise<ThreadInfo | undefined> {
    assertId(threadId, "threadId");
    const thread = (await this.storedThreads()).find(
      (candidate) => candidate.id === threadId,
    );
    return thread ? publicThread(thread) : undefined;
  }

  async start(input: ThreadStartInput): Promise<ThreadInfo> {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) throw new TypeError("Thread title must be a non-empty string.");
    assertContent(input.prompt, "prompt");
    if (!input.prompt.trim())
      throw new TypeError("Initial prompt must not be empty.");
    assertRecordObject(input.metadata, "metadata");
    const owner = assertOwner(input.owner);
    if (input.worktreeId !== undefined && input.worktreeId !== null) {
      assertId(input.worktreeId, "worktreeId");
    }
    const workspaceId = await this.resolveWorkspace(input);
    const threadId = randomUUID();
    const timestamp = this.now();
    const stored: StoredThreadInfo = {
      version: HOST_PROTOCOL_VERSION,
      id: threadId,
      workspaceId,
      worktreeId: input.worktreeId ?? null,
      title,
      status: "idle",
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      interrupted: false,
      failed: false,
      owner,
      ...(input.metadata !== undefined || input.projectPath !== undefined
        ? {
            metadata: {
              ...structuredClone(input.metadata ?? {}),
              ...(input.projectPath !== undefined
                ? { projectPath: input.projectPath }
                : {}),
            },
          }
        : {}),
      rev: 1,
    };

    return this.lock(threadId, async () => {
      await this.createMetadata(stored);
      const initial: StoredMessage = {
        version: HOST_PROTOCOL_VERSION,
        id: randomUUID(),
        threadId,
        // FileThreadLog owns and replaces this placeholder with the durable sequence.
        seq: 0,
        turn: 1,
        role: "user",
        content: input.prompt,
        createdAt: timestamp,
        recordKind: "message",
      };
      try {
        await this.threadLog.append(threadId, initial);
      } catch (error) {
        await this.markFailedStart(threadId, error);
        throw error;
      }
      return publicThread(stored);
    });
  }

  async append(input: ThreadAppendInput): Promise<ThreadMessage> {
    assertRole(input.role);
    assertContent(input.content);
    assertRecordObject(input.metadata, "metadata");
    const idempotencyKey = resolveIdempotencyKey(
      input.idempotencyKey,
      input.metadata,
    );
    if (input.turn !== undefined) assertTurn(input.turn);
    const record = await this.lock(input.threadId, () =>
      this.appendRecord(input.threadId, {
        kind: "message",
        idempotencyKey,
        role: input.role,
        content: input.content,
        turn: input.turn,
        toolCall: input.toolCall,
        toolResult: input.toolResult,
        metadata: withoutIdempotencyKey(input.metadata),
      }),
    );
    return publicRecord(record) as ThreadMessage;
  }

  async appendEvent(input: ThreadEventInput): Promise<ProtocolThreadEvent> {
    assertRole(input.role);
    assertContent(input.content);
    assertTurn(input.turn);
    assertRecordObject(input.metadata, "metadata");
    const idempotencyKey = resolveIdempotencyKey(
      input.idempotencyKey,
      input.metadata,
    );
    assertRecordObject(input.data, "data");
    const type = typeof input.type === "string" ? input.type.trim() : "";
    if (!type)
      throw new TypeError("Thread event type must be a non-empty string.");
    const record = await this.lock(input.threadId, () =>
      this.appendRecord(input.threadId, {
        kind: "event",
        idempotencyKey,
        type,
        role: input.role,
        content: input.content,
        turn: input.turn,
        data: input.data,
        toolCall: input.toolCall,
        toolResult: input.toolResult,
        metadata: withoutIdempotencyKey(input.metadata),
      }),
    );
    return publicRecord(record) as ProtocolThreadEvent;
  }

  async resume(input: ThreadResumeInput): Promise<ThreadResumeResult> {
    const afterSeq = input.afterSeq;
    if (
      afterSeq !== undefined &&
      (!Number.isInteger(afterSeq) || afterSeq < 0)
    ) {
      throw new RangeError("afterSeq must be a non-negative integer.");
    }
    return this.lock(input.threadId, async () => {
      const thread = await this.requiredThread(input.threadId);
      const state = await this.readState(input.threadId);
      // Zero is the conventional beginning-of-log cursor. Every other cursor must
      // name an active record; a missing or rewound cursor returns a replacement snapshot.
      const resumed =
        afterSeq === undefined ||
        afterSeq === 0 ||
        state.active.some((record) => record.seq === afterSeq);
      const selected =
        resumed && afterSeq !== undefined
          ? state.active.filter((record) => record.seq > afterSeq)
          : state.active;
      const messages: ThreadMessage[] = [];
      const events: ProtocolThreadEvent[] = [];
      for (const record of selected) {
        if (record.recordKind === "message")
          messages.push(publicRecord(record) as ThreadMessage);
        else events.push(publicRecord(record) as ProtocolThreadEvent);
      }
      return { thread: publicThread(thread), messages, events, resumed };
    });
  }

  async rewind(input: ThreadRewindInput): Promise<ThreadInfo> {
    const targets = [input.turn, input.seq, input.messageId].filter(
      (value) => value !== undefined,
    );
    if (targets.length !== 1)
      throw new TypeError("Specify exactly one of turn, seq, or messageId.");
    if (input.turn !== undefined) assertTurn(input.turn);
    if (
      input.seq !== undefined &&
      (!Number.isInteger(input.seq) || input.seq < 0)
    ) {
      throw new RangeError("seq must be a non-negative integer.");
    }
    if (input.messageId !== undefined) assertId(input.messageId, "messageId");

    return this.lock(input.threadId, async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const thread = await this.requiredThread(input.threadId);
        const state = await this.readState(input.threadId);
        const target: ThreadRewindTarget =
          input.turn !== undefined
            ? { turn: input.turn }
            : input.seq !== undefined
              ? { seq: input.seq }
              : { messageId: input.messageId! };
        let predicate: (record: StoredRecord) => boolean;
        if (input.turn !== undefined) {
          if (!state.active.some((record) => record.turn === input.turn)) {
            throw new Error(
              "Rewind turn does not exist in the active thread: " + input.turn,
            );
          }
          predicate = (record) => record.turn <= input.turn!;
        } else if (input.seq !== undefined) {
          if (
            input.seq > 0 &&
            !state.active.some((record) => record.seq === input.seq)
          ) {
            throw new Error(
              "Rewind seq does not exist in the active thread: " + input.seq,
            );
          }
          predicate = (record) => record.seq <= input.seq!;
        } else {
          const message = state.active.find(
            (record) =>
              record.recordKind === "message" && record.id === input.messageId,
          );
          if (!message)
            throw new Error(
              "Rewind message does not exist in the active thread: " +
                input.messageId,
            );
          const seq = message.seq;
          predicate = (record) => record.seq <= seq;
        }
        const removed = state.active.filter((record) => !predicate(record));
        const timestamp = this.now();
        const next: StoredThreadInfo = {
          ...structuredClone(thread),
          updatedAt: Math.max(timestamp, thread.updatedAt),
          rev: thread.rev + 1,
        };
        if (removed.length === 0) {
          try {
            await this.backend.write({
              [THREAD_COLLECTION]: {
                put: [next],
                expectedRev: { [thread.id]: thread.rev },
              },
            });
            return publicThread(next);
          } catch (error) {
            if (!conflict(error) || attempt === 7) throw error;
            continue;
          }
        }
        const journal: StoredRewindJournal = {
          version: HOST_PROTOCOL_VERSION,
          id: randomUUID(),
          threadId: thread.id,
          target,
          removed,
          createdAt: timestamp,
          rev: 1,
        };
        try {
          // The active-view change and its recovery evidence commit in one backend batch.
          await this.backend.write({
            [THREAD_REWIND_COLLECTION]: { put: [journal] },
            [THREAD_COLLECTION]: {
              put: [next],
              expectedRev: { [thread.id]: thread.rev },
            },
          });
          return publicThread(next);
        } catch (error) {
          if (!conflict(error) || attempt === 7) throw error;
        }
      }
      throw new Error("Thread rewind retry exhausted.");
    });
  }

  async fork(input: ThreadForkInput): Promise<ThreadForkResult> {
    assertId(input.threadId, "threadId");
    if (
      input.upToTurn !== undefined &&
      (!Number.isInteger(input.upToTurn) || input.upToTurn < 1)
    ) {
      throw new RangeError("upToTurn must be a positive integer.");
    }
    if (
      input.upToSeq !== undefined &&
      (!Number.isInteger(input.upToSeq) || input.upToSeq < 1)
    ) {
      throw new RangeError("upToSeq must be a positive integer.");
    }
    if (
      input.title !== undefined &&
      (typeof input.title !== "string" || !input.title.trim())
    ) {
      throw new TypeError("Fork title must be a non-empty string.");
    }
    const source = await this.requiredThread(input.threadId);
    const state = await this.readState(input.threadId);
    const filtered = state.active.filter((record) => {
      if (input.upToTurn !== undefined && record.turn > input.upToTurn) {
        return false;
      }
      if (input.upToSeq !== undefined && record.seq > input.upToSeq) {
        return false;
      }
      return true;
    });
    const timestamp = this.now();
    const forkId = randomUUID();
    const title = input.title?.trim() || source.title + " (fork)";
    const forked: StoredThreadInfo = {
      version: HOST_PROTOCOL_VERSION,
      id: forkId,
      workspaceId: source.workspaceId,
      ...(source.worktreeId !== undefined
        ? { worktreeId: source.worktreeId }
        : {}),
      title,
      status: "idle",
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      interrupted: false,
      failed: false,
      owner: structuredClone(source.owner),
      metadata: {
        ...(source.metadata ? structuredClone(source.metadata) : {}),
        forkedFromThreadId: source.id,
        ...(input.upToTurn !== undefined
          ? { forkedAtTurn: input.upToTurn }
          : {}),
        ...(input.upToSeq !== undefined ? { forkedAtSeq: input.upToSeq } : {}),
      },
      rev: 1,
    };
    await this.backend.write({ [THREAD_COLLECTION]: { put: [forked] } });
    let copiedRecords = 0;
    for (const record of filtered) {
      if (record.recordKind === "message") {
        await this.appendRecord(forkId, {
          kind: "message",
          role: record.role,
          content: record.content,
          turn: record.turn,
          ...(record.toolCall !== undefined
            ? { toolCall: record.toolCall }
            : {}),
          ...(record.toolResult !== undefined
            ? { toolResult: record.toolResult }
            : {}),
          ...(record.metadata !== undefined
            ? { metadata: record.metadata }
            : {}),
        });
      } else {
        await this.appendRecord(forkId, {
          kind: "event",
          type: record.type,
          role: record.role,
          content: record.content,
          turn: record.turn,
          ...(record.data !== undefined ? { data: record.data } : {}),
          ...(record.toolCall !== undefined
            ? { toolCall: record.toolCall }
            : {}),
          ...(record.toolResult !== undefined
            ? { toolResult: record.toolResult }
            : {}),
          ...(record.metadata !== undefined
            ? { metadata: record.metadata }
            : {}),
        });
      }
      copiedRecords += 1;
    }
    const latest = await this.requiredThread(forkId);
    const info = publicThread(latest);
    this.onEvent?.({ type: "thread.updated", thread: info });
    return { thread: info, copiedRecords };
  }

  async archive(input: ThreadArchiveInput): Promise<ThreadInfo> {
    return this.lock(input.threadId, async () => {
      const archived = input.archived ?? true;
      if (typeof archived !== "boolean")
        throw new TypeError("archived must be a boolean.");
      const thread = await this.mutateThread(input.threadId, (current) => ({
        ...current,
        archivedAt: archived ? Math.max(this.now(), current.createdAt) : null,
      }));
      return publicThread(thread);
    });
  }

  async recover(input: ThreadRecoverInput): Promise<ThreadInfo> {
    const strategy = input.strategy ?? "resume";
    if (!["resume", "restart", "mark-idle"].includes(strategy)) {
      throw new TypeError(
        "Unknown thread recovery strategy: " + String(strategy),
      );
    }
    if (input.reason !== undefined && typeof input.reason !== "string") {
      throw new TypeError("Recovery reason must be a string.");
    }
    return this.lock(input.threadId, async () => {
      await this.requiredThread(input.threadId);
      // Startup recovery first compacts every valid journaled append. Its generation and
      // high-water mark make a crash during this compaction safe to repeat.
      await this.threadLog.recover(input.threadId);
      const thread = await this.mutateThread(input.threadId, (current) => {
        const now = this.now();
        const wasActive =
          current.status === "running" || current.status === "waiting";
        const wasInterrupted = wasActive || current.interrupted;
        const next = structuredClone(current);
        if (wasActive && !next.interruption) {
          next.interruption = {
            at: now,
            ...(input.reason !== undefined && { reason: input.reason }),
            recoverable: true,
          };
        }
        // Every strategy first removes the unsafe running/waiting state. mark-idle
        // leaves the interruption visible; resume/restart clear only the active flag.
        next.status = "idle";
        next.interrupted = strategy === "mark-idle" ? wasInterrupted : false;
        if (strategy === "restart") next.failed = false;
        // interruption and failure objects are deliberately retained as history.
        return next;
      });
      return publicThread(thread);
    });
  }

  /** Removed records remain inspectable; rewind never erases the canonical log. */
  async rewindJournal(threadId: string): Promise<ThreadRewindJournal[]> {
    assertId(threadId, "threadId");
    await this.requiredThread(threadId);
    const journals = await this.backend.load<StoredRewindJournal>(
      THREAD_REWIND_COLLECTION,
    );
    return journals
      .filter((journal) => journal.threadId === threadId)
      .map(publicJournal);
  }

  async flush(): Promise<void> {
    await this.backend.flush();
  }

  async close(): Promise<void> {
    await this.backend.flush();
    if (this.closeBackend) await this.backend.close?.();
  }

  private async resolveWorkspace(input: ThreadStartInput): Promise<string> {
    if (input.workspaceId !== undefined) {
      assertId(input.workspaceId, "workspaceId");
      return input.workspaceId;
    }
    if (!input.projectPath)
      throw new TypeError("workspaceId or projectPath is required.");
    if (!this.workspaces) {
      throw new Error(
        "A WorkspacePort is required to start a thread from projectPath alone.",
      );
    }
    const workspace = await this.workspaces.open(input.projectPath);
    return workspace.id;
  }

  private async createMetadata(thread: StoredThreadInfo): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await this.backend.write({ [THREAD_COLLECTION]: { put: [thread] } });
        return;
      } catch (error) {
        if (!conflict(error) || attempt === 7) throw error;
      }
    }
  }

  private async markFailedStart(
    threadId: string,
    cause: unknown,
  ): Promise<void> {
    try {
      await this.mutateThread(threadId, (current) => ({
        ...current,
        status: "failed",
        failed: true,
        failure: {
          at: this.now(),
          message: cause instanceof Error ? cause.message : String(cause),
          recoverable: false,
        },
      }));
    } catch {
      // Preserve the original append error; the metadata remains for later recovery.
    }
  }

  private async appendRecord(
    threadId: string,
    input: AppendRecordInput,
  ): Promise<StoredRecord> {
    const idempotencyKey = resolveIdempotencyKey(
      input.idempotencyKey,
      input.metadata,
    );
    const normalizedInput: AppendRecordInput = {
      ...input,
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      metadata: withoutIdempotencyKey(input.metadata),
    };
    await this.requiredThread(threadId);
    const state = await this.readState(threadId);

    if (idempotencyKey !== undefined) {
      const matches = state.all.filter(
        (record) => record.idempotencyKey === idempotencyKey,
      );
      if (matches.length > 1) {
        throw new Error(
          "Corrupt thread log contains duplicate idempotency key " +
            idempotencyKey +
            "; refusing to append.",
        );
      }
      const existing = matches[0];
      if (existing) {
        if (!state.active.includes(existing)) {
          throw new ThreadIdempotencyConflictError(
            idempotencyKey,
            `Thread idempotency key ${idempotencyKey} belongs to an original append that was rewound; ` +
              "a new idempotency key is required.",
          );
        }
        if (!sameIdempotentRequest(existing, normalizedInput)) {
          throw new ThreadIdempotencyConflictError(idempotencyKey);
        }
        // The event may have committed before a crash or metadata revision conflict.
        // Reconcile only the metadata high-water mark; never journal the event again.
        await this.reconcileAppendMetadata(threadId, existing);
        return existing;
      }
    }

    const latestTurn = state.all.at(-1)?.turn ?? 1;
    const turn = normalizedInput.turn ?? latestTurn;
    assertTurn(turn);
    if (turn < latestTurn) {
      throw new RangeError(
        "Thread turn " +
          turn +
          " is older than the latest turn " +
          latestTurn +
          ".",
      );
    }
    const timestamp = this.now();
    const base = {
      version: HOST_PROTOCOL_VERSION,
      id: randomUUID(),
      threadId,
      seq: 0,
      turn,
      role: normalizedInput.role,
      content: normalizedInput.content,
      createdAt: timestamp,
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      ...(normalizedInput.toolCall !== undefined && {
        toolCall: structuredClone(normalizedInput.toolCall),
      }),
      ...(normalizedInput.toolResult !== undefined && {
        toolResult: structuredClone(normalizedInput.toolResult),
      }),
      ...(normalizedInput.metadata !== undefined && {
        metadata: structuredClone(normalizedInput.metadata),
      }),
    };
    const pending: StoredRecord =
      normalizedInput.kind === "message"
        ? { ...base, recordKind: "message" }
        : {
            ...base,
            recordKind: "event",
            type: normalizedInput.type!,
            ...(normalizedInput.data !== undefined && {
              data: structuredClone(normalizedInput.data),
            }),
          };
    const appended = await this.threadLog.append(threadId, pending);
    const record = parseRecord(appended[0]!);
    await this.reconcileAppendMetadata(threadId, record);
    this.onEvent?.({
      type: "thread.record",
      threadId,
      record: publicRecord(record),
    });
    return record;
  }

  /**
   * Idempotently reconcile metadata after the event journal has made the append visible.
   * The two stores have no shared transaction: keyed retries reconcile deterministically,
   * while an unkeyed caller cannot distinguish a crash retry from an intentional new append.
   */
  private async reconcileAppendMetadata(
    threadId: string,
    record: StoredRecord,
  ): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.requiredThread(threadId);
      const updatedAt = Math.max(current.updatedAt, record.createdAt);
      if (updatedAt === current.updatedAt) return;
      const next: StoredThreadInfo = {
        ...structuredClone(current),
        updatedAt,
        rev: current.rev + 1,
      };
      try {
        await this.backend.write({
          [THREAD_COLLECTION]: {
            put: [next],
            expectedRev: { [threadId]: current.rev },
          },
        });
        return;
      } catch (error) {
        if (!conflict(error) || attempt === 7) throw error;
      }
    }
    throw new Error("Thread append metadata reconciliation retry exhausted.");
  }

  private async mutateThread(
    threadId: string,
    mutation: (current: StoredThreadInfo) => StoredThreadInfo,
  ): Promise<StoredThreadInfo> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.requiredThread(threadId);
      const changed = mutation(current);
      const next: StoredThreadInfo = {
        ...changed,
        id: current.id,
        version: HOST_PROTOCOL_VERSION,
        createdAt: current.createdAt,
        updatedAt: Math.max(this.now(), current.updatedAt, changed.updatedAt),
        rev: current.rev + 1,
      };
      try {
        await this.backend.write({
          [THREAD_COLLECTION]: {
            put: [next],
            expectedRev: { [current.id]: current.rev },
          },
        });
        return next;
      } catch (error) {
        if (!conflict(error) || attempt === 7) throw error;
      }
    }
    throw new Error("Thread metadata update retry exhausted.");
  }
}

/** Port-oriented alias for composition code. */
export { FileThreadAdapter as FileThreadPort };
