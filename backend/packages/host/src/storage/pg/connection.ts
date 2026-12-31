import { Pool } from "pg";

/** Minimal structural types keep the backend testable without a real pg driver. */
export interface PgResult<Row = Record<string, unknown>> {
  rows: Row[];
}

export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<PgResult<unknown>>;
  release?(): void;
  end?(): Promise<void>;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export type PgConnection = PgPoolLike | PgClientLike;

export interface PgConnectionOptions {
  /** Additional options passed to pg.Pool when a connection string is supplied. */
  pool?: ConstructorParameters<typeof Pool>[0];
}

const directClientTails = new WeakMap<object, Promise<void>>();

function isPool(connection: PgConnection): connection is PgPoolLike {
  return typeof (connection as PgPoolLike).connect === "function";
}

/** Serialize users of an injected single Client so independent transactions cannot interleave. */
async function exclusiveClient<T>(
  client: PgClientLike,
  fn: () => Promise<T>,
): Promise<T> {
  const key = client as object;
  const previous = directClientTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  directClientTails.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (directClientTails.get(key) === tail) directClientTails.delete(key);
  }
}

/** Borrow a pooled client, or exclusively use an injected direct client. Never closes either. */
export async function withPgClient<T>(
  connection: PgConnection,
  fn: (client: PgClientLike) => Promise<T>,
): Promise<T> {
  if (!isPool(connection))
    return exclusiveClient(connection, () => fn(connection));
  const client = await connection.connect();
  try {
    return await fn(client);
  } finally {
    client.release?.();
  }
}

export async function pgRows<Row = Record<string, unknown>>(
  client: PgClientLike,
  text: string,
  values: readonly unknown[] = [],
): Promise<Row[]> {
  const result = await client.query(text, [...values]);
  return result.rows as Row[];
}

/** Run one transaction on one client. Rollback errors do not hide the original failure. */
export async function pgTransaction<T>(
  connection: PgConnection,
  fn: (client: PgClientLike) => Promise<T>,
): Promise<T> {
  return withPgClient(connection, async (client) => {
    await client.query("begin");
    try {
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        // Preserve the error that caused the rollback (including RevConflict).
      }
      throw error;
    }
  });
}

export function createPgConnection(
  connection: PgConnection | string,
  options: PgConnectionOptions = {},
): PgConnection {
  return typeof connection === "string"
    ? new Pool({ ...options.pool, connectionString: connection })
    : connection;
}

/** Close only a connection explicitly owned by the caller's storage object. */
export async function closePgConnection(
  connection: PgConnection,
): Promise<void> {
  if (isPool(connection)) {
    await connection.end();
  } else if (typeof connection.end === "function") {
    await connection.end();
  } else {
    connection.release?.();
  }
}
