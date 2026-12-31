import { randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { TextDecoder } from "node:util";
import {
  appendJsonLines,
  readJsonLines,
  withPathLock,
  writeFileAtomicUnlocked,
} from "./durable";
import { resolveDataPathAsync } from "./paths";
import {
  assertCursorGeneration,
  isThreadEventObject,
  sequenceThreadAppend,
  sequenceThreadReplacement,
  threadEventSeq,
  type ThreadData,
  type ThreadEvent,
  type ThreadJournalRecord,
  type ThreadLockStrategy,
  type ThreadLog,
  type ThreadReadWindow,
  type ThreadSnapshot,
} from "./thread-log-contract";

export * from "./thread-log-contract";

interface Snapshot {
  formatVersion: 1;
  generation: string;
  history: unknown[];
  events: ThreadEvent[];
  nextSeq: number;
}

interface ReadState {
  data: ThreadData;
  generation: string;
  nextSeq: number;
  persisted: boolean;
  journal: ThreadJournalRecord[];
}

function emptySnapshot(generation = "empty"): Snapshot {
  return { formatVersion: 1, generation, history: [], events: [], nextSeq: 1 };
}

function parseSnapshot(value: unknown): Snapshot {
  if (
    !isThreadEventObject(value) ||
    value.formatVersion !== 1 ||
    typeof value.generation !== "string" ||
    !value.generation ||
    !Array.isArray(value.history) ||
    !Array.isArray(value.events) ||
    !Number.isInteger(value.nextSeq) ||
    (value.nextSeq as number) < 1
  ) {
    throw new Error("Invalid thread snapshot.");
  }
  let previous = 0;
  const events = value.events.map((event) => {
    const seq = threadEventSeq(event);
    if (seq <= previous)
      throw new Error("Thread event sequences must be strictly increasing.");
    previous = seq;
    return structuredClone(event) as ThreadEvent;
  });
  if (previous >= (value.nextSeq as number))
    throw new Error("Invalid thread nextSeq.");
  return {
    formatVersion: 1,
    generation: value.generation,
    history: structuredClone(value.history),
    events,
    nextSeq: value.nextSeq as number,
  };
}

function parseThreadJournalRecord(value: unknown): ThreadJournalRecord {
  if (
    !isThreadEventObject(value) ||
    typeof value.generation !== "string" ||
    !value.generation ||
    !Array.isArray(value.events)
  ) {
    throw new Error("Invalid thread journal record.");
  }
  let previous = 0;
  const events = value.events.map((event) => {
    const seq = threadEventSeq(event);
    if (seq <= previous)
      throw new Error("Journal event sequences must be strictly increasing.");
    previous = seq;
    return structuredClone(event) as ThreadEvent;
  });
  if (events.length === 0) throw new Error("Empty thread journal record.");
  return { generation: value.generation, events };
}

function snapshotView<History>(state: ReadState): ThreadSnapshot<History> {
  return {
    history: structuredClone(state.data.history) as History[],
    events: structuredClone(state.data.events),
    generation: state.generation,
    nextSeq: state.nextSeq,
  };
}

/** Cross-process adapter lock, separate from the log's snapshot/journal lock. */
export class FileThreadLockStrategy implements ThreadLockStrategy {
  constructor(readonly dir: string) {}

  async runExclusive<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const key = await resolveDataPathAsync(
      this.dir,
      `${threadId}.runtime-lock`,
      { createRoot: true },
    );
    return withPathLock(key, task);
  }
}

/**
 * Per-thread JSON snapshot plus a JSONL append journal. A stable flock covers each
 * snapshot and its journal; generations fence old journals and external cursors.
 */
export class FileThreadLog implements ThreadLog {
  readonly lockStrategy: ThreadLockStrategy;

  constructor(readonly dir: string) {
    this.lockStrategy = new FileThreadLockStrategy(dir);
  }

  async read<History = unknown>(id: string): Promise<ThreadSnapshot<History>> {
    return this.lock(id, async () =>
      snapshotView<History>(await this.readState(id)),
    );
  }

  /** Append one event or a batch. Returns the stored events, including assigned seq values. */
  async append(
    id: string,
    eventOrEvents: unknown | readonly unknown[],
  ): Promise<ThreadEvent[]> {
    const events = Array.isArray(eventOrEvents)
      ? eventOrEvents
      : [eventOrEvents];
    if (events.length === 0) return [];
    return this.lock(id, async () => {
      const state = await this.readState(id);
      if (!state.persisted) {
        // Establish the generation before its first journal append. Orphan journals retain
        // their generation so a crash between snapshot and journal writes remains recoverable.
        const snapshot = emptySnapshot(state.generation);
        const filePath = await resolveDataPathAsync(this.dir, `${id}.json`, {
          createRoot: true,
        });
        await writeFileAtomicUnlocked(filePath, JSON.stringify(snapshot));
      }
      const sequenced = sequenceThreadAppend(events, state.nextSeq);
      const record: ThreadJournalRecord = {
        generation: state.generation,
        events: sequenced,
      };
      const journalPath = await resolveDataPathAsync(
        this.dir,
        `${id}.journal.jsonl`,
        { createRoot: true },
      );
      await appendJsonLines(journalPath, [record]);
      return structuredClone(sequenced);
    });
  }

  /** Replace snapshot/history, preserve supplied seq values, and fence all older cursors. */
  async replace<History = unknown>(
    id: string,
    data: ThreadData<History>,
  ): Promise<void> {
    return this.lock(id, () => this.replaceUnlocked(id, data));
  }

  async write<History = unknown>(
    id: string,
    data: ThreadData<History>,
  ): Promise<void> {
    await this.replace(id, data);
  }

  /** Rewind the raw view without ever lowering the sequence high-water mark. */
  async rewind<History = unknown>(
    id: string,
    seq: number,
    options:
      { inclusive?: boolean; history?: readonly History[] } | boolean = {},
  ): Promise<ThreadSnapshot<History>> {
    if (!Number.isInteger(seq) || seq < 0)
      throw new RangeError("Rewind seq must be a non-negative integer.");
    return this.lock(id, async () => {
      const state = await this.readState(id);
      const inclusive =
        typeof options === "boolean" ? options : (options.inclusive ?? true);
      const history =
        typeof options === "boolean" ? undefined : options.history;
      const events = state.data.events.filter((event) =>
        inclusive ? event.seq <= seq : event.seq < seq,
      );
      const data: ThreadData<History> = {
        history: structuredClone((history ?? state.data.history) as History[]),
        events: structuredClone(events),
      };
      await this.replaceUnlocked(id, data, state.nextSeq);
      return this.readState(id).then((next) => snapshotView<History>(next));
    });
  }

  /** Read an ascending sequence window. Sequence bounds require the snapshot generation. */
  async readWindow(
    id: string,
    options: ThreadReadWindow | number = {},
    limit?: number,
  ): Promise<ThreadEvent[]> {
    const resolved: ThreadReadWindow =
      typeof options === "number"
        ? { afterSeq: options, ...(limit !== undefined && { limit }) }
        : options;
    if (
      resolved.limit !== undefined &&
      (!Number.isInteger(resolved.limit) || resolved.limit < 0)
    ) {
      throw new RangeError("Window limit must be a non-negative integer.");
    }
    for (const bound of [
      resolved.afterSeq,
      resolved.fromSeq,
      resolved.beforeSeq,
    ]) {
      if (bound !== undefined && (!Number.isInteger(bound) || bound < 0)) {
        throw new RangeError(
          "Window sequence bounds must be non-negative integers.",
        );
      }
    }
    const snapshot = await this.read(id);
    const bounded =
      resolved.afterSeq !== undefined ||
      resolved.fromSeq !== undefined ||
      resolved.beforeSeq !== undefined;
    assertCursorGeneration(snapshot, resolved.generation, bounded);
    let events = snapshot.events.filter(
      (event) =>
        (resolved.afterSeq === undefined || event.seq > resolved.afterSeq) &&
        (resolved.fromSeq === undefined || event.seq >= resolved.fromSeq) &&
        (resolved.beforeSeq === undefined || event.seq < resolved.beforeSeq),
    );
    if (resolved.limit !== undefined) events = events.slice(0, resolved.limit);
    return structuredClone(events);
  }

  async readSuffix(
    id: string,
    fromSeq: number,
    generation?: string,
  ): Promise<ThreadEvent[]> {
    if (!Number.isInteger(fromSeq) || fromSeq < 0) {
      throw new RangeError("Suffix seq must be a non-negative integer.");
    }
    const snapshot = await this.read(id);
    assertCursorGeneration(snapshot, generation, true);
    return structuredClone(
      snapshot.events.filter((event) => event.seq >= fromSeq),
    );
  }

  async readTail(id: string, limit: number): Promise<ThreadEvent[]> {
    if (!Number.isInteger(limit) || limit < 0)
      throw new RangeError("Tail limit must be a non-negative integer.");
    const snapshot = await this.read(id);
    return structuredClone(limit === 0 ? [] : snapshot.events.slice(-limit));
  }

  async readHistory<History = unknown>(id: string): Promise<History[]> {
    return (await this.read<History>(id)).history;
  }

  async journal(id: string): Promise<ThreadJournalRecord[]> {
    return this.lock(id, async () => {
      const journalPath = await resolveDataPathAsync(
        this.dir,
        `${id}.journal.jsonl`,
      );
      return this.readJournal(journalPath);
    });
  }

  /** Compact valid journal entries into the snapshot and remove the journal under flock. */
  async recover<History = unknown>(
    id: string,
  ): Promise<ThreadSnapshot<History>> {
    return this.lock(id, async () => {
      const state = await this.readState(id);
      if (state.persisted || state.journal.length > 0) {
        const snapshot: Snapshot = {
          formatVersion: 1,
          generation: state.generation,
          history: structuredClone(state.data.history),
          events: structuredClone(state.data.events),
          nextSeq: state.nextSeq,
        };
        const filePath = await resolveDataPathAsync(this.dir, `${id}.json`, {
          createRoot: true,
        });
        await writeFileAtomicUnlocked(filePath, JSON.stringify(snapshot));
        const journalPath = await resolveDataPathAsync(
          this.dir,
          `${id}.journal.jsonl`,
          { createRoot: true },
        );
        await withPathLock(journalPath, () => rm(journalPath, { force: true }));
      }
      return snapshotView<History>(state);
    });
  }

  private async lock<T>(id: string, task: () => Promise<T>): Promise<T> {
    const key = await resolveDataPathAsync(this.dir, `${id}.json`, {
      createRoot: true,
    });
    return withPathLock(key, task);
  }

  private async readState(id: string): Promise<ReadState> {
    const filePath = await resolveDataPathAsync(this.dir, `${id}.json`);
    const journalPath = await resolveDataPathAsync(
      this.dir,
      `${id}.journal.jsonl`,
    );
    const snapshot = await this.readSnapshot(filePath);
    const journal = await this.readJournal(journalPath);
    const base = snapshot ?? emptySnapshot(journal.at(-1)?.generation);
    const events = structuredClone(base.events);
    const seen = new Set(events.map((event) => event.seq));

    for (const record of journal) {
      if (record.generation !== base.generation) continue;
      for (const event of record.events) {
        // Snapshot-nextSeq is also a replay high-water mark. This makes a crash after
        // snapshot rename but before journal removal idempotent, including later appends.
        if (event.seq >= base.nextSeq && !seen.has(event.seq)) {
          events.push(structuredClone(event));
          seen.add(event.seq);
        }
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    const lastSeq = events.at(-1)?.seq ?? 0;
    return {
      data: { history: structuredClone(base.history), events },
      generation: base.generation,
      nextSeq: Math.max(base.nextSeq, lastSeq + 1),
      persisted: snapshot !== null,
      journal,
    };
  }

  private async readSnapshot(filePath: string): Promise<Snapshot | null> {
    try {
      const buffer = await readFile(filePath);
      return parseSnapshot(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      const aside = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`;
      try {
        await rename(filePath, aside);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== "ENOENT")
          throw renameError;
      }
      return null;
    }
  }

  private async readJournal(filePath: string): Promise<ThreadJournalRecord[]> {
    const values = await readJsonLines<unknown>(filePath);
    const records: ThreadJournalRecord[] = [];
    for (const value of values) {
      try {
        records.push(parseThreadJournalRecord(value));
      } catch {
        break;
      }
    }
    return records;
  }

  private async replaceUnlocked<History = unknown>(
    id: string,
    data: ThreadData<History>,
    highWater = 1,
  ): Promise<void> {
    if (!data || !Array.isArray(data.history) || !Array.isArray(data.events)) {
      throw new TypeError(
        "Thread data must contain history and events arrays.",
      );
    }
    const current = await this.readState(id);
    const nextSeqFloor = Math.max(highWater, current.nextSeq);
    const events = sequenceThreadReplacement(data.events, nextSeqFloor);
    const snapshot: Snapshot = {
      formatVersion: 1,
      generation: randomUUID(),
      history: structuredClone(data.history),
      events,
      nextSeq: Math.max(nextSeqFloor, (events.at(-1)?.seq ?? 0) + 1),
    };
    const payload = JSON.stringify(snapshot);
    const filePath = await resolveDataPathAsync(this.dir, `${id}.json`, {
      createRoot: true,
    });
    const journalPath = await resolveDataPathAsync(
      this.dir,
      `${id}.journal.jsonl`,
      { createRoot: true },
    );
    await writeFileAtomicUnlocked(filePath, payload);
    await withPathLock(journalPath, () => rm(journalPath, { force: true }));
  }
}
