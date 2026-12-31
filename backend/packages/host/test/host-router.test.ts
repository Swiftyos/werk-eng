import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type {
  ThreadAppendInput,
  ThreadEventInput,
  ThreadPort,
  ThreadResumeResult,
} from "@engbench/core";
import {
  HOST_METHODS,
  THREAD_IDEMPOTENCY_METADATA_KEY,
  type AgentRun,
  type ApprovalDecision,
  type ApprovalRequest,
  type BotInfo,
  type BotRoutineClaim,
  type BotTriggerMatch,
  type EngineeringMethod,
  type EngineeringRpc,
  type HostMethod,
  type ThreadInfo,
  type ThreadMessage,
  type WorktreeRef,
  type WorkspaceInfo,
} from "@engbench/protocol";
import type {
  MemoryEntry,
  MemoryProposal,
  MemoryProposalDecisionResult,
} from "@engbench/protocol/host";
import type { LanguageModel } from "ai";
import type {
  ModelAdapter,
  ModelStep,
  StoredAgentRun,
} from "../src/agent/index.ts";
import {
  HostNotConfiguredError,
  HostRpcRouter,
  createFileHostRuntime,
  localHostActor,
  type FileHostRuntime,
  type FileHostRuntimeOptions,
} from "../src/runtime/index.ts";

const exec = promisify(execFile);
const NOW = 1_800_000_000_000;
const covered = new Set<HostMethod>();

async function call<T>(
  runtime: FileHostRuntime,
  method: HostMethod,
  params: Record<string, unknown> = {},
): Promise<T> {
  covered.add(method);
  return runtime.router.request<T>(method, params);
}

interface Fixture {
  readonly directory: string;
  readonly dataDir: string;
  readonly project: string;
  readonly runtime: FileHostRuntime;
  setNow(value: number): void;
  reopen(): FileHostRuntime;
}

async function fixture(
  t: test.TestContext,
  extra: Partial<FileHostRuntimeOptions> = {},
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "engbench-host-router-"));
  const project = path.join(directory, "project");
  const dataDir = path.join(directory, "data");
  await mkdir(project, { recursive: true });
  await writeFile(
    path.join(project, "spine.yaml"),
    "schema_version: 1\n",
    "utf8",
  );
  await exec("git", ["init", "-b", "main", project]);
  await exec("git", [
    "-C",
    project,
    "config",
    "user.email",
    "host-router@example.invalid",
  ]);
  await exec("git", ["-C", project, "config", "user.name", "Host Router Test"]);
  await exec("git", ["-C", project, "add", "spine.yaml"]);
  await exec("git", ["-C", project, "commit", "-m", "initial"]);

  let now = NOW;
  let active: FileHostRuntime;
  const create = (): FileHostRuntime =>
    createFileHostRuntime({
      dataDir,
      now: () => now,
      resolveActor: async () => ({
        id: "authenticated-user",
        memoryActor: "user",
      }),
      approvalHandler: () => ({ approved: true, actor: "approval-handler" }),
      ...extra,
    });
  active = create();
  t.after(async () => {
    await active.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    dataDir,
    project,
    get runtime() {
      return active;
    },
    setNow(value: number) {
      now = value;
    },
    reopen() {
      active = create();
      return active;
    },
  };
}

async function registerWorkspace(current: Fixture): Promise<WorkspaceInfo> {
  return call<WorkspaceInfo>(current.runtime, "workspace.register", {
    id: "ws-main",
    name: "Router project",
    root: current.project,
    repository: {
      id: "repo-main",
      root: current.project,
      defaultBranch: "main",
    },
  });
}

async function startThread(
  current: Fixture,
  workspaceId: string,
  projectPath = current.project,
): Promise<ThreadInfo> {
  return call<ThreadInfo>(current.runtime, "thread.start", {
    workspaceId,
    title: "Persistent thread",
    prompt: "initial prompt",
    metadata: { projectPath },
  });
}

test("file HostRpc router covers workspace, worktree, thread, memory, bot, and approval flows", async (t) => {
  const current = await fixture(t);
  const registered = await registerWorkspace(current);
  assert.equal(registered.id, "ws-main");
  assert.equal(registered.version, 1);
  assert.ok(registered.root);

  const opened = await call<WorkspaceInfo>(current.runtime, "workspace.open", {
    projectPath: current.project,
  });
  assert.equal(opened.id, registered.id);
  const listed = await call<WorkspaceInfo[]>(
    current.runtime,
    "workspace.list",
    { query: "Router" },
  );
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.root, registered.root);
  const updated = await call<WorkspaceInfo>(
    current.runtime,
    "workspace.update",
    {
      id: registered.id,
      name: "Updated project",
    },
  );
  assert.equal(updated.name, "Updated project");

  const worktreePath = path.join(current.directory, "feature-worktree");
  const worktree = await call<WorktreeRef>(current.runtime, "worktree.create", {
    workspaceId: registered.id,
    repositoryId: "repo-main",
    name: "feature-worktree",
    path: worktreePath,
    branch: "feature/router",
    baseBranch: "main",
  });
  assert.equal(worktree.workspaceId, registered.id);
  assert.equal(worktree.branch, "feature/router");
  await call<void>(current.runtime, "worktree.remove", {
    workspaceId: registered.id,
    worktreeId: worktree.id,
    removeFiles: true,
  });
  assert.equal(
    (
      await call<WorkspaceInfo>(current.runtime, "workspace.open", {
        projectPath: current.project,
      })
    ).worktrees?.length,
    0,
  );

  const thread = await startThread(current, registered.id);
  assert.equal(
    (
      await call<ThreadInfo>(current.runtime, "thread.get", {
        threadId: thread.id,
      })
    ).id,
    thread.id,
  );
  assert.equal(
    (
      await call<ThreadInfo[]>(current.runtime, "thread.list", {
        workspaceId: registered.id,
      })
    ).length,
    1,
  );
  const messageInput = {
    threadId: thread.id,
    idempotencyKey: "router-message-key",
    role: "assistant",
    content: "appended answer",
    turn: 2,
  };
  const appended = await call<ThreadMessage>(
    current.runtime,
    "thread.append",
    messageInput,
  );
  assert.equal(appended.seq, 2);
  assert.equal(appended.threadId, thread.id);
  assert.equal(appended.idempotencyKey, "router-message-key");
  const messageRetry = await call<ThreadMessage>(
    current.runtime,
    "thread.append",
    messageInput,
  );
  assert.equal(messageRetry.id, appended.id);
  assert.equal(messageRetry.seq, appended.seq);
  const eventInput = {
    threadId: thread.id,
    idempotencyKey: "router-event-key",
    type: "test.event",
    role: "system",
    content: "event content",
    turn: 2,
    data: { ok: true },
  };
  const event = await call<ThreadMessage & { type: string }>(
    current.runtime,
    "thread.appendEvent",
    eventInput,
  );
  assert.equal(event.type, "test.event");
  assert.equal(event.seq, 3);
  assert.equal(event.idempotencyKey, "router-event-key");
  const eventRetry = await call<ThreadMessage & { type: string }>(
    current.runtime,
    "thread.appendEvent",
    eventInput,
  );
  assert.equal(eventRetry.id, event.id);
  assert.equal(eventRetry.seq, event.seq);
  const resumed = await call<ThreadResumeResult>(
    current.runtime,
    "thread.resume",
    {
      threadId: thread.id,
      afterSeq: 1,
    },
  );
  assert.equal(resumed.resumed, true);
  assert.deepEqual(
    resumed.messages.map((message) => message.seq),
    [2],
  );
  assert.deepEqual(
    resumed.events.map((item) => item.seq),
    [3],
  );
  await call<ThreadInfo>(current.runtime, "thread.rewind", {
    threadId: thread.id,
    seq: 2,
  });
  const rewound = await call<ThreadResumeResult>(
    current.runtime,
    "thread.resume",
    {
      threadId: thread.id,
      afterSeq: 1,
    },
  );
  assert.equal(rewound.events.length, 0);
  assert.equal(
    (
      await call<ThreadInfo>(current.runtime, "thread.archive", {
        threadId: thread.id,
        archived: true,
      })
    ).archivedAt !== null,
    true,
  );
  assert.equal(
    (
      await call<ThreadInfo>(current.runtime, "thread.archive", {
        threadId: thread.id,
        archived: false,
      })
    ).archivedAt,
    null,
  );
  assert.equal(
    (
      await call<ThreadInfo>(current.runtime, "thread.recover", {
        threadId: thread.id,
        strategy: "mark-idle",
        reason: "router test",
      })
    ).status,
    "idle",
  );

  const scope = { kind: "project", projectId: registered.id };
  const remembered = await call<MemoryEntry>(
    current.runtime,
    "memory.remember",
    {
      text: "original memory",
      projectPath: current.project,
      scope,
      topic: "general",
      origin: "user",
    },
  );
  assert.equal(remembered.scope.kind, "project");
  assert.equal(remembered.revision, 1);
  assert.equal(
    (
      await call<MemoryEntry[]>(current.runtime, "memory.list", {
        scopes: [scope],
      })
    ).length,
    1,
  );
  assert.equal(
    (
      await call<MemoryEntry[]>(current.runtime, "memory.recall", {
        query: "original",
        projectPath: current.project,
        scopes: [scope],
      })
    ).length,
    1,
  );
  const applied = await call<MemoryEntry>(current.runtime, "memory.apply", {
    scope,
    change: {
      kind: "update",
      entryId: remembered.id,
      fields: { text: "applied memory" },
    },
    actor: "wire-user",
    reason: "apply through router",
  });
  assert.equal(applied.text, "applied memory");
  assert.equal(applied.revision, 2);
  const proposal = await call<MemoryProposal>(
    current.runtime,
    "memory.propose",
    {
      scope,
      change: {
        kind: "update",
        entryId: remembered.id,
        fields: { text: "proposed memory" },
      },
      origin: "agent",
      reason: "proposal test",
    },
  );
  assert.equal(proposal.status, "pending");
  assert.equal(
    (await call<MemoryProposal[]>(current.runtime, "memory.listProposals", {}))
      .length,
    1,
  );
  assert.equal(
    (
      await call<MemoryProposal>(current.runtime, "memory.getProposal", {
        proposalId: proposal.id,
      })
    ).id,
    proposal.id,
  );
  const decided = await call<MemoryProposalDecisionResult>(
    current.runtime,
    "memory.decideProposal",
    {
      proposalId: proposal.id,
      approved: true,
      actor: "spoofed-actor",
      reason: "authenticated decision",
    },
  );
  assert.equal(decided.proposal.decision?.actor, "user");
  assert.equal(decided.entry?.text, "proposed memory");
  const history = await call<
    Array<{ id: string; revision: number; actor: string }>
  >(current.runtime, "memory.history", { entryId: remembered.id });
  const latest = history.find(
    (revision) => revision.revision === decided.entry?.revision,
  );
  assert.ok(latest);
  assert.equal(latest.actor, "user");
  const undone = await call<MemoryEntry | null>(
    current.runtime,
    "memory.undo",
    {
      entryId: remembered.id,
      revisionId: latest.id,
      revision: latest.revision,
      actor: "spoofed-actor",
    },
  );
  assert.equal(undone?.text, "applied memory");
  const reverted = await call<MemoryEntry | null>(
    current.runtime,
    "memory.revert",
    {
      entryId: remembered.id,
      revision: 1,
      actor: "spoofed-actor",
    },
  );
  assert.equal(reverted?.text, "original memory");

  const bot = await call<BotInfo>(current.runtime, "bot.save", {
    name: "Router bot",
    job: "Exercise claims and triggers",
    workspaceId: registered.id,
    threadId: thread.id,
    enabled: true,
    routines: [
      {
        id: "routine-ack",
        prompt: "ack",
        schedule: { kind: "once", at: NOW },
        enabled: true,
      },
      {
        id: "routine-fail",
        prompt: "fail",
        schedule: { kind: "once", at: NOW + 1000 },
        enabled: true,
      },
    ],
    triggers: [
      {
        id: "trigger-main",
        event: "run.completed",
        prompt: "inspect result",
        enabled: true,
        filter: { status: "passed" },
      },
    ],
  });
  assert.equal(bot.threadId, thread.id);
  assert.equal(
    (
      await call<BotInfo[]>(current.runtime, "bot.list", {
        workspaceId: registered.id,
      })
    ).length,
    1,
  );
  assert.equal(
    (await call<BotInfo>(current.runtime, "bot.get", { botId: bot.id })).name,
    "Router bot",
  );
  const claims = await call<BotRoutineClaim[]>(current.runtime, "bot.tick", {
    now: NOW,
  });
  assert.equal(claims.length, 1);
  assert.equal(claims[0]?.routine.id, "routine-ack");
  assert.ok(claims[0]?.claimId);
  assert.equal(
    await call<boolean>(current.runtime, "bot.acknowledge", {
      claimId: claims[0]!.claimId,
      now: NOW,
    }),
    true,
  );
  current.setNow(NOW + 1000);
  const retryClaims = await call<BotRoutineClaim[]>(
    current.runtime,
    "bot.tick",
    { now: NOW + 1000 },
  );
  assert.equal(retryClaims[0]?.routine.id, "routine-fail");
  assert.equal(
    await call<boolean>(current.runtime, "bot.fail", {
      claimId: retryClaims[0]!.claimId,
      now: NOW + 1000,
      error: "retry later",
    }),
    true,
  );
  const matches = await call<BotTriggerMatch[]>(
    current.runtime,
    "bot.dispatch",
    {
      event: "run.completed",
      at: NOW + 1000,
      fields: { status: "passed" },
    },
  );
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.trigger.id, "trigger-main");
  assert.equal(matches[0]?.event.at, NOW + 1000);
  const removable = await call<BotInfo>(current.runtime, "bot.save", {
    name: " removable ",
    job: "remove me",
    workspaceId: registered.id,
    threadId: thread.id,
  });
  await call<void>(current.runtime, "bot.remove", { botId: removable.id });
  assert.equal(
    await call<BotInfo | undefined>(current.runtime, "bot.get", {
      botId: removable.id,
    }),
    undefined,
  );

  const approval = await call<ApprovalRequest>(
    current.runtime,
    "approval.request",
    {
      method: "eng_build",
      input: { project_path: registered.root },
      projectPath: registered.root,
      workspaceId: registered.id,
      threadId: thread.id,
      reason: "router approval",
      readOnly: false,
    },
  );
  assert.equal(approval.status, "pending");
  assert.equal(approval.readOnly, false);
  assert.equal(typeof approval.rev, "number");
  assert.equal(
    (
      await call<ApprovalRequest[]>(current.runtime, "approval.list", {
        status: "pending",
        method: "eng_build",
      })
    ).some((request) => request.id === approval.id),
    true,
  );
  assert.equal(
    (
      await call<ApprovalRequest>(current.runtime, "approval.get", {
        requestId: approval.id,
      })
    ).id,
    approval.id,
  );
  const decision = await call<ApprovalDecision>(
    current.runtime,
    "approval.decide",
    {
      requestId: approval.id,
      approved: true,
      actor: "spoofed-actor",
      reason: "authenticated approval",
      expectedRev: approval.rev,
    },
  );
  assert.equal(decision.actor, "authenticated-user");
  assert.equal(decision.approved, true);
  assert.equal(
    (
      await call<ApprovalRequest>(current.runtime, "approval.get", {
        requestId: approval.id,
      })
    ).status,
    "approved",
  );

  await current.runtime.close();
  const reopened = current.reopen();
  assert.equal(
    (await call<WorkspaceInfo[]>(reopened, "workspace.list", {})).length,
    1,
  );
  assert.equal(
    (await call<ThreadInfo>(reopened, "thread.get", { threadId: thread.id }))
      .title,
    "Persistent thread",
  );
  assert.equal(
    (
      await call<ThreadResumeResult>(reopened, "thread.resume", {
        threadId: thread.id,
      })
    ).messages.length,
    2,
  );
  assert.equal(
    (await call<MemoryEntry[]>(reopened, "memory.list", { scopes: [scope] }))[0]
      ?.text,
    "original memory",
  );
  assert.equal(
    (await call<BotInfo>(reopened, "bot.get", { botId: bot.id })).id,
    bot.id,
  );
  assert.equal(
    (
      await call<ApprovalRequest>(reopened, "approval.get", {
        requestId: approval.id,
      })
    ).status,
    "approved",
  );
});

function fakeModel(): LanguageModel {
  return {
    modelId: "host-router-fake",
    specificationVersion: "v3",
    doGenerate: async () => {
      throw new Error("The custom ModelAdapter should be used");
    },
  } as unknown as LanguageModel;
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function step(text: string, toolCalls: ModelStep["toolCalls"] = []): ModelStep {
  return {
    text,
    toolCalls,
    finishReason: toolCalls.length ? "tool-calls" : "stop",
    usage,
  };
}

test("agent routes use the supplied session RPC and support get/list/resume/cancel/recover", async (t) => {
  let generateCount = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      generateCount++;
      if (generateCount === 1) {
        return step("", [
          {
            toolCallId: "inspect-1",
            toolName: "eng_inspect",
            input: { project_path: currentProjectPath },
          },
        ]);
      }
      return step(generateCount === 2 ? "inspected" : "resumed");
    },
  };
  let currentProjectPath = "";
  const rpcCalls: Array<{
    method: EngineeringMethod;
    params: Record<string, unknown>;
  }> = [];
  const sessionRpc: EngineeringRpc = {
    async request<T>(
      method: EngineeringMethod,
      params: Record<string, unknown>,
    ): Promise<T> {
      rpcCalls.push({ method, params });
      if (method !== "eng_inspect")
        throw new Error("Fake session denied a non-read method");
      return { valid: true } as unknown as T;
    },
  };
  const current = await fixture(t, {
    resolveModel: () => fakeModel(),
    modelAdapter,
    sessionRpc,
    allowMethods: ["eng_inspect"],
  });
  const workspace = await registerWorkspace(current);
  currentProjectPath = workspace.root;
  const thread = await startThread(current, workspace.id, workspace.root);
  assert.equal("sessionRpc" in current.runtime, false);

  const run = await call<AgentRun>(current.runtime, "agent.run", {
    threadId: thread.id,
    prompt: "inspect the project",
  });
  assert.equal(run.status, "completed");
  assert.equal(run.output, "inspected");
  assert.equal(run.threadId, thread.id);
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0]?.method, "eng_inspect");
  assert.equal(
    (await call<AgentRun>(current.runtime, "agent.get", { runId: run.runId }))
      .runId,
    run.runId,
  );
  assert.equal(
    (
      await call<AgentRun[]>(current.runtime, "agent.list", {
        threadId: thread.id,
      })
    ).length,
    1,
  );
  const resumed = await call<AgentRun>(current.runtime, "agent.resume", {
    threadId: thread.id,
    runId: run.runId,
    prompt: "resume the project",
    fromSeq: 0,
  });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.output, "resumed");
  assert.equal(
    (
      await call<AgentRun>(current.runtime, "agent.cancel", {
        threadId: thread.id,
        runId: resumed.runId,
      })
    ).status,
    "completed",
  );

  const rows =
    await current.runtime.storage.workspace.load<StoredAgentRun>("agent.runs");
  const stored = rows.find((row) => row.runId === resumed.runId);
  assert.ok(stored);
  await current.runtime.storage.workspace.write({
    "agent.runs": {
      put: [{ ...stored, status: "running", rev: stored.rev + 1 }],
      expectedRev: { [stored.id]: stored.rev },
    },
  });
  const recovered = await call<AgentRun[]>(current.runtime, "agent.recover", {
    reason: "simulated crash",
  });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.runId, resumed.runId);
  assert.equal(recovered[0]?.status, "interrupted");

  await current.runtime.close();
  const reopened = current.reopen();
  assert.equal(
    (await call<AgentRun[]>(reopened, "agent.list", { threadId: thread.id }))
      .length,
    2,
  );
});

test("agent cancel aborts an active model call through the router", async (t) => {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const modelAdapter: ModelAdapter = {
    async generate(input) {
      markStarted();
      return new Promise<ModelStep>((_, reject) => {
        const abort = () =>
          reject(input.abortSignal.reason ?? new Error("cancelled"));
        if (input.abortSignal.aborted) abort();
        else input.abortSignal.addEventListener("abort", abort, { once: true });
      });
    },
  };
  const current = await fixture(t, {
    resolveModel: () => fakeModel(),
    modelAdapter,
    sessionRpc: {
      async request<T>(): Promise<T> {
        throw new Error("unexpected RPC");
      },
    },
  });
  const workspace = await registerWorkspace(current);
  const thread = await startThread(current, workspace.id);
  const pending = call<AgentRun>(current.runtime, "agent.run", {
    threadId: thread.id,
    prompt: "wait",
  });
  await started;
  const active = (
    await call<AgentRun[]>(current.runtime, "agent.list", {
      threadId: thread.id,
    })
  )[0];
  assert.ok(active);
  const cancelled = await call<AgentRun>(current.runtime, "agent.cancel", {
    threadId: thread.id,
    runId: active.runId,
    reason: "stop router test",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await pending).status, "cancelled");
});

test("decision actors require authentication and missing capabilities fail clearly", async (t) => {
  const current = await fixture(t);
  const workspace = await registerWorkspace(current);
  const thread = await startThread(current, workspace.id);
  const noActor = new HostRpcRouter({ ports: current.runtime.ports });
  const approval = await call<ApprovalRequest>(
    current.runtime,
    "approval.request",
    {
      method: "eng_build",
      input: {},
      projectPath: workspace.root,
    },
  );
  await assert.rejects(
    noActor.request("approval.decide", {
      requestId: approval.id,
      approved: true,
      actor: "spoofed",
    }),
    /authenticated actor resolver/,
  );
  assert.equal(
    (await current.runtime.approvals.get(approval.id))?.status,
    "pending",
  );

  const remembered = await call<MemoryEntry>(
    current.runtime,
    "memory.remember",
    {
      text: "actor test",
      projectPath: current.project,
      scope: { kind: "user" },
      topic: "general",
      origin: "user",
    },
  );
  const proposal = await call<MemoryProposal>(
    current.runtime,
    "memory.propose",
    {
      scope: { kind: "user" },
      change: {
        kind: "update",
        entryId: remembered.id,
        fields: { text: "changed" },
      },
      origin: "agent",
    },
  );
  await assert.rejects(
    noActor.request("memory.decideProposal", {
      proposalId: proposal.id,
      approved: true,
      actor: "spoofed",
    }),
    /authenticated actor resolver/,
  );
  assert.equal(
    (await current.runtime.memory.getProposal(proposal.id))?.status,
    "pending",
  );
  await assert.rejects(
    noActor.request("memory.apply", {
      scope: { kind: "user" },
      change: {
        kind: "update",
        entryId: remembered.id,
        fields: { text: "spoofed actor" },
      },
      actor: "user",
    }),
    /authenticated actor resolver/,
  );
  assert.equal(
    (await current.runtime.memory.get(remembered.id))?.text,
    "actor test",
  );

  const empty = new HostRpcRouter({ ports: {} });
  const missing: Array<[HostMethod, Record<string, unknown>]> = [
    ["workspace.list", {}],
    ["memory.history", { entryId: "entry" }],
    ["bot.dispatch", { event: "run.completed" }],
    ["approval.list", {}],
    ["agent.list", {}],
  ];
  for (const [method, params] of missing) {
    await assert.rejects(empty.request(method, params), HostNotConfiguredError);
  }
  await assert.rejects(
    empty.request("thread.start", { title: "", prompt: "" }),
    /title/,
  );
  await assert.rejects(
    empty.request("not.a.method" as HostMethod, {}),
    /Unknown host RPC method/,
  );
  assert.deepEqual(localHostActor("local").memoryActor, "user");
  assert.ok(thread.id);
});

test("omitting the model resolver disables only agent methods", async (t) => {
  const current = await fixture(t);
  assert.deepEqual(
    await call<WorkspaceInfo[]>(current.runtime, "workspace.list", {}),
    [],
  );
  const requests: Array<[HostMethod, Record<string, unknown>]> = [
    ["agent.run", { prompt: "hello", workspaceId: "ws" }],
    ["agent.resume", { threadId: "thread" }],
    ["agent.cancel", { threadId: "thread" }],
    ["agent.get", { runId: "run" }],
    ["agent.list", {}],
    ["agent.recover", {}],
  ];
  for (const [method, params] of requests) {
    await assert.rejects(
      current.runtime.router.request(method, params),
      /not configured.*agentLoop/,
    );
  }
});

test("thread router validates and forwards public and legacy idempotency keys", async () => {
  const messages: ThreadAppendInput[] = [];
  const events: ThreadEventInput[] = [];
  const threads = {
    async append(input: ThreadAppendInput) {
      messages.push(input);
      return { id: "stub-message" };
    },
    async appendEvent(input: ThreadEventInput) {
      events.push(input);
      return { id: "stub-event" };
    },
  } as unknown as ThreadPort;
  const router = new HostRpcRouter({ ports: { threads } });
  const message = {
    threadId: "thread-1",
    idempotencyKey: "m".repeat(128),
    role: "assistant",
    content: "message",
    turn: 1,
  };
  const event = {
    threadId: "thread-1",
    idempotencyKey: "event-router-key",
    type: "test.event",
    role: "system",
    content: "event",
    turn: 1,
  };
  await router.request("thread.append", message);
  await router.request("thread.appendEvent", event);
  assert.equal(messages[0]?.idempotencyKey, message.idempotencyKey);
  assert.equal(events[0]?.idempotencyKey, event.idempotencyKey);

  for (const invalid of [
    "",
    "contains spaces",
    ".leading",
    "a".repeat(129),
    42,
    null,
  ]) {
    await assert.rejects(
      router.request("thread.append", {
        ...message,
        idempotencyKey: invalid,
      }),
      TypeError,
    );
    await assert.rejects(
      router.request("thread.appendEvent", {
        ...event,
        idempotencyKey: invalid,
      }),
      TypeError,
    );
  }
  assert.equal(messages.length, 1, "invalid message keys never reach the port");
  assert.equal(events.length, 1, "invalid event keys never reach the port");

  await assert.rejects(
    router.request("thread.append", {
      ...message,
      metadata: { [THREAD_IDEMPOTENCY_METADATA_KEY]: "invalid legacy key" },
    }),
    TypeError,
  );
  await assert.rejects(
    router.request("thread.appendEvent", {
      ...event,
      idempotencyKey: "top-level-key",
      metadata: { [THREAD_IDEMPOTENCY_METADATA_KEY]: "different-legacy-key" },
    }),
    /must match/,
  );
  assert.equal(messages.length, 1);
  assert.equal(events.length, 1);

  await router.request("thread.append", {
    ...message,
    idempotencyKey: undefined,
    metadata: { [THREAD_IDEMPOTENCY_METADATA_KEY]: "legacy-router-key" },
  });
  assert.equal(messages.length, 2);
  assert.equal(messages[1]?.idempotencyKey, undefined);
  assert.equal(
    messages[1]?.metadata?.[THREAD_IDEMPOTENCY_METADATA_KEY],
    "legacy-router-key",
    "the router preserves legacy input for backward-compatible ports",
  );
});

test("router supports thread.fork and agent.steer end to end", async (t) => {
  const fx = await fixture(t, {
    resolveModel: () =>
      ({
        specificationVersion: "v2",
        provider: "test",
        modelId: "test",
      }) as unknown as import("ai").LanguageModel,
    sessionRpc: { request: async <T = unknown>() => ({}) as T },
  });
  const workspace = await call<{ id: string }>(fx.runtime, "workspace.open", {
    projectPath: fx.project,
  });
  const thread = await call<{ id: string }>(fx.runtime, "thread.start", {
    workspaceId: workspace.id,
    title: "Original thread",
    prompt: "First prompt",
  });
  const forked = await call<{
    thread: { id: string; title: string };
    copiedRecords: number;
  }>(fx.runtime, "thread.fork", {
    threadId: thread.id,
    upToTurn: 1,
    title: "Forked branch",
  });
  assert.notEqual(forked.thread.id, thread.id);
  assert.equal(forked.thread.title, "Forked branch");
  assert.ok(forked.copiedRecords >= 1);

  const steerResult = await call<{ accepted: boolean; queued?: boolean }>(
    fx.runtime,
    "agent.steer",
    { threadId: thread.id, prompt: "Focus on thermal analysis" },
  );
  assert.equal(steerResult.accepted, false);
});

test("every HOST_METHODS entry received an end-to-end router call", () => {
  assert.deepEqual([...covered].sort(), [...HOST_METHODS].sort());
});
