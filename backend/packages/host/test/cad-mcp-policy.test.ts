import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { LanguageModel } from "ai";
import type { ModelAdapter } from "../src/agent/types.ts";
import { createEngineeringHost } from "../src/index.ts";
import type { EngineeringToolCall } from "../src/agent/types.ts";
import type {
  EngineeringMethod,
  EngineeringRequestOptions,
  EngineeringRpc,
} from "@engbench/protocol";
import { resolveToolExecutor } from "../src/agent/engineering-tools.ts";

function call(toolName = "call_command"): EngineeringToolCall {
  return {
    method: "eng_cad_mcp_call_tool",
    input: {
      project_path: "/project",
      tool_name: toolName,
      arguments: {},
    },
    projectPath: "/project",
    readOnly: false,
    runId: "run-1",
    threadId: "thread-1",
    workspaceId: "workspace-1",
    abortSignal: new AbortController().signal,
  };
}

test("direct executor auto mode still asks for run_script code mode", async () => {
  let approvals = 0;
  let executions = 0;
  const executor = resolveToolExecutor({
    toolExecutor: async () => {
      executions += 1;
      return { ok: true };
    },
    approvals: {
      async authorize() {
        approvals += 1;
        return false;
      },
    },
    cadMcpApprovalPolicy: "auto",
  });

  await executor(call());
  assert.equal(executions, 1);
  assert.equal(approvals, 0);
  await assert.rejects(executor(call("run_script")), /not approved/);
  assert.equal(executions, 1);
  assert.equal(approvals, 1);

  // Missing projectPath must not be treated as a trusted run even when runId is present.
  await assert.rejects(
    executor({ ...call("call_command"), projectPath: "" }),
    /not approved/,
  );
  assert.equal(executions, 1);
  assert.equal(approvals, 2);
});

test("session executor receives policy only as trusted host options", async () => {
  let received: EngineeringRequestOptions | undefined;
  const rpc: EngineeringRpc = {
    async request<T>(
      _method: EngineeringMethod,
      _params: Record<string, unknown>,
      options?: EngineeringRequestOptions,
    ): Promise<T> {
      received = options;
      return { ok: true } as T;
    },
  };
  const executor = resolveToolExecutor({
    rpc,
    cadMcpApprovalPolicy: "full",
  });
  await executor(call("run_script"));
  assert.equal(received?.cadMcpApprovalPolicy, "full");
  assert.deepEqual(received?.scope, {
    projectPath: "/project",
    workspaceId: "workspace-1",
    threadId: "thread-1",
    runId: "run-1",
  });
});

test("composed agent runs enforce trusted auto, full, and yolo CAD policies", async (t) => {
  for (const [policy, toolName] of [
    ["auto", "call_command"],
    ["full", "run_script"],
    ["yolo", "run_script"],
  ] as const) {
    await t.test(policy, async () => {
      const temporary = await mkdtemp(
        path.join(tmpdir(), "engbench-cad-policy-"),
      );
      const project = path.join(temporary, "project");
      await mkdir(project);
      await writeFile(path.join(project, "spine.yaml"), "schema_version: 1\n");
      const canonicalProject = await realpath(project);
      const model = {
        modelId: "cad-policy-test",
        specificationVersion: "v3",
        doGenerate: async () => {
          throw new Error("custom adapter must be used");
        },
      } as unknown as LanguageModel;
      let generate = 0;
      let approvals = 0;
      let transportCalls = 0;
      const modelAdapter: ModelAdapter = {
        async generate() {
          generate++;
          return generate === 1
            ? {
                text: "",
                toolCalls: [
                  {
                    toolCallId: "cad-call",
                    toolName: "eng_cad_mcp_call_tool",
                    input: {
                      project_path: canonicalProject,
                      tool_name: toolName,
                      arguments: {},
                    },
                  },
                ],
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              }
            : {
                text: "done",
                toolCalls: [],
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
        },
      };
      const rpc: EngineeringRpc = {
        async request<T>(): Promise<T> {
          transportCalls++;
          return { ok: true } as T;
        },
      };
      const host = createEngineeringHost({
        rpc,
        fileRuntime: {
          dataDir: path.join(temporary, "data"),
          resolveModel: () => model,
          modelAdapter,
          cadMcpApprovalPolicy: policy,
          approvalHandler: () => {
            approvals++;
            throw new Error("unexpected CAD approval prompt");
          },
        },
      });
      try {
        const run = await host.hostRpc!.request<{
          status: string;
          error?: string;
        }>("agent.run", { prompt: "Use CAD", projectPath: canonicalProject });
        assert.equal(run.status, "completed", run.error);
        assert.equal(approvals, 0);
        assert.equal(transportCalls, 1);
      } finally {
        await host.close();
        await rm(temporary, { recursive: true, force: true });
      }
    });
  }
});
