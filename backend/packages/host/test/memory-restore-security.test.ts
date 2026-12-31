import assert from "node:assert/strict";
import test from "node:test";
import type {
  MemoryPort,
  MemoryRevertInput,
  MemoryUndoInput,
} from "@engbench/core";
import {
  HOST_PROTOCOL_VERSION,
  type MemoryEntry,
  type MemoryProposal,
  type MemoryProposalDecisionResult,
  type MemoryRevision,
  type MemoryScope,
} from "@engbench/protocol/host";
import {
  FileMemoryPort,
  MEMORY_COLLECTIONS,
  MemorySecretError,
} from "../src/memory/index.ts";
import { HostRpcRouter } from "../src/runtime/index.ts";
import { MemoryDataBackend } from "../src/storage/index.ts";

const NOW = 1_800_000_000_000;
const USER: MemoryScope = { kind: "user" };
const ENTRY_ID = "mem_restore";

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    version: HOST_PROTOCOL_VERSION,
    id: ENTRY_ID,
    scope: USER,
    topic: "general",
    text: "current",
    details: [],
    evidence: [{ kind: "user-said", source: "user:current" }],
    origin: "user",
    source: "user:current",
    sourceUrl: "user:current",
    status: "active",
    confidence: "observed",
    visibility: "private",
    createdAt: NOW - 100,
    updatedAt: NOW - 50,
    revision: 2,
    ...overrides,
  };
}

function revision(
  number: number,
  before: MemoryEntry | null,
  after: MemoryEntry,
): MemoryRevision {
  return {
    version: HOST_PROTOCOL_VERSION,
    id: "mrev_" + number,
    entryId: after.id,
    revision: number,
    before: before ? structuredClone(before) : null,
    after: structuredClone(after),
    actor: "user",
    createdAt: after.updatedAt,
  };
}

function pair(
  historicalOverrides: Partial<MemoryEntry> = {},
  currentOverrides: Partial<MemoryEntry> = {},
) {
  const historical = entry({
    text: "historical",
    source: "user:historical",
    sourceUrl: "user:historical",
    evidence: [{ kind: "user-said", source: "user:historical" }],
    createdAt: NOW - 100,
    updatedAt: NOW - 100,
    revision: 1,
    ...historicalOverrides,
  });
  const current = entry({
    id: historical.id,
    scope: historical.scope,
    createdAt: historical.createdAt,
    ...currentOverrides,
  });
  const history = [
    revision(1, null, historical),
    revision(2, historical, current),
  ];
  return { historical, current, history };
}

function seed(
  value: ReturnType<typeof pair>,
  knownSecrets?: () => Iterable<string>,
) {
  const backend = new MemoryDataBackend({
    [MEMORY_COLLECTIONS.entries]: [
      {
        ...structuredClone(value.current),
        rev: value.current.revision,
      },
    ],
    [MEMORY_COLLECTIONS.revisions]: value.history.map((record) => ({
      ...structuredClone(record),
      rev: 1,
    })),
  });
  const memory = new FileMemoryPort({
    backend,
    now: () => NOW,
    knownSecrets,
  });
  return { ...value, backend, memory };
}

function revertInput(current: MemoryEntry, actor: "user" | "system" = "user") {
  return {
    entryId: current.id,
    revision: 1,
    expectedRev: current.revision,
    actor,
  };
}

function undoInput(current: MemoryEntry, actor: "user" | "system" = "user") {
  return {
    entryId: current.id,
    revision: 2,
    revisionId: "mrev_2",
    expectedRev: current.revision,
    actor,
  };
}

async function assertUnchanged(
  memory: FileMemoryPort,
  current: MemoryEntry,
  history: MemoryRevision[],
) {
  assert.deepEqual(await memory.get(current.id), current);
  assert.deepEqual(await memory.history(current.id), history);
}

function permissivePort(current: MemoryEntry, history: MemoryRevision[]) {
  const calls = { get: 0, history: 0, revert: 0, undo: 0 };
  const captured: { revert?: MemoryRevertInput; undo?: MemoryUndoInput } = {};
  const port: MemoryPort = {
    recall: async () => [],
    list: async () => [],
    get: async () => {
      calls.get++;
      return structuredClone(current);
    },
    history: async () => {
      calls.history++;
      return structuredClone(history);
    },
    remember: async () => {
      throw new Error("unexpected remember");
    },
    propose: async () => {
      throw new Error("unexpected propose");
    },
    apply: async () => {
      throw new Error("unexpected apply");
    },
    revert: async (input) => {
      calls.revert++;
      captured.revert = structuredClone(input);
      return structuredClone(current);
    },
    undo: async (input) => {
      calls.undo++;
      captured.undo = structuredClone(input);
      return structuredClone(current);
    },
  };
  return { port, calls, captured };
}

function router(
  port: MemoryPort,
  options: {
    actor?: "user" | "system" | "thread:authenticated";
    knownSecrets?: () => Iterable<string>;
  } = {},
) {
  return new HostRpcRouter({
    ports: { memory: port },
    resolveActor: async () => ({
      id: "authenticated-actor",
      memoryActor: options.actor ?? "user",
    }),
    now: () => NOW,
    memoryKnownSecrets: options.knownSecrets,
  });
}

const outsideCases: Array<[string, Partial<MemoryEntry>]> = [
  ["tool origin", { origin: "tool" }],
  ["web source", { source: "web:https://example.com/claim" }],
  ["web sourceUrl", { sourceUrl: "web:https://example.com/claim" }],
  ["mcp source", { source: "mcp:server/tool" }],
  [
    "mcp evidence",
    { evidence: [{ kind: "other", source: "mcp:server/tool" }] },
  ],
];

test("FileMemoryPort denies direct tool/web/mcp revert and undo without writes", async () => {
  for (const [name, fields] of outsideCases) {
    const value = seed(pair(fields));
    await assert.rejects(
      value.memory.revert(revertInput(value.current)),
      /propose\(\)/,
      name,
    );
    await assert.rejects(
      value.memory.undo(undoInput(value.current)),
      /propose\(\)/,
      name,
    );
    assert.equal(value.backend.writes, 0, name);
    await assertUnchanged(value.memory, value.current, value.history);
    await value.memory.close();
  }
});

test("router denies tool/web/mcp history before a permissive port", async () => {
  for (const [name, fields] of outsideCases) {
    const value = pair(fields);
    const fake = permissivePort(value.current, value.history);
    const host = router(fake.port);
    await assert.rejects(
      host.request("memory.revert", {
        ...revertInput(value.current),
        actor: "spoofed",
      }),
      /propose\(\)/,
      name,
    );
    await assert.rejects(
      host.request("memory.undo", {
        ...undoInput(value.current),
        actor: "spoofed",
      }),
      /propose\(\)/,
      name,
    );
    assert.equal(fake.calls.revert, 0, name);
    assert.equal(fake.calls.undo, 0, name);
  }
});

test("legitimate user and system restores append immutable before/after history", async () => {
  for (const actor of ["user", "system"] as const) {
    const value = seed(pair());
    const originalHistory = structuredClone(value.history);
    const reverted = await value.memory.revert({
      ...revertInput(value.current, actor),
      reason: "Restore reviewed user state",
    });
    assert.ok(reverted);
    assert.equal(reverted.text, "historical");
    assert.equal(reverted.revision, 3);
    const afterRevert = await value.memory.history(value.current.id);
    assert.equal(afterRevert.length, 3);
    assert.deepEqual(afterRevert.slice(0, 2), originalHistory);
    assert.deepEqual(afterRevert[2]?.before, value.current);
    assert.deepEqual(afterRevert[2]?.after, reverted);
    assert.equal(afterRevert[2]?.actor, actor);

    const undone = await value.memory.undo({
      entryId: value.current.id,
      revision: 3,
      revisionId: afterRevert[2]!.id,
      expectedRev: 3,
      actor,
    });
    assert.ok(undone);
    assert.equal(undone.text, "current");
    assert.equal(undone.revision, 4);
    const afterUndo = await value.memory.history(value.current.id);
    assert.equal(afterUndo.length, 4);
    assert.deepEqual(afterUndo.slice(0, 3), afterRevert);
    assert.deepEqual(afterUndo[3]?.before, reverted);
    assert.deepEqual(afterUndo[3]?.after, undone);
    assert.deepEqual(
      (await value.memory.listUndoRecords(value.current.id))[0]?.result,
      undone,
    );
    assert.equal(value.backend.writes, 2);
    await value.memory.close();
  }
});

test("current HOST_METHODS approve reviewed outside content as a new apply revision", async () => {
  const value = seed(
    pair({
      origin: "tool",
      source: "mcp:server/tool",
      sourceUrl: "web:https://example.com/claim",
      evidence: [
        { kind: "other", source: "mcp:server/tool", note: "Reviewed history" },
      ],
      visibility: "team:core",
    }),
  );
  const host = router(value.memory);
  await assert.rejects(
    host.request("memory.revert", revertInput(value.current)),
    /propose\(\)/,
  );
  const pending = await host.request<MemoryProposal>("memory.propose", {
    scope: USER,
    origin: "tool",
    source: "mcp:server/tool",
    evidence: value.historical.evidence,
    reason: "Review the exact historical content",
    change: {
      kind: "update",
      entryId: value.current.id,
      fields: {
        text: value.historical.text,
        origin: "tool",
        source: "mcp:server/tool",
        sourceUrl: "web:https://example.com/claim",
        evidence: value.historical.evidence,
        visibility: "team:core",
      },
    },
  });
  assert.equal((await value.memory.get(value.current.id))?.text, "current");
  const decided = await host.request<MemoryProposalDecisionResult>(
    "memory.decideProposal",
    {
      proposalId: pending.id,
      approved: true,
      expectedEntryRev: 2,
      actor: "spoofed",
      reason: "Approved historical content restore",
    },
  );
  assert.ok(decided.entry);
  assert.equal(decided.entry.text, "historical");
  assert.equal(decided.entry.status, "active");
  assert.equal(decided.entry.origin, "tool");
  assert.equal(decided.entry.source, "authenticated-actor");
  assert.equal(decided.entry.authorId, "authenticated-actor");
  assert.equal(decided.entry.sourceUrl, "web:https://example.com/claim");
  assert.deepEqual(decided.entry.evidence, value.historical.evidence);
  assert.equal(decided.entry.revision, 3);
  assert.equal(decided.proposal.decision?.actor, "user");
  const history = await value.memory.history(value.current.id);
  assert.equal(history.length, 3);
  assert.deepEqual(history.slice(0, 2), value.history);
  assert.deepEqual(history[2]?.before, value.current);
  assert.deepEqual(history[2]?.after, decided.entry);
  await value.memory.close();
});

test("restore actors come only from authentication and ignore wire spoofing", async () => {
  const value = pair();
  const fake = permissivePort(value.current, value.history);
  const host = router(fake.port, { actor: "thread:authenticated" });
  await host.request("memory.revert", {
    ...revertInput(value.current),
    actor: "system",
  });
  await host.request("memory.undo", {
    ...undoInput(value.current),
    actor: "agent:spoofed",
  });
  assert.equal(fake.captured.revert?.actor, "thread:authenticated");
  assert.equal(fake.captured.undo?.actor, "thread:authenticated");
  assert.equal(fake.calls.revert, 1);
  assert.equal(fake.calls.undo, 1);

  const noActor = new HostRpcRouter({
    ports: { memory: fake.port },
    now: () => NOW,
  });
  await assert.rejects(
    noActor.request("memory.revert", {
      ...revertInput(value.current),
      actor: "user",
    }),
    /authenticated actor resolver/,
  );
  assert.equal(
    fake.calls.revert,
    1,
    "unauthenticated restore never reaches the port",
  );
});

test("historical secrets are rescanned by real and permissive router boundaries", async () => {
  const secret = "historical-secret-value";
  const value = seed(pair({ text: 'api_key="' + secret + '"' }));
  for (const operation of [
    () => value.memory.revert(revertInput(value.current)),
    () => value.memory.undo(undoInput(value.current)),
  ]) {
    await assert.rejects(operation(), (error) => {
      assert.ok(error instanceof MemorySecretError);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  }
  assert.equal(value.backend.writes, 0);
  await assertUnchanged(value.memory, value.current, value.history);
  await value.memory.close();

  const fakeValue = pair({ text: 'api_key="' + secret + '"' });
  const fake = permissivePort(fakeValue.current, fakeValue.history);
  const host = router(fake.port);
  await assert.rejects(
    host.request("memory.revert", revertInput(fakeValue.current)),
    MemorySecretError,
  );
  await assert.rejects(
    host.request("memory.undo", undoInput(fakeValue.current)),
    MemorySecretError,
  );
  assert.equal(fake.calls.revert, 0);
  assert.equal(fake.calls.undo, 0);
});

test("host-known secrets are rechecked during history restore", async () => {
  const known = "known-sensitive-value";
  const knownSecrets = () => [known];
  const value = seed(pair({ metadata: { note: known } }), knownSecrets);
  await assert.rejects(
    value.memory.revert(revertInput(value.current)),
    (error) => {
      assert.ok(error instanceof MemorySecretError);
      assert.ok(error.kinds.includes("known-secret"));
      assert.equal(error.message.includes(known), false);
      return true;
    },
  );
  await value.memory.close();

  const fakeValue = pair({ metadata: { note: known } });
  const fake = permissivePort(fakeValue.current, fakeValue.history);
  const host = router(fake.port, { knownSecrets });
  await assert.rejects(
    host.request("memory.undo", undoInput(fakeValue.current)),
    (error) => {
      assert.ok(error instanceof MemorySecretError);
      assert.ok(error.kinds.includes("known-secret"));
      return true;
    },
  );
  assert.equal(fake.calls.undo, 0);
});

test("history revalidates visibility and evidence before restore", async () => {
  for (const fields of [
    { visibility: "" },
    { evidence: [{ kind: "invalid", source: "user:historical" }] },
  ] as Partial<MemoryEntry>[]) {
    const value = seed(pair(fields));
    await assert.rejects(value.memory.revert(revertInput(value.current)));
    await assert.rejects(value.memory.undo(undoInput(value.current)));
    assert.equal(value.backend.writes, 0);
    await assertUnchanged(value.memory, value.current, value.history);
    await value.memory.close();
  }

  const fakeValue = pair({ visibility: "" });
  const fake = permissivePort(fakeValue.current, fakeValue.history);
  await assert.rejects(
    router(fake.port).request("memory.revert", revertInput(fakeValue.current)),
  );
  assert.equal(fake.calls.revert, 0);
});

test("removed, superseded, and expired states cannot be resurrected", async () => {
  const cases: Array<[string, ReturnType<typeof pair>, RegExp]> = [
    ["removed current", pair({}, { status: "removed" }), /[Rr]emoved/],
    [
      "superseded current",
      pair({}, { supersededBy: "mem_replacement" }),
      /[Ss]uperseded/,
    ],
    ["superseded target", pair({ supersededBy: "mem_old" }), /[Ss]uperseded/],
    ["expired current", pair({}, { expires: NOW - 1 }), /[Ee]xpired/],
    ["expired target", pair({ expires: NOW - 1 }), /[Ee]xpired/],
    [
      "legacy goal TTL",
      pair({ kind: "goal", expires: undefined }),
      /explicit expiry/,
    ],
  ];
  for (const [name, pairValue, error] of cases) {
    const value = seed(pairValue);
    await assert.rejects(
      value.memory.revert(revertInput(value.current)),
      error,
      name,
    );
    await assert.rejects(
      value.memory.undo(undoInput(value.current)),
      error,
      name,
    );
    assert.equal(value.backend.writes, 0, name);
    await assertUnchanged(value.memory, value.current, value.history);
    await value.memory.close();
  }

  const fakeValue = pair({ expires: NOW - 1 });
  const fake = permissivePort(fakeValue.current, fakeValue.history);
  const host = router(fake.port);
  await assert.rejects(
    host.request("memory.revert", revertInput(fakeValue.current)),
    /[Ee]xpired/,
  );
  await assert.rejects(
    host.request("memory.undo", undoInput(fakeValue.current)),
    /[Ee]xpired/,
  );
  assert.equal(fake.calls.revert, 0);
  assert.equal(fake.calls.undo, 0);
});

test("rewritten history and missing history capabilities fail closed", async () => {
  const tampered = pair();
  tampered.history[1]!.before = {
    ...tampered.history[1]!.before!,
    text: "rewritten",
  };
  const value = seed(tampered);
  await assert.rejects(
    value.memory.revert(revertInput(value.current)),
    /immutable/,
  );
  await assert.rejects(
    value.memory.undo(undoInput(value.current)),
    /immutable/,
  );
  assert.equal(value.backend.writes, 0);
  await value.memory.close();

  const fakeValue = pair();
  const fake = permissivePort(fakeValue.current, fakeValue.history);
  const withoutHistory: MemoryPort = { ...fake.port, history: undefined };
  await assert.rejects(
    router(withoutHistory).request(
      "memory.revert",
      revertInput(fakeValue.current),
    ),
    /immutable history support/,
  );
  assert.equal(fake.calls.revert, 0);
});
