import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AgentRun,
  EngineeringMethod,
  EngineeringRpc,
  ThreadInfo,
  WorkspaceInfo,
} from "@engbench/protocol";
import type { ThreadResumeResult } from "@engbench/core";
import type { LanguageModel } from "ai";
import * as hostApi from "../src/index.ts";
import {
  StdioMcpEngineeringRpc,
  createEngineeringHost,
  createFileHostRuntime,
  type ModelAdapter,
  type ModelStep,
} from "../src/index.ts";

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-engineering-host-"),
  );
  const project = path.join(directory, "project");
  const dataDir = path.join(directory, "data");
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, "spine.yaml"), "schema_version: 1\n");
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, project, dataDir };
}

function fakeEngineeringRpc() {
  const calls: Array<{
    method: EngineeringMethod;
    params: Record<string, unknown>;
  }> = [];
  const rpc: EngineeringRpc = {
    async request<T>(
      method: EngineeringMethod,
      params: Record<string, unknown>,
    ): Promise<T> {
      calls.push({ method, params: structuredClone(params) });
      return { ok: true, method } as unknown as T;
    },
  };
  return { rpc, calls };
}

function fakeModel(): LanguageModel {
  return {
    modelId: "engineering-host-fake",
    specificationVersion: "v3",
    doGenerate: async () => {
      throw new Error("The custom ModelAdapter should be used");
    },
  } as unknown as LanguageModel;
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
function modelStep(
  text: string,
  toolCalls: ModelStep["toolCalls"] = [],
): ModelStep {
  return {
    text,
    toolCalls,
    finishReason: toolCalls.length ? "tool-calls" : "stop",
    usage,
  };
}

test("package root exports every public host module including pg", () => {
  const exports = [
    "FileStorage",
    "PgStorage",
    "FileWorkspaceAdapter",
    "FileThreadAdapter",
    "FileMemoryPort",
    "FileBotPort",
    "PersistentApprovalPort",
    "PersistentAgentLoop",
    "HostRpcRouter",
    "createFileHostRuntime",
    "createHostRpcRouter",
  ] as const;
  for (const name of exports)
    assert.ok(name in hostApi, "missing root export " + name);
});

test("an injected runtime supplies the composed ports, workspace, and separate host router without transferring close ownership", async (t) => {
  const current = await fixture(t);
  const { rpc } = fakeEngineeringRpc();
  const runtime = createFileHostRuntime({ dataDir: current.dataDir });
  const originalRuntimeClose = runtime.close;
  t.after(() => originalRuntimeClose());
  let runtimeCloseCalls = 0;
  Object.assign(runtime, {
    close: async () => {
      runtimeCloseCalls++;
      return originalRuntimeClose();
    },
  });
  const host = createEngineeringHost({ rpc, runtime });
  assert.equal(host.runtime, runtime);
  assert.equal(host.ports, runtime.ports);
  assert.equal(host.hostRpc, runtime.router);
  assert.equal(host.workspace, runtime.workspace);
  assert.equal(host.transport, rpc);
  assert.equal(host.session.rpc, host.rpc);
  assert.notEqual(host.session.agentRpc, host.rpc);
  assert.notEqual(host.rpc, rpc);
  await host.close();
  assert.equal(runtimeCloseCalls, 0);
});

test("engineering writes authorize through the composed file runtime", async (t) => {
  const current = await fixture(t);
  const { rpc, calls } = fakeEngineeringRpc();
  let approvalCalls = 0;
  const host = createEngineeringHost({
    rpc,
    fileRuntime: {
      dataDir: current.dataDir,
      approvalHandler: (request) => {
        approvalCalls++;
        assert.equal(request.method, "eng_build");
        assert.equal(request.projectPath, current.project);
        return {
          approved: true,
          actor: "host-test",
          reason: "exact test write",
        };
      },
    },
  });
  t.after(() => host.close());
  assert.ok(host.runtime);
  assert.equal(host.ports, host.runtime.ports);
  assert.equal(host.hostRpc, host.runtime.router);
  assert.deepEqual(
    await host.rpc.request("eng_build", { project_path: current.project }),
    { ok: true, method: "eng_build" },
  );
  assert.equal(approvalCalls, 1);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["eng_build"],
  );
  const approvals = await host.runtime.approvals.list();
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.status, "approved");
});

test("hostRpc rounds trip workspace and thread records through runtime ports", async (t) => {
  const current = await fixture(t);
  const { rpc } = fakeEngineeringRpc();
  const host = createEngineeringHost({
    rpc,
    fileRuntime: { dataDir: current.dataDir },
  });
  t.after(() => host.close());
  assert.ok(host.hostRpc);
  const workspace = await host.hostRpc.request<WorkspaceInfo>(
    "workspace.open",
    {
      projectPath: current.project,
    },
  );
  assert.equal(workspace.root, await realpath(current.project));
  const thread = await host.hostRpc.request<ThreadInfo>("thread.start", {
    workspaceId: workspace.id,
    title: "Composed host thread",
    prompt: "initial prompt",
  });
  await host.hostRpc.request("thread.append", {
    threadId: thread.id,
    role: "assistant",
    content: "appended answer",
    turn: 2,
  });
  const resumed = await host.hostRpc.request<ThreadResumeResult>(
    "thread.resume",
    {
      threadId: thread.id,
    },
  );
  assert.equal(resumed.thread.id, thread.id);
  assert.deepEqual(
    resumed.messages.map((message) => message.content),
    ["initial prompt", "appended answer"],
  );
  assert.equal(
    (await host.runtime!.threads.get(thread.id))?.title,
    "Composed host thread",
  );
});

test("agent uses the host-only RPC while engineering callers keep the public RPC", async (t) => {
  const current = await fixture(t);
  const { rpc, calls } = fakeEngineeringRpc();
  let generateCount = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      generateCount++;
      if (generateCount === 1) {
        return modelStep("", [
          {
            toolCallId: "build-1",
            toolName: "eng_build",
            input: { project_path: current.project },
          },
        ]);
      }
      return modelStep("build finished");
    },
  };
  const host = createEngineeringHost({
    rpc,
    fileRuntime: {
      dataDir: current.dataDir,
      resolveModel: () => fakeModel(),
      modelAdapter,
      allowMethods: ["eng_build"],
      approvalHandler: () => ({ approved: true, actor: "agent-test" }),
    },
  });
  t.after(() => host.close());
  assert.ok(host.hostRpc);
  assert.equal(host.ports.agentLoop, host.runtime?.agent);

  const sessionRequest = host.session.agentRpc.request.bind(
    host.session.agentRpc,
  );
  let sessionCalls = 0;
  host.session.agentRpc.request = async <T>(
    method: EngineeringMethod,
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<T> => {
    sessionCalls++;
    return sessionRequest<T>(method, params, options);
  };
  const run = await host.hostRpc.request<AgentRun>("agent.run", {
    prompt: "Build the project",
    projectPath: current.project,
  });
  assert.equal(run.status, "completed", run.error);
  assert.equal(run.output, "build finished");
  assert.equal(
    sessionCalls,
    1,
    "the agent must call the host-only EngineeringSession.agentRpc",
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    ["eng_build"],
  );
  assert.equal(
    (await host.runtime!.approvals.list()).filter(
      (item) => item.method === "eng_build",
    ).length,
    1,
  );
});

test("fileRuntime maxSteps configures the persistent agent loop", async (t) => {
  const current = await fixture(t);
  const { rpc, calls } = fakeEngineeringRpc();
  let generateCount = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      generateCount++;
      return modelStep("", [
        {
          toolCallId: `build-${generateCount}`,
          toolName: "eng_build",
          input: { project_path: current.project },
        },
      ]);
    },
  };
  const host = createEngineeringHost({
    rpc,
    fileRuntime: {
      dataDir: current.dataDir,
      resolveModel: () => fakeModel(),
      modelAdapter,
      maxSteps: 2,
      allowMethods: ["eng_build"],
      approvalHandler: () => ({ approved: true, actor: "agent-test" }),
      botLoop: false,
    },
  });
  t.after(() => host.close());

  const run = await host.hostRpc!.request<AgentRun>("agent.run", {
    prompt: "Build repeatedly",
    projectPath: current.project,
  });

  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", /Maximum model steps exceeded: 2/);
  assert.equal(generateCount, 2);
  assert.equal(calls.length, 2);
});

test("ambiguous runtime, custom port, and caller sessionRpc configurations are rejected", async (t) => {
  const current = await fixture(t);
  const { rpc } = fakeEngineeringRpc();
  assert.throws(
    () =>
      createEngineeringHost({
        rpc,
        ports: {},
        fileRuntime: { dataDir: current.dataDir },
      }),
    /Custom ports cannot be combined/,
  );
  assert.throws(
    () =>
      createEngineeringHost({
        rpc,
        fileRuntime: { dataDir: current.dataDir, sessionRpc: rpc },
      }),
    /sessionRpc is managed by createEngineeringHost/,
  );
  const runtime = createFileHostRuntime({ dataDir: current.dataDir });
  t.after(() => runtime.close());
  assert.throws(
    () =>
      createEngineeringHost({
        rpc,
        runtime,
        fileRuntime: { dataDir: current.dataDir },
      }),
    /exactly one of fileRuntime or runtime/,
  );
});

test("close is idempotent, attempts owned runtime and owned stdio, and aggregates both failures", async (t) => {
  const current = await fixture(t);

  const originalStdioClose = StdioMcpEngineeringRpc.prototype.close;
  let stdioCloseCalls = 0;
  StdioMcpEngineeringRpc.prototype.close = async function () {
    stdioCloseCalls++;
    throw new Error("stdio close failed");
  };
  t.after(() => {
    StdioMcpEngineeringRpc.prototype.close = originalStdioClose;
  });

  const host = createEngineeringHost({
    fileRuntime: { dataDir: current.dataDir },
  });
  assert.ok(host.runtime);
  const originalRuntimeClose = host.runtime.close;
  t.after(() => originalRuntimeClose());
  let runtimeCloseCalls = 0;
  Object.assign(host.runtime, {
    close: async () => {
      runtimeCloseCalls++;
      await originalRuntimeClose();
      throw new Error("runtime close failed");
    },
  });

  assert.ok(host.transport instanceof StdioMcpEngineeringRpc);
  const assertAggregate = (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(String(error.errors[0]), /runtime close failed/);
    assert.match(String(error.errors[1]), /stdio close failed/);
    return true;
  };
  await assert.rejects(host.close(), assertAggregate);
  await assert.rejects(host.close(), assertAggregate);
  assert.equal(runtimeCloseCalls, 1);
  assert.equal(stdioCloseCalls, 1);
});

test("StdioMcpEngineeringRpc enforces init timeout and escalates close to SIGKILL", async (t) => {
  const rpc = new StdioMcpEngineeringRpc({
    command: process.execPath,
    args: [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);",
    ],
    initTimeoutMs: 80,
    closeGraceMs: 80,
  });
  t.after(() => rpc.close());
  await assert.rejects(
    rpc.request("eng_list_adapters", {}),
    /timed out after 80ms/,
  );
  await rpc.close();
});

test("StdioMcpEngineeringRpc caps stderr tail buffer and resets on restart", async (t) => {
  const rpc = new StdioMcpEngineeringRpc({
    command: process.execPath,
    args: [
      "-e",
      "process.stderr.write('A'.repeat(100000) + 'TAIL_MARKER', () => setTimeout(() => process.exit(1), 20));",
    ],
  });
  t.after(() => rpc.close());
  await assert.rejects(
    rpc.request("eng_list_adapters", {}),
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      assert.ok(msg.includes("TAIL_MARKER"));
      assert.ok(
        msg.length <= 4_000,
        "exit error stderr tail should be bounded to ~2 KiB",
      );
      assert.match(msg, /will restart on the next tool call/);
      return true;
    },
  );
});

test("StdioMcpEngineeringRpc recovers from spawn ENOENT without wedging", async (t) => {
  const rpc = new StdioMcpEngineeringRpc({
    command: "/nonexistent/eng-mcp-binary-definitely-missing",
    args: [],
    initTimeoutMs: 500,
  });
  t.after(() => rpc.close());
  await assert.rejects(rpc.request("eng_list_adapters", {}), /ENOENT/);
  // A second call must also fail promptly with ENOENT rather than hanging on a wedged child/init.
  await assert.rejects(rpc.request("eng_list_adapters", {}), /ENOENT/);
});

test("StdioMcpEngineeringRpc extracts clean isError text, names timed-out tools, and includes JSON-RPC code/data", async (t) => {
  const serverScript = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + String.fromCharCode(10));",
    "rl.on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const msg = JSON.parse(line);",
    "  if (msg.method === 'initialize') {",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } });",
    "  } else if (msg.method === 'tools/call') {",
    "    const name = msg.params.name;",
    "    if (name === 'eng_inspect') {",
    "      send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'Spine file not found' }, { type: 'text', text: 'Check project_path.' }] } });",
    "    } else if (name === 'eng_validate') {",
    "      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params', data: { field: 'project_path' } } });",
    "    }",
    "  }",
    "});",
  ].join(" ");
  const rpc = new StdioMcpEngineeringRpc({
    command: process.execPath,
    args: ["-e", serverScript],
    initTimeoutMs: 2_000,
    callTimeoutMs: 80,
    closeGraceMs: 80,
  });
  t.after(() => rpc.close());

  await assert.rejects(
    rpc.request("eng_inspect", { project_path: "/missing" }),
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      assert.equal(
        msg,
        "eng_inspect failed: Spine file not found\nCheck project_path.",
      );
      return true;
    },
  );

  await assert.rejects(
    rpc.request("eng_validate", { project_path: "/bad" }),
    /\[code -32602\] Invalid params.*"field":"project_path"/,
  );

  await assert.rejects(
    rpc.request("eng_build", { project_path: "/slow" }),
    /Engineering tool "eng_build" timed out after 80ms; the operation may still be running — inspect project\/run state before retrying\./,
  );
});

test("createEngineeringHost propagates cwd to fileRuntime for relative workspace and agent project paths", async (t) => {
  const current = await fixture(t);
  const relProject = path.join("examples", "bracket_assembly");
  const absProject = path.join(current.directory, relProject);
  await mkdir(absProject, { recursive: true });
  await writeFile(path.join(absProject, "spine.yaml"), "schema_version: 1\n");
  const canonicalProject = await realpath(absProject);

  const { rpc, calls } = fakeEngineeringRpc();
  let stepIndex = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      stepIndex++;
      if (stepIndex === 1) {
        return modelStep("Inspecting project", [
          {
            toolCallId: "call-1",
            toolName: "eng_inspect",
            input: { project_path: relProject },
          },
        ]);
      }
      return modelStep("Inspected.");
    },
  };

  const host = createEngineeringHost({
    cwd: current.directory,
    rpc,
    fileRuntime: {
      dataDir: current.dataDir,
      resolveModel: () => fakeModel(),
      modelAdapter,
      botLoop: false,
    },
  });
  t.after(() => host.close());

  const workspace = await host.hostRpc!.request<WorkspaceInfo>(
    "workspace.open",
    { projectPath: relProject },
  );
  assert.equal(workspace.root, canonicalProject);

  const thread = await host.hostRpc!.request<ThreadInfo>("thread.start", {
    workspaceId: workspace.id,
    projectPath: relProject,
    title: "Bracket · Chief Engineer",
    prompt: "Init",
    metadata: { projectPath: relProject },
  });

  const run = await host.hostRpc!.request<AgentRun>("agent.run", {
    threadId: thread.id,
    workspaceId: workspace.id,
    projectPath: relProject,
    prompt: "Inspect the bracket",
  });
  assert.equal(run.status, "completed", run.error);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "eng_inspect");
  assert.equal(calls[0]!.params.project_path, canonicalProject);
});
