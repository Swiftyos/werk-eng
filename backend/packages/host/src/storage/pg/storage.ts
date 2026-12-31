import type { DataBackend } from "../backend";
import type { DocumentStore } from "../documents";
import type { EntryLog } from "../logs";
import type { ThreadLog } from "../thread-log";
import type { Storage } from "../storage";
import { PgDataBackend, type PgDataBackendOptions } from "./backend";
import {
  closePgConnection,
  createPgConnection,
  type PgConnection,
} from "./connection";
import { PgDocumentStore } from "./documents";
import { PgEntryLog } from "./logs";
import { DEFAULT_PG_SCHEMA, migratePg } from "./migrations";
import { PgThreadLog } from "./thread-log";

export interface PgStorageOptions extends PgDataBackendOptions {
  /** Primarily for tests or gradual migration. Custom stores retain their own ownership. */
  backend?: DataBackend;
  documents?: DocumentStore;
  logs?: EntryLog;
  threadLog?: ThreadLog;
}

/**
 * Full Storage composition backed by one dedicated Postgres schema.
 * Migration is explicit: await storage.migrate() before the first operation.
 * Connection closing follows ownsConnection (injected connections default external).
 */
export class PgStorage implements Storage {
  readonly documents: DocumentStore;
  readonly logs: EntryLog;
  readonly workspace: DataBackend;
  readonly collections: DataBackend;
  readonly threadLog: ThreadLog;
  readonly schema: string;
  private readonly connection: PgConnection;
  private readonly closeConnectionSeparately: boolean;

  constructor(
    connection: PgConnection | string,
    options: PgStorageOptions = {},
  ) {
    this.schema = options.schema ?? DEFAULT_PG_SCHEMA;
    this.connection = createPgConnection(connection, options);
    const ownsConnection =
      options.ownsConnection ?? typeof connection === "string";
    this.closeConnectionSeparately =
      ownsConnection && options.backend !== undefined;
    this.workspace =
      options.backend ??
      new PgDataBackend(this.connection, {
        ...options,
        schema: this.schema,
        ownsConnection,
      });
    this.collections = this.workspace;
    this.documents =
      options.documents ?? new PgDocumentStore(this.connection, this.schema);
    this.logs = options.logs ?? new PgEntryLog(this.connection, this.schema);
    this.threadLog =
      options.threadLog ?? new PgThreadLog(this.connection, this.schema);
  }

  async migrate(): Promise<void> {
    await migratePg(this.connection, { schema: this.schema });
  }

  async close(): Promise<void> {
    try {
      await this.workspace.flush();
      await this.workspace.close?.();
    } finally {
      // A custom backend must leave this shared connection open. The default
      // PgDataBackend already closes it according to ownsConnection.
      if (this.closeConnectionSeparately)
        await closePgConnection(this.connection);
    }
  }
}

export function pgStorage(
  connection: PgConnection | string,
  options: PgStorageOptions = {},
): PgStorage {
  return new PgStorage(connection, options);
}

export const createPgStorage = pgStorage;
