import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EngineeringController,
  EngineeringSession,
  type MemoryPort,
  type ThreadPort,
} from "@engbench/core";
import type {
  EngineeringMethod,
  EngineeringRequestOptions,
  EngineeringRpc,
  ThreadMessage,
} from "@engbench/protocol";
import type { LanguageModel, ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  AGENT_RUN_COLLECTION,
  PersistentAgentLoop,
  assertToolPairing,
  closeUnansweredToolCalls,
  engineeringToolDefinitions,
  historyBytes,
  packHistory,
  resolveToolExecutor,
  validateToolInput,
} from "../src/agent/index.ts";
import type {
  AgentLoopOptions,
  EngineeringToolCall,
  ModelAdapter,
  ModelStep,
  StoredAgentRun,
} from "../src/agent/index.ts";
import { FileDataBackend, FileThreadLog } from "../src/storage/index.ts";
import { FileThreadAdapter } from "../src/threads/index.ts";

interface Fixture {
  directory: string;
  backend: FileDataBackend;
  log: FileThreadLog;
  threads: FileThreadAdapter;
}

async function fixture(t: test.TestContext): Promise<Fixture> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-agent-runtime-"),
  );
  const backend = new FileDataBackend(path.join(directory, "data"));
  const log = new FileThreadLog(path.join(directory, "logs"));
  const threads = new FileThreadAdapter({ backend, threadLog: log });
  t.after(async () => {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, backend, log, threads };
}

interface FakeStep {
  text?: string;
  calls?: Array<{ id: string; name: string; input: unknown | string }>;
  finish?: "stop" | "tool-calls" | "length" | "error";
  inputTokens?: number;
  outputTokens?: number;
  before?: () => Promise<void>;
}

function fakeModel(steps: FakeStep[], repeatLast = false) {
  const prompts: Array<{ prompt: unknown; options: unknown }> = [];
  let index = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      prompts.push({ prompt: options.prompt, options });
      const step = steps[Math.min(index++, steps.length - 1)];
      assert.ok(step, "fake model step is required");
      if (!repeatLast && index > steps.length)
        throw new Error("Unexpected extra model call");
      await step.before?.();
      const content = [
        ...(step.text !== undefined
          ? [{ type: "text" as const, text: step.text }]
          : []),
        ...(step.calls ?? []).map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.id,
          toolName: call.name,
          input:
            typeof call.input === "string"
              ? call.input
              : JSON.stringify(call.input),
        })),
      ];
      const inputTokens = step.inputTokens ?? 1;
      const outputTokens = step.outputTokens ?? 1;
      const finish =
        step.finish ?? (step.calls?.length ? "tool-calls" : "stop");
      return {
        content,
        finishReason: { unified: finish, raw: finish },
        usage: {
          inputTokens: {
            total: inputTokens,
            noCache: inputTokens,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: outputTokens,
            text: outputTokens,
            reasoning: undefined,
          },
        },
        warnings: [],
      };
    },
  });
  return { model: model as LanguageModel, prompts };
}

function loopFor(
  current: Fixture,
  model: LanguageModel,
  extra: Partial<AgentLoopOptions> = {},
): PersistentAgentLoop {
  const rpc = {
    request: async () => {
      throw new Error("Unexpected engineering RPC");
    },
  } as unknown as EngineeringRpc;
  return new PersistentAgentLoop({
    threads: current.threads,
    backend: current.backend,
    ...(extra.toolExecutor && !extra.rpc ? {} : { rpc }),
    resolveModel: () => model,
    allowMethods: ["eng_inspect"],
    ...extra,
  });
}

async function records(threads: ThreadPort, threadId: string) {
  const history = await threads.resume({ threadId });
  assert.equal(history.resumed, true);
  return [...history.messages, ...history.events].sort((a, b) => a.seq - b.seq);
}

test("real AI SDK adapter returns and persists a successful final response", async (t) => {
  const current = await fixture(t);
  const fake = fakeModel([{ text: "final answer" }]);
  const loop = loopFor(current, fake.model);
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "hello",
  });
  assert.equal(run.status, "completed");
  assert.equal(run.output, "final answer");
  assert.equal(run.version, 1);
  assert.ok(
    run.createdAt > 0 &&
      run.updatedAt >= run.createdAt &&
      run.finishedAt! >= run.updatedAt,
  );
  const history = await records(current.threads, run.threadId);
  assert.equal(history[0]?.role, "user");
  assert.equal(history[0]?.content, "hello");
  assert.ok(
    history.some(
      (record) =>
        record.role === "assistant" && record.content === "final answer",
    ),
  );
  assert.deepEqual(
    history.map((record) => record.seq),
    history.map((_, index) => index + 1),
  );
  assert.deepEqual(
    history.filter((record) => "type" in record).map((record) => record.type),
    ["agent.run.pending", "agent.run.running", "agent.run.completed"],
  );
});

test("run instructions expose the trusted canonical project path", async (t) => {
  const current = await fixture(t);
  const fake = fakeModel([{ text: "scoped" }]);
  const loop = loopFor(current, fake.model, {
    instructions: "Base system rules",
  });
  const projectPath = path.join(current.directory, "canonical project");
  const run = await loop.run({
    workspaceId: "ws-canonical",
    projectPath,
    prompt: "inspect",
  });

  assert.equal(run.status, "completed");
  const prompt = JSON.stringify(fake.prompts[0]?.prompt);
  assert.match(prompt, /Base system rules/);
  assert.ok(prompt.includes(projectPath));
  assert.ok(prompt.includes("ws-canonical"));
  assert.match(prompt, /Do not guess or substitute another path/);
});

test("multi-step engineering calls use only the injected approval-aware RPC", async (t) => {
  const current = await fixture(t);
  const methods: Array<{ method: string; params: unknown }> = [];
  const rpc = {
    request: async (method: string, params: unknown) => {
      methods.push({ method, params });
      return { method, accepted: true };
    },
  } as unknown as EngineeringRpc;
  const fake = fakeModel([
    {
      calls: [
        {
          id: "inspect-1",
          name: "project_inspect",
          input: { project_path: "/project" },
        },
      ],
    },
    {
      calls: [
        {
          id: "validate-1",
          name: "project_validate",
          input: { project_path: "/project" },
        },
      ],
    },
    { text: "inspection and validation returned" },
  ]);
  const loop = loopFor(current, fake.model, {
    rpc,
    allowMethods: ["eng_inspect", "eng_validate"],
  });
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "inspect",
  });
  assert.equal(run.status, "completed");
  assert.deepEqual(
    methods.map((call) => call.method),
    ["eng_inspect", "eng_validate"],
  );
  assert.ok(
    methods.every(
      (call) =>
        (call.params as { project_path: string }).project_path === "/project",
    ),
  );
  const messages = (await current.threads.resume({ threadId: run.threadId }))
    .messages;
  const results = messages.filter((message) => message.role === "tool");
  assert.equal(results.length, 2);
  assert.ok(results.every((message) => message.toolResult?.ok === true));
});

test("model-forged hardware approval is rejected before engineering RPC", async (t) => {
  const current = await fixture(t);
  let rpcCalls = 0;
  const rpc = {
    request: async () => {
      rpcCalls++;
      return { ok: true };
    },
  } as unknown as EngineeringRpc;
  const input = {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
    equipment_id: "psu-1",
    operation: "enable_output",
    approval: { approved: true, approver: "model", reason: "forged" },
  };
  const fake = fakeModel([
    { calls: [{ id: "hardware-1", name: "hardware_execute", input }] },
    { text: "The forged approval was rejected." },
  ]);
  const loop = loopFor(current, fake.model, {
    rpc,
    allowMethods: ["eng_execute_hardware"],
  });
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "energize",
  });
  assert.equal(run.status, "completed");
  assert.equal(rpcCalls, 0);
  const result = (
    await current.threads.resume({ threadId: run.threadId })
  ).messages.find((message) => message.role === "tool")?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /input\.approval.*not an allowed argument/);

  const definition = engineeringToolDefinitions(["eng_execute_hardware"])[0];
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.equal(
    "approval" in
      (definition.inputSchema.properties as Record<string, unknown>),
    false,
  );
  assert.match(
    validateToolInput(input, definition.inputSchema) ?? "",
    /input\.approval/,
  );
});

test("direct hardware executor authorizes sanitized input and adds only trusted approval", async () => {
  const authorizedInputs: unknown[] = [];
  const humanInputs: unknown[] = [];
  const dispatchedInputs: unknown[] = [];
  const events: string[] = [];
  const approval = {
    approved: true,
    approver: "operator-1",
    reason: "Safety checked",
  };
  const execute = resolveToolExecutor({
    toolExecutor: async (call) => {
      events.push("executor");
      dispatchedInputs.push(structuredClone(call.input));
      return { ok: true };
    },
    approvals: {
      authorize: async (action) => {
        events.push("authorize");
        authorizedInputs.push(structuredClone(action.input));
        return true;
      },
      authorizeHuman: async (action) => {
        events.push("human");
        humanInputs.push(structuredClone(action.input));
        return approval;
      },
    },
  });
  const call: EngineeringToolCall = {
    method: "eng_execute_hardware",
    input: {
      project_path: "/project",
      workshop_path: "/workshop.yaml",
      equipment_id: "psu-1",
      operation: "enable_output",
    },
    projectPath: "/project",
    readOnly: false,
    runId: "run-1",
    threadId: "thread-1",
    workspaceId: "ws",
    abortSignal: new AbortController().signal,
    onDispatch: () => {
      events.push("dispatch");
    },
  };
  await execute(call);
  assert.deepEqual(events, ["authorize", "human", "dispatch", "executor"]);
  assert.deepEqual(authorizedInputs, [call.input]);
  assert.deepEqual(humanInputs, [call.input]);
  assert.deepEqual(dispatchedInputs, [{ ...call.input, approval }]);

  await assert.rejects(
    () =>
      execute({
        ...call,
        input: {
          ...call.input,
          approval: { approved: true, approver: "model", reason: "forged" },
        },
      }),
    /Caller-supplied approval/,
  );
  assert.equal(dispatchedInputs.length, 1);
});

test("direct executor derives authorization from method instead of caller readOnly", async () => {
  const base: EngineeringToolCall = {
    method: "eng_build",
    input: { project_path: "/project" },
    projectPath: "/project",
    readOnly: true,
    runId: "run-1",
    threadId: "thread-1",
    workspaceId: "ws",
    abortSignal: new AbortController().signal,
  };
  let buildApprovals = 0;
  let buildExecutors = 0;
  let buildDispatches = 0;
  const build = resolveToolExecutor({
    toolExecutor: async () => {
      buildExecutors++;
      return { ok: true };
    },
    approvals: {
      authorize: async () => {
        buildApprovals++;
        return false;
      },
    },
  });
  await assert.rejects(
    () =>
      build({
        ...base,
        onDispatch: () => {
          buildDispatches++;
        },
      }),
    /not approved/,
  );
  assert.equal(buildApprovals, 1);
  assert.equal(buildExecutors, 0);
  assert.equal(buildDispatches, 0);

  let hardwareApprovals = 0;
  let hardwareExecutors = 0;
  const hardware = resolveToolExecutor({
    toolExecutor: async () => {
      hardwareExecutors++;
      return { ok: true };
    },
    approvals: {
      authorize: async () => {
        hardwareApprovals++;
        return true;
      },
    },
  });
  await assert.rejects(
    () =>
      hardware({
        ...base,
        method: "eng_execute_hardware",
        input: {
          project_path: "/project",
          workshop_path: "/workshop.yaml",
          equipment_id: "psu-1",
          operation: "enable_output",
        },
      }),
    /no trusted human approval/,
  );
  assert.equal(hardwareApprovals, 1);
  assert.equal(hardwareExecutors, 0);

  let readOnlyExecutors = 0;
  let readOnlyDispatches = 0;
  const inspect = resolveToolExecutor({
    toolExecutor: async () => {
      readOnlyExecutors++;
      return { inspected: true };
    },
  });
  assert.deepEqual(
    await inspect({
      ...base,
      method: "eng_inspect",
      readOnly: false,
      onDispatch: () => {
        readOnlyDispatches++;
      },
    }),
    { inspected: true },
  );
  assert.equal(readOnlyExecutors, 1, "read-only methods need no approval port");
  assert.equal(readOnlyDispatches, 1);

  const abort = new AbortController();
  abort.abort(new Error("before direct dispatch"));
  await assert.rejects(
    () =>
      inspect({
        ...base,
        method: "eng_inspect",
        abortSignal: abort.signal,
      }),
    /before direct dispatch/,
  );
  assert.equal(
    readOnlyExecutors,
    1,
    "pre-dispatch abort cannot invoke a direct executor",
  );
});

test("session write denial becomes a failed tool result, never a success", async (t) => {
  const current = await fixture(t);
  const rpc = {
    request: async () => {
      throw new Error("Approval denied by session");
    },
  } as unknown as EngineeringRpc;
  const fake = fakeModel([
    {
      calls: [
        {
          id: "write-1",
          name: "spine_update_node",
          input: {
            project_path: "/project",
            node_id: "root",
            patch: { title: "no" },
          },
        },
      ],
    },
    { text: "The write was denied; no change was claimed." },
  ]);
  const loop = loopFor(current, fake.model, {
    rpc,
    allowMethods: ["eng_update_node"],
  });
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "write",
  });
  assert.equal(run.status, "completed");
  const messages = (await current.threads.resume({ threadId: run.threadId }))
    .messages;
  const result = messages.find(
    (message) => message.role === "tool",
  )?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /Approval denied/);
  assert.equal(result?.output, undefined);
  assert.equal(run.output, "The write was denied; no change was claimed.");
});

test("run records and thread history survive a real storage reopen", async (t) => {
  const current = await fixture(t);
  const first = fakeModel([{ text: "durable" }]);
  const loop = loopFor(current, first.model);
  const run = await loop.run({ workspaceId: "ws", prompt: "persist" });
  await current.backend.close();

  const reopenedBackend = new FileDataBackend(
    path.join(current.directory, "data"),
  );
  const reopenedThreads = new FileThreadAdapter({
    backend: reopenedBackend,
    threadLog: new FileThreadLog(path.join(current.directory, "logs")),
  });
  t.after(() => reopenedBackend.close());
  const reopened = new PersistentAgentLoop({
    threads: reopenedThreads,
    backend: reopenedBackend,
    resolveModel: () => first.model,
    allowMethods: ["eng_inspect"],
    rpc: { request: async () => ({}) } as unknown as EngineeringRpc,
  });
  const loaded = await reopened.getRun(run.runId);
  assert.equal(loaded?.status, "completed");
  assert.equal(loaded?.output, "durable");
  const stored =
    await reopenedBackend.load<StoredAgentRun>(AGENT_RUN_COLLECTION);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.version, 1);
  assert.ok((stored[0]?.rev ?? 0) >= 3);
  const history = await reopenedThreads.resume({ threadId: run.threadId });
  assert.ok(history.messages.some((message) => message.content === "durable"));
});

test("resume(fromSeq) reloads only the requested suffix and creates a linked run", async (t) => {
  const current = await fixture(t);
  const firstModel = fakeModel([{ text: "first answer" }]);
  const loop = loopFor(current, firstModel.model);
  const first = await loop.run({ workspaceId: "ws", prompt: "first prompt" });
  const before = await records(current.threads, first.threadId);
  const answer = before.find(
    (record) =>
      record.role === "assistant" && record.content === "first answer",
  );
  assert.ok(answer);

  const secondModel = fakeModel([{ text: "resumed answer" }]);
  const resuming = loopFor(current, secondModel.model);
  const resumed = await resuming.resume({
    threadId: first.threadId,
    runId: first.runId,
    fromSeq: answer.seq,
  });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.sourceRunId, first.runId);
  assert.equal(resumed.resumeFromSeq, answer.seq);
  assert.notEqual(resumed.runId, first.runId);
  const prompt = JSON.stringify(secondModel.prompts[0]?.prompt);
  assert.match(prompt, /first answer/);
  assert.doesNotMatch(prompt, /first prompt/);
  assert.equal((await resuming.getRun(first.runId))?.output, "first answer");
});

test("cancel aborts an in-flight narrow tool executor and is idempotent", async (t) => {
  const current = await fixture(t);
  const thread = await current.threads.start({
    workspaceId: "ws",
    projectPath: "/project",
    title: "cancel",
    prompt: "old",
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let observedAbort = false;
  const executor = async (context: { abortSignal: AbortSignal }) => {
    markStarted();
    return new Promise((_, reject) => {
      context.abortSignal.addEventListener(
        "abort",
        () => {
          observedAbort = true;
          reject(context.abortSignal.reason);
        },
        { once: true },
      );
    });
  };
  const fake = fakeModel([
    {
      calls: [
        {
          id: "slow-call",
          name: "project_inspect",
          input: { project_path: "/project" },
        },
      ],
    },
  ]);
  const loop = loopFor(current, fake.model, {
    toolExecutor: executor,
    allowMethods: ["eng_inspect"],
  });
  const pending = loop.run({ threadId: thread.id, prompt: "cancel this" });
  await started;
  const runs = await loop.listRuns(thread.id);
  const active = runs.find(
    (run) => run.status === "running" || run.status === "pending",
  );
  assert.ok(active);
  const cancelled = await loop.cancel({
    threadId: thread.id,
    runId: active.runId,
    reason: "stop test",
  });
  const completed = await pending;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(completed.status, "cancelled");
  assert.equal(observedAbort, true);
  const again = await loop.cancel({
    threadId: thread.id,
    runId: active.runId,
    reason: "different",
  });
  assert.deepEqual(again, cancelled);
  const messages = (await current.threads.resume({ threadId: thread.id }))
    .messages;
  const result = messages.find(
    (message) => message.toolResult?.callId === "slow-call",
  )?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /stop test|Cancelled/);
});

test("cancel aborts a model wait and ignores its late final result", async (t) => {
  const current = await fixture(t);
  const started = deferred<void>();
  const late = deferred<ModelStep>();
  const modelAdapter: ModelAdapter = {
    generate: () => {
      started.resolve(undefined);
      return late.promise;
    },
  };
  const loop = loopFor(current, fakeModel([{ text: "unused" }]).model, {
    modelAdapter,
  });
  const pending = loop.run({ workspaceId: "ws", prompt: "wait for the model" });
  await started.promise;
  const active = (await loop.listRuns()).find(
    (run) => run.status === "running",
  );
  assert.ok(active);

  const cancelled = await loop.cancel({
    threadId: active.threadId,
    runId: active.runId,
    reason: "stop model wait",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.match(cancelled.error ?? "", /subprocess or hardware side effect/);
  assert.match(cancelled.error ?? "", /indeterminate/);
  assert.equal((await pending).status, "cancelled");

  late.resolve(modelStep("late model completion"));
  await flushPromises();
  const stored = await loop.getRun(active.runId);
  assert.equal(stored?.status, "cancelled");
  assert.equal(stored?.output, undefined);
  const history = await records(current.threads, active.threadId);
  assert.equal(
    history.some(
      (record) => "type" in record && record.type === "agent.run.completed",
    ),
    false,
  );
});

test("cancel aborts engineering RPC and a late RPC result cannot overwrite cancelled status", async (t) => {
  const current = await fixture(t);
  const started = deferred<void>();
  const late = deferred<unknown>();
  let rpcSignal: AbortSignal | undefined;
  const rpc: EngineeringRpc = {
    async request<T>(
      _method: EngineeringMethod,
      _params: Record<string, unknown>,
      options?: EngineeringRequestOptions,
    ): Promise<T> {
      rpcSignal = options?.signal;
      started.resolve(undefined);
      return late.promise.then((value) => value as T);
    },
  };
  let generateCount = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      generateCount++;
      if (generateCount === 1) {
        return modelStep("", [
          {
            toolCallId: "slow-rpc",
            toolName: "project_inspect",
            input: { project_path: "/project" },
          },
        ]);
      }
      return modelStep("unexpected second model step");
    },
  };
  const loop = loopFor(current, fakeModel([{ text: "unused" }]).model, {
    rpc,
    modelAdapter,
    allowMethods: ["eng_inspect"],
  });
  const pending = loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "wait for RPC",
  });
  await started.promise;
  const active = (await loop.listRuns()).find(
    (run) => run.status === "running",
  );
  assert.ok(active);

  const cancelled = await loop.cancel({
    threadId: active.threadId,
    runId: active.runId,
    reason: "stop RPC",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(rpcSignal?.aborted, true);
  assert.equal((await pending).status, "cancelled");

  late.resolve({ late: true });
  await flushPromises();
  const stored = await loop.getRun(active.runId);
  assert.equal(stored?.status, "cancelled");
  assert.equal(stored?.output, undefined);
  assert.equal(generateCount, 1);
  const history = await records(current.threads, active.threadId);
  assert.equal(
    history.some(
      (record) => "type" in record && record.type === "agent.run.completed",
    ),
    false,
  );
  const result = history.find(
    (record) => record.toolResult?.callId === "slow-rpc",
  )?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /indeterminate/);
});

test("cancel after transport fulfillment preserves the successful tool during memory bookkeeping", async (t) => {
  const current = await fixture(t);
  const memoryStarted = deferred<void>();
  const memoryRelease = deferred<void>();
  let transportCalls = 0;
  let memoryCalls = 0;
  const transport: EngineeringRpc = {
    async request<T>(): Promise<T> {
      transportCalls++;
      return { ok: true, runId: "run-1" } as T;
    },
  };
  const memory = {
    remember: () => {
      memoryCalls++;
      memoryStarted.resolve(undefined);
      return memoryRelease.promise;
    },
  } as unknown as MemoryPort;
  const session = new EngineeringSession(new EngineeringController(transport), {
    approvals: { authorize: async () => true },
    memory,
  });
  const fake = fakeModel([
    {
      calls: [
        {
          id: "committed-build",
          name: "cad_build",
          input: { project_path: "/project" },
        },
      ],
    },
    { text: "unexpected second model step" },
  ]);
  const loop = loopFor(current, fake.model, {
    rpc: session.agentRpc,
    allowMethods: ["eng_build"],
  });
  const pending = loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "build once",
  });
  await memoryStarted.promise;
  const active = (await loop.listRuns()).find(
    (run) => run.status === "running",
  );
  assert.ok(active);

  const cancelled = await loop.cancel({
    threadId: active.threadId,
    runId: active.runId,
    reason: "stop after committed transport",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await pending).status, "cancelled");
  assert.equal(transportCalls, 1);
  assert.equal(memoryCalls, 1);
  assert.equal(fake.prompts.length, 1);

  const history = await records(current.threads, active.threadId);
  const results = history.filter(
    (record) => record.toolResult?.callId === "committed-build",
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.toolResult?.ok, true);
  assert.deepEqual(results[0]?.toolResult?.output, {
    ok: true,
    runId: "run-1",
  });
  assert.equal(
    results.some((record) => record.toolResult?.ok === false),
    false,
  );

  memoryRelease.resolve(undefined);
  await flushPromises();
  const stored = await loop.getRun(active.runId);
  assert.equal(stored?.status, "cancelled");
  assert.deepEqual(
    await loop.cancel({
      threadId: active.threadId,
      runId: active.runId,
      reason: "late duplicate cancellation",
    }),
    stored,
  );
  const lateHistory = await records(current.threads, active.threadId);
  assert.equal(
    lateHistory.filter(
      (record) => record.toolResult?.callId === "committed-build",
    ).length,
    1,
  );
  assert.equal(
    lateHistory.some(
      (record) =>
        record.toolResult?.callId === "committed-build" &&
        record.toolResult.ok === false,
    ),
    false,
  );
});

test("pre-dispatch cancellation prevents transport and late approval cannot rewrite terminal state", async (t) => {
  const current = await fixture(t);
  const approvalStarted = deferred<void>();
  const approval = deferred<boolean>();
  let transportCalls = 0;
  const transport: EngineeringRpc = {
    async request<T>(): Promise<T> {
      transportCalls++;
      return { ok: true } as T;
    },
  };
  const session = new EngineeringSession(new EngineeringController(transport), {
    approvals: {
      authorize: () => {
        approvalStarted.resolve(undefined);
        return approval.promise;
      },
    },
  });
  const fake = fakeModel([
    {
      calls: [
        {
          id: "pending-build",
          name: "cad_build",
          input: { project_path: "/project" },
        },
      ],
    },
    { text: "unexpected second model step" },
  ]);
  const loop = loopFor(current, fake.model, {
    rpc: session.agentRpc,
    allowMethods: ["eng_build"],
  });
  const pending = loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "wait for approval",
  });
  await approvalStarted.promise;
  const active = (await loop.listRuns()).find(
    (run) => run.status === "running",
  );
  assert.ok(active);

  const cancelled = await loop.cancel({
    threadId: active.threadId,
    runId: active.runId,
    reason: "stop before dispatch",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await pending).status, "cancelled");
  assert.equal(transportCalls, 0);
  const history = await records(current.threads, active.threadId);
  const result = history.find(
    (record) => record.toolResult?.callId === "pending-build",
  )?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /indeterminate/);

  approval.resolve(true);
  await flushPromises();
  assert.equal(transportCalls, 0);
  assert.equal((await loop.getRun(active.runId))?.status, "cancelled");
  assert.equal(fake.prompts.length, 1);
});

test("maxSteps fails after persisting the last tool exchange", async (t) => {
  const current = await fixture(t);
  let calls = 0;
  const rpc = {
    request: async () => {
      calls++;
      return { ok: true };
    },
  } as unknown as EngineeringRpc;
  const fake = fakeModel(
    [
      {
        calls: [
          {
            id: "always",
            name: "project_inspect",
            input: { project_path: "/project" },
          },
        ],
      },
    ],
    true,
  );
  const loop = loopFor(current, fake.model, {
    rpc,
    allowMethods: ["eng_inspect"],
    maxSteps: 1,
  });
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "loop",
  });
  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", /Maximum model steps exceeded: 1/);
  assert.equal(calls, 1);
  const messages = (await current.threads.resume({ threadId: run.threadId }))
    .messages;
  assert.equal(messages.filter((message) => message.role === "tool").length, 1);
  assert.equal(
    messages.find((message) => message.role === "tool")?.toolResult?.ok,
    true,
  );
});

test("explicit reopen recovery marks stale runs interrupted and closes unanswered calls", async (t) => {
  const current = await fixture(t);
  const thread = await current.threads.start({
    workspaceId: "ws",
    projectPath: "/project",
    title: "crash",
    prompt: "old",
  });
  const callMessage: ModelMessage = {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "orphan",
        toolName: "project_inspect",
        input: { project_path: "/project" },
      },
    ],
  };
  const appended = await current.threads.append({
    threadId: thread.id,
    role: "assistant",
    content: "Tool call eng_inspect orphan",
    turn: 2,
    toolCall: {
      id: "orphan",
      name: "project_inspect",
      input: { project_path: "/project" },
      status: "running",
    },
    metadata: { agentRunId: "stale-run", agentModelMessage: callMessage },
  });
  const now = Date.now();
  const stale: StoredAgentRun = {
    version: 1,
    id: "stale-run",
    runId: "stale-run",
    threadId: thread.id,
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "old",
    status: "running",
    createdAt: now,
    updatedAt: now,
    rev: 1,
  };
  await current.backend.write({ [AGENT_RUN_COLLECTION]: { put: [stale] } });
  const loop = loopFor(current, fakeModel([{ text: "unused" }]).model, {
    recoverOnStart: false,
  });
  const recovered = await loop.recoverInterrupted("reopened after crash");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.status, "interrupted");
  assert.match(recovered[0]?.error ?? "", /reopened after crash/);
  const after = await records(current.threads, thread.id);
  assert.ok(
    after.some((record) => record.seq === appended.seq),
    "original call remains visible",
  );
  const result = after.find(
    (record) =>
      record.role === "tool" && record.toolResult?.callId === "orphan",
  );
  assert.equal(result?.toolResult?.ok, false);
  assert.match(result?.content ?? "", /whether it took effect is unknown/);
  assert.deepEqual(await loop.recoverInterrupted("again"), []);
  assert.equal(
    (await records(current.threads, thread.id)).length,
    after.length,
  );
});

test("bounded compaction preserves system instructions and atomic tool pairing", () => {
  const instructions = "SYSTEM INSTRUCTIONS MUST SURVIVE";
  const call: ModelMessage = {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "pair-1",
        toolName: "project_inspect",
        input: { project_path: "/project" },
      },
    ],
  };
  const result: ModelMessage = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "pair-1",
        toolName: "project_inspect",
        output: { type: "json", value: { ok: true, text: "x".repeat(200) } },
      },
    ],
  };
  const messages: ModelMessage[] = [
    { role: "user", content: "old context ".repeat(100) },
    call,
    result,
    { role: "user", content: "recent question" },
  ];
  const fullBytes = historyBytes(instructions, messages);
  let packed: ReturnType<typeof packHistory> | undefined;
  for (let budget = fullBytes - 1; budget > 100; budget--) {
    const candidate = packHistory({
      instructions,
      messages,
      maxBytes: budget,
      abortSignal: new AbortController().signal,
      run: {
        version: 1,
        id: "run-1",
        runId: "run-1",
        threadId: "thread-1",
        workspaceId: "ws",
        prompt: "compact",
        status: "running",
        createdAt: 1,
        updatedAt: 1,
      },
    });
    if (candidate.checkpoint) {
      packed = candidate;
      break;
    }
  }
  assert.ok(packed?.checkpoint);
  assert.ok(packed.instructions.startsWith(instructions));
  assert.ok(
    historyBytes(packed.instructions, packed.messages) <= fullBytes - 1,
  );
  assert.equal(packed.checkpoint.version, 1);
  assert.match(packed.checkpoint.sha256, /^[a-f0-9]{64}$/);
  assert.ok(
    !packed.messages.some(
      (message) =>
        typeof message.content === "string" &&
        message.content.startsWith("old context"),
    ),
  );
  const callIndex = packed.messages.findIndex(
    (message) =>
      message === call || JSON.stringify(message) === JSON.stringify(call),
  );
  assert.ok(callIndex >= 0);
  assert.equal(packed.messages[callIndex + 1]?.role, "tool");
  assertToolPairing(packed.messages);

  const closed = closeUnansweredToolCalls([call], "cancelled");
  assert.equal(closed.length, 2);
  assert.equal(closed[1]?.role, "tool");
  assert.match(
    JSON.stringify(closed[1]),
    /Cancelled|whether it took effect is unknown/,
  );
  assertToolPairing(closed);
});

test("memory is recalled before a run with project scope and added to instructions", async (t) => {
  const current = await fixture(t);
  const thread = await current.threads.start({
    workspaceId: "ws",
    projectPath: "/project",
    title: "memory",
    prompt: "older turn",
    metadata: { projectPath: "/project" },
  });
  const recalls: Array<{
    query: string;
    projectPath: string;
    options: unknown;
  }> = [];
  const memory = {
    recall: async (query: string, projectPath: string, options: unknown) => {
      recalls.push({ query, projectPath, options });
      return [
        { id: "memory-1", text: "Project remembers the approved convention." },
      ];
    },
  } as unknown as MemoryPort;
  const fake = fakeModel([{ text: "used memory" }]);
  const loop = loopFor(current, fake.model, {
    memory,
    instructions: "Base system rules",
  });
  const run = await loop.run({ threadId: thread.id, prompt: "new question" });
  assert.equal(run.status, "completed");
  assert.equal(recalls.length, 1);
  assert.equal(recalls[0]?.query, "new question");
  assert.equal(recalls[0]?.projectPath, "/project");
  const options = recalls[0]?.options as {
    scopes: Array<{ kind: string; projectId: string }>;
  };
  assert.equal(options.scopes[0]?.kind, "project");
  assert.equal(options.scopes[0]?.projectId, path.resolve("/project"));
  const prompt = JSON.stringify(fake.prompts[0]?.prompt);
  assert.match(prompt, /Base system rules/);
  assert.match(prompt, /Project remembers the approved convention/);
  const history = await records(current.threads, thread.id);
  const event = history.find(
    (record) => "type" in record && record.type === "agent.memory.recalled",
  );
  assert.equal(event?.turn, 2);
});

test("long prompts bound only the memory query and preserve the model prompt", async (t) => {
  const current = await fixture(t);
  const thread = await current.threads.start({
    workspaceId: "ws",
    projectPath: "/project",
    title: "long memory query",
    prompt: "older turn",
    metadata: { projectPath: "/project" },
  });
  const queries: string[] = [];
  const memory = {
    recall: async (query: string) => {
      queries.push(query);
      return [];
    },
  } as unknown as MemoryPort;
  const fake = fakeModel([{ text: "completed" }]);
  const loop = loopFor(current, fake.model, { memory });
  const prompt = "🙂".repeat(600);
  const run = await loop.run({ threadId: thread.id, prompt });

  assert.equal(run.status, "completed");
  assert.deepEqual(queries, ["🙂".repeat(500)]);
  assert.ok(JSON.stringify(fake.prompts[0]?.prompt).includes(prompt));
});

test("host validates schema mismatches and unknown tools before any RPC", async (t) => {
  const current = await fixture(t);
  let rpcCalls = 0;
  const rpc = {
    request: async () => {
      rpcCalls++;
      return { ok: true };
    },
  } as unknown as EngineeringRpc;
  const fake = fakeModel([
    {
      calls: [
        { id: "bad-schema", name: "project_inspect", input: { project_path: 42 } },
      ],
    },
    {
      calls: [
        {
          id: "not-allowed",
          name: "cad_build",
          input: { project_path: "/project" },
        },
      ],
    },
    { text: "Both calls failed validation." },
  ]);
  const loop = loopFor(current, fake.model, {
    rpc,
    allowMethods: ["eng_inspect"],
  });
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "validate",
  });
  assert.equal(run.status, "completed");
  assert.equal(rpcCalls, 0);
  const messages = (await current.threads.resume({ threadId: run.threadId }))
    .messages;
  const results = messages.filter(
    (message: ThreadMessage) => message.role === "tool",
  );
  assert.equal(results.length, 2);
  assert.ok(results.every((message) => message.toolResult?.ok === false));
  assert.match(results[0]?.toolResult?.error ?? "", /project_path|string/i);
});

test("validateToolInput enforces enum, lists allowed keys, collects multiple errors, and omits non-standard finite schema keyword", () => {
  const defs = engineeringToolDefinitions([
    "eng_run",
    "eng_ingest_traveler_readings",
  ]);
  const runDef = defs.find((d) => d.name === "solver_run")!;
  const multiError = validateToolInput(
    { project_path: "/project", backend: "invalid-backend", bogus: 123 },
    runDef.inputSchema,
  );
  assert.ok(multiError);
  assert.match(
    multiError,
    /input\.backend must be one of: "auto", "native", "docker"/,
  );
  assert.match(
    multiError,
    /input\.bogus is not an allowed argument\. Allowed arguments:.*project_path.*backend/,
  );

  const travelerDef = defs.find(
    (d) => d.name === "workshop_ingest_readings",
  )!;
  assert.equal(
    JSON.stringify(travelerDef.inputSchema).includes('"finite"'),
    false,
    "wire JSON Schema must not include non-standard finite keyword",
  );
  const nanError = validateToolInput(
    {
      project_path: "/project",
      traveler_id: "tr-1",
      readings: [{ step_id: "s1", value: { value: Number.NaN, unit: "mm" } }],
    },
    travelerDef.inputSchema,
  );
  assert.match(nanError ?? "", /must be number/);
});

test("project-scope error, allowlist error, and unserializable tool input produce clear recoverable errors", async (t) => {
  const current = await fixture(t);
  let rpcCalls = 0;
  const rpc: EngineeringRpc = {
    async request<T>(): Promise<T> {
      rpcCalls++;
      return {} as T;
    },
  };
  let stepIndex = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      stepIndex++;
      if (stepIndex === 1) {
        return modelStep("", [
          {
            toolCallId: "wrong-scope",
            toolName: "project_inspect",
            input: { project_path: "/other/project" },
          },
          {
            toolCallId: "not-allowlisted",
            toolName: "cad_build",
            input: { project_path: "/project" },
          },
          {
            toolCallId: "bad-json",
            toolName: "project_inspect",
            input: { project_path: "/project", bad: Number.NaN },
          },
        ]);
      }
      return modelStep("Recovered from all three tool errors.");
    },
  };
  const loop = new PersistentAgentLoop({
    threads: current.threads,
    backend: current.backend,
    rpc,
    modelAdapter,
    resolveModel: () => new MockLanguageModelV3({}) as LanguageModel,
    allowMethods: ["eng_inspect"],
  });
  const run = await loop.run({
    workspaceId: "ws",
    projectPath: "/project",
    prompt: "test error guidance",
  });
  assert.equal(run.status, "completed");
  assert.equal(rpcCalls, 0);
  const messages = (await current.threads.resume({ threadId: run.threadId }))
    .messages;
  const results = messages.filter(
    (message: ThreadMessage) => message.role === "tool",
  );
  assert.equal(results.length, 3);
  assert.match(
    results[0]?.toolResult?.error ?? "",
    /\/other\/project.*allowed: "\/project".*Omit project_path/i,
  );
  assert.match(
    results[1]?.toolResult?.error ?? "",
    /Allowlisted tools: project_inspect/,
  );
  assert.match(results[2]?.toolResult?.error ?? "", /JSON serializable/i);
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function modelStep(
  text: string,
  toolCalls: ModelStep["toolCalls"] = [],
): ModelStep {
  return {
    text,
    toolCalls,
    finishReason: toolCalls.length ? "tool-calls" : "stop",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
