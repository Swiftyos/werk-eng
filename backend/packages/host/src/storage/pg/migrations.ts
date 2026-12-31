import { createHash } from "node:crypto";
import { pgRows, pgTransaction, type PgConnection } from "./connection";

export const DEFAULT_PG_SCHEMA = "engbench";
const VALID_SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertPgSchema(schema: string): void {
  if (!VALID_SCHEMA.test(schema)) {
    throw new TypeError(
      "Postgres schema must match /^[a-z_][a-z0-9_]{0,62}$/.",
    );
  }
}

/** Identifiers are validated, never supplied as query values. */
export function pgIdentifier(schema: string, name: string): string {
  assertPgSchema(schema);
  if (!VALID_SCHEMA.test(name))
    throw new TypeError("Invalid Postgres identifier: " + name);
  return '"' + schema + '"."' + name + '"';
}

export function pgSchemaIdentifier(schema: string): string {
  assertPgSchema(schema);
  return '"' + schema + '"';
}

/** A stable positive int64 key; collisions only serialize unrelated schemas briefly. */
export function pgLockKey(namespace: string, schema: string): string {
  let hash = 0x811c9dc5;
  for (const char of namespace + ":" + schema) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  }
  return String(hash >>> 0);
}

export interface PgMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly sql: string;
}

interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  sql(schema: string): string;
}

/**
 * Add-only, versioned DDL. Every statement is idempotent and every migration runs in
 * the same transaction as its schema_migrations insert. The default is deliberately
 * single-tenant: no account columns or RLS policies are present in this phase.
 */
const DEFINITIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: "collections_and_records",
    sql: (schema) =>
      [
        "create sequence if not exists " +
          pgIdentifier(schema, "version_seq") +
          " as bigint;",
        "create table if not exists " +
          pgIdentifier(schema, "collections") +
          " (",
        "  kind text primary key,",
        "  version bigint not null default 0 check (version >= 0),",
        "  updated_at timestamptz not null default now()",
        ");",
        "create table if not exists " + pgIdentifier(schema, "records") + " (",
        "  kind text not null references " +
          pgIdentifier(schema, "collections") +
          "(kind) on delete cascade,",
        "  id text not null,",
        "  rev double precision,",
        "  pos bigint not null check (pos >= 0),",
        "  data jsonb not null check (jsonb_typeof(data) = 'object' and data->>'id' = id),",
        "  updated_at timestamptz not null default now(),",
        "  primary key (kind, id)",
        ");",
        "create index if not exists records_order_idx",
        "  on " + pgIdentifier(schema, "records") + " (kind, pos, id);",
        "create index if not exists records_data_idx",
        "  on " +
          pgIdentifier(schema, "records") +
          " using gin (data jsonb_path_ops);",
      ].join("\n"),
  },
  {
    version: 2,
    name: "documents_and_logs",
    sql: (schema) =>
      [
        "create table if not exists " +
          pgIdentifier(schema, "documents") +
          " (",
        "  name text primary key,",
        "  body text not null,",
        "  version bigint not null check (version >= 0),",
        "  updated_at timestamptz not null default now()",
        ");",
        "create sequence if not exists " +
          pgIdentifier(schema, "log_entry_seq") +
          " as bigint;",
        "create table if not exists " +
          pgIdentifier(schema, "log_entries") +
          " (",
        "  stream text not null,",
        "  seq bigint not null,",
        "  entry jsonb not null,",
        "  primary key (stream, seq)",
        ");",
      ].join("\n"),
  },
  {
    version: 3,
    name: "atomic_thread_snapshots",
    sql: (schema) =>
      [
        "create table if not exists " +
          pgIdentifier(schema, "thread_logs") +
          " (",
        "  id text primary key,",
        "  data jsonb not null,",
        "  version bigint not null default 0 check (version >= 0),",
        "  updated_at timestamptz not null default now()",
        ");",
      ].join("\n"),
  },
];

export function listPgMigrations(schema = DEFAULT_PG_SCHEMA): PgMigration[] {
  assertPgSchema(schema);
  return DEFINITIONS.map((definition) => {
    const sql = definition.sql(schema);
    return {
      version: definition.version,
      name: definition.name,
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    };
  });
}

export interface MigratePgOptions {
  schema?: string;
}

/**
 * Explicitly migrate a dedicated eng-bench schema. This function never closes the
 * injected connection. A transaction-scoped advisory lock serializes concurrent hosts.
 *
 * Security: this schema is for one trusted local tenant. It does not implement
 * account isolation or RLS; do not expose it to mutually untrusted tenants.
 */
export async function migratePg(
  connection: PgConnection,
  options: MigratePgOptions = {},
): Promise<void> {
  const schema = options.schema ?? DEFAULT_PG_SCHEMA;
  assertPgSchema(schema);
  const migrations = listPgMigrations(schema);
  const migrationTable = pgIdentifier(schema, "schema_migrations");

  await pgTransaction(connection, async (client) => {
    await pgRows(client, "select pg_advisory_xact_lock($1::bigint)", [
      pgLockKey("engbench-migrate", schema),
    ]);
    await client.query(
      "create schema if not exists " + pgSchemaIdentifier(schema),
    );
    await client.query(
      [
        "create table if not exists " + migrationTable + " (",
        "  version integer primary key,",
        "  name text not null,",
        "  checksum text not null,",
        "  applied_at timestamptz not null default now()",
        " )",
      ].join("\n"),
    );
    const applied = await pgRows<{ version: number; checksum: string }>(
      client,
      "select version, checksum from " + migrationTable + " order by version",
    );
    const byVersion = new Map(
      applied.map((row) => [Number(row.version), row.checksum]),
    );
    const knownVersions = new Set(
      migrations.map((migration) => migration.version),
    );
    for (const version of byVersion.keys()) {
      if (!knownVersions.has(version)) {
        throw new Error(
          "Postgres schema contains unknown migration version " + version + ".",
        );
      }
    }

    for (const migration of migrations) {
      const checksum = byVersion.get(migration.version);
      if (checksum !== undefined) {
        if (checksum !== migration.checksum) {
          throw new Error(
            "Postgres migration " +
              migration.version +
              " (" +
              migration.name +
              ") changed after being applied.",
          );
        }
        continue;
      }
      await client.query(migration.sql);
      await pgRows(
        client,
        "insert into " +
          migrationTable +
          " (version, name, checksum) values ($1, $2, $3)",
        [migration.version, migration.name, migration.checksum],
      );
    }
  });
}
