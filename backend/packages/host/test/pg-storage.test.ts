import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { RevConflict } from "../src/storage/backend.ts";
import { FileThreadLog, MemoryDataBackend } from "../src/storage/index.ts";
import { PgDataBackend } from "../src/storage/pg/backend.ts";
import type {
  PgClientLike,
  PgPoolLike,
  PgResult,
} from "../src/storage/pg/connection.ts";
import { listPgMigrations, migratePg } from "../src/storage/pg/migrations.ts";
import { PgStorage } from "../src/storage/pg/storage.ts";
import { PgThreadLog } from "../src/storage/pg/thread-log.ts";
import { FileThreadAdapter } from "../src/threads/file-thread.ts";

interface FakeRecord {
  id: string;
  rev: number | null;
  pos: number;
  data: Record<string, unknown>;
}

interface FakeCollection {
  version: number;
  records: Map<string, FakeRecord>;
}

interface FakeState {
  sequence: number;
  collections: Map<string, FakeCollection>;
}

function emptyState(): FakeState {
  return { sequence: 0, collections: new Map() };
}

/** Transactional SQL double for the exact statements emitted by PgDataBackend. */
class FakePgClient implements PgClientLike {
  readonly queries: { text: string; values: unknown[] }[] = [];
  readonly lockOrder: string[] = [];
  begins = 0;
  commits = 0;
  rollbacks = 0;
  ends = 0;
  failWhen: ((text: string, values: unknown[]) => boolean) | undefined;
  private committed = emptyState();
  private active: FakeState | null = null;

  private get state(): FakeState {
    return this.active ?? this.committed;
  }

  async query(
    text: string,
    values: unknown[] = [],
  ): Promise<PgResult<unknown>> {
    this.queries.push({ text, values: structuredClone(values) });
    const sql = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (this.failWhen?.(sql, values)) {
      this.failWhen = undefined;
      throw new Error("injected SQL failure");
    }
    if (sql === "begin") {
      if (this.active) throw new Error("nested fake transaction");
      this.begins++;
      this.active = structuredClone(this.committed);
      return { rows: [] };
    }
    if (sql === "commit") {
      if (!this.active) throw new Error("commit without begin");
      this.commits++;
      this.committed = this.active;
      this.active = null;
      return { rows: [] };
    }
    if (sql === "rollback") {
      if (!this.active) throw new Error("rollback without begin");
      this.rollbacks++;
      this.active = null;
      return { rows: [] };
    }
    if (sql.startsWith("insert into") && sql.includes("collections")) {
      const kind = values[0] as string;
      if (!this.state.collections.has(kind)) {
        this.state.collections.set(kind, { version: 0, records: new Map() });
      }
      return { rows: [] };
    }
    if (sql.startsWith("select version::text") && sql.includes("collections")) {
      const kind = values[0] as string;
      const collection = this.state.collections.get(kind);
      if (sql.includes("for update")) this.lockOrder.push(kind);
      return {
        rows: collection ? [{ version: String(collection.version) }] : [],
      };
    }
    if (sql.startsWith("select id, rev::text") && sql.includes("records")) {
      const kind = values[0] as string;
      const rows = [
        ...(this.state.collections.get(kind)?.records.values() ?? []),
      ]
        .sort((a, b) => a.pos - b.pos || a.id.localeCompare(b.id))
        .map((row) => ({
          id: row.id,
          rev: row.rev === null ? null : String(row.rev),
          data: structuredClone(row.data),
        }));
      return { rows };
    }
    if (sql.startsWith("select data from") && sql.includes("records")) {
      const kind = values[0] as string;
      const rows = [
        ...(this.state.collections.get(kind)?.records.values() ?? []),
      ]
        .sort((a, b) => a.pos - b.pos || a.id.localeCompare(b.id))
        .map((row) => ({ data: structuredClone(row.data) }));
      return { rows };
    }
    if (sql.startsWith("delete from") && sql.includes("records")) {
      const kind = values[0] as string;
      const collection = this.state.collections.get(kind);
      if (!collection) return { rows: [] };
      if (sql.includes("not exists")) {
        const ids = new Set(JSON.parse(values[1] as string) as string[]);
        for (const id of collection.records.keys()) {
          if (!ids.has(id)) collection.records.delete(id);
        }
      } else {
        collection.records.clear();
      }
      return { rows: [] };
    }
    if (sql.startsWith("with desired as")) {
      const kind = values[0] as string;
      const collection = this.state.collections.get(kind);
      if (!collection) throw new Error("missing fake collection");
      const desired = JSON.parse(values[1] as string) as {
        id: string;
        rev: number | null;
        pos: number;
        data: Record<string, unknown>;
      }[];
      for (const row of desired) {
        collection.records.set(row.id, structuredClone(row));
      }
      return { rows: [] };
    }
    if (
      sql.startsWith("update") &&
      sql.includes("collections") &&
      sql.includes("nextval")
    ) {
      const kind = values[0] as string;
      const collection = this.state.collections.get(kind);
      if (!collection) throw new Error("missing fake collection");
      collection.version = ++this.state.sequence;
      return { rows: [] };
    }
    throw new Error("Unexpected fake SQL: " + sql);
  }

  async end(): Promise<void> {
    this.ends++;
  }
}

class FakePool implements PgPoolLike {
  readonly client = new FakePgClient();
  releases = 0;
  ends = 0;

  async connect(): Promise<PgClientLike> {
    return {
      query: (text, values = []) => this.client.query(text, values),
      release: () => {
        this.releases++;
      },
    };
  }

  async end(): Promise<void> {
    this.ends++;
  }
}

test("fake Postgres backend applies atomic puts, deletes, order, and versions", async () => {
  const client = new FakePgClient();
  const backend = new PgDataBackend(client);
  await backend.write({
    alpha: {
      put: [
        { id: "a", rev: 1 },
        { id: "b", rev: 1 },
      ],
      order: ["b", "a"],
    },
    beta: { put: [{ id: "other", rev: 1 }] },
  });
  assert.deepEqual(
    (await backend.load<{ id: string }>("alpha")).map((row) => row.id),
    ["b", "a"],
  );
  const alphaVersion = await backend.collectionVersion("alpha");
  assert.ok(alphaVersion > 0);
  assert.equal(await backend.collectionVersion("unknown"), 0);

  await backend.write({
    alpha: {
      put: [
        { id: "a", rev: 2, value: "new" },
        { id: "c", rev: 1 },
      ],
      delete: ["b"],
      order: ["c", "a"],
      expectedRev: { a: 1 },
    },
  });
  assert.deepEqual(await backend.load("alpha"), [
    { id: "c", rev: 1 },
    { id: "a", rev: 2, value: "new" },
  ]);
  assert.deepEqual(await backend.load("beta"), [{ id: "other", rev: 1 }]);
  assert.ok((await backend.collectionVersion("alpha")) > alphaVersion);
  assert.deepEqual(client.lockOrder.slice(0, 2), ["alpha", "beta"]);
  assert.ok(client.queries.some((query) => query.text.includes("for update")));
  assert.equal(client.commits, 2);
  assert.equal(client.rollbacks, 0);
  await backend.close();
});

test("fake Postgres backend RevConflict rolls back every collection", async () => {
  const client = new FakePgClient();
  const backend = new PgDataBackend(client);
  await backend.write({
    alpha: { put: [{ id: "a", rev: 1, value: "old" }] },
    beta: { put: [{ id: "b", rev: 1, value: "old" }] },
  });
  const commits = client.commits;
  await assert.rejects(
    backend.write({
      alpha: {
        put: [{ id: "a", rev: 2, value: "new" }],
        expectedRev: { a: 1 },
      },
      beta: {
        put: [{ id: "b", rev: 2, value: "new" }],
        expectedRev: { b: 999 },
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof RevConflict);
      assert.equal(error.kind, "beta");
      assert.equal(error.id, "b");
      assert.equal(error.expected, 999);
      assert.equal(error.actual, 1);
      return true;
    },
  );
  assert.deepEqual(await backend.load("alpha"), [
    { id: "a", rev: 1, value: "old" },
  ]);
  assert.deepEqual(await backend.load("beta"), [
    { id: "b", rev: 1, value: "old" },
  ]);
  assert.equal(client.commits, commits);
  assert.equal(client.rollbacks, 1);

  await assert.rejects(
    backend.write({
      alpha: { put: [{ id: "missing", rev: 1 }], expectedRev: { missing: 0 } },
    }),
    (error: unknown) => error instanceof RevConflict && error.actual === null,
  );
  await backend.write({ alpha: { put: [{ id: "zero", value: "v0" }] } });
  await backend.write({
    alpha: {
      put: [{ id: "zero", rev: 1, value: "v1" }],
      expectedRev: { zero: 0 },
    },
  });
  await backend.close();
});

test("fake Postgres backend rolls back earlier collections after a later SQL error", async () => {
  const client = new FakePgClient();
  const backend = new PgDataBackend(client);
  await backend.write({
    alpha: { put: [{ id: "a", rev: 1, value: "old" }] },
    beta: { put: [{ id: "b", rev: 1, value: "old" }] },
  });
  client.failWhen = (_sql, values) => String(values[1]).includes("beta-new");
  await assert.rejects(
    backend.write({
      alpha: { put: [{ id: "a", rev: 2, value: "alpha-new" }] },
      beta: { put: [{ id: "b", rev: 2, value: "beta-new" }] },
    }),
    /injected SQL failure/,
  );
  assert.deepEqual(await backend.load("alpha"), [
    { id: "a", rev: 1, value: "old" },
  ]);
  assert.deepEqual(await backend.load("beta"), [
    { id: "b", rev: 1, value: "old" },
  ]);
  assert.equal(client.rollbacks, 1);

  const begins = client.begins;
  const cyclic: Record<string, unknown> = { id: "cycle", rev: 1 };
  cyclic.self = cyclic;
  await assert.rejects(backend.write({ alpha: { put: [cyclic] } }), TypeError);
  assert.equal(
    client.begins,
    begins,
    "serialization failure happens before BEGIN",
  );
  await backend.close();
});

test("fake Postgres backend parameterizes hostile values and flushes serialized writes", async () => {
  const pool = new FakePool();
  const backend = new PgDataBackend(pool);
  const hostileKind = 'items"; drop table records; --';
  const hostileId = "x'); drop table records; --";
  const first = backend.write({
    [hostileKind]: { put: [{ id: hostileId, rev: 1, value: "first" }] },
  });
  const second = backend.write({
    [hostileKind]: { put: [{ id: "second", rev: 1 }] },
  });
  await backend.flush();
  await Promise.all([first, second]);
  assert.deepEqual(
    (await backend.load<{ id: string }>(hostileKind)).map((row) => row.id),
    [hostileId, "second"],
  );
  for (const query of pool.client.queries) {
    assert.ok(!query.text.includes(hostileKind));
    assert.ok(!query.text.includes(hostileId));
  }
  assert.ok(pool.releases > 0, "pooled clients are released");
  await backend.close();
  assert.equal(pool.ends, 0, "injected pools remain caller-owned");
  await assert.rejects(backend.load(hostileKind), /closed/);
});

test("fake Postgres backend close ownership is explicit", async () => {
  const external = new FakePgClient();
  const borrowed = new PgDataBackend(external);
  await borrowed.close();
  assert.equal(external.ends, 0);

  const ownedClient = new FakePgClient();
  const owned = new PgDataBackend(ownedClient, { ownsConnection: true });
  await owned.close();
  assert.equal(ownedClient.ends, 1);
  await owned.close();
  assert.equal(ownedClient.ends, 1, "close is idempotent");
});

test("PgThreadLog has no file inheritance or implicit local lock path", () => {
  const log = new PgThreadLog(new FakePool());
  assert.equal(log instanceof FileThreadLog, false);
  assert.equal("dir" in log, false);
  assert.equal("lockStrategy" in log, false);
  assert.throws(
    () =>
      new FileThreadAdapter({
        backend: new MemoryDataBackend(),
        threadLog: log,
      }),
    /explicit lockStrategy/,
  );
});

test("migration definitions are versioned, idempotent, dedicated, and single-tenant", () => {
  const migrations = listPgMigrations("engbench_test");
  assert.deepEqual(
    migrations.map((migration) => migration.version),
    [1, 2, 3],
  );
  assert.equal(
    new Set(migrations.map((migration) => migration.checksum)).size,
    3,
  );
  for (const migration of migrations) {
    assert.match(migration.sql, /if not exists/i);
    assert.ok(migration.sql.includes('"engbench_test"'));
    assert.doesNotMatch(migration.sql, /row level security|account_id/i);
  }
  assert.throws(() => listPgMigrations("bad-schema; drop table x"), /schema/);
});

const postgresUrl = process.env.ENG_BENCH_TEST_POSTGRES_URL;

test(
  "real Postgres integration and migration idempotence",
  {
    skip: postgresUrl
      ? false
      : "ENG_BENCH_TEST_POSTGRES_URL is not set; real PostgreSQL execution was not run (fake tests still ran)",
  },
  async () => {
    if (!postgresUrl) throw new Error("unreachable");
    const schema =
      "engbench_test_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const pool = new Pool({ connectionString: postgresUrl, max: 6 });
    const storage = new PgStorage(pool, { schema });
    const first = new PgDataBackend(pool, { schema });
    const second = new PgDataBackend(pool, { schema });
    try {
      await Promise.all([storage.migrate(), migratePg(pool, { schema })]);
      await storage.migrate();
      assert.strictEqual(storage.workspace, storage.collections);

      await storage.workspace.write({
        alpha: {
          put: [
            { id: "a", rev: 1 },
            { id: "b", rev: 1 },
          ],
          order: ["b", "a"],
        },
        beta: { put: [{ id: "other", rev: 1 }] },
      });
      assert.deepEqual(
        (await storage.workspace.load<{ id: string }>("alpha")).map(
          (row) => row.id,
        ),
        ["b", "a"],
      );
      await storage.workspace.write({
        alpha: {
          put: [
            { id: "a", rev: 2 },
            { id: "c", rev: 1 },
          ],
          delete: ["b"],
          order: ["c", "a"],
          expectedRev: { a: 1 },
        },
      });
      assert.deepEqual(
        (await storage.workspace.load<{ id: string }>("alpha")).map(
          (row) => row.id,
        ),
        ["c", "a"],
      );

      await first.write({ race: { put: [{ id: "r", rev: 1, value: "old" }] } });
      await Promise.all([first.load("race"), second.load("race")]);
      const raced = await Promise.allSettled([
        first.write({
          race: {
            put: [{ id: "r", rev: 2, value: "first" }],
            expectedRev: { r: 1 },
          },
        }),
        second.write({
          race: {
            put: [{ id: "r", rev: 2, value: "second" }],
            expectedRev: { r: 1 },
          },
        }),
      ]);
      assert.equal(
        raced.filter((result) => result.status === "fulfilled").length,
        1,
      );
      const rejected = raced.find((result) => result.status === "rejected");
      assert.ok(rejected && rejected.status === "rejected");
      assert.ok(rejected.reason instanceof RevConflict);

      await storage.documents.write("settings.json", '{"enabled":true}\n');
      assert.equal(
        await storage.documents.read("settings.json"),
        '{"enabled":true}\n',
      );
      const documentVersion = await storage.documents.version("settings.json");
      await storage.documents.write("settings.json", '{"enabled":false}\n');
      assert.ok(
        (await storage.documents.version("settings.json")) > documentVersion,
      );
      await storage.documents.write("broken.json", "{bad");
      assert.equal(await storage.documents.read("broken.json"), undefined);
      await storage.documents.write("broken.json", '{"ok":true}');
      assert.equal(await storage.documents.read("broken.json"), '{"ok":true}');

      await storage.logs.append("usage/2026.jsonl", [{ n: 1 }, { n: 2 }]);
      await storage.logs.append("usage/2026.jsonl", [{ n: 3 }]);
      await storage.logs.append("other.jsonl", [{ ok: true }]);
      assert.deepEqual(await storage.logs.read("usage/2026.jsonl"), [
        { n: 1 },
        { n: 2 },
        { n: 3 },
      ]);
      assert.deepEqual(await storage.logs.streams("usage/"), [
        "usage/2026.jsonl",
      ]);
      await storage.logs.replace("usage/2026.jsonl", [{ n: 9 }]);
      assert.deepEqual(await storage.logs.read("usage/2026.jsonl"), [{ n: 9 }]);

      assert.deepEqual(
        (
          await storage.threadLog.append("thread", [
            { type: "a" },
            { type: "b" },
          ])
        ).map((event) => event.seq),
        [1, 2],
      );
      assert.equal(
        (await storage.threadLog.append("thread", { type: "c" }))[0]?.seq,
        3,
      );
      const initialThread = await storage.threadLog.read("thread");
      assert.deepEqual(
        (
          await storage.threadLog.readWindow("thread", {
            afterSeq: 1,
            beforeSeq: 3,
            generation: initialThread.generation,
          })
        ).map((event) => event.seq),
        [2],
      );
      await assert.rejects(
        storage.threadLog.readWindow("thread", { afterSeq: 1 }),
        /generation cursor/,
      );
      await storage.threadLog.replace("thread", {
        history: [{ role: "user", text: "hello" }],
        events: [{ seq: 10, type: "x" }, { type: "y" } as never],
      });
      const replacedThread = await storage.threadLog.read("thread");
      assert.deepEqual(
        replacedThread.events.map((event) => event.seq),
        [10, 11],
      );
      assert.equal(replacedThread.nextSeq, 12);
      await assert.rejects(
        storage.threadLog.readSuffix("thread", 2, initialThread.generation),
        /generation is stale/,
      );
      const rewoundThread = await storage.threadLog.rewind("thread", 10);
      assert.deepEqual(
        rewoundThread.events.map((event) => event.seq),
        [10],
      );
      assert.equal(rewoundThread.nextSeq, 12);
      assert.equal(
        (await storage.threadLog.append("thread", { type: "after-rewind" }))[0]
          ?.seq,
        12,
      );
      assert.deepEqual(await storage.threadLog.journal("thread"), []);
      assert.equal(
        (await storage.threadLog.recover("thread")).events.length,
        2,
      );

      const ownedStorage = new PgStorage(postgresUrl, { schema });
      await ownedStorage.migrate();
      await ownedStorage.workspace.write({
        connection_string: { put: [{ id: "owned", rev: 1 }] },
      });
      await ownedStorage.close();
      assert.deepEqual(await first.load("connection_string"), [
        { id: "owned", rev: 1 },
      ]);

      const applied = await pool.query(
        "select version from " +
          '"' +
          schema +
          '"."schema_migrations" order by version',
      );
      assert.deepEqual(
        applied.rows.map((row) => row.version),
        [1, 2, 3],
      );
    } finally {
      await first.close();
      await second.close();
      await storage.close();
      await pool.query("drop schema if exists " + '"' + schema + '" cascade');
      await pool.end();
    }
  },
);
