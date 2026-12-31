import type { EntryLog } from "../logs";
import {
  pgRows,
  pgTransaction,
  withPgClient,
  type PgClientLike,
  type PgConnection,
} from "./connection";
import { DEFAULT_PG_SCHEMA, pgIdentifier } from "./migrations";

function assertStream(stream: string): void {
  if (!stream || typeof stream !== "string")
    throw new TypeError("Log streams must be non-empty strings.");
}

function serializeEntries(entries: readonly unknown[]): string {
  const serialized = JSON.stringify(structuredClone(entries));
  if (serialized === undefined)
    throw new TypeError("Log entries must be JSON serializable.");
  return serialized;
}

/** Append-only JSONB log entries; replacement of a whole stream is transactional. */
export class PgEntryLog implements EntryLog {
  constructor(
    private readonly connection: PgConnection,
    private readonly schema = DEFAULT_PG_SCHEMA,
  ) {}

  async append(stream: string, entries: readonly unknown[]): Promise<void> {
    assertStream(stream);
    if (entries.length === 0) return;
    const payload = serializeEntries(entries);
    await pgTransaction(this.connection, (client) =>
      this.insert(client, stream, payload),
    );
  }

  async replace(stream: string, entries: readonly unknown[]): Promise<void> {
    assertStream(stream);
    const payload = serializeEntries(entries);
    const logs = pgIdentifier(this.schema, "log_entries");
    await pgTransaction(this.connection, async (client) => {
      await pgRows(client, "delete from " + logs + " where stream = $1", [
        stream,
      ]);
      if (entries.length > 0) await this.insert(client, stream, payload);
    });
  }

  async read<T = unknown>(stream: string): Promise<T[]> {
    assertStream(stream);
    return withPgClient(this.connection, async (client) => {
      const rows = await pgRows<{ entry: T }>(
        client,
        "select entry from " +
          pgIdentifier(this.schema, "log_entries") +
          " where stream = $1 order by seq",
        [stream],
      );
      return structuredClone(rows.map((row) => row.entry));
    });
  }

  async streams(prefix = ""): Promise<string[]> {
    if (typeof prefix !== "string")
      throw new TypeError("Log stream prefix must be a string.");
    return withPgClient(this.connection, async (client) => {
      const rows = await pgRows<{ stream: string }>(
        client,
        "select stream from " +
          pgIdentifier(this.schema, "log_entries") +
          " where left(stream, length($1)) = $1 group by stream order by stream",
        [prefix],
      );
      return rows.map((row) => row.stream);
    });
  }

  private async insert(
    client: PgClientLike,
    stream: string,
    payload: string,
  ): Promise<void> {
    await pgRows(
      client,
      "insert into " +
        pgIdentifier(this.schema, "log_entries") +
        " (stream, seq, entry)" +
        " select $1, nextval($3::regclass), item.entry" +
        " from jsonb_array_elements($2::jsonb) as item(entry)",
      [stream, payload, pgIdentifier(this.schema, "log_entry_seq")],
    );
  }
}
