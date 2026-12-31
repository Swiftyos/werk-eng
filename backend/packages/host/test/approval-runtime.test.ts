import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EngineeringController,
  EngineeringSession,
  type ApprovalAction,
} from "@engbench/core";
import type {
  ApprovalRequest,
  EngineeringMethod,
  EngineeringRpc,
} from "@engbench/protocol";
import {
  APPROVAL_COLLECTIONS,
  ApprovalClosedError,
  ApprovalConflictError,
  PersistentApprovalPort,
} from "../src/approvals/index.ts";
import { MemoryDataBackend, RevConflict } from "../src/storage/index.ts";

function action(overrides: Partial<ApprovalAction> = {}): ApprovalAction {
  return {
    method: "eng_build",
    projectPath: "/work/project",
    readOnly: false,
    workspaceId: "workspace-1",
    threadId: "thread-1",
    runId: "run-1",
    input: { project_path: "/work/project", value: 1 },
    ...overrides,
  };
}

function requestInput(value: ApprovalAction) {
  return {
    method: value.method,
    input: value.input!,
    projectPath: value.projectPath,
    workspaceId: value.workspaceId,
    threadId: value.threadId,
    runId: value.runId,
    readOnly: value.readOnly,
  };
}

function mutableClock(start = 1000) {
  let value = start;
  return {
    now: () => value,
    set(next: number) {
      value = next;
    },
  };
}

test("missing handler and omitted input fail closed without creating a card", async (t) => {
  const backend = new MemoryDataBackend();
  const port = new PersistentApprovalPort({ backend, now: () => 1000 });
  t.after(() => port.close());
  assert.equal(await port.authorize(action()), false);
  assert.equal(await port.authorize(action({ input: undefined })), false);
  assert.deepEqual(await port.list(), []);
  assert.equal(backend.writes, 0);

  let calls = 0;
  const interactive = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => {
      calls++;
      return { approved: true };
    },
  });
  t.after(() => interactive.close());
  assert.equal(
    await interactive.authorize(action({ input: undefined })),
    false,
  );
  assert.equal(
    calls,
    0,
    "an omitted input must not be approved as an empty object",
  );

  const persistedBackend = new MemoryDataBackend();
  const persisted = new PersistentApprovalPort({
    backend: persistedBackend,
    now: () => 1000,
  });
  t.after(() => persisted.close());
  const oldRequest = await persisted.request(requestInput(action()));
  await persisted.decide({ requestId: oldRequest.id, approved: true });
  assert.equal(
    await persisted.authorize(action()),
    false,
    "a persisted card is not a handler-less authorization policy",
  );
});

test("explicit approval allows only the exact canonical action and persists version 1 records", async (t) => {
  const backend = new MemoryDataBackend();
  const clock = mutableClock();
  const interactive = new PersistentApprovalPort({
    backend,
    now: clock.now,
    handler: (request) => ({
      approved: true,
      actor: "operator-1",
      reason: "Checked exact build input",
      requestId: request.id,
    }),
  });
  t.after(() => interactive.close());
  const original = action({ input: { value: 1, nested: { b: 2, a: 1 } } });
  assert.equal(await interactive.authorize(original), true);

  const requests = await interactive.list();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].version, 1);
  assert.equal(requests[0].status, "approved");
  assert.equal(requests[0].rev, 2);
  assert.match(requests[0].id, /^approval_[A-Za-z0-9-]+$/);
  const decision = await interactive.getDecision(requests[0].id);
  assert.equal(decision?.version, 1);
  assert.equal(decision?.approved, true);
  assert.equal(decision?.actor, "operator-1");
  assert.match(decision!.id, /^decision_/);

  const handlerlessView = new PersistentApprovalPort({
    backend,
    now: clock.now,
  });
  t.after(() => handlerlessView.close());
  assert.equal(await handlerlessView.authorize(original), false);

  const reopenedView = new PersistentApprovalPort({
    backend,
    now: clock.now,
    handler: () => {
      throw new Error("wrong scope reached the interactive handler");
    },
  });
  t.after(() => reopenedView.close());
  assert.equal(
    await reopenedView.authorize(
      action({
        ...original,
        input: { nested: { a: 1, b: 2 }, value: 1 },
      }),
    ),
    true,
    "JSON object key order is not a scope change",
  );
  assert.equal(
    await reopenedView.authorize(action({ ...original, input: { value: 2 } })),
    false,
  );
  assert.equal(
    await reopenedView.authorize(
      action({ ...original, projectPath: "/work/other" }),
    ),
    false,
  );
  assert.equal(
    await reopenedView.authorize(
      action({ ...original, workspaceId: "workspace-2" }),
    ),
    false,
  );
  assert.equal(
    await reopenedView.authorize(action({ ...original, method: "eng_run" })),
    false,
  );
});

test("authorizeHuman reuses one exact decision and preserves authenticated identity", async (t) => {
  let handlerCalls = 0;
  const port = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: (request) => {
      handlerCalls++;
      return {
        approved: true,
        actor: "operator-1",
        reason: "Checked hardware safety limits",
        requestId: request.id,
      };
    },
  });
  t.after(() => port.close());
  const hardware = action({
    method: "eng_execute_hardware",
    input: {
      project_path: "/work/project",
      equipment_id: "psu-1",
      operation: "enable_output",
    },
  });
  assert.equal(await port.authorize(hardware), true);
  assert.deepEqual(await port.authorizeHuman(hardware), {
    approved: true,
    approver: "operator-1",
    reason: "Checked hardware safety limits",
    approved_at: new Date(1000).toISOString(),
  });
  assert.equal(
    handlerCalls,
    1,
    "the human check must reuse the generic approval card",
  );
  assert.equal((await port.list()).length, 1);

  let anonymousCalls = 0;
  const anonymous = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => {
      anonymousCalls++;
      return { approved: true };
    },
  });
  t.after(() => anonymous.close());
  assert.equal(
    await anonymous.authorizeHuman(hardware),
    undefined,
    "missing identity fails closed",
  );
  assert.equal(
    await anonymous.authorize(hardware),
    true,
    "generic approval remains compatible",
  );
  assert.equal(anonymousCalls, 1);

  const revised = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => ({
      approved: true,
      actor: "operator-2",
      reason: "Approved different input",
      revisedInput: { project_path: "/work/project", equipment_id: "psu-2" },
    }),
  });
  t.after(() => revised.close());
  assert.equal(
    await revised.authorizeHuman(hardware),
    undefined,
    "revisedInput must exactly match",
  );
  assert.equal((await revised.list()).length, 1);
});

test("denial, handler error, timeout, and abort all deny and leave audit records", async (t) => {
  const denial = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => ({
      approved: false,
      actor: "operator-2",
      reason: "Not safe",
    }),
  });
  t.after(() => denial.close());
  assert.equal(await denial.authorize(action()), false);
  assert.equal((await denial.list())[0].status, "denied");
  assert.equal(
    (await denial.getDecision((await denial.list())[0].id))?.reason,
    "Not safe",
  );

  const failure = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => {
      throw new Error("private handler detail");
    },
  });
  t.after(() => failure.close());
  assert.equal(await failure.authorize(action()), false);
  const failedRequest = (await failure.list())[0];
  assert.equal(failedRequest.status, "denied");
  const failedDecision = await failure.getDecision(failedRequest.id);
  assert.equal(failedDecision?.actor, "system");
  assert.equal(failedDecision?.reason, "Approval handler failed.");
  assert.ok(!failedDecision?.reason?.includes("private handler detail"));

  const timeout = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    timeoutMs: 10,
    handler: () => new Promise<void>(() => {}),
  });
  t.after(() => timeout.close());
  assert.equal(await timeout.authorize(action()), false);
  const timedOut = (await timeout.list())[0];
  assert.equal(timedOut.status, "denied");
  assert.equal(
    (await timeout.getDecision(timedOut.id))?.reason,
    "Approval wait timed out.",
  );

  const aborted = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    timeoutMs: 1000,
    handler: () => new Promise<void>(() => {}),
  });
  t.after(() => aborted.close());
  const controller = new AbortController();
  const waiting = aborted.authorize(action(), { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("caller cancelled")), 5);
  assert.equal(await waiting, false);
  const abortedRequest = (await aborted.list())[0];
  assert.equal(abortedRequest.status, "denied");
  assert.equal(
    (await aborted.getDecision(abortedRequest.id))?.reason,
    "Approval wait was aborted.",
  );
});

test("external decide atomically wakes an authorize waiter", async (t) => {
  const backend = new MemoryDataBackend();
  let showCard: ((request: { id: string }) => void) | undefined;
  const card = new Promise<{ id: string }>((resolve) => {
    showCard = resolve;
  });
  const interactive = new PersistentApprovalPort({
    backend,
    now: () => 1000,
    timeoutMs: 1000,
    handler: (request) => {
      showCard!(request);
    },
  });
  t.after(() => interactive.close());
  const waiting = interactive.authorize(action());
  const request = await card;
  const decision = await interactive.decide({
    requestId: request.id,
    approved: true,
    actor: "operator-3",
    expectedRev: 1,
  });
  assert.equal(decision.approved, true);
  assert.equal(await waiting, true);
  assert.equal((await interactive.get(request.id))?.status, "approved");
});

test("expiry is persisted, pending queries remove it, and late or duplicate decisions conflict", async (t) => {
  const clock = mutableClock();
  const backend = new MemoryDataBackend();
  const port = new PersistentApprovalPort({ backend, now: clock.now });
  t.after(() => port.close());
  const request = await port.request({
    ...requestInput(action()),
    expiresAt: 1100,
  });
  assert.deepEqual(
    (await port.listPending()).map((item) => item.id),
    [request.id],
  );
  clock.set(1100);
  await assert.rejects(
    port.decide({ requestId: request.id, approved: true, expectedRev: 1 }),
    ApprovalConflictError,
  );
  assert.equal((await port.get(request.id))?.status, "expired");
  assert.equal((await port.get(request.id))?.decidedAt, 1100);
  assert.deepEqual(await port.listPending(), []);
  const expiryDecision = await port.getDecision(request.id);
  assert.equal(expiryDecision?.approved, false);
  assert.equal(expiryDecision?.actor, "system");
  await assert.rejects(
    port.decide({ requestId: request.id, approved: false }),
    /already decided|expired/,
  );
  assert.equal((await backend.load(APPROVAL_COLLECTIONS.decisions)).length, 1);
});

test("duplicate decisions conflict and expectedRev protects a pending request", async (t) => {
  const backend = new MemoryDataBackend();
  const port = new PersistentApprovalPort({ backend, now: () => 1000 });
  t.after(() => port.close());
  const request = await port.request(requestInput(action()));
  await assert.rejects(
    port.decide({ requestId: request.id, approved: true, expectedRev: 2 }),
    RevConflict,
  );
  assert.equal((await port.get(request.id))?.status, "pending");
  await port.decide({ requestId: request.id, approved: true, expectedRev: 1 });
  await assert.rejects(
    port.decide({ requestId: request.id, approved: false, expectedRev: 1 }),
    ApprovalConflictError,
  );
  assert.equal((await backend.load(APPROVAL_COLLECTIONS.decisions)).length, 1);
  assert.equal((await port.get(request.id))?.rev, 2);
});

test("concurrent duplicate decisions have one winner and one atomic conflict", async (t) => {
  const backend = new MemoryDataBackend();
  const first = new PersistentApprovalPort({ backend, now: () => 1000 });
  const second = new PersistentApprovalPort({ backend, now: () => 1000 });
  t.after(() => first.close());
  t.after(() => second.close());
  const request = await first.request(requestInput(action()));
  const results = await Promise.allSettled([
    first.decide({ requestId: request.id, approved: true, expectedRev: 1 }),
    second.decide({ requestId: request.id, approved: false, expectedRev: 1 }),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    1,
  );
  assert.equal((await backend.load(APPROVAL_COLLECTIONS.decisions)).length, 1);
  assert.equal((await first.get(request.id))?.rev, 2);
});

test("requests, decisions, pending lists, and exact authorization survive file reopen", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "engbench-approvals-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const clock = mutableClock();
  const first = new PersistentApprovalPort({ dataDir, now: clock.now });
  const original = action();
  const request = await first.request({
    ...requestInput(original),
    expiresAt: 2000,
  });
  const pending = await first.request({
    ...requestInput(action({ method: "eng_run" })),
    expiresAt: 2000,
  });
  await first.decide({
    requestId: request.id,
    approved: true,
    actor: "operator-4",
    expectedRev: 1,
  });
  assert.deepEqual(
    (await first.listPending()).map((item) => item.id),
    [pending.id],
  );
  await first.flush();
  await first.close();

  const reopened = new PersistentApprovalPort({
    dataDir,
    now: clock.now,
    handler: () => {
      throw new Error("unexpected new card after reopen");
    },
  });
  t.after(() => reopened.close());
  assert.equal((await reopened.get(request.id))?.status, "approved");
  assert.equal((await reopened.getDecision(request.id))?.actor, "operator-4");
  assert.deepEqual(
    (await reopened.listPending()).map((item) => item.id),
    [pending.id],
  );
  assert.equal(
    (await reopened.list({ projectPath: "/work/project" })).length,
    2,
  );
  assert.equal(await reopened.authorize(original), true);
  assert.equal(
    await reopened.authorize(action({ input: { value: 99 } })),
    false,
  );
});

test("full ApprovalPort request returns a revised decision only to its explicit caller", async (t) => {
  const port = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    timeoutMs: 1000,
  });
  t.after(() => port.close());
  let showCard: ((request: { id: string }) => void) | undefined;
  const card = new Promise<{ id: string }>((resolve) => {
    showCard = resolve;
  });
  const interactive = new PersistentApprovalPort({
    backend: port.backend,
    now: () => 1000,
    timeoutMs: 1000,
    handler: (request) => {
      showCard!(request);
    },
  });
  t.after(() => interactive.close());
  const full: ApprovalRequest = {
    version: 1,
    id: "approval-full-request",
    method: "eng_update_node",
    input: { project_path: "/work/project", value: 1 },
    projectPath: "/work/project",
    status: "pending",
    createdAt: 1000,
    expiresAt: 2000,
  };
  const waiting = interactive.request(full);
  const request = await card;
  await interactive.decide({
    requestId: request.id,
    approved: true,
    actor: "operator-reviser",
    revisedInput: { project_path: "/work/project", value: 2 },
  });
  const returned = await waiting;
  assert.deepEqual(returned.revisedInput, {
    project_path: "/work/project",
    value: 2,
  });
  assert.deepEqual((await interactive.get(request.id))?.input, {
    project_path: "/work/project",
    value: 1,
  });
});

test("revised input is evidence only and never authorizes the original parameters", async (t) => {
  const backend = new MemoryDataBackend();
  const port = new PersistentApprovalPort({
    backend,
    now: () => 1000,
    handler: () => ({
      approved: true,
      actor: "operator-5",
      revisedInput: { project_path: "/work/project", value: 2 },
    }),
  });
  t.after(() => port.close());
  assert.equal(await port.authorize(action()), false);
  const request = (await port.list())[0];
  assert.equal(request.status, "approved");
  assert.deepEqual(request.input, { project_path: "/work/project", value: 1 });
  const decision = await port.getDecision(request.id);
  assert.deepEqual(decision?.revisedInput, {
    project_path: "/work/project",
    value: 2,
  });

  const noHandler = new PersistentApprovalPort({ backend, now: () => 1000 });
  t.after(() => noHandler.close());
  assert.equal(await noHandler.authorize(action()), false);
  assert.equal(
    await noHandler.authorize(
      action({
        input: { project_path: "/work/project", value: 2 },
      }),
    ),
    false,
    "the caller must explicitly submit and approve the revised scope",
  );
});

test("read-only bypass is opt-in and creates no card", async (t) => {
  const normal = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
  });
  t.after(() => normal.close());
  assert.equal(
    await normal.authorize(action({ readOnly: true, method: "eng_inspect" })),
    false,
  );

  const backend = new MemoryDataBackend();
  const readOnly = new PersistentApprovalPort({
    backend,
    now: () => 1000,
    allowReadOnly: true,
  });
  t.after(() => readOnly.close());
  assert.equal(
    await readOnly.authorize(action({ readOnly: true, method: "eng_inspect" })),
    true,
  );
  assert.equal(await readOnly.authorize(action()), false);
  assert.deepEqual(await readOnly.list(), []);
  assert.equal(backend.writes, 0);
});

test("validation rejects unsafe fields and non-JSON input without writes", async (t) => {
  const backend = new MemoryDataBackend();
  const port = new PersistentApprovalPort({ backend, now: () => 1000 });
  t.after(() => port.close());
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const invalid: Promise<unknown>[] = [
    port.request({ ...requestInput(action()), method: "bad method" }),
    port.request({ ...requestInput(action()), projectPath: "" }),
    port.request({ ...requestInput(action()), workspaceId: "../escape" }),
    port.request({ ...requestInput(action()), threadId: "bad/thread" }),
    port.request({ ...requestInput(action()), runId: "bad\run" }),
    port.request({ ...requestInput(action()), input: cyclic }),
    port.request({ ...requestInput(action()), input: { value: Number.NaN } }),
  ];
  for (const promise of invalid) await assert.rejects(promise, TypeError);
  assert.equal(backend.writes, 0);
  assert.deepEqual(await port.list(), []);
});

test("core session sends the exact write input for approval", async (t) => {
  let transportCalls = 0;
  let handlerCalls = 0;
  const rpc: EngineeringRpc = {
    async request<T>(_method: EngineeringMethod): Promise<T> {
      transportCalls++;
      return {} as T;
    },
  };
  const approvals = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => {
      handlerCalls++;
      return { approved: true };
    },
  });
  t.after(() => approvals.close());
  const session = new EngineeringSession(new EngineeringController(rpc), {
    approvals,
  });
  await session.dispatch("eng_build", "/work/project", { value: 1 });
  assert.equal(transportCalls, 1);
  assert.equal(handlerCalls, 1);
  const requests = await approvals.list();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.status, "approved");
  assert.deepEqual(requests[0]?.input, {
    project_path: "/work/project",
    value: 1,
  });
});

test("core hardware session reuses one persistent decision for trusted dispatch", async (t) => {
  let handlerCalls = 0;
  const sent: Record<string, unknown>[] = [];
  const rpc: EngineeringRpc = {
    async request<T>(
      _method: EngineeringMethod,
      params: Record<string, unknown>,
    ): Promise<T> {
      sent.push(structuredClone(params));
      return {} as T;
    },
  };
  const approvals = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: (request) => {
      handlerCalls++;
      return {
        approved: true,
        actor: "operator-1",
        reason: "Safe to energize",
        requestId: request.id,
      };
    },
  });
  t.after(() => approvals.close());
  const session = new EngineeringSession(new EngineeringController(rpc), {
    approvals,
  });
  const input = {
    workshop_path: "/work/workshop.yaml",
    equipment_id: "psu-1",
    operation: "enable_output",
  };
  await session.dispatch("eng_execute_hardware", "/work/project", input);
  const expectedInput = { project_path: "/work/project", ...input };
  assert.equal(handlerCalls, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    ...expectedInput,
    approval: {
      approved: true,
      approver: "operator-1",
      reason: "Safe to energize",
      approved_at: new Date(1000).toISOString(),
    },
  });
  const requests = await approvals.list();
  assert.equal(
    requests.length,
    1,
    "authorizeHuman must not open a second card",
  );
  assert.deepEqual(requests[0].input, expectedInput);
  assert.equal("approval" in requests[0].input, false);
});

test("flush and close settle the port and later router operations fail closed", async (t) => {
  const port = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
  });
  await port.request(requestInput(action()));
  await port.flush();
  await port.close();
  t.after(() => port.close());
  await assert.rejects(port.list(), ApprovalClosedError);
  assert.equal(await port.authorize(action()), false);
  const closedDetailed = await port.authorizeDetailed(action());
  assert.equal(closedDetailed.allowed, false);
  if (!closedDetailed.allowed) assert.equal(closedDetailed.code, "port_closed");
  await port.flush();
});

test("authorizeDetailed and EngineeringSession surface structured approval failure reasons", async (t) => {
  const rpc: EngineeringRpc = {
    async request<T>(): Promise<T> {
      return {} as T;
    },
  };
  const baseInput = { project_path: "/work/project" };

  // 1. denied with human reason
  const deniedPort = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => ({
      approved: false,
      actor: "operator-1",
      reason: "Wall thickness below minimum",
    }),
  });
  t.after(() => deniedPort.close());
  const deniedSession = new EngineeringSession(new EngineeringController(rpc), {
    approvals: deniedPort,
  });
  await assert.rejects(
    deniedSession.dispatch("eng_build", "/work/project", baseInput),
    /was not approved \(denied\): Wall thickness below minimum.*Adjust the tool arguments or ask the user/,
  );

  // 2. denied due to mismatched revisedInput
  const revisedPort = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => ({
      approved: true,
      actor: "operator-1",
      reason: "Use safer voltage",
      revisedInput: { project_path: "/work/project", adapter: "alt" },
    }),
  });
  t.after(() => revisedPort.close());
  const revisedSession = new EngineeringSession(
    new EngineeringController(rpc),
    {
      approvals: revisedPort,
    },
  );
  await assert.rejects(
    revisedSession.dispatch("eng_run", "/work/project", {
      adapter: "geometry_check",
    }),
    /revisedInput/,
  );

  // 3. timeout
  const timeoutPort = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    timeoutMs: 30,
    defaultTtlMs: 60_000,
    handler: () => undefined,
  });
  t.after(() => timeoutPort.close());
  const timeoutSession = new EngineeringSession(
    new EngineeringController(rpc),
    {
      approvals: timeoutPort,
    },
  );
  await assert.rejects(
    timeoutSession.dispatch("eng_build", "/work/project", baseInput),
    /timed out waiting for a decision/,
  );

  // 4. no_handler
  const noHandlerPort = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
  });
  t.after(() => noHandlerPort.close());
  const noHandlerSession = new EngineeringSession(
    new EngineeringController(rpc),
    { approvals: noHandlerPort },
  );
  await assert.rejects(
    noHandlerSession.dispatch("eng_build", "/work/project", baseInput),
    /no approval handler is configured/,
  );

  // 5. invalid_input (e.g. non-finite number)
  const invalidDetailed = await deniedPort.authorizeDetailed(
    action({ input: { bad: Number.NaN } }),
  );
  assert.equal(invalidDetailed.allowed, false);
  if (!invalidDetailed.allowed) {
    assert.equal(invalidDetailed.code, "invalid_input");
    assert.ok(invalidDetailed.reason && invalidDetailed.reason.length > 0);
  }

  // 6. missing_human_metadata on hardware execution (single prompt)
  let hwCalls = 0;
  const missingMetaPort = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    timeoutMs: 50,
    defaultTtlMs: 60_000,
    handler: () => {
      hwCalls++;
      return { approved: true };
    },
  });
  t.after(() => missingMetaPort.close());
  const hwSession = new EngineeringSession(new EngineeringController(rpc), {
    approvals: missingMetaPort,
  });
  await assert.rejects(
    hwSession.dispatch("eng_execute_hardware", "/work/project", {
      workshop_path: "/work/workshop.yaml",
      equipment_id: "psu-1",
      operation: "enable_output",
    }),
    /valid explicit human approval is required/,
  );
  assert.equal(hwCalls, 1, "hardware approval must not double-prompt");

  // 7. handler_error
  const errorPort = new PersistentApprovalPort({
    backend: new MemoryDataBackend(),
    now: () => 1000,
    handler: () => {
      throw new Error("UI bridge disconnected");
    },
  });
  t.after(() => errorPort.close());
  const errorSession = new EngineeringSession(new EngineeringController(rpc), {
    approvals: errorPort,
  });
  await assert.rejects(
    errorSession.dispatch("eng_build", "/work/project", baseInput),
    /approval handler failed: UI bridge disconnected/,
  );
});
