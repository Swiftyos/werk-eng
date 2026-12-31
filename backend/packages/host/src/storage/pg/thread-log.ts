import { randomUUID } from "node:crypto";
import {
  assertCursorGeneration,
  isThreadEventObject,
  sequenceThreadAppend,
  sequenceThreadReplacement,
  threadEventSeq,
  type ThreadData,
  type ThreadEvent,
  type ThreadJournalRecord,
  type ThreadLog,
  type ThreadReadWindow,
  type ThreadSnapshot,
} from "../thread-log-contract";
import {
  pgRows,
  pgTransaction,
  withPgClient,
  type PgClientLike,
  type PgConnection,
} from "./connection";
import { DEFAULT_PG_SCHEMA, pgIdentifier } from "./migrations";

interface Snapshot {
  formatVersion: 1;
  generation: string;
  history: unknown[];
  events: ThreadEvent[];
  nextSeq: number;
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
    throw new Error("Invalid Postgres thread snapshot.");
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

function snapshotView<History>(snapshot: Snapshot): ThreadSnapshot<History> {
  return {
    history: structuredClone(snapshot.history) as History[],
    events: structuredClone(snapshot.events),
    generation: snapshot.generation,
    nextSeq: snapshot.nextSeq,
  };
}

function assertThreadId(id: string): void {
  if (!id || typeof id !== "string")
    throw new TypeError("Thread IDs must be non-empty strings.");
}

/**
 * Thread log stored as one atomically replaced JSONB snapshot per thread. Row locks are
 * the cross-process authority. It implements ThreadLog directly and never constructs a
 * file lock or accesses a filesystem. Adapters needing a multi-store critical section
 * must inject an appropriate DB lock strategy through FileThreadAdapterOptions.
 */
export class PgThreadLog implements ThreadLog {
  constructor(
    private readonly connection: PgConnection,
    private readonly schema = DEFAULT_PG_SCHEMA,
  ) {}

  async read<History = unknown>(id: string): Promise<ThreadSnapshot<History>> {
    assertThreadId(id);
    return withPgClient(this.connection, async (client) => {
      const rows = await pgRows<{ data: unknown }>(
        client,
        "select data from " +
          pgIdentifier(this.schema, "thread_logs") +
          " where id = $1",
        [id],
      );
      return snapshotView<History>(
        rows[0] ? parseSnapshot(rows[0].data) : emptySnapshot(),
      );
    });
  }

  async append(
    id: string,
    eventOrEvents: unknown | readonly unknown[],
  ): Promise<ThreadEvent[]> {
    assertThreadId(id);
    const events = Array.isArray(eventOrEvents)
      ? eventOrEvents
      : [eventOrEvents];
    if (events.length === 0) return [];
    // Clone before locking so unsupported values cannot leave a newly inserted empty row.
    const input = structuredClone(events);
    return pgTransaction(this.connection, async (client) => {
      const snapshot = await this.lock(client, id);
      const sequenced = sequenceThreadAppend(input, snapshot.nextSeq);
      const next: Snapshot = {
        ...snapshot,
        events: [...snapshot.events, ...sequenced],
        nextSeq: Math.max(
          snapshot.nextSeq,
          (sequenced.at(-1)?.seq ?? snapshot.nextSeq - 1) + 1,
        ),
      };
      await this.save(client, id, next);
      return structuredClone(sequenced);
    });
  }

  async replace<History = unknown>(
    id: string,
    data: ThreadData<History>,
  ): Promise<void> {
    assertThreadId(id);
    if (!data || !Array.isArray(data.history) || !Array.isArray(data.events)) {
      throw new TypeError(
        "Thread data must contain history and events arrays.",
      );
    }
    // Clone before BEGIN so cyclic/unsupported input cannot leave a partially applied write.
    const input = structuredClone(data);
    await pgTransaction(this.connection, async (client) => {
      const current = await this.lock(client, id);
      await this.save(client, id, this.replacement(input, current.nextSeq));
    });
  }

  async write<History = unknown>(
    id: string,
    data: ThreadData<History>,
  ): Promise<void> {
    await this.replace(id, data);
  }

  async rewind<History = unknown>(
    id: string,
    seq: number,
    options:
      { inclusive?: boolean; history?: readonly History[] } | boolean = {},
  ): Promise<ThreadSnapshot<History>> {
    assertThreadId(id);
    if (!Number.isInteger(seq) || seq < 0)
      throw new RangeError("Rewind seq must be a non-negative integer.");
    return pgTransaction(this.connection, async (client) => {
      const snapshot = await this.lock(client, id);
      const inclusive =
        typeof options === "boolean" ? options : (options.inclusive ?? true);
      const history =
        typeof options === "boolean" ? undefined : options.history;
      const nextHistory = history ?? snapshot.history;
      if (!Array.isArray(nextHistory))
        throw new TypeError("Thread history must be an array.");
      const events = snapshot.events.filter((event) =>
        inclusive ? event.seq <= seq : event.seq < seq,
      );
      const next: Snapshot = {
        formatVersion: 1,
        generation: randomUUID(),
        history: structuredClone(nextHistory),
        events: structuredClone(events),
        nextSeq: snapshot.nextSeq,
      };
      await this.save(client, id, next);
      return snapshotView<History>(next);
    });
  }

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
    assertThreadId(id);
    return [];
  }

  async recover<History = unknown>(
    id: string,
  ): Promise<ThreadSnapshot<History>> {
    return this.read<History>(id);
  }

  private replacement<History>(
    data: ThreadData<History>,
    highWater: number,
  ): Snapshot {
    const events = sequenceThreadReplacement(data.events, highWater);
    return {
      formatVersion: 1,
      generation: randomUUID(),
      history: structuredClone(data.history),
      events,
      nextSeq: Math.max(highWater, (events.at(-1)?.seq ?? 0) + 1),
    };
  }

  private async lock(client: PgClientLike, id: string): Promise<Snapshot> {
    const threads = pgIdentifier(this.schema, "thread_logs");
    const initial = JSON.stringify(emptySnapshot());
    await pgRows(
      client,
      "insert into " +
        threads +
        " (id, data, version) values ($1, $2::jsonb, 0)" +
        " on conflict (id) do nothing",
      [id, initial],
    );
    const rows = await pgRows<{ data: unknown }>(
      client,
      "select data from " + threads + " where id = $1 for update",
      [id],
    );
    if (!rows[0]) throw new Error("Could not lock Postgres thread " + id + ".");
    return parseSnapshot(rows[0].data);
  }

  private async save(
    client: PgClientLike,
    id: string,
    snapshot: Snapshot,
  ): Promise<void> {
    await pgRows(
      client,
      "update " +
        pgIdentifier(this.schema, "thread_logs") +
        " set data = $2::jsonb, version = nextval($3::regclass), updated_at = now()" +
        " where id = $1",
      [id, JSON.stringify(snapshot), pgIdentifier(this.schema, "version_seq")],
    );
  }
}
