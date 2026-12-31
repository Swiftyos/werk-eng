import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  canonicalMemoryRepoRemote,
  MEMORY_GOAL_TTL_MS,
  MEMORY_MOMENTS,
  memoryScopeKey,
  type MemoryEntryFields,
  type MemoryScope,
} from "@engbench/protocol/host";
import {
  FileMemoryPort,
  MAX_MEMORY_ARTIFACT_CHARS,
  MAX_MEMORY_ARTIFACT_NAME,
  MAX_MEMORY_CUES,
  MAX_MEMORY_LINKS,
  MAX_MEMORY_TEXT,
  MEMORY_COLLECTIONS,
  MemorySecretError,
} from "../src/memory/index.ts";
import { MemoryDataBackend, RevConflict } from "../src/storage/index.ts";

const USER: MemoryScope = { kind: "user" };
const PROJECT_A: MemoryScope = { kind: "project", projectId: "project-a" };
const PROJECT_B: MemoryScope = { kind: "project", projectId: "project-b" };
const SYSTEM: MemoryScope = { kind: "system", name: "build-system" };
const REPO: MemoryScope = {
  kind: "repo",
  remote: "https://GitHub.com/Example/Repo.git",
};
const GROUP: MemoryScope = {
  kind: "group",
  projectId: "project:a",
  groupId: "group:b",
};
const TEAM: MemoryScope = { kind: "team", teamId: "team-a" };
const ORG: MemoryScope = { kind: "org", orgId: "org-a" };

function clock(start = 1_000): () => number {
  let now = start;
  return () => ++now;
}

async function add(
  memory: FileMemoryPort,
  text: string,
  scope: MemoryScope,
  topic = "general",
) {
  return memory.remember(text, "/work/project-a", {
    scope,
    topic,
    origin: "user",
  });
}

function update(
  memory: FileMemoryPort,
  entryId: string,
  scope: MemoryScope,
  expectedRev: number,
  fields: Partial<MemoryEntryFields>,
) {
  return memory.apply({
    scope,
    change: { kind: "update", entryId, fields },
    actor: "user",
    expectedRev,
  });
}

test("remember honors a trusted internal actor with a safe legacy fallback", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  const internal = await memory.remember("internal actor", "/work/project-a", {
    scope: USER,
    origin: "user",
    actor: "agent:internal",
  });
  assert.equal(internal.origin, "agent");
  assert.equal(internal.source, "agent:internal");
  assert.equal(internal.authorId, "agent:internal");
  assert.equal((await memory.history(internal.id))[0]?.actor, "agent:internal");

  const legacy = await memory.remember("legacy caller", "/work/project-a", {
    scope: USER,
    origin: "system",
  });
  assert.equal(legacy.origin, "system");
  assert.equal(legacy.source, "system");
  assert.equal(legacy.authorId, undefined);
  assert.equal((await memory.history(legacy.id))[0]?.actor, "system");

  await assert.rejects(
    memory.remember("outside", "/work/project-a", {
      scope: USER,
      origin: "tool",
      actor: "user",
    }),
    /propose\(\)/,
  );
  await memory.close();
});

test("recall resolves user + project scopes, matches lexically, and filters stale entries", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
    projectScopeResolver: (projectPath) =>
      projectPath.includes("project-b") ? PROJECT_B : PROJECT_A,
  });
  await add(memory, "Use pnpm test for user checks", USER, "testing");
  await add(memory, "Use pnpm test for project A checks", PROJECT_A, "testing");
  await add(memory, "Use pnpm test for project B checks", PROJECT_B, "testing");
  await add(memory, "Use pnpm test for system checks", SYSTEM, "testing");
  await add(memory, "pnpm without the other word", PROJECT_A, "general");
  const stale = await add(
    memory,
    "Old pnpm test guidance",
    PROJECT_A,
    "testing",
  );
  await update(memory, stale.id, PROJECT_A, 1, { status: "stale" });

  const recalled = await memory.recall("  PNPM   test ", "/work/project-a");
  assert.deepEqual(
    new Set(
      recalled.map((entry) =>
        entry.scope.kind === "project"
          ? entry.scope.projectId
          : entry.scope.kind,
      ),
    ),
    new Set(["user", "project-a"]),
  );
  assert.ok(recalled.every((entry) => entry.status === "active"));
  assert.ok(recalled.every((entry) => entry.text.includes("pnpm test")));

  const withStale = await memory.recall("pnpm test", "/work/project-a", {
    includeStale: true,
  });
  assert.ok(
    withStale.some(
      (entry) => entry.id === stale.id && entry.status === "stale",
    ),
  );
  assert.ok(
    !withStale.some(
      (entry) =>
        entry.scope.kind === "project" && entry.scope.projectId === "project-b",
    ),
  );

  const explicit = await memory.recall("pnpm test", "/work/project-a", {
    scopes: [PROJECT_B],
  });
  assert.deepEqual(
    explicit.map((entry) => entry.scope),
    [PROJECT_B],
  );
  const system = await memory.recall("pnpm test", "/work/project-a", {
    scopes: [SYSTEM],
  });
  assert.deepEqual(
    system.map((entry) => entry.scope),
    [SYSTEM],
  );
  assert.deepEqual(
    await memory.recall("pnpm", "/work/project-a", { scopes: [] }),
    [],
  );
  assert.equal(
    (await memory.recall("pnpm", "/work/project-a", { limit: 1 })).length,
    1,
  );

  const staleList = await memory.list({
    scope: PROJECT_A,
    topic: "testing",
    status: "stale",
    query: "old pnpm",
    limit: 10,
  });
  assert.deepEqual(
    staleList.map((entry) => entry.id),
    [stale.id],
  );
  await memory.close();
});

test("remember validates sizes and refuses secrets without persisting or leaking values", async () => {
  const backend = new MemoryDataBackend();
  const memory = new FileMemoryPort({
    backend,
    knownSecrets: () => ["host-known-value"],
  });
  const invalidWrites: Promise<unknown>[] = [
    add(memory, "x".repeat(MAX_MEMORY_TEXT + 1), USER),
    add(memory, "valid text", USER, "Not-A-Topic"),
    add(memory, "valid text", USER, "x".repeat(61)),
    memory.remember("valid text", "/work/project-a", {
      scope: USER,
      details: [{ key: "key", value: "x".repeat(201) }],
    }),
    memory.remember("valid text", "/work/project-a", {
      scope: USER,
      metadata: {
        artifact: {
          name: "query.sql",
          body: "x".repeat(MAX_MEMORY_ARTIFACT_CHARS + 1),
        },
      },
    }),
    memory.remember("valid text", "/work/project-a", {
      scope: USER,
      metadata: { artifact: { name: "bad name.sql", body: "select 1" } },
    }),
  ];
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  invalidWrites.push(
    memory.remember("valid text", "/work/project-a", {
      scope: USER,
      metadata: cyclic,
    }),
  );
  for (const write of invalidWrites) await assert.rejects(write, TypeError);

  const secretValues = [
    "private-key-value",
    "api-key-value",
    "password-value",
    "metadata-secret-value",
    "host-known-value",
    "Z",
  ];
  const secretWrites = [
    add(
      memory,
      `-----BEGIN PRIVATE KEY-----\n${secretValues[0]}\n-----END PRIVATE KEY-----`,
      USER,
    ),
    add(memory, `api_key = "${secretValues[1]}"`, USER),
    add(memory, `password: "${secretValues[2]}"`, USER),
    memory.remember("artifact", "/work/project-a", {
      scope: USER,
      metadata: {
        artifact: {
          name: "config.txt",
          body: `access_token="${secretValues[3]}"`,
        },
      },
    }),
    add(memory, `ordinary text ${secretValues[4]}`, USER),
    add(memory, `api_token = "${secretValues[5]}"`, USER),
  ];
  for (const write of secretWrites) {
    await assert.rejects(write, (error) => {
      assert.ok(error instanceof MemorySecretError);
      assert.ok(!secretValues.some((value) => error.message.includes(value)));
      return true;
    });
  }
  assert.deepEqual(await memory.list(), []);
  assert.deepEqual(await backend.load(MEMORY_COLLECTIONS.entries), []);
  await memory.close();
});

test("proposals persist pending decisions and approve or reject atomically", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  const proposal = await memory.propose({
    scope: PROJECT_A,
    origin: "agent",
    source: "thread:thread-1",
    reason: "Useful project convention",
    evidence: [
      { kind: "user-said", source: "transcript:1", note: "Requested" },
    ],
    change: {
      kind: "add",
      fields: {
        scope: PROJECT_A,
        topic: "testing",
        text: "Run the project tests before committing",
        origin: "agent",
        details: [],
        evidence: [],
      },
    },
  });
  assert.equal(proposal.version, 1);
  assert.equal(proposal.status, "pending");
  assert.equal((await memory.getProposal(proposal.id))?.status, "pending");
  assert.deepEqual(
    (await memory.listProposals()).map((item) => item.id),
    [proposal.id],
  );

  const entry = await memory.approve(proposal.id, "user", { expectedRev: 1 });
  assert.ok(entry);
  assert.equal(entry.origin, "agent");
  assert.equal(entry.source, "thread:thread-1");
  assert.equal(entry.evidence[0]?.note, "Requested");
  const approved = await memory.getProposal(proposal.id);
  assert.equal(approved?.status, "approved");
  assert.equal(approved?.decision?.approved, true);
  await assert.rejects(memory.reject(proposal.id), /already decided/);

  const rejectedProposal = await memory.propose({
    scope: USER,
    origin: "agent",
    change: {
      kind: "add",
      fields: {
        scope: USER,
        topic: "general",
        text: "Reject this fact",
        origin: "agent",
      },
    },
  });
  const rejected = await memory.reject(
    rejectedProposal.id,
    "user",
    "Not useful",
    1,
  );
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.decision?.approved, false);
  assert.deepEqual(await memory.listProposals(), []);
  assert.equal((await memory.listProposals({ status: "rejected" })).length, 1);
  assert.equal((await memory.list()).length, 1);
  await memory.close();
});

test("add, update, and remove append immutable before/after history and removed tombstones", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  const added = await add(memory, "first text", PROJECT_A, "testing");
  assert.equal(added.version, 1);
  assert.equal(added.revision, 1);
  assert.equal(added.status, "active");
  assert.ok(added.id.startsWith("mem_"));
  const firstRevision = (await memory.history(added.id))[0]!;
  assert.equal(firstRevision.before, null);
  assert.equal(firstRevision.after?.text, "first text");

  const updated = await update(memory, added.id, PROJECT_A, 1, {
    text: "second text",
    status: "stale",
  });
  assert.equal(updated?.revision, 2);
  assert.equal(updated?.createdAt, added.createdAt);
  assert.equal(updated?.status, "stale");
  const removed = await memory.apply({
    scope: PROJECT_A,
    change: { kind: "remove", entryId: added.id },
    actor: "user",
    expectedRev: 2,
  });
  assert.equal(removed, null);
  const tombstone = await memory.get(added.id);
  assert.equal(tombstone?.status, "removed");
  assert.equal(tombstone?.revision, 3);
  assert.deepEqual(
    (await memory.list({ status: "removed" })).map((entry) => entry.id),
    [added.id],
  );
  assert.deepEqual(
    await memory.recall("text", "/work/project-a", {
      scopes: [PROJECT_A],
      includeStale: true,
    }),
    [],
  );

  const history = await memory.history(added.id);
  assert.deepEqual(
    history.map((revision) => revision.revision),
    [1, 2, 3],
  );
  assert.deepEqual(
    history[0],
    firstRevision,
    "later mutations must not rewrite immutable history",
  );
  assert.equal(history[1]?.before?.text, "first text");
  assert.equal(history[1]?.after?.text, "second text");
  assert.equal(history[2]?.before?.status, "stale");
  assert.equal(history[2]?.after?.status, "removed");
  await assert.rejects(
    update(memory, added.id, PROJECT_A, 3, { text: "no" }),
    /already removed/,
  );
  assert.equal((await memory.history(added.id)).length, 3);
  await memory.close();
});

test("revert and undo restore selected states as new revisions and record undo", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  const added = await add(memory, "one", PROJECT_A);
  await update(memory, added.id, PROJECT_A, 1, { text: "two" });
  await update(memory, added.id, PROJECT_A, 2, { text: "three" });

  const reverted = await memory.revert({
    entryId: added.id,
    revision: 1,
    expectedRev: 3,
    actor: "user",
    reason: "Restore original",
  });
  assert.equal(reverted?.text, "one");
  assert.equal(reverted?.revision, 4);
  const revertRevision = (await memory.history(added.id)).at(-1)!;
  assert.equal(revertRevision.revision, 4);
  assert.equal(revertRevision.before?.text, "three");
  assert.equal(revertRevision.after?.text, "one");

  const undone = await memory.undo({
    entryId: added.id,
    revisionId: revertRevision.id,
    revision: 4,
    expectedRev: 4,
    actor: "user",
  });
  assert.equal(undone?.text, "three");
  assert.equal(undone?.revision, 5);
  const undoRecords = await memory.listUndoRecords(added.id);
  assert.equal(undoRecords.length, 1);
  assert.equal(undoRecords[0]?.revisionId, revertRevision.id);
  assert.equal(undoRecords[0]?.status, "applied");
  assert.equal(undoRecords[0]?.result?.text, "three");
  assert.equal((await memory.history(added.id)).length, 5);

  await assert.rejects(
    memory.undo({
      entryId: added.id,
      revisionId: revertRevision.id,
      revision: 4,
      expectedRev: 5,
      actor: "user",
    }),
    RevConflict,
    "undo cannot overwrite a newer change",
  );
  await assert.rejects(
    memory.revert({ entryId: added.id, revision: 999, actor: "user" }),
    /not found/,
  );
  await assert.rejects(
    memory.undo({
      entryId: added.id,
      revisionId: "mrev_missing",
      revision: 5,
      expectedRev: 5,
      actor: "user",
    }),
    /not found/,
  );
  assert.equal((await memory.history(added.id)).length, 5);
  assert.equal((await memory.listUndoRecords(added.id)).length, 1);

  const newEntry = await add(memory, "new entry", USER);
  const addRevision = (await memory.history(newEntry.id))[0]!;
  assert.equal(
    await memory.undo({
      entryId: newEntry.id,
      revisionId: addRevision.id,
      revision: 1,
      expectedRev: 1,
      actor: "user",
    }),
    null,
  );
  assert.equal((await memory.get(newEntry.id))?.status, "removed");
  assert.equal((await memory.get(newEntry.id))?.revision, 2);
  assert.equal((await memory.listUndoRecords(newEntry.id))[0]?.result, null);
  await assert.rejects(
    memory.revert({
      entryId: newEntry.id,
      revision: 1,
      expectedRev: 2,
      actor: "user",
    }),
    /Removed/,
    "history cannot resurrect a removed entry",
  );
  assert.equal((await memory.get(newEntry.id))?.status, "removed");
  assert.equal((await memory.get(newEntry.id))?.revision, 2);
  assert.equal((await memory.history(newEntry.id)).length, 2);
  await memory.close();
});

test("optimistic expectedRev allows one concurrent update and preserves atomic history", async () => {
  const backend = new MemoryDataBackend();
  const first = new FileMemoryPort({ backend, now: clock() });
  const second = new FileMemoryPort({ backend, now: clock(2_000) });
  const added = await add(first, "original", PROJECT_A);
  const results = await Promise.allSettled([
    update(first, added.id, PROJECT_A, 1, { text: "first writer" }),
    update(second, added.id, PROJECT_A, 1, { text: "second writer" }),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.ok(rejected.reason instanceof RevConflict);
  const current = await first.get(added.id);
  assert.equal(current?.revision, 2);
  assert.ok(["first writer", "second writer"].includes(current?.text ?? ""));
  assert.equal((await first.history(added.id)).length, 2);
  await first.close();
  await second.close();
  await backend.close();
});

test("file backend persists protocol v1 entries and history across close and reopen", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "engbench-memory-"));
  try {
    const first = new FileMemoryPort(directory, { now: clock() });
    const added = await add(first, "persisted text", PROJECT_A, "testing");
    await update(first, added.id, PROJECT_A, 1, { text: "persisted update" });
    await first.flush();
    await first.close();
    await first.close();
    await assert.rejects(add(first, "closed", USER), /closed/);

    const reopened = new FileMemoryPort({
      dataDir: directory,
      now: clock(5_000),
    });
    const current = await reopened.get(added.id);
    assert.equal(current?.text, "persisted update");
    assert.equal(current?.revision, 2);
    assert.equal(current?.version, 1);
    assert.equal((await reopened.history(added.id)).length, 2);
    const rows = await reopened.backend.load<Record<string, unknown>>(
      MEMORY_COLLECTIONS.entries,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.version, 1);
    assert.equal(rows[0]?.rev, 2);
    await reopened.close();

    const state = JSON.parse(
      await readFile(path.join(directory, "memory.json"), "utf8"),
    ) as {
      formatVersion: number;
      collections: { kind: string; records: unknown[] }[];
    };
    assert.equal(state.formatVersion, 1);
    assert.equal(
      state.collections.find(
        (collection) => collection.kind === MEMORY_COLLECTIONS.entries,
      )?.records.length,
      1,
    );
    assert.equal(
      state.collections.find(
        (collection) => collection.kind === MEMORY_COLLECTIONS.revisions,
      )?.records.length,
      2,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("every scope roundtrips through entries, recall, proposals, and history with collision-resistant keys", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  const scopes: MemoryScope[] = [
    USER,
    REPO,
    PROJECT_A,
    GROUP,
    SYSTEM,
    TEAM,
    ORG,
  ];
  assert.equal(new Set(scopes.map(memoryScopeKey)).size, scopes.length);
  assert.equal(
    memoryScopeKey(REPO),
    memoryScopeKey({ kind: "repo", remote: "git@github.com:Example/Repo.git" }),
    "equivalent canonical remotes share one repository memory",
  );
  assert.equal(
    memoryScopeKey(REPO),
    memoryScopeKey(REPO),
    "scope keys are deterministic",
  );
  assert.notEqual(
    memoryScopeKey({ kind: "group", projectId: "a:b", groupId: "c" }),
    memoryScopeKey({ kind: "group", projectId: "a", groupId: "b:c" }),
    "group delimiters cannot collide",
  );
  assert.notEqual(
    memoryScopeKey({ kind: "project", projectId: "a:b" }),
    memoryScopeKey({ kind: "group", projectId: "a", groupId: "b" }),
    "scope kinds and encoded components cannot collide",
  );

  for (const [index, scope] of scopes.entries()) {
    const entry = await add(memory, `common scope ${index}`, scope, "testing");
    assert.equal(memoryScopeKey(entry.scope), memoryScopeKey(scope));
    assert.deepEqual(
      (await memory.list({ scope })).map((item) => item.id),
      [entry.id],
    );
    assert.deepEqual(
      (
        await memory.recall("common", "/work/project-a", { scopes: [scope] })
      ).map((item) => item.id),
      [entry.id],
    );
    const proposal = await memory.propose({
      scope,
      origin: "agent",
      change: {
        kind: "update",
        entryId: entry.id,
        fields: { text: `proposed ${index}` },
      },
    });
    assert.deepEqual(
      (await memory.listProposals({ scopes: [scope] })).map((item) => item.id),
      [proposal.id],
    );
    await memory.reject(proposal.id, "user", "Not needed", 1);
    assert.equal(
      (await memory.history(entry.id))[0]?.after?.scope.kind,
      entry.scope.kind,
    );
  }
  await memory.close();
});

test("project resolver supports repo and group scopes plus independent additional recall scopes", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
    projectScopeResolver: () => REPO,
    additionalRecallScopes: async (projectPath) => {
      assert.equal(projectPath, "/work/project-a");
      return [GROUP, TEAM];
    },
  });
  await add(memory, "common user", USER);
  await add(memory, "common repo", {
    kind: "repo",
    remote: "git@github.com:Example/Repo.git",
  });
  await add(memory, "common group", GROUP);
  await add(memory, "common team", TEAM);
  await add(memory, "common org", ORG);
  const resolved = await memory.remember("common resolved", "/work/project-a", {
    origin: "user",
  });
  assert.deepEqual(resolved.scope, {
    kind: "repo",
    remote: "github.com/Example/Repo",
  });

  const recalled = await memory.recall("common", "/work/project-a");
  assert.deepEqual(
    new Set(recalled.map((entry) => memoryScopeKey(entry.scope))),
    new Set([USER, REPO, GROUP, TEAM].map(memoryScopeKey)),
  );
  assert.ok(!recalled.some((entry) => entry.scope.kind === "org"));
  assert.deepEqual(
    (await memory.recall("common", "/work/project-a", { scopes: [ORG] })).map(
      (entry) => entry.scope.kind,
    ),
    ["org"],
  );
  await memory.close();
});

test("repository remotes are canonicalized and ambiguous or local remotes are refused", () => {
  const equivalents = [
    "https://GitHub.com/Example/Repo.git",
    "https://github.com/Example/Repo",
    "ssh://git@github.com/Example/Repo.git",
    "git@github.com:Example/Repo.git",
    "github.com/Example/Repo",
  ];
  for (const remote of equivalents)
    assert.equal(canonicalMemoryRepoRemote(remote), "github.com/Example/Repo");
  const withPort = canonicalMemoryRepoRemote(
    "ssh://git@example.com:2222/Example/Repo.git",
  );
  assert.equal(withPort, "example.com:2222/Example/Repo");
  assert.equal(
    canonicalMemoryRepoRemote(withPort),
    withPort,
    "canonicalization is idempotent",
  );

  const invalid = [
    "/tmp/repo",
    "file:///tmp/repo",
    "not a remote",
    "https://github.com",
    "https://user:pass@github.com/Example/Repo.git",
    "https://github.com/Example/Repo.git?tab=1",
    "github.com/Example/../Repo",
    "github.com/Example//Repo",
  ];
  for (const remote of invalid)
    assert.throws(() => canonicalMemoryRepoRemote(remote), TypeError, remote);
});

test("durable fields, artifacts, cues, moments, visibility, and pinned ranking roundtrip", async () => {
  const backend = new MemoryDataBackend();
  const now = 10_000;
  const memory = new FileMemoryPort({ backend, now: () => now });
  const entry = await memory.remember("Reusable guidance", "/work/project-a", {
    scope: ORG,
    topic: "release",
    origin: "user",
    confidence: "inferred",
    pinned: true,
    expires: now + 100_000,
    links: ["mem_related"],
    kind: "fact",
    visibility: "team:core",
    authorId: "author-1",
    sourceUrl: "https://example.com/evidence",
    occurredAt: 9_000,
    cues: ["Deploy", "UI"],
    when: [...MEMORY_MOMENTS],
    artifact: { name: " query.sql ", body: "select keep_rate from metrics" },
    evidence: [
      { kind: "file-read", source: "file:query.sql", note: "Reviewed" },
    ],
    metadata: { owner: "docs" },
  });
  assert.equal(entry.confidence, "inferred");
  assert.equal(entry.pinned, true);
  assert.equal(entry.expires, now + 100_000);
  assert.deepEqual(entry.links, ["mem_related"]);
  assert.equal(entry.kind, "fact");
  assert.equal(entry.visibility, "team:core");
  assert.equal(entry.authorId, "author-1");
  assert.equal(entry.sourceUrl, "https://example.com/evidence");
  assert.equal(entry.occurredAt, 9_000);
  assert.deepEqual(entry.cues, ["deploy", "ui"]);
  assert.deepEqual(entry.when, MEMORY_MOMENTS);
  assert.deepEqual(entry.artifact, {
    name: "query.sql",
    body: "select keep_rate from metrics",
  });

  const newer = await memory.remember(
    "Newer ordinary guidance",
    "/work/project-a",
    {
      scope: ORG,
      origin: "user",
      visibility: "org",
      when: ["commit"],
    },
  );
  assert.equal(
    newer.confidence,
    "observed",
    "new entries default to observed confidence",
  );
  assert.equal(
    newer.kind,
    undefined,
    "fact remains the default when kind is absent",
  );
  assert.deepEqual(
    (await memory.recall("deploy", "/work/project-a", { scopes: [ORG] })).map(
      (item) => item.id,
    ),
    [entry.id],
    "cues participate in lexical recall",
  );
  assert.deepEqual(
    (
      await memory.recall("keep_rate", "/work/project-a", { scopes: [ORG] })
    ).map((item) => item.id),
    [entry.id],
    "artifact bodies are reusable and searchable",
  );
  assert.deepEqual(
    (
      await memory.recall("", "/work/project-a", {
        scopes: [ORG],
        moments: ["pr"],
      })
    ).map((item) => item.id),
    [entry.id],
  );
  assert.deepEqual(
    (
      await memory.recall("", "/work/project-a", {
        scopes: [ORG],
        visibilities: ["team:core"],
      })
    ).map((item) => item.id),
    [entry.id],
  );
  assert.deepEqual(
    (
      await memory.recall("", "/work/project-a", {
        scopes: [ORG],
        visibilities: ["org"],
      })
    ).map((item) => item.id),
    [newer.id],
  );
  assert.deepEqual(
    await memory.recall("", "/work/project-a", {
      scopes: [ORG],
      visibilities: [],
    }),
    [],
  );
  assert.equal(
    (await memory.recall("", "/work/project-a", { scopes: [ORG] }))[0]?.id,
    entry.id,
    "pinned entries rank first",
  );
  assert.deepEqual(
    (
      await memory.list({
        scope: ORG,
        moments: ["pr"],
        visibilities: ["team:core"],
      })
    ).map((item) => item.id),
    [entry.id],
  );

  await memory.close();
  const reopened = new FileMemoryPort({ backend, now: () => now });
  const persisted = await reopened.get(entry.id);
  assert.deepEqual(persisted?.artifact, entry.artifact);
  assert.deepEqual(persisted?.cues, entry.cues);
  assert.deepEqual(persisted?.when, entry.when);
  assert.equal(persisted?.confidence, "inferred");
  assert.equal(persisted?.visibility, "team:core");
  assert.equal(persisted?.authorId, "author-1");
  assert.equal(persisted?.sourceUrl, entry.sourceUrl);
  assert.equal(persisted?.occurredAt, 9_000);
  await reopened.close();
  await backend.close();
});

test("expanded field limits and direct artifacts are validated and secret-scanned", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  const invalidOptions: Record<string, unknown>[] = [
    { confidence: "certain" },
    { pinned: "true" },
    { expires: 0 },
    { expires: 1.5 },
    {
      links: Array.from(
        { length: MAX_MEMORY_LINKS + 1 },
        (_, index) => `mem_${index}`,
      ),
    },
    { links: [""] },
    { kind: "task" },
    { visibility: "" },
    { visibility: "x".repeat(101) },
    { authorId: "x".repeat(121) },
    { sourceUrl: "x".repeat(501) },
    { occurredAt: 0 },
    { supersededBy: "x".repeat(101) },
    { cues: Array.from({ length: MAX_MEMORY_CUES + 1 }, () => "ok") },
    { cues: ["x"] },
    { cues: ["x".repeat(41)] },
    { when: ["ui-edit", "commit", "release", "pr", "other"] },
    {
      artifact: {
        name: "x".repeat(MAX_MEMORY_ARTIFACT_NAME + 1),
        body: "body",
      },
    },
    { artifact: { name: "bad name.sql", body: "select 1" } },
    { artifact: { name: "query.sql", body: "" } },
    {
      artifact: {
        name: "query.sql",
        body: "x".repeat(MAX_MEMORY_ARTIFACT_CHARS + 1),
      },
    },
    { scope: { kind: "team", teamId: "Not-Valid" } },
    { scope: { kind: "org", orgId: "Not-Valid" } },
    { scope: { kind: "group", projectId: "project", groupId: "" } },
  ];
  for (const options of invalidOptions) {
    await assert.rejects(
      memory.remember("valid text", "/work/project-a", {
        origin: "user",
        ...options,
      } as never),
      TypeError,
    );
  }
  await assert.rejects(
    memory.remember("artifact secret", "/work/project-a", {
      scope: USER,
      origin: "user",
      artifact: {
        name: "config.txt",
        body: 'api_key="direct-artifact-secret"',
      },
    }),
    (error) => {
      assert.ok(error instanceof MemorySecretError);
      assert.ok(!error.message.includes("direct-artifact-secret"));
      return true;
    },
  );
  assert.deepEqual(await memory.list(), []);

  const boundary = await memory.remember(
    "boundary artifact",
    "/work/project-a",
    {
      scope: USER,
      origin: "user",
      artifact: {
        name: `${"a".repeat(MAX_MEMORY_ARTIFACT_NAME - 4)}.sql`,
        body: "x".repeat(MAX_MEMORY_ARTIFACT_CHARS),
      },
    },
  );
  assert.equal(boundary.artifact?.name.length, MAX_MEMORY_ARTIFACT_NAME);
  assert.equal(boundary.artifact?.body.length, MAX_MEMORY_ARTIFACT_CHARS);
  await memory.close();
});

test("goals expire deterministically and expired, superseded, or stale entries are never active recall", async () => {
  let now = 10_000;
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: () => now,
  });
  const goal = await memory.remember("goal planning", "/work/project-a", {
    scope: PROJECT_A,
    origin: "user",
    kind: "goal",
  });
  assert.equal(goal.expires, goal.createdAt + MEMORY_GOAL_TTL_MS);
  const converted = await add(memory, "converted goal", PROJECT_A);
  const convertedGoal = await update(memory, converted.id, PROJECT_A, 1, {
    kind: "goal",
  });
  assert.ok(convertedGoal);
  assert.equal(
    convertedGoal.expires,
    convertedGoal.updatedAt + MEMORY_GOAL_TTL_MS,
  );
  const superseded = await add(memory, "superseded guidance", PROJECT_A);
  await update(memory, superseded.id, PROJECT_A, 1, {
    supersededBy: "mem_replacement",
  });
  const stale = await add(memory, "stale guidance", PROJECT_A);
  await update(memory, stale.id, PROJECT_A, 1, { status: "stale" });

  assert.deepEqual(
    await memory.recall("superseded", "/work/project-a", {
      scopes: [PROJECT_A],
    }),
    [],
  );
  const supersededStale = await memory.recall("superseded", "/work/project-a", {
    scopes: [PROJECT_A],
    includeStale: true,
  });
  assert.equal(supersededStale[0]?.status, "stale");
  assert.equal(
    (await memory.get(superseded.id))?.status,
    "active",
    "read-time staleness does not rewrite history",
  );
  assert.deepEqual(
    new Set(
      (await memory.list({ scope: PROJECT_A, status: "active" })).map(
        (entry) => entry.id,
      ),
    ),
    new Set([goal.id, converted.id]),
  );

  now = goal.expires! - 1;
  assert.equal(
    (
      await memory.recall("goal planning", "/work/project-a", {
        scopes: [PROJECT_A],
      })
    ).length,
    1,
  );
  now = goal.expires!;
  assert.deepEqual(
    await memory.recall("goal planning", "/work/project-a", {
      scopes: [PROJECT_A],
    }),
    [],
  );
  const expired = await memory.recall("goal planning", "/work/project-a", {
    scopes: [PROJECT_A],
    includeStale: true,
  });
  assert.equal(expired[0]?.status, "stale");
  assert.deepEqual(
    await memory.list({ scope: PROJECT_A, status: "active" }),
    [],
  );
  assert.equal(
    (await memory.list({ scope: PROJECT_A, status: "stale" })).length,
    4,
  );
  const inactive = await memory.recall("guidance", "/work/project-a", {
    scopes: [PROJECT_A],
    includeStale: true,
  });
  assert.deepEqual(
    new Set(inactive.map((entry) => entry.id)),
    new Set([superseded.id, stale.id]),
  );
  assert.ok(inactive.every((entry) => entry.status === "stale"));
  await memory.close();
});

test("history, undo, and revert preserve every expanded durable field immutably", async () => {
  const now = 50_000;
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: () => now,
  });
  const original = await memory.remember("original", "/work/project-a", {
    scope: USER,
    origin: "user",
    confidence: "observed",
    pinned: false,
    kind: "fact",
    visibility: "private",
    authorId: "author-1",
    sourceUrl: "https://example.com/original",
    occurredAt: 400,
    cues: ["Original"],
    when: ["commit"],
    artifact: { name: "original.sql", body: "select 1" },
  });
  const firstHistory = (await memory.history(original.id))[0]!;
  const updated = await update(memory, original.id, USER, 1, {
    text: "updated",
    confidence: "inferred",
    pinned: true,
    expires: now + 5_000,
    links: ["mem_new"],
    kind: "goal",
    visibility: "team:core",
    authorId: "author-2",
    sourceUrl: "https://example.com/updated",
    occurredAt: 450,
    cues: ["Updated"],
    when: ["pr", "release"],
    artifact: { name: "updated.sql", body: "select 2" },
  });
  assert.ok(updated);
  const history = await memory.history(original.id);
  assert.deepEqual(
    history[0],
    firstHistory,
    "later edits never rewrite immutable history",
  );
  assert.deepEqual(history[1]?.before, original);
  assert.deepEqual(history[1]?.after, updated);

  const undone = await memory.undo({
    entryId: original.id,
    revisionId: history[1]!.id,
    revision: 2,
    expectedRev: 2,
    actor: "user",
  });
  assert.equal(undone?.revision, 3);
  assert.equal(undone?.confidence, "observed");
  assert.equal(undone?.pinned, false);
  assert.equal(undone?.kind, "fact");
  assert.equal(undone?.visibility, "private");
  assert.equal(undone?.authorId, "author-1");
  assert.equal(undone?.sourceUrl, "https://example.com/original");
  assert.equal(undone?.occurredAt, 400);
  assert.deepEqual(undone?.cues, ["original"]);
  assert.deepEqual(undone?.when, ["commit"]);
  assert.deepEqual(undone?.artifact, {
    name: "original.sql",
    body: "select 1",
  });
  assert.equal(undone?.expires, undefined);
  assert.equal(undone?.links, undefined);
  assert.equal(undone?.supersededBy, undefined);
  assert.deepEqual(
    (await memory.listUndoRecords(original.id))[0]?.result,
    undone,
  );
  assert.deepEqual((await memory.history(original.id))[0], firstHistory);

  const reverted = await memory.revert({
    entryId: original.id,
    revision: 2,
    expectedRev: 3,
    actor: "user",
  });
  assert.equal(reverted?.revision, 4);
  assert.equal(reverted?.confidence, "inferred");
  assert.equal(reverted?.pinned, true);
  assert.equal(reverted?.visibility, "team:core");
  assert.equal(reverted?.supersededBy, undefined);
  assert.deepEqual(reverted?.links, ["mem_new"]);
  assert.deepEqual(reverted?.cues, ["updated"]);
  assert.deepEqual(reverted?.when, ["pr", "release"]);
  assert.deepEqual(reverted?.artifact, {
    name: "updated.sql",
    body: "select 2",
  });
  await memory.close();
});

test("tool and outside memories require an explicit proposal without losing provenance", async () => {
  const memory = new FileMemoryPort({
    backend: new MemoryDataBackend(),
    now: clock(),
  });
  await assert.rejects(
    memory.remember("tool fact", "/work/project-a", {
      scope: USER,
      origin: "tool",
    }),
    /propose()/,
  );
  await assert.rejects(
    memory.apply({
      scope: USER,
      actor: "agent:memory",
      origin: "user",
      change: {
        kind: "add",
        fields: {
          scope: USER,
          topic: "general",
          text: "laundered",
          origin: "tool",
        },
      },
    }),
    /propose()/,
  );
  await assert.rejects(
    memory.apply({
      scope: USER,
      actor: "agent:memory",
      origin: "tool",
      change: {
        kind: "add",
        fields: {
          scope: USER,
          topic: "general",
          text: "laundered",
          origin: "user",
        },
      },
    }),
    /propose()/,
  );
  await assert.rejects(
    memory.remember("outside fact", "/work/project-a", {
      scope: USER,
      origin: "user",
      evidence: [{ kind: "other", source: "mcp:server/tool" }],
    }),
    /propose()/,
  );
  assert.deepEqual(await memory.list(), []);

  const proposal = await memory.propose({
    scope: USER,
    origin: "tool",
    source: "mcp:server/tool",
    reason: "A person should review this outside claim",
    evidence: [
      { kind: "other", source: "mcp:server/tool", note: "Untrusted result" },
    ],
    change: {
      kind: "add",
      fields: {
        scope: USER,
        topic: "general",
        text: "Tool suggestion",
        origin: "tool",
        confidence: "inferred",
        authorId: "tool-author",
        sourceUrl: "web:https://example.com/claim",
        artifact: { name: "claim.txt", body: "reviewable evidence" },
      },
    },
  });
  assert.equal(proposal.status, "pending");
  assert.deepEqual(
    await memory.list(),
    [],
    "a pending proposal is not yet a user-owned fact",
  );
  const entry = await memory.approve(proposal.id, "user", { expectedRev: 1 });
  assert.ok(entry);
  assert.equal(entry.origin, "tool");
  assert.equal(entry.source, "mcp:server/tool");
  assert.equal(entry.confidence, "inferred");
  assert.equal(entry.authorId, "tool-author");
  assert.equal(entry.sourceUrl, "web:https://example.com/claim");
  assert.deepEqual(entry.artifact, {
    name: "claim.txt",
    body: "reviewable evidence",
  });
  assert.equal(entry.evidence[0]?.note, "Untrusted result");
  assert.equal(
    (await memory.getProposal(proposal.id))?.decision?.actor,
    "user",
  );
  assert.equal((await memory.history(entry.id))[0]?.actor, "user");
  assert.deepEqual(
    (
      await memory.recall("Tool suggestion", "/work/project-a", {
        scopes: [USER],
      })
    ).map((item) => item.id),
    [entry.id],
  );
  await memory.close();
});
