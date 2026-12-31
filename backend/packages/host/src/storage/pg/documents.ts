import { randomUUID } from "node:crypto";
import type { DocumentStore, FileDocumentStoreOptions } from "../documents";
import {
  pgRows,
  pgTransaction,
  withPgClient,
  type PgConnection,
} from "./connection";
import { DEFAULT_PG_SCHEMA, pgIdentifier } from "./migrations";

function assertName(name: string): void {
  if (!name || typeof name !== "string")
    throw new TypeError("Document names must be non-empty strings.");
}

function safeVersion(value: string | number): number {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new RangeError(
      "Postgres document version exceeds the safe integer range.",
    );
  }
  return version;
}

/** Whole documents in Postgres, with the same corrupt-document set-aside behavior as files. */
export class PgDocumentStore implements DocumentStore {
  constructor(
    private readonly connection: PgConnection,
    private readonly schema = DEFAULT_PG_SCHEMA,
    private readonly options: FileDocumentStoreOptions = {},
  ) {}

  async read(name: string): Promise<string | undefined> {
    assertName(name);
    const documents = pgIdentifier(this.schema, "documents");
    return pgTransaction(this.connection, async (client) => {
      const rows = await pgRows<{ body: string }>(
        client,
        "select body from " + documents + " where name = $1 for update",
        [name],
      );
      if (!rows[0]) return undefined;
      try {
        this.validate(name, rows[0].body);
        return rows[0].body;
      } catch {
        const aside = name + ".corrupt-" + Date.now() + "-" + randomUUID();
        await pgRows(
          client,
          "update " +
            documents +
            " set name = $2, updated_at = now() where name = $1",
          [name, aside],
        );
        return undefined;
      }
    });
  }

  async write(name: string, text: string): Promise<void> {
    assertName(name);
    if (typeof text !== "string")
      throw new TypeError("Document body must be a string.");
    const documents = pgIdentifier(this.schema, "documents");
    const sequence = pgIdentifier(this.schema, "version_seq");
    await pgTransaction(this.connection, async (client) => {
      const existing = await pgRows<{ body: string }>(
        client,
        "select body from " + documents + " where name = $1 for update",
        [name],
      );
      if (existing[0]) {
        try {
          this.validate(name, existing[0].body);
        } catch {
          const aside = name + ".corrupt-" + Date.now() + "-" + randomUUID();
          await pgRows(
            client,
            "update " +
              documents +
              " set name = $2, updated_at = now() where name = $1",
            [name, aside],
          );
        }
      }
      await pgRows(
        client,
        "insert into " +
          documents +
          " (name, body, version)" +
          " values ($1, $2, nextval($3::regclass))" +
          " on conflict (name) do update set body = excluded.body," +
          " version = excluded.version, updated_at = now()",
        [name, text, sequence],
      );
    });
  }

  async version(name: string): Promise<number> {
    assertName(name);
    return withPgClient(this.connection, async (client) => {
      const rows = await pgRows<{ version: string }>(
        client,
        "select version::text as version from " +
          pgIdentifier(this.schema, "documents") +
          " where name = $1",
        [name],
      );
      return rows[0] ? safeVersion(rows[0].version) : 0;
    });
  }

  async setAside(name: string, reason: string): Promise<void> {
    assertName(name);
    void reason;
    const aside = name + ".corrupt-" + Date.now() + "-" + randomUUID();
    await pgTransaction(this.connection, async (client) => {
      await pgRows(
        client,
        "update " +
          pgIdentifier(this.schema, "documents") +
          " set name = $2, updated_at = now() where name = $1",
        [name, aside],
      );
    });
  }

  private validate(name: string, text: string): void {
    this.options.validate?.(text, name);
    if (
      this.options.validateJson !== false &&
      name.toLowerCase().endsWith(".json")
    ) {
      JSON.parse(text);
    }
  }
}
