import {
  RevConflict,
  type Batch,
  type CollectionWrite,
  type DataBackend,
  type RecordRow,
} from "../backend";
import {
  closePgConnection,
  createPgConnection,
  pgRows,
  pgTransaction,
  withPgClient,
  type PgClientLike,
  type PgConnection,
  type PgConnectionOptions,
} from "./connection";
import {
  DEFAULT_PG_SCHEMA,
  assertPgSchema,
  migratePg,
  pgIdentifier,
} from "./migrations";

interface PreparedRecord {
  id: string;
  rev: number | null;
  record: RecordRow;
}

interface PreparedWrite {
  kind: string;
  write: CollectionWrite;
  put: PreparedRecord[];
}

interface CurrentRecord {
  id: string;
  rev: string | null;
  data: unknown;
}

export interface PgDataBackendOptions extends PgConnectionOptions {
  schema?: string;
  /**
   * Whether close() closes the connection. Defaults to true for a connection string
   * (this object created its Pool) and false for an injected Pool/Client.
   */
  ownsConnection?: boolean;
}

function assertKind(kind: string): void {
  if (!kind || typeof kind !== "string") {
    throw new TypeError("Collection names must be non-empty strings.");
  }
}

function assertRecord(record: unknown): asserts record is RecordRow {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("Collection records must be objects with a string id.");
  }
  const row = record as Partial<RecordRow>;
  if (typeof row.id !== "string" || !row.id) {
    throw new TypeError("Collection records must have a non-empty string id.");
  }
  if (
    row.rev !== undefined &&
    (typeof row.rev !== "number" || !Number.isFinite(row.rev))
  ) {
    throw new TypeError("Record " + row.id + " has an invalid rev.");
  }
}

function prepareBatch(batch: Batch): PreparedWrite[] {
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
    throw new TypeError("A batch must be an object keyed by collection name.");
  }
  return Object.entries(batch).map(([kind, write]) => {
    assertKind(kind);
    if (!write || typeof write !== "object")
      throw new TypeError("Invalid write for " + kind + ".");
    for (const id of write.delete ?? []) {
      if (typeof id !== "string" || !id)
        throw new TypeError("Deleted record IDs must be non-empty strings.");
    }
    for (const id of write.order ?? []) {
      if (typeof id !== "string" || !id)
        throw new TypeError("Ordered record IDs must be non-empty strings.");
    }
    for (const [id, rev] of Object.entries(write.expectedRev ?? {})) {
      if (!id || typeof rev !== "number" || !Number.isFinite(rev)) {
        throw new TypeError("Invalid expectedRev for " + kind + "/" + id + ".");
      }
    }
    const put = (write.put ?? []).map((value) => {
      assertRecord(value);
      // Clone and serialize before BEGIN so cyclic/unsupported input cannot cause a
      // partially applied batch. JSONB has the same JSON value model as file storage.
      const record = structuredClone(value) as RecordRow;
      const serialized = JSON.stringify(record);
      if (serialized === undefined)
        throw new TypeError(
          "Record " + record.id + " is not JSON serializable.",
        );
      JSON.parse(serialized);
      return { id: record.id, rev: record.rev ?? null, record };
    });
    return { kind, write, put };
  });
}

function safeVersion(value: string | number): number {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new RangeError(
      "Postgres collection version " +
        value +
        " exceeds the DataBackend number contract.",
    );
  }
  return version;
}

/**
 * Postgres DataBackend for a dedicated, single-tenant eng-bench schema.
 *
 * Each write locks collection rows in sorted order, then locks their record rows.
 * This prevents stale cooperating writers, including expected-rev checks for
 * currently missing records, and avoids multi-collection lock-order deadlocks.
 * All values (including JSON payloads) are query parameters; only validated
 * identifiers are interpolated. Call migratePg() explicitly before first use.
 *
 * No tenant/account column or RLS is implemented. Do not use one schema for
 * mutually untrusted accounts. Injected connections remain caller-owned by default.
 */
export class PgDataBackend implements DataBackend {
  readonly connection: PgConnection;
  readonly schema: string;
  readonly ownsConnection: boolean;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    connection: PgConnection | string,
    options: PgDataBackendOptions = {},
  ) {
    this.schema = options.schema ?? DEFAULT_PG_SCHEMA;
    assertPgSchema(this.schema);
    this.connection = createPgConnection(connection, options);
    this.ownsConnection =
      options.ownsConnection ?? typeof connection === "string";
  }

  async migrate(): Promise<void> {
    this.assertOpen();
    await this.tail;
    await migratePg(this.connection, { schema: this.schema });
  }

  async load<T = unknown>(kind: string): Promise<T[]> {
    await this.tail;
    this.assertOpen();
    assertKind(kind);
    const records = pgIdentifier(this.schema, "records");
    return withPgClient(this.connection, async (client) => {
      const result = await pgRows<{ data: T }>(
        client,
        "select data from " + records + " where kind = $1 order by pos, id",
        [kind],
      );
      return structuredClone(result.map((row) => row.data));
    });
  }

  async collectionVersion(kind: string): Promise<number> {
    await this.tail;
    this.assertOpen();
    assertKind(kind);
    return withPgClient(this.connection, async (client) => {
      const rows = await pgRows<{ version: string }>(
        client,
        "select version::text as version from " +
          pgIdentifier(this.schema, "collections") +
          " where kind = $1",
        [kind],
      );
      return rows[0] ? safeVersion(rows[0].version) : 0;
    });
  }

  async write(batch: Batch): Promise<void> {
    this.assertOpen();
    const prepared = prepareBatch(batch);
    if (prepared.length === 0) return;
    const next = this.tail.then(() => this.writePrepared(prepared));
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    if (this.ownsConnection) await closePgConnection(this.connection);
  }

  private async writePrepared(
    prepared: readonly PreparedWrite[],
  ): Promise<void> {
    this.assertOpen();
    // Sorted locking makes overlapping multi-collection batches deadlock-free.
    const ordered = [...prepared].sort((a, b) =>
      a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0,
    );
    const collections = pgIdentifier(this.schema, "collections");
    const records = pgIdentifier(this.schema, "records");
    const sequence = pgIdentifier(this.schema, "version_seq");

    await pgTransaction(this.connection, async (client) => {
      for (const { kind } of ordered) {
        await pgRows(
          client,
          "insert into " +
            collections +
            " (kind, version) values ($1, 0)" +
            " on conflict (kind) do nothing",
          [kind],
        );
        await pgRows(
          client,
          "select version::text as version from " +
            collections +
            " where kind = $1 for update",
          [kind],
        );
      }

      const current = new Map<string, CurrentRecord[]>();
      for (const { kind } of ordered) {
        const rows = await pgRows<CurrentRecord>(
          client,
          "select id, rev::text as rev, data from " +
            records +
            " where kind = $1 order by pos, id for update",
          [kind],
        );
        current.set(kind, rows);
      }

      // Check every expected revision before changing any record in the transaction.
      for (const { kind, write } of ordered) {
        const byId = new Map(
          (current.get(kind) ?? []).map((row) => [row.id, row]),
        );
        for (const [id, expected] of Object.entries(write.expectedRev ?? {})) {
          const row = byId.get(id);
          const actual = row ? (row.rev === null ? 0 : Number(row.rev)) : null;
          if (actual !== expected)
            throw new RevConflict(kind, id, expected, actual);
        }
      }

      for (const item of ordered) {
        const final = this.finalRecords(item, current.get(item.kind) ?? []);
        await this.replaceCollection(client, records, item.kind, final);
        await pgRows(
          client,
          "update " +
            collections +
            " set version = nextval($2::regclass), updated_at = now() where kind = $1",
          [item.kind, sequence],
        );
      }
    });
  }

  private finalRecords(
    item: PreparedWrite,
    current: readonly CurrentRecord[],
  ): PreparedRecord[] {
    const byId = new Map<string, PreparedRecord>();
    for (const row of current) {
      const record = structuredClone(row.data) as RecordRow;
      byId.set(row.id, { id: row.id, rev: record.rev ?? null, record });
    }
    for (const id of item.write.delete ?? []) byId.delete(id);
    for (const record of item.put) byId.set(record.id, record);

    if (!item.write.order) return [...byId.values()];
    const result: PreparedRecord[] = [];
    const seen = new Set<string>();
    for (const id of item.write.order) {
      const record = byId.get(id);
      if (record && !seen.has(id)) {
        result.push(record);
        seen.add(id);
      }
    }
    for (const [id, record] of byId) {
      if (!seen.has(id)) result.push(record);
    }
    return result;
  }

  private async replaceCollection(
    client: PgClientLike,
    records: string,
    kind: string,
    final: readonly PreparedRecord[],
  ): Promise<void> {
    const ids = JSON.stringify(final.map((record) => record.id));
    if (final.length === 0) {
      await pgRows(client, "delete from " + records + " where kind = $1", [
        kind,
      ]);
      return;
    }

    await pgRows(
      client,
      "delete from " +
        records +
        " as existing" +
        " where existing.kind = $1 and not exists (" +
        " select 1 from jsonb_array_elements_text($2::jsonb) as desired(id)" +
        " where desired.id = existing.id)",
      [kind, ids],
    );
    const desired = JSON.stringify(
      final.map((record, pos) => ({
        id: record.id,
        rev: record.rev,
        pos,
        data: record.record,
      })),
    );
    await pgRows(
      client,
      "with desired as (" +
        " select id, rev, pos, data from jsonb_to_recordset($2::jsonb)" +
        " as item(id text, rev double precision, pos bigint, data jsonb))" +
        " insert into " +
        records +
        " (kind, id, rev, pos, data)" +
        " select $1, id, rev, pos, data from desired" +
        " on conflict (kind, id) do update set" +
        " rev = excluded.rev, pos = excluded.pos, data = excluded.data, updated_at = now()",
      [kind, desired],
    );
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Data backend is closed.");
  }
}
