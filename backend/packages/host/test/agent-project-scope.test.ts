import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  ThreadInfo,
  WorkspaceInfo,
  WorktreeRef,
} from "@engbench/protocol";
import type { LanguageModel } from "ai";
import {
  PersistentAgentLoop,
  resolveAgentProjectScope,
  type EngineeringToolCall,
  type ModelAdapter,
  type ModelStep,
} from "../src/agent/index.ts";
import { FileDataBackend, FileThreadLog } from "../src/storage/index.ts";
import { FileThreadAdapter } from "../src/threads/index.ts";

const model = {
  modelId: "scope-test",
  specificationVersion: "v3",
  doGenerate: async () => {
    throw new Error("not used");
  },
} as unknown as LanguageModel;

function step(text: string, calls: ModelStep["toolCalls"] = []): ModelStep {
  return {
    text,
    toolCalls: calls,
    finishReason: calls.length ? "tool-calls" : "stop",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function workspace(root: string, worktrees: WorktreeRef[] = []): WorkspaceInfo {
  return {
    version: 1,
    id: "ws",
    name: "project",
    root,
    worktrees,
    createdAt: 1,
    updatedAt: 1,
  };
}

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "engbench-agent-scope-"));
  const root = path.join(directory, "project");
  const outside = path.join(directory, "outside");
  await Promise.all([mkdir(root), mkdir(outside)]);
  await Promise.all([
    writeFile(path.join(root, "spine.yaml"), "version: 1"),
    writeFile(path.join(outside, "spine.yaml"), "version: 1"),
  ]);
  const backend = new FileDataBackend(path.join(directory, "data"));
  const threads = new FileThreadAdapter({
    backend,
    threadLog: new FileThreadLog(path.join(directory, "logs")),
  });
  t.after(async () => {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    root,
    outside,
    backend,
    threads,
    workspace: workspace(root),
  };
}

test("agent derives workspace scope and injects an omitted model project_path", async (t) => {
  const current = await fixture(t);
  const thread = await current.threads.start({
    workspaceId: "ws",
    title: "Bot thread",
    prompt: "initial",
  });
  const calls: EngineeringToolCall[] = [];
  let generate = 0;
  const modelAdapter: ModelAdapter = {
    async generate() {
      generate++;
      return generate === 1
        ? step("", [
            { toolCallId: "inspect", toolName: "eng_inspect", input: {} },
          ])
        : step("inspected");
    },
  };
  const loop = new PersistentAgentLoop({
    threads: current.threads,
    backend: current.backend,
    workspaces: {
      list: async () => [current.workspace],
      open: async () => current.workspace,
    },
    resolveModel: () => model,
    modelAdapter,
    allowMethods: ["eng_inspect"],
    toolExecutor: async (call) => {
      calls.push(call);
      return { valid: true };
    },
  });
  const run = await loop.run({ threadId: thread.id, prompt: "inspect" });
  assert.equal(run.status, "completed", run.error);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.projectPath, await realpath(current.root));
  assert.equal(calls[0]!.input.project_path, await realpath(current.root));
  assert.equal(calls[0]!.workspaceId, "ws");
  assert.equal(calls[0]!.threadId, thread.id);
  assert.equal(calls[0]!.runId, run.runId);
});

test("agent rejects a model project path outside the trusted run scope", async (t) => {
  const current = await fixture(t);
  const thread = await current.threads.start({
    workspaceId: "ws",
    projectPath: current.root,
    title: "Bot thread",
    prompt: "initial",
  });
  let generate = 0;
  let executions = 0;
  const loop = new PersistentAgentLoop({
    threads: current.threads,
    backend: current.backend,
    workspaces: {
      list: async () => [current.workspace],
      open: async () => current.workspace,
    },
    resolveModel: () => model,
    modelAdapter: {
      async generate() {
        generate++;
        return generate === 1
          ? step("", [
              {
                toolCallId: "escape",
                toolName: "eng_inspect",
                input: { project_path: current.outside },
              },
            ])
          : step("done");
      },
    },
    allowMethods: ["eng_inspect"],
    toolExecutor: async () => {
      executions++;
      return {};
    },
  });
  const run = await loop.run({ threadId: thread.id, prompt: "inspect" });
  assert.equal(run.status, "completed", run.error);
  assert.equal(executions, 0);
  const history = await current.threads.resume({ threadId: thread.id });
  const result = history.messages.find(
    (message) => message.toolResult?.callId === "escape",
  )?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /outside the run project scope/);
});

test("scope resolver maps a thread project into its registered worktree", async (t) => {
  const current = await fixture(t);
  const worktreePath = path.join(current.directory, "worktree");
  await mkdir(worktreePath);
  await writeFile(path.join(worktreePath, "spine.yaml"), "version: 1");
  const worktree: WorktreeRef = {
    version: 1,
    id: "wt",
    workspaceId: "ws",
    repositoryId: "repo",
    name: "design",
    path: worktreePath,
    branch: "design",
    createdAt: 1,
  };
  const record: WorkspaceInfo = workspace(current.root, [worktree]);
  const thread = {
    version: 1,
    id: "thread",
    workspaceId: "ws",
    worktreeId: "wt",
    title: "thread",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    interrupted: false,
    failed: false,
    owner: { kind: "bot" },
    metadata: { projectPath: current.root },
  } as ThreadInfo;
  const workspaces = { list: async () => [record], open: async () => record };
  const scoped = await resolveAgentProjectScope({ thread, workspaces });
  assert.equal(scoped.workspaceId, "ws");
  assert.equal(scoped.projectPath, await realpath(worktreePath));
  await assert.rejects(
    resolveAgentProjectScope({
      thread,
      projectPath: current.outside,
      workspaces,
    }),
    /worktree project scope|outside the thread workspace/,
  );
});
