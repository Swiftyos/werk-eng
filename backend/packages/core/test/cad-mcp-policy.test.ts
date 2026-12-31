import assert from "node:assert/strict";
import test from "node:test";
import {
  EngineeringController,
  EngineeringSession,
  shouldAutoApproveCadMcp,
} from "../src/index.ts";
import type { CadMcpApprovalPolicy, EngineeringRpc } from "@engbench/protocol";

const CALL = { tool_name: "call_command", arguments: { id: "solid.box" } };

test("CAD auto approval requires the direct method and a trusted run", () => {
  assert.equal(
    shouldAutoApproveCadMcp("eng_cad_mcp_call_tool", CALL, "auto", false),
    false,
  );
  assert.equal(
    shouldAutoApproveCadMcp("eng_cad_mcp_call_tool", CALL, "auto", true),
    true,
  );
  assert.equal(shouldAutoApproveCadMcp("eng_build", CALL, "full", true), false);
  assert.equal(
    shouldAutoApproveCadMcp(
      "eng_cad_mcp_call_tool",
      { tool_name: "run_script" },
      "auto",
      true,
    ),
    false,
  );
  assert.equal(
    shouldAutoApproveCadMcp(
      "eng_cad_mcp_call_tool",
      { tool_name: "run_script" },
      "full",
      true,
    ),
    true,
  );
  assert.equal(
    shouldAutoApproveCadMcp("eng_cad_mcp_call_tool", CALL, "yolo", true),
    true,
  );
  assert.throws(() =>
    shouldAutoApproveCadMcp(
      "eng_cad_mcp_call_tool",
      CALL,
      "invalid" as CadMcpApprovalPolicy,
      true,
    ),
  );
});

test("host-only agent RPC applies auto and full CAD policies", async () => {
  let dispatches = 0;
  let approvals = 0;
  const rpc: EngineeringRpc = {
    async request<T>(): Promise<T> {
      dispatches += 1;
      return { ok: true } as T;
    },
  };
  const session = new EngineeringSession(new EngineeringController(rpc), {
    approvals: {
      async authorize() {
        approvals += 1;
        return false;
      },
    },
  });
  const params = { project_path: "/project", ...CALL };

  const result = await session.agentRpc.request(
    "eng_cad_mcp_call_tool",
    params,
    {
      scope: { projectPath: "/project", runId: "run-1" },
      cadMcpApprovalPolicy: "auto",
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(dispatches, 1);
  assert.equal(approvals, 0);

  await assert.rejects(
    session.agentRpc.request("eng_cad_mcp_call_tool", params, {
      cadMcpApprovalPolicy: "full",
    }),
    /not approved/,
  );
  await assert.rejects(
    session.agentRpc.request(
      "eng_cad_mcp_call_tool",
      { ...params, tool_name: "run_script" },
      {
        scope: { projectPath: "/project", runId: "run-1" },
        cadMcpApprovalPolicy: "auto",
      },
    ),
    /not approved/,
  );
  assert.equal(dispatches, 1);
  assert.equal(approvals, 2);

  await session.agentRpc.request(
    "eng_cad_mcp_call_tool",
    { ...params, tool_name: "run_script" },
    {
      scope: { projectPath: "/project", runId: "run-1" },
      cadMcpApprovalPolicy: "full",
    },
  );
  assert.equal(dispatches, 2);
  assert.equal(approvals, 2);
});

test("public RPC strips forged run scope and CAD approval policy", async () => {
  let dispatches = 0;
  let approvals = 0;
  const rpc: EngineeringRpc = {
    async request<T>(): Promise<T> {
      dispatches++;
      return { ok: true } as T;
    },
  };
  const session = new EngineeringSession(new EngineeringController(rpc), {
    approvals: {
      async authorize() {
        approvals++;
        return false;
      },
    },
  });

  await assert.rejects(
    session.rpc.request(
      "eng_cad_mcp_call_tool",
      { project_path: "/project", ...CALL },
      {
        scope: { projectPath: "/project", runId: "forged-run" },
        cadMcpApprovalPolicy: "full",
        onDispatch: () => {
          throw new Error("public dispatch hook must be stripped");
        },
      },
    ),
    /not approved/,
  );
  assert.equal(dispatches, 0);
  assert.equal(approvals, 1);
});
