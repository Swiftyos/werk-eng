import assert from "node:assert/strict";
import test from "node:test";
import type {
  AgentRunResult,
  ApprovalDecision,
  ApprovalRequest,
  BotInfo,
  BotRoutineClaim,
  BotRoutineConfig,
  BotTriggerMatch,
  ThreadEvent,
} from "@engbench/protocol";
import type {
  MemoryEntryFields,
  MemoryProposal,
  MemoryProposalInput,
} from "@engbench/protocol/host";
import type {
  AgentLoopPort,
  ApprovalAdminPort,
  ApprovalPort,
  BotPort,
  DueBotRoutine,
  HostPorts,
  MemoryApplyInput,
  MemoryPort,
  MemoryRecallOptions,
  MemoryRememberOptions,
  ThreadPort,
} from "../src/host-ports.ts";

const notUsed = async (): Promise<never> => {
  throw new Error("Unexpected call in contract test");
};

const routine: BotRoutineConfig = {
  id: "routine-1",
  prompt: "Check",
  schedule: { kind: "once", at: 10 },
  enabled: true,
  nextRunAt: 10,
  lastRunAt: null,
};

const bot: BotInfo = {
  version: 1,
  id: "bot-1",
  name: "Bot",
  job: "",
  workspaceId: "workspace-1",
  threadId: "thread-1",
  routines: [routine],
  triggers: [],
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
};

const claim: BotRoutineClaim = {
  claimId: "claim-1",
  botId: bot.id,
  threadId: bot.threadId,
  workspaceId: bot.workspaceId,
  routine,
  scheduledFor: 10,
  claimedAt: 11,
  claimExpiresAt: 12,
};

const request: ApprovalRequest = {
  version: 1,
  id: "approval-1",
  method: "eng_build",
  input: { project_path: "/project" },
  projectPath: "/project",
  status: "pending",
  createdAt: 1,
  rev: 1,
  readOnly: false,
};

const decision: ApprovalDecision = {
  version: 1,
  id: "decision-1",
  requestId: request.id,
  approved: true,
  actor: "authenticated-user",
  decidedAt: 2,
  rev: 2,
};

const proposal: MemoryProposal = {
  version: 1,
  id: "proposal-1",
  scope: { kind: "user" },
  change: { kind: "remove", entryId: "memory-1" },
  origin: "agent",
  evidence: [],
  status: "pending",
  createdAt: 1,
  updatedAt: 1,
};

const run: AgentRunResult = {
  version: 1,
  runId: "run-1",
  threadId: "thread-1",
  status: "interrupted",
  createdAt: 1,
  updatedAt: 2,
};

test("legacy minimal host ports remain structurally valid", async () => {
  const due: DueBotRoutine = {
    botId: bot.id,
    threadId: bot.threadId,
    workspaceId: bot.workspaceId,
    routine,
  };
  let remembered = false;
  const memory: MemoryPort = {
    recall: async () => [{ text: "legacy" }],
    list: async () => [],
    remember: async () => {
      remembered = true;
    },
    propose: notUsed,
    apply: notUsed,
    revert: notUsed,
  };
  const bots: BotPort = {
    list: async () => [bot],
    get: async () => bot,
    save: notUsed,
    remove: notUsed,
    tick: async () => [due],
  };
  const approvals: ApprovalPort = { authorize: async () => true };
  const agentLoop: AgentLoopPort = {
    run: notUsed,
    resume: notUsed,
    cancel: notUsed,
  };
  const ports: HostPorts = { memory, bots, approvals, agentLoop };

  await ports.memory!.remember("legacy", "/project");
  assert.equal(remembered, true);
  assert.equal(ports.memory!.listProposals, undefined);
  assert.deepEqual(await ports.bots!.tick(), [due]);
  assert.equal(ports.bots!.acknowledge, undefined);
  assert.equal(ports.agentLoop!.getRun, undefined);
  const abort = new AbortController();
  assert.equal(
    await ports.approvals!.authorize(
      {
        method: "eng_build",
        projectPath: "/project",
        readOnly: false,
        input: { nested: { scope: "preserved" } },
      },
      { signal: abort.signal },
    ),
    true,
  );
});

test("expanded neutral ports accept concrete-style structural supersets", async () => {
  const calls: string[] = [];
  const event: ThreadEvent = {
    version: 1,
    id: "event-1",
    threadId: "thread-1",
    seq: 2,
    turn: 1,
    role: "system",
    content: "event",
    type: "test.event",
    createdAt: 1,
  };
  const threads: ThreadPort = {
    list: notUsed,
    get: notUsed,
    start: notUsed,
    append: notUsed,
    resume: notUsed,
    rewind: notUsed,
    archive: notUsed,
    recover: notUsed,
    appendEvent: async (input) => {
      calls.push("thread:" + input.type);
      return event;
    },
  };
  const memory: MemoryPort = {
    recall: notUsed,
    list: async (input) => {
      calls.push("memory:" + input?.scope?.kind);
      return [];
    },
    remember: notUsed,
    propose: notUsed,
    apply: notUsed,
    revert: notUsed,
    getProposal: async () => proposal,
    listProposals: async () => [proposal],
    decideProposal: async (_proposalId, input) => {
      calls.push("proposal:" + input.actor + ":" + input.expectedRev);
      return {
        proposal: { ...proposal, status: "approved", decision },
        entry: null,
      };
    },
    history: async () => [],
    undo: async (input) => {
      calls.push("undo:" + input.revisionId);
      return null;
    },
  };
  const match: BotTriggerMatch = {
    botId: bot.id,
    threadId: bot.threadId,
    workspaceId: bot.workspaceId,
    trigger: {
      id: "trigger-1",
      event: "run.completed",
      prompt: "Review",
      enabled: true,
      lastFiredAt: null,
    },
    event: { event: "run.completed", at: 20 },
  };
  const bots: BotPort = {
    list: notUsed,
    get: notUsed,
    save: notUsed,
    remove: notUsed,
    tick: async () => [claim],
    acknowledge: async (input) => {
      calls.push("ack:" + input.claimId);
      return true;
    },
    fail: async (input) => {
      calls.push("fail:" + input.claimId);
      return true;
    },
    dispatch: async (input) => {
      calls.push("dispatch:" + input.event);
      return [match];
    },
  };
  const approvals: ApprovalPort = {
    authorize: notUsed,
    list: async () => [request],
    get: async () => request,
  };
  const approvalAdmin: ApprovalAdminPort = {
    request: async () => request,
    decide: async (input) => {
      calls.push("approval:" + input.actor + ":" + input.expectedRev);
      return decision;
    },
  };
  const agentLoop: AgentLoopPort = {
    run: notUsed,
    resume: notUsed,
    cancel: notUsed,
    getRun: async () => run,
    listRuns: async () => [run],
    recoverInterrupted: async (reason) => {
      calls.push("recover:" + reason);
      return [run];
    },
  };
  const ports: HostPorts = {
    threads,
    memory,
    bots,
    approvals,
    approvalAdmin,
    agentLoop,
  };

  assert.equal(
    (
      await ports.threads!.appendEvent!({
        threadId: "thread-1",
        type: "test.event",
        role: "system",
        content: "event",
        turn: 1,
      })
    ).type,
    "test.event",
  );
  await ports.memory!.list({ scope: { kind: "user" } });
  assert.equal(
    (await ports.memory!.getProposal!("proposal-1"))?.id,
    proposal.id,
  );
  assert.equal(
    (await ports.memory!.listProposals!({ status: "pending" })).length,
    1,
  );
  assert.equal(
    (
      await ports.memory!.decideProposal!("proposal-1", {
        approved: true,
        actor: "user",
        expectedRev: 1,
      })
    ).proposal.status,
    "approved",
  );
  assert.deepEqual(await ports.memory!.history!("memory-1"), []);
  assert.equal(
    await ports.memory!.undo!({
      entryId: "memory-1",
      revisionId: "revision-1",
      revision: 1,
      actor: "user",
    }),
    null,
  );
  assert.equal((await ports.bots!.tick())[0]?.claimId, "claim-1");
  assert.equal(
    await ports.bots!.acknowledge!({ claimId: "claim-1", now: 11 }),
    true,
  );
  assert.equal(
    await ports.bots!.fail!({ claimId: "claim-1", error: "retry" }),
    true,
  );
  assert.equal(
    (await ports.bots!.dispatch!({ event: "run.completed", at: 20 }))[0],
    match,
  );
  assert.equal(
    (await ports.approvals!.list!({ status: "pending" }))[0]?.readOnly,
    false,
  );
  assert.equal((await ports.approvals!.get!("approval-1"))?.rev, 1);
  assert.equal(
    (
      await ports.approvalAdmin!.request!({
        method: "eng_build",
        input: {},
        projectPath: "/project",
        readOnly: false,
      })
    ).id,
    request.id,
  );
  assert.equal(
    (
      await ports.approvalAdmin!.decide!({
        requestId: request.id,
        approved: true,
        actor: "authenticated-user",
        expectedRev: 1,
      })
    ).rev,
    2,
  );
  assert.equal(
    (await ports.agentLoop!.getRun!("run-1"))?.status,
    "interrupted",
  );
  assert.equal((await ports.agentLoop!.listRuns!("thread-1")).length, 1);
  assert.equal(
    (await ports.agentLoop!.recoverInterrupted!("crash"))[0]?.runId,
    run.runId,
  );
  assert.deepEqual(calls, [
    "thread:test.event",
    "memory:user",
    "proposal:user:1",
    "undo:revision-1",
    "ack:claim-1",
    "fail:claim-1",
    "dispatch:run.completed",
    "approval:authenticated-user:1",
    "recover:crash",
  ]);
});

test("neutral memory remember, apply, proposal, and recall inputs carry expanded durable fields", async () => {
  let recallOptions: MemoryRecallOptions | undefined;
  let rememberOptions: MemoryRememberOptions | undefined;
  let applyInput: MemoryApplyInput | undefined;
  let proposalInput: MemoryProposalInput | undefined;
  const scope = { kind: "repo", remote: "github.com/Example/Repo" } as const;
  const fields: MemoryEntryFields = {
    scope,
    topic: "release",
    text: "Expanded memory",
    origin: "user",
    details: [{ key: "key", value: "value" }],
    evidence: [{ kind: "run", source: "run-1", runId: "run-1" }],
    confidence: "inferred",
    pinned: true,
    expires: 10_000,
    links: ["mem_related"],
    kind: "goal",
    visibility: "team:core",
    authorId: "author-1",
    sourceUrl: "https://example.com/evidence",
    occurredAt: 1_000,
    supersededBy: "mem_next",
    cues: ["release"],
    when: ["commit", "pr"],
    artifact: { name: "query.sql", body: "select 1" },
    metadata: { retained: true },
  };
  const memory: MemoryPort = {
    recall: async (_query, _projectPath, options) => {
      recallOptions = options;
      return [];
    },
    list: async () => [],
    remember: async (_text, _projectPath, options) => {
      rememberOptions = options;
    },
    propose: async (input) => {
      proposalInput = input;
      return proposal;
    },
    apply: async (input) => {
      applyInput = input;
      return null;
    },
    revert: notUsed,
  };

  await memory.recall("release", "/project", {
    scopes: [
      scope,
      { kind: "group", projectId: "project-a", groupId: "group-a" },
      { kind: "team", teamId: "team-a" },
      { kind: "org", orgId: "org-a" },
    ],
    visibilities: ["team:core"],
    moments: ["commit", "pr"],
    includeStale: false,
  });
  await memory.remember("Expanded memory", "/project", {
    scope,
    confidence: "inferred",
    pinned: true,
    expires: 10_000,
    links: ["mem_related"],
    kind: "goal",
    visibility: "team:core",
    authorId: "author-1",
    sourceUrl: "https://example.com/evidence",
    occurredAt: 1_000,
    supersededBy: "mem_next",
    cues: ["release"],
    when: ["commit", "pr"],
    artifact: { name: "query.sql", body: "select 1" },
  });
  await memory.apply({ scope, actor: "user", change: { kind: "add", fields } });
  await memory.propose({
    scope,
    origin: "tool",
    change: { kind: "add", fields: { ...fields, origin: "tool" } },
  });

  assert.deepEqual(recallOptions?.visibilities, ["team:core"]);
  assert.deepEqual(recallOptions?.moments, ["commit", "pr"]);
  assert.equal(recallOptions?.scopes?.length, 4);
  assert.equal(rememberOptions?.confidence, "inferred");
  assert.deepEqual(rememberOptions?.artifact, {
    name: "query.sql",
    body: "select 1",
  });
  assert.deepEqual(rememberOptions?.when, ["commit", "pr"]);
  assert.equal(applyInput?.change.kind, "add");
  if (applyInput?.change.kind === "add") {
    assert.equal(applyInput.change.fields.visibility, "team:core");
    assert.equal(applyInput.change.fields.supersededBy, "mem_next");
    assert.deepEqual(applyInput.change.fields.artifact, fields.artifact);
  }
  assert.equal(proposalInput?.origin, "tool");
  assert.equal(proposalInput?.change.kind, "add");
  if (proposalInput?.change.kind === "add") {
    assert.equal(proposalInput.change.fields.origin, "tool");
    assert.equal(proposalInput.change.fields.confidence, "inferred");
  }
});
