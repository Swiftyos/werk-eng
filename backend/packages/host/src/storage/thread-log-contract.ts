/** Product-neutral thread persistence contracts; no filesystem or database imports. */

/** Storage-owned sequence metadata is added to object events; primitive events use {seq, value}. */
export interface ThreadEvent {
  seq: number;
  [key: string]: unknown;
}

export interface ThreadData<History = unknown> {
  history: History[];
  events: ThreadEvent[];
}

/** A read snapshot includes the epoch and high-water mark needed by safe cursors. */
export interface ThreadSnapshot<History = unknown> extends ThreadData<History> {
  generation: string;
  /** Next append sequence; never decreases across replace or rewind. */
  nextSeq: number;
}

export interface ThreadReadWindow {
  /** Exclusive lower bound. Requires generation. */
  afterSeq?: number;
  /** Inclusive lower bound (combined with afterSeq when both are supplied). Requires generation. */
  fromSeq?: number;
  /** Exclusive upper bound. Requires generation. */
  beforeSeq?: number;
  /** Snapshot epoch returned by read(). Required with every sequence bound. */
  generation?: string;
  /** Maximum number of ascending events to return. */
  limit?: number;
}

export interface ThreadJournalRecord {
  generation: string;
  events: ThreadEvent[];
}

/** Explicit mutual exclusion for adapters that commit metadata around a thread-log append. */
export interface ThreadLockStrategy {
  runExclusive<T>(threadId: string, task: () => Promise<T>): Promise<T>;
}

export interface ThreadLog {
  /** File logs expose their file strategy; database logs may require an injected/DB strategy. */
  readonly lockStrategy?: ThreadLockStrategy;
  read<History = unknown>(id: string): Promise<ThreadSnapshot<History>>;
  append(
    id: string,
    eventOrEvents: unknown | readonly unknown[],
  ): Promise<ThreadEvent[]>;
  replace<History = unknown>(
    id: string,
    data: ThreadData<History>,
  ): Promise<void>;
  write<History = unknown>(
    id: string,
    data: ThreadData<History>,
  ): Promise<void>;
  rewind<History = unknown>(
    id: string,
    seq: number,
    options?: { inclusive?: boolean; history?: readonly History[] } | boolean,
  ): Promise<ThreadSnapshot<History>>;
  readWindow(
    id: string,
    options?: ThreadReadWindow | number,
    limit?: number,
  ): Promise<ThreadEvent[]>;
  readSuffix(
    id: string,
    fromSeq: number,
    generation?: string,
  ): Promise<ThreadEvent[]>;
  readTail(id: string, limit: number): Promise<ThreadEvent[]>;
  readHistory<History = unknown>(id: string): Promise<History[]>;
  journal(id: string): Promise<ThreadJournalRecord[]>;
  recover<History = unknown>(id: string): Promise<ThreadSnapshot<History>>;
}

export class ThreadCursorInvalidError extends Error {
  constructor(
    message: string,
    readonly expected?: string,
    readonly actual?: string,
  ) {
    super(message);
    this.name = "ThreadCursorInvalidError";
  }
}

/** Fail closed rather than letting an old epoch silently resume at a reused sequence. */
export function assertCursorGeneration(
  snapshot: Pick<ThreadSnapshot, "generation">,
  generation: string | undefined,
  required: boolean,
): void {
  if (generation === undefined) {
    if (required) {
      throw new ThreadCursorInvalidError(
        "A thread generation cursor is required with sequence bounds; read() returns the current generation.",
        snapshot.generation,
      );
    }
    return;
  }
  if (typeof generation !== "string" || !generation) {
    throw new ThreadCursorInvalidError(
      "Thread cursor generation must be a non-empty string.",
    );
  }
  if (generation !== snapshot.generation) {
    throw new ThreadCursorInvalidError(
      "Thread cursor generation is stale; replace/rewind invalidated it. Resume from a new snapshot.",
      snapshot.generation,
      generation,
    );
  }
}

export function isThreadEventObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function threadEventSeq(event: unknown): number {
  if (
    !isThreadEventObject(event) ||
    !Number.isInteger(event.seq) ||
    (event.seq as number) <= 0
  ) {
    throw new Error("Invalid sequenced thread event.");
  }
  return event.seq as number;
}

/** Assign new storage-owned sequences, replacing any untrusted input seq values. */
export function sequenceThreadAppend(
  events: readonly unknown[],
  start: number,
): ThreadEvent[] {
  if (!Number.isInteger(start) || start < 1)
    throw new RangeError("Thread nextSeq must be positive.");
  let next = start;
  return events.map((event) => {
    const sequenced = isThreadEventObject(event)
      ? structuredClone(event)
      : { value: structuredClone(event) };
    sequenced.seq = next++;
    return sequenced as ThreadEvent;
  });
}

/**
 * Preserve every supplied seq, allocate missing values above the durable high-water mark,
 * and reject non-monotonic input. The caller retains max(highWater, lastSeq + 1) as nextSeq.
 */
export function sequenceThreadReplacement(
  events: readonly unknown[],
  highWater: number,
): ThreadEvent[] {
  if (!Number.isInteger(highWater) || highWater < 1) {
    throw new RangeError("Thread nextSeq high-water mark must be positive.");
  }
  let previous = 0;
  let next = highWater;
  return events.map((event) => {
    const sequenced = isThreadEventObject(event)
      ? structuredClone(event)
      : { value: structuredClone(event) };
    if (sequenced.seq === undefined)
      sequenced.seq = Math.max(next, previous + 1);
    const seq = threadEventSeq(sequenced);
    if (seq <= previous)
      throw new Error(
        "Replacement event sequences must be strictly increasing.",
      );
    previous = seq;
    next = Math.max(next, seq + 1);
    return sequenced as ThreadEvent;
  });
}
