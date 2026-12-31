import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EngineeringSession, type EngineeringController } from "@engbench/core";
import {
  PersistentApprovalPort,
  type ApprovalRequestRecord,
} from "../src/approvals/persistent-approval-port";
import { createDisposableTestApprovalHandler } from "../src/runtime/disposable-approval";

function request(
  overrides: Partial<ApprovalRequestRecord> = {},
): ApprovalRequestRecord {
  return {
    version: 1,
    id: "approval_test",
    method: "eng_write_source",
    input: { project_path: "/project", path: "scripts/test.py" },
    projectPath: "/project",
    readOnly: false,
    status: "pending",
    createdAt: 1,
    rev: 1,
    ...overrides,
  };
}

test("disposable E2E approvals are root-confined and hardware always fails closed", async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-disposable-approval-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "root");
  const outside = path.join(directory, "outside");
  const project = path.join(root, "project");
  await Promise.all([
    mkdir(project, { recursive: true }),
    mkdir(outside, { recursive: true }),
  ]);
  const handler = await createDisposableTestApprovalHandler({
    root,
    actor: "E2E-Drone-Test",
  });
  const signal = new AbortController().signal;

  const allowed = await handler(
    request({
      input: { project_path: project, path: "scripts/test.py" },
      projectPath: project,
    }),
    signal,
  );
  assert.equal(allowed?.approved, true);
  assert.equal(allowed?.actor, "E2E-Drone-Test");
  assert.match(allowed?.reason ?? "", /Disposable E2E test only/);

  const missing = path.join(root, "new-project");
  const created = await handler(
    request({
      method: "eng_create_project",
      input: { project_path: missing, name: "test" },
      projectPath: missing,
    }),
    signal,
  );
  assert.equal(
    created?.approved,
    true,
    "A new project below the root may be created",
  );

  const hardware = await handler(
    request({
      method: "eng_execute_hardware",
      input: { project_path: project },
      projectPath: project,
    }),
    signal,
  );
  assert.equal(hardware?.approved, false);
  assert.match(hardware?.reason ?? "", /Hardware actuation/);

  const sibling = await handler(
    request({
      input: { project_path: root + "-sibling" },
      projectPath: root + "-sibling",
    }),
    signal,
  );
  assert.equal(sibling?.approved, false);

  const external = await handler(
    request({
      input: { project_path: outside },
      projectPath: outside,
    }),
    signal,
  );
  assert.equal(external?.approved, false);

  const mismatch = await handler(
    request({
      input: { project_path: outside },
      projectPath: project,
    }),
    signal,
  );
  assert.equal(mismatch?.approved, false);

  const link = path.join(root, "link");
  await symlink(outside, link, "dir");
  const escaped = await handler(
    request({
      input: { project_path: link },
      projectPath: link,
    }),
    signal,
  );
  assert.equal(
    escaped?.approved,
    false,
    "Symlinks cannot escape the disposable root",
  );
});

test("disposable decisions persist at the session boundary and hardware never dispatches", async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-disposable-session-"),
  );
  const root = path.join(directory, "root");
  const project = path.join(root, "project");
  await mkdir(project, { recursive: true });
  const handler = await createDisposableTestApprovalHandler({
    root,
    actor: "E2E-Drone-Test",
  });
  const approvals = new PersistentApprovalPort({
    dataDir: path.join(directory, "data"),
    handler,
    timeoutMs: 1_000,
  });
  t.after(async () => {
    await approvals.close();
    await rm(directory, { recursive: true, force: true });
  });
  const calls: string[] = [];
  const controller = {
    request: async (method: string) => {
      calls.push(method);
      return { ok: true };
    },
  } as unknown as EngineeringController;
  const session = new EngineeringSession(controller, { approvals });

  await session.rpc.request("eng_write_source", {
    project_path: project,
    path: "scripts/test.py",
    content: 'print("test")\n',
  });
  await assert.rejects(
    session.rpc.request("eng_execute_hardware", { project_path: project }),
    /not approved/i,
  );
  assert.deepEqual(calls, ["eng_write_source"]);

  const requests = await approvals.list();
  assert.deepEqual(
    requests.map((record) => [record.method, record.status]),
    [
      ["eng_write_source", "approved"],
      ["eng_execute_hardware", "denied"],
    ],
  );
  const writeDecision = await approvals.getDecision(requests[0]!.id);
  assert.equal(writeDecision?.actor, "E2E-Drone-Test");
  assert.match(writeDecision?.reason ?? "", /not engineering validation/);
});
