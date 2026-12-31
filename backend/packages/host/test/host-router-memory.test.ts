import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  MemoryApplyInput,
  MemoryPort,
  MemoryProposalDecisionInput,
  MemoryRememberOptions,
  MemoryRevertInput,
  MemoryUndoInput,
} from "@engbench/core";
import {
  HOST_PROTOCOL_VERSION,
  type HostMethod,
  type MemoryChange,
  type MemoryEntry,
  type MemoryProposal,
  type MemoryProposalDecisionResult,
  type MemoryProposalInput,
  type MemoryRevision,
  type MemoryScope,
} from "@engbench/protocol/host";
import {
  HostRpcRouter,
  createFileHostRuntime,
  type FileHostRuntime,
  type FileHostRuntimeOptions,
} from "../src/runtime/index.ts";

const NOW = 1_800_000_000_000;
const USER: MemoryScope = { kind: "user" };
const TEAM: MemoryScope = { kind: "team", teamId: "team-a" };

async function fixture(
  t: test.TestContext,
  extra: Partial<FileHostRuntimeOptions> = {},
): Promise<{ project: string; runtime: FileHostRuntime }> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-host-memory-router-"),
  );
  const project = path.join(directory, "project");
  await mkdir(project, { recursive: true });
  const runtime = createFileHostRuntime({
    dataDir: path.join(directory, "data"),
    now: () => NOW,
    resolveActor: async () => ({
      id: "authenticated-user",
      memoryActor: "user",
    }),
    ...extra,
  });
  t.after(async () => {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { project, runtime };
}

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    version: HOST_PROTOCOL_VERSION,
    id: "mem_fake",
    scope: USER,
    topic: "general",
    text: "fake",
    details: [],
    evidence: [],
    origin: "user",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    revision: 1,
    ...overrides,
  };
}

function proposal(overrides: Partial<MemoryProposal> = {}): MemoryProposal {
  const change: MemoryChange = {
    kind: "add",
    fields: {
      scope: USER,
      topic: "general",
      text: "fake proposal",
      origin: "tool",
    },
  };
  return {
    version: HOST_PROTOCOL_VERSION,
    id: "mp_fake",
    scope: USER,
    change,
    origin: "tool",
    evidence: [],
    status: "pending",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function permissiveMemory() {
  const calls = {
    recall: 0,
    list: 0,
    get: 0,
    remember: 0,
    propose: 0,
    listProposals: 0,
    decide: 0,
    apply: 0,
    revert: 0,
    undo: 0,
    history: 0,
  };
  const captured: {
    rememberOptions?: MemoryRememberOptions;
    proposalInput?: MemoryProposalInput;
    decision?: MemoryProposalDecisionInput;
    apply?: MemoryApplyInput;
    revert?: MemoryRevertInput;
    undo?: MemoryUndoInput;
  } = {};
  let currentEntry: MemoryEntry | undefined = entry();
  let currentHistory: MemoryRevision[] = [
    {
      version: HOST_PROTOCOL_VERSION,
      id: "mrev_fake",
      entryId: "mem_fake",
      revision: 1,
      before: null,
      after: entry(),
      actor: "user",
      createdAt: NOW,
    },
  ];
  let currentProposal = proposal();
  const port: MemoryPort = {
    recall: async () => {
      calls.recall++;
      return [];
    },
    list: async () => {
      calls.list++;
      return [];
    },
    get: async () => {
      calls.get++;
      return currentEntry;
    },
    remember: async (_text, _projectPath, options) => {
      calls.remember++;
      captured.rememberOptions = options;
      return entry();
    },
    propose: async (input) => {
      calls.propose++;
      captured.proposalInput = input;
      currentProposal = proposal({ ...input, evidence: input.evidence ?? [] });
      return currentProposal;
    },
    getProposal: async () => currentProposal,
    listProposals: async () => {
      calls.listProposals++;
      return [currentProposal];
    },
    decideProposal: async (proposalId, decision) => {
      calls.decide++;
      captured.decision = decision;
      currentProposal = {
        ...currentProposal,
        status: decision.approved ? "approved" : "rejected",
        decision: {
          version: HOST_PROTOCOL_VERSION,
          requestId: proposalId,
          approved: decision.approved,
          actor: decision.actor,
          decidedAt: NOW,
        },
      };
      return { proposal: currentProposal, entry: entry() };
    },
    apply: async (input) => {
      calls.apply++;
      captured.apply = input;
      return entry();
    },
    revert: async (input) => {
      calls.revert++;
      captured.revert = input;
      return entry();
    },
    history: async () => {
      calls.history++;
      return structuredClone(currentHistory);
    },
    undo: async (input) => {
      calls.undo++;
      captured.undo = input;
      return entry();
    },
  };
  return {
    port,
    calls,
    captured,
    setEntry(value: MemoryEntry | undefined) {
      currentEntry = value;
    },
    setHistory(value: MemoryRevision[]) {
      currentHistory = structuredClone(value);
    },
  };
}

function addFields(origin: "user" | "agent" | "tool" | "system" = "user") {
  return { scope: USER, topic: "general", text: "wire memory", origin };
}

function mutationRequests(): Array<[HostMethod, Record<string, unknown>]> {
  return [
    [
      "memory.remember",
      {
        text: "wire memory",
        projectPath: "/project",
        scope: USER,
        origin: "system",
        source: "system:spoofed",
        authorId: "spoofed-author",
        actor: "spoofed",
      },
    ],
    [
      "memory.propose",
      {
        scope: USER,
        origin: "agent",
        source: "agent:spoofed",
        authorId: "spoofed-author",
        change: {
          kind: "add",
          fields: {
            ...addFields("agent"),
            source: "agent:spoofed",
            authorId: "spoofed-author",
          },
        },
        actor: "spoofed",
      },
    ],
    [
      "memory.decideProposal",
      {
        proposalId: "mp_fake",
        approved: true,
        actor: "spoofed",
      },
    ],
    [
      "memory.apply",
      {
        scope: USER,
        origin: "system",
        source: "system:spoofed",
        change: {
          kind: "add",
          fields: {
            ...addFields("system"),
            source: "system:spoofed",
            authorId: "spoofed-author",
          },
        },
        actor: "spoofed",
      },
    ],
    ["memory.revert", { entryId: "mem_fake", revision: 1, actor: "spoofed" }],
    [
      "memory.undo",
      {
        entryId: "mem_fake",
        revision: 1,
        revisionId: "mrev_fake",
        actor: "spoofed",
      },
    ],
  ];
}

test("memory wire roundtrips every scope and all expanded durable fields", async (t) => {
  const { project, runtime } = await fixture(t);
  const cases: Array<{ input: MemoryScope; expected: MemoryScope }> = [
    { input: { kind: "user" }, expected: { kind: "user" } },
    {
      input: { kind: "repo", remote: "https://github.com/Example/Repo.git" },
      expected: { kind: "repo", remote: "github.com/Example/Repo" },
    },
    {
      input: { kind: "project", projectId: "project-a" },
      expected: { kind: "project", projectId: "project-a" },
    },
    {
      input: { kind: "group", projectId: "project-a", groupId: "group-a" },
      expected: { kind: "group", projectId: "project-a", groupId: "group-a" },
    },
    {
      input: { kind: "system", name: "host-policy" },
      expected: { kind: "system", name: "host-policy" },
    },
    { input: TEAM, expected: TEAM },
    {
      input: { kind: "org", orgId: "org-a" },
      expected: { kind: "org", orgId: "org-a" },
    },
  ];

  for (const { input, expected } of cases) {
    const remembered = await runtime.router.request<MemoryEntry>(
      "memory.remember",
      {
        text: "scope " + input.kind,
        projectPath: project,
        scope: input,
        topic: "general",
        origin: "user",
      },
    );
    assert.deepEqual(remembered.scope, expected);
    const listed = await runtime.router.request<MemoryEntry[]>("memory.list", {
      scopes: [input],
      query: "scope",
    });
    assert.ok(
      listed.some((item) => item.id === remembered.id),
      input.kind,
    );
    const recalled = await runtime.router.request<MemoryEntry[]>(
      "memory.recall",
      {
        query: "scope",
        projectPath: project,
        scopes: [input],
      },
    );
    assert.ok(
      recalled.some((item) => item.id === remembered.id),
      input.kind,
    );
    const applied = await runtime.router.request<MemoryEntry>("memory.apply", {
      scope: input,
      origin: "user",
      source: "user:test",
      change: {
        kind: "update",
        entryId: remembered.id,
        fields: { text: "applied " + input.kind },
      },
      actor: "spoofed",
    });
    assert.equal(applied.text, "applied " + input.kind);
    const pending = await runtime.router.request<MemoryProposal>(
      "memory.propose",
      {
        scope: input,
        origin: "tool",
        change: {
          kind: "add",
          fields: {
            scope: remembered.scope,
            topic: "general",
            text: "proposed " + input.kind,
            origin: "tool",
          },
        },
      },
    );
    const proposals = await runtime.router.request<MemoryProposal[]>(
      "memory.listProposals",
      {
        scopes: [input],
        status: "pending",
      },
    );
    assert.ok(
      proposals.some((item) => item.id === pending.id),
      input.kind,
    );
  }

  const expanded = await runtime.router.request<MemoryEntry>(
    "memory.remember",
    {
      text: "Expanded durable memory",
      projectPath: project,
      scope: TEAM,
      topic: "release-guidance",
      details: [{ key: "owner", value: "core" }],
      evidence: [
        {
          kind: "file-read",
          source: "docs/guide.md",
          note: "Reviewed",
          threadId: "thread-1",
          turn: 2,
          runId: "run-1",
          at: NOW - 10,
        },
      ],
      origin: "user",
      status: "active",
      source: "user:test",
      metadata: { retained: true, nested: { value: 1 } },
      confidence: "inferred",
      pinned: true,
      expires: NOW + 100_000,
      links: ["mem_related"],
      kind: "fact",
      visibility: "team:core",
      authorId: "author-1",
      sourceUrl: "https://example.com/evidence",
      occurredAt: NOW - 1_000,
      supersededBy: "mem_next",
      cues: ["Release"],
      when: ["commit", "pr"],
      artifact: { name: " query.sql ", body: "select 1" },
    },
  );
  assert.equal(expanded.status, "active");
  assert.equal(expanded.origin, "user");
  assert.equal(expanded.source, "authenticated-user");
  assert.equal(expanded.confidence, "inferred");
  assert.equal(expanded.pinned, true);
  assert.equal(expanded.expires, NOW + 100_000);
  assert.deepEqual(expanded.links, ["mem_related"]);
  assert.equal(expanded.kind, "fact");
  assert.equal(expanded.visibility, "team:core");
  assert.equal(expanded.authorId, "authenticated-user");
  assert.equal(expanded.sourceUrl, "https://example.com/evidence");
  assert.equal(expanded.occurredAt, NOW - 1_000);
  assert.equal(expanded.supersededBy, "mem_next");
  assert.deepEqual(expanded.cues, ["release"]);
  assert.deepEqual(expanded.when, ["commit", "pr"]);
  assert.deepEqual(expanded.artifact, { name: "query.sql", body: "select 1" });

  const stored = (
    await runtime.router.request<MemoryEntry[]>("memory.list", {
      scopes: [TEAM],
      query: "Expanded",
      visibilities: ["team:core"],
      moments: ["pr"],
    })
  ).find((item) => item.id === expanded.id);
  assert.ok(stored);
  assert.equal(stored.status, "stale", "supersession is derived at read time");
  assert.deepEqual(stored.details, [{ key: "owner", value: "core" }]);
  assert.equal(stored.evidence[0]?.source, "docs/guide.md");
  assert.equal(stored.evidence[0]?.turn, 2);
  assert.equal(stored.metadata?.retained, true);
  assert.deepEqual(stored.artifact, { name: "query.sql", body: "select 1" });
  const recalled = await runtime.router.request<MemoryEntry[]>(
    "memory.recall",
    {
      query: "Expanded",
      projectPath: project,
      scopes: [TEAM],
      includeStale: true,
      visibilities: ["team:core"],
      moments: ["commit"],
    },
  );
  assert.ok(recalled.some((item) => item.id === expanded.id));
});

test("createFileHostRuntime forwards resolver aliases and additional recall scopes", async (t) => {
  let resolverCalls = 0;
  let additionalCalls = 0;
  const repo: MemoryScope = {
    kind: "repo",
    remote: "github.com/example/project",
  };
  const group: MemoryScope = {
    kind: "group",
    projectId: "project-a",
    groupId: "group-a",
  };
  const system: MemoryScope = { kind: "system", name: "host-policy" };
  const org: MemoryScope = { kind: "org", orgId: "org-a" };
  const unrelated: MemoryScope = { kind: "project", projectId: "unrelated" };
  const { project, runtime } = await fixture(t, {
    resolveProjectScope: async (projectPath) => {
      resolverCalls++;
      assert.equal(projectPath, project);
      return repo;
    },
    additionalRecallScopes: async (projectPath) => {
      additionalCalls++;
      assert.equal(projectPath, project);
      return [group, system, TEAM, org, USER];
    },
  });
  for (const scope of [USER, repo, group, system, TEAM, org, unrelated]) {
    await runtime.router.request("memory.remember", {
      text: "shared " + scope.kind,
      projectPath: project,
      scope,
      origin: "user",
    });
  }
  const recalled = await runtime.router.request<MemoryEntry[]>(
    "memory.recall",
    {
      query: "shared",
      projectPath: project,
    },
  );
  assert.equal(
    recalled.length,
    6,
    "user is deduplicated and unrelated project is excluded",
  );
  assert.deepEqual(
    new Set(recalled.map((item) => item.scope.kind)),
    new Set(["user", "repo", "group", "system", "team", "org"]),
  );
  assert.ok(resolverCalls > 0);
  assert.ok(additionalCalls > 0);
  const explicit = await runtime.router.request<MemoryEntry[]>(
    "memory.recall",
    {
      query: "shared",
      projectPath: project,
      scopes: [unrelated],
    },
  );
  assert.deepEqual(
    explicit.map((item) => item.scope.kind),
    ["project"],
  );
});

test("direct tool and mcp/web writes are rejected before a permissive port", async () => {
  const fake = permissiveMemory();
  const router = new HostRpcRouter({
    ports: { memory: fake.port },
    resolveActor: async () => ({
      id: "authenticated-user",
      memoryActor: "user",
    }),
  });
  const rememberBase = {
    text: "untrusted",
    projectPath: "/project",
    scope: USER,
    origin: "user",
  };
  const invalidRemember: Record<string, unknown>[] = [
    { ...rememberBase, origin: "tool" },
    { ...rememberBase, source: "mcp:server/tool" },
    { ...rememberBase, sourceUrl: "web:https://example.com/claim" },
    {
      ...rememberBase,
      evidence: [{ kind: "other", source: "MCP:server/tool" }],
    },
  ];
  for (const params of invalidRemember) {
    await assert.rejects(
      router.request("memory.remember", params),
      /propose\(\)/,
    );
  }
  assert.equal(fake.calls.remember, 0);

  const validFields = addFields();
  const invalidApply: Record<string, unknown>[] = [
    {
      scope: USER,
      origin: "tool",
      change: { kind: "add", fields: validFields },
    },
    {
      scope: USER,
      change: { kind: "add", fields: { ...validFields, origin: "tool" } },
    },
    {
      scope: USER,
      source: "mcp:server/tool",
      change: { kind: "add", fields: validFields },
    },
    {
      scope: USER,
      change: { kind: "add", fields: { ...validFields, source: "web:claim" } },
    },
    {
      scope: USER,
      change: {
        kind: "add",
        fields: { ...validFields, sourceUrl: "mcp:claim" },
      },
    },
    {
      scope: USER,
      change: {
        kind: "add",
        fields: {
          ...validFields,
          evidence: [{ kind: "other", source: "web:claim" }],
        },
      },
    },
  ];
  for (const params of invalidApply) {
    await assert.rejects(
      router.request("memory.apply", { actor: "user", ...params }),
      /propose\(\)/,
    );
  }
  assert.equal(fake.calls.apply, 0);

  fake.setEntry(entry({ origin: "tool", source: "mcp:server/tool" }));
  await assert.rejects(
    router.request("memory.apply", {
      scope: USER,
      origin: "user",
      source: "user:laundered",
      change: {
        kind: "update",
        entryId: "mem_fake",
        fields: { text: "laundered", origin: "user", source: "user:laundered" },
      },
      actor: "user",
    }),
    /propose\(\)/,
  );
  assert.equal(
    fake.calls.apply,
    0,
    "inherited outside provenance cannot be laundered",
  );

  await router.request("memory.remember", {
    ...rememberBase,
    source: "user:explicit",
  });
  await router.request("memory.remember", {
    ...rememberBase,
    origin: "system",
    source: "system:policy",
  });
  await router.request("memory.apply", {
    scope: USER,
    origin: "user",
    source: "user:explicit",
    change: { kind: "add", fields: validFields },
    actor: "spoofed",
  });
  assert.equal(
    fake.calls.remember,
    2,
    "explicit trusted user/system writes remain direct",
  );
  assert.equal(fake.calls.apply, 1);

  await router.request("memory.propose", {
    scope: USER,
    origin: "tool",
    source: "mcp:server/tool",
    evidence: [{ kind: "other", source: "mcp:server/tool", note: "Review me" }],
    change: {
      kind: "add",
      fields: {
        ...addFields("tool"),
        source: "mcp:server/tool",
        sourceUrl: "web:claim",
      },
    },
  });
  assert.equal(fake.calls.propose, 1);
  assert.equal(fake.captured.proposalInput?.source, "authenticated-user");
  assert.equal(
    fake.captured.proposalInput?.evidence?.[0]?.source,
    "mcp:server/tool",
  );
  assert.equal(fake.captured.proposalInput?.evidence?.[0]?.note, "Review me");
  const proposedFields =
    fake.captured.proposalInput?.change.kind === "add"
      ? fake.captured.proposalInput.change.fields
      : undefined;
  assert.equal(proposedFields?.origin, "tool");
  assert.equal(proposedFields?.source, "authenticated-user");
  assert.equal(proposedFields?.authorId, "authenticated-user");
  await router.request("memory.decideProposal", {
    proposalId: "mp_fake",
    approved: true,
    actor: "spoofed",
  });
  assert.equal(fake.calls.decide, 1);
  assert.equal(fake.captured.decision?.actor, "user");
});

test("all memory mutations require the configured actor and ignore wire spoofing", async () => {
  const requests = mutationRequests();
  const missingResolverFake = permissiveMemory();
  const missingResolver = new HostRpcRouter({
    ports: { memory: missingResolverFake.port },
  });
  for (const [method, params] of requests) {
    await assert.rejects(
      missingResolver.request(method, params),
      /authenticated actor resolver/,
      method,
    );
  }
  assert.ok(
    Object.values(missingResolverFake.calls).every((count) => count === 0),
  );

  const unauthenticatedFake = permissiveMemory();
  const unauthenticated = new HostRpcRouter({
    ports: { memory: unauthenticatedFake.port },
    resolveActor: async () => {
      throw new Error("unauthenticated");
    },
  });
  for (const [method, params] of requests) {
    await assert.rejects(
      unauthenticated.request(method, params),
      /unauthenticated/,
      method,
    );
  }
  assert.equal(unauthenticatedFake.calls.remember, 0);
  assert.equal(unauthenticatedFake.calls.propose, 0);
  assert.equal(unauthenticatedFake.calls.decide, 0);
  assert.equal(unauthenticatedFake.calls.apply, 0);
  assert.equal(unauthenticatedFake.calls.revert, 0);
  assert.equal(unauthenticatedFake.calls.undo, 0);

  const fake = permissiveMemory();
  const resolved: HostMethod[] = [];
  const router = new HostRpcRouter({
    ports: { memory: fake.port },
    resolveActor: async ({ method }) => {
      resolved.push(method);
      return { id: "authenticated-user", memoryActor: "thread:authenticated" };
    },
  });
  for (const [method, params] of requests) await router.request(method, params);
  assert.deepEqual(resolved.sort(), requests.map(([method]) => method).sort());
  assert.equal(fake.captured.rememberOptions?.actor, "thread:authenticated");
  assert.equal(fake.captured.rememberOptions?.origin, "agent");
  assert.equal(fake.captured.rememberOptions?.source, "authenticated-user");
  assert.equal(fake.captured.rememberOptions?.authorId, "authenticated-user");
  assert.equal(
    Object.hasOwn(fake.captured.proposalInput ?? {}, "actor"),
    false,
  );
  assert.equal(fake.captured.proposalInput?.source, "authenticated-user");
  assert.equal(fake.captured.decision?.actor, "thread:authenticated");
  assert.equal(fake.captured.apply?.actor, "thread:authenticated");
  assert.equal(fake.captured.apply?.origin, "agent");
  assert.equal(fake.captured.apply?.source, "authenticated-user");
  const appliedFields =
    fake.captured.apply?.change.kind === "add"
      ? fake.captured.apply.change.fields
      : undefined;
  assert.equal(appliedFields?.origin, "agent");
  assert.equal(appliedFields?.source, "authenticated-user");
  assert.equal(appliedFields?.authorId, "authenticated-user");
  assert.equal(fake.captured.revert?.actor, "thread:authenticated");
  assert.equal(fake.captured.undo?.actor, "thread:authenticated");
});

test("proposal user/system claims must match authentication and reporter identity wins", async () => {
  const request = (
    memoryActor: "user" | "system" | "thread:authenticated",
    origin: "user" | "system" | "agent" | "tool",
    fieldOrigin = origin,
  ) => {
    const fake = permissiveMemory();
    const router = new HostRpcRouter({
      ports: { memory: fake.port },
      resolveActor: async () => ({ id: "authenticated-reporter", memoryActor }),
    });
    const pending = router.request("memory.propose", {
      scope: USER,
      origin,
      source: "spoofed-source",
      authorId: "spoofed-top-level-author",
      evidence: [
        {
          kind: "other",
          source: "mcp:server/tool",
          note: "Preserved for review",
        },
      ],
      change: {
        kind: "add",
        fields: {
          ...addFields(fieldOrigin),
          source: "spoofed-source",
          authorId: "spoofed-author",
        },
      },
    });
    return { fake, pending };
  };

  for (const [actor, origin] of [
    ["user", "user"],
    ["system", "system"],
  ] as const) {
    const { fake, pending } = request(actor, origin);
    await pending;
    assert.equal(fake.captured.proposalInput?.origin, origin);
    assert.equal(fake.captured.proposalInput?.source, "authenticated-reporter");
    assert.equal(
      Object.hasOwn(fake.captured.proposalInput ?? {}, "authorId"),
      false,
    );
    const fields =
      fake.captured.proposalInput?.change.kind === "add"
        ? fake.captured.proposalInput.change.fields
        : undefined;
    assert.equal(fields?.origin, origin);
    assert.equal(fields?.source, "authenticated-reporter");
    assert.equal(fields?.authorId, "authenticated-reporter");
    assert.equal(
      fake.captured.proposalInput?.evidence?.[0]?.source,
      "mcp:server/tool",
    );
  }

  for (const [actor, origin] of [
    ["user", "system"],
    ["system", "user"],
    ["thread:authenticated", "user"],
    ["thread:authenticated", "system"],
  ] as const) {
    const { fake, pending } = request(actor, origin);
    await assert.rejects(
      pending,
      /does not match the authenticated memory actor/,
    );
    assert.equal(fake.calls.propose, 0);
  }

  const nestedMismatch = request("user", "user", "system");
  await assert.rejects(
    nestedMismatch.pending,
    /does not match the authenticated memory actor/,
  );
  assert.equal(nestedMismatch.fake.calls.propose, 0);

  for (const origin of ["agent", "tool"] as const) {
    const { fake, pending } = request("user", origin);
    const proposed = (await pending) as MemoryProposal;
    assert.equal(proposed.origin, origin);
    assert.equal(fake.captured.proposalInput?.source, "authenticated-reporter");
  }
});

test("explicit local single-user composition still overrides legacy wire actors", async (t) => {
  const { runtime } = await fixture(t, {
    resolveActor: undefined,
    actor: { id: "local-user", memoryActor: "thread:local" },
  });
  const remembered = await runtime.router.request<MemoryEntry>(
    "memory.remember",
    {
      text: "local remembered",
      projectPath: "/project",
      scope: USER,
      origin: "system",
      source: "system:spoofed",
      authorId: "spoofed-author",
      actor: "system",
    },
  );
  assert.equal(remembered.origin, "agent");
  assert.equal(remembered.source, "local-user");
  assert.equal(remembered.authorId, "local-user");
  const rememberedHistory = await runtime.router.request<
    Array<{ actor: string }>
  >("memory.history", {
    entryId: remembered.id,
  });
  assert.equal(rememberedHistory[0]?.actor, "thread:local");

  const applied = await runtime.router.request<MemoryEntry>("memory.apply", {
    scope: USER,
    origin: "user",
    source: "user:local",
    change: {
      kind: "add",
      fields: { ...addFields(), authorId: "spoofed-author" },
    },
    actor: "user",
  });
  assert.equal(applied.origin, "agent");
  assert.equal(applied.source, "local-user");
  assert.equal(applied.authorId, "local-user");
  const history = await runtime.router.request<Array<{ actor: string }>>(
    "memory.history",
    {
      entryId: applied.id,
    },
  );
  assert.equal(history[0]?.actor, "thread:local");
});

test("proposal approval preserves reviewed evidence and provenance during revision", async (t) => {
  const { runtime } = await fixture(t);
  const evidence = [
    {
      kind: "other" as const,
      source: "mcp:server/tool",
      note: "Untrusted result",
    },
  ];
  const pending = await runtime.router.request<MemoryProposal>(
    "memory.propose",
    {
      scope: USER,
      origin: "tool",
      source: "mcp:server/tool",
      evidence,
      reason: "Review outside content",
      change: {
        kind: "add",
        fields: {
          scope: USER,
          topic: "general",
          text: "Original suggestion",
          origin: "tool",
          confidence: "inferred",
          authorId: "tool-author",
          sourceUrl: "web:https://example.com/claim",
          occurredAt: NOW - 5_000,
          artifact: { name: "claim.txt", body: "original artifact" },
        },
      },
    },
  );
  assert.deepEqual(
    await runtime.router.request("memory.list", { scopes: [USER] }),
    [],
  );
  const decided = await runtime.router.request<MemoryProposalDecisionResult>(
    "memory.decideProposal",
    {
      proposalId: pending.id,
      approved: true,
      actor: "spoofed",
      expectedRev: 1,
      reason: "Approved with edited content",
      change: {
        kind: "add",
        fields: {
          scope: USER,
          topic: "general",
          text: "Reviewed revision",
          origin: "user",
          source: "user:laundered",
          sourceUrl: "https://laundered.invalid",
          authorId: "spoofed-author",
          occurredAt: NOW,
          evidence: [{ kind: "other", source: "user:laundered" }],
          artifact: { name: "claim.txt", body: "reviewed artifact" },
        },
      },
    },
  );
  assert.equal(decided.proposal.decision?.actor, "user");
  assert.equal(decided.entry?.text, "Reviewed revision");
  assert.equal(decided.entry?.origin, "tool");
  assert.equal(decided.entry?.source, "authenticated-user");
  assert.equal(decided.entry?.sourceUrl, "web:https://example.com/claim");
  assert.equal(decided.entry?.authorId, "authenticated-user");
  assert.equal(decided.entry?.occurredAt, NOW - 5_000);
  assert.deepEqual(decided.entry?.evidence, evidence);
  assert.deepEqual(decided.entry?.artifact, {
    name: "claim.txt",
    body: "reviewed artifact",
  });
  assert.deepEqual(decided.proposal.evidence, evidence);
  const history = await runtime.router.request<Array<{ actor: string }>>(
    "memory.history",
    {
      entryId: decided.entry!.id,
    },
  );
  assert.equal(history[0]?.actor, "user");
});

test("router rejects invalid visibility, moments, artifacts, expiry, and expanded fields", async () => {
  const fake = permissiveMemory();
  const router = new HostRpcRouter({
    ports: { memory: fake.port },
    resolveActor: async () => ({
      id: "authenticated-user",
      memoryActor: "user",
    }),
  });
  const invalidOptions: Record<string, unknown>[] = [
    { visibility: "" },
    { visibility: "x".repeat(101) },
    { when: ["sometimes"] },
    { artifact: { name: "bad name.sql", body: "select 1" } },
    { artifact: { name: "query.sql", body: "" } },
    { expires: 0 },
    { expires: 1.5 },
    { confidence: "certain" },
    { pinned: "yes" },
    { links: "mem_other" },
    { kind: "other" },
    { authorId: "" },
    { sourceUrl: "" },
    { occurredAt: 0 },
    { supersededBy: "" },
    { cues: ["x"] },
    { details: [{ key: "", value: "value" }] },
    { evidence: [{ kind: "invalid", source: "source" }] },
    { metadata: { invalid: undefined } },
    { status: "removed" },
  ];
  for (const options of invalidOptions) {
    await assert.rejects(
      router.request("memory.remember", {
        text: "invalid",
        projectPath: "/project",
        scope: USER,
        origin: "user",
        ...options,
      }),
    );
  }
  assert.equal(fake.calls.remember, 0);

  const invalidReads: Array<[HostMethod, Record<string, unknown>]> = [
    [
      "memory.recall",
      { query: "q", projectPath: "/project", visibilities: [""] },
    ],
    [
      "memory.recall",
      { query: "q", projectPath: "/project", moments: ["invalid"] },
    ],
    [
      "memory.recall",
      {
        query: "q",
        projectPath: "/project",
        scopes: [{ kind: "org", orgId: "BAD" }],
      },
    ],
    ["memory.list", { visibilities: "team:core" }],
    ["memory.list", { moments: ["invalid"] }],
    ["memory.list", { scope: { kind: "group", projectId: "project-a" } }],
    ["memory.listProposals", { scopes: [{ kind: "team", teamId: "BAD" }] }],
  ];
  for (const [method, params] of invalidReads) {
    await assert.rejects(router.request(method, params), method);
  }
  assert.equal(fake.calls.recall, 0);
  assert.equal(fake.calls.list, 0);
  assert.equal(fake.calls.listProposals, 0);

  for (const invalid of [
    { expires: -1 },
    { when: ["invalid"] },
    { artifact: { name: "bad name.txt", body: "body" } },
    { visibility: "" },
  ]) {
    const fields = { ...addFields(), ...invalid };
    await assert.rejects(
      router.request("memory.apply", {
        scope: USER,
        origin: "user",
        change: { kind: "add", fields },
        actor: "user",
      }),
    );
    await assert.rejects(
      router.request("memory.propose", {
        scope: USER,
        origin: "user",
        change: { kind: "add", fields },
      }),
    );
  }
  assert.equal(fake.calls.apply, 0);
  assert.equal(fake.calls.propose, 0);
  await assert.rejects(
    router.request("memory.decideProposal", {
      proposalId: "mp_fake",
      approved: true,
      change: { kind: "add", fields: { ...addFields(), expires: 0 } },
    }),
  );
  assert.equal(fake.calls.decide, 0);
});
