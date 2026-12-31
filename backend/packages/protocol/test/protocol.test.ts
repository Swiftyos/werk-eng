import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_RUN_STATUSES,
  canonicalMemoryRepoRemote,
  ENGINEERING_METHODS,
  HOST_METHODS,
  HOST_PROTOCOL_VERSION,
  MEMORY_GOAL_TTL_MS,
  MEMORY_MOMENTS,
  memoryScopeKey,
  NODE_KINDS,
  THREAD_ROLES,
} from "../src/index.ts";
import type {
  AgentRunResult,
  ApprovalDecision,
  ApprovalRequest,
  BotInfo,
  BotRoutineClaim,
  BotTriggerMatch,
  EngineeringRpc,
  MemoryProposalDecisionResult,
  ThreadEvent,
  ThreadMessage,
  WorkspaceInfo,
} from "../src/index.ts";
import type { MemoryEntry } from "../src/host.ts";

test("protocol exposes every spine scale and engineering RPC method", () => {
  assert.deepEqual(NODE_KINDS, [
    "part",
    "assembly",
    "system",
    "workcell",
    "line",
    "plant",
  ]);
  assert.ok(ENGINEERING_METHODS.includes("eng_run"));
  assert.ok(ENGINEERING_METHODS.includes("eng_update_node"));
  assert.ok(ENGINEERING_METHODS.includes("eng_probe_adapters"));
});

test("engineering RPC abort options preserve two-argument implementations", async () => {
  const abort = new AbortController();
  const legacy: EngineeringRpc = {
    async request<T>(): Promise<T> {
      return { legacy: true } as T;
    },
  };
  assert.deepEqual(
    await legacy.request(
      "eng_inspect",
      { project_path: "/project" },
      { signal: abort.signal },
    ),
    { legacy: true },
  );
});

test("host RPC is versioned, complete, and separate from engineering RPC", () => {
  assert.equal(HOST_PROTOCOL_VERSION, 1);
  assert.equal(new Set(HOST_METHODS).size, HOST_METHODS.length);
  const required = [
    "workspace.list",
    "workspace.open",
    "workspace.register",
    "workspace.update",
    "worktree.create",
    "worktree.remove",
    "thread.list",
    "thread.get",
    "thread.start",
    "thread.append",
    "thread.appendEvent",
    "thread.resume",
    "thread.rewind",
    "thread.fork",
    "thread.archive",
    "thread.recover",
    "memory.recall",
    "memory.list",
    "memory.remember",
    "memory.propose",
    "memory.listProposals",
    "memory.getProposal",
    "memory.decideProposal",
    "memory.apply",
    "memory.revert",
    "memory.history",
    "memory.undo",
    "bot.list",
    "bot.get",
    "bot.save",
    "bot.remove",
    "bot.tick",
    "bot.acknowledge",
    "bot.fail",
    "bot.dispatch",
    "approval.request",
    "approval.list",
    "approval.get",
    "approval.decide",
    "agent.run",
    "agent.resume",
    "agent.steer",
    "agent.cancel",
    "agent.get",
    "agent.list",
    "agent.recover",
  ] as const;
  assert.deepEqual([...HOST_METHODS], [...required]);
  assert.ok(
    HOST_METHODS.every(
      (method) => !(ENGINEERING_METHODS as readonly string[]).includes(method),
    ),
  );
  assert.ok(AGENT_RUN_STATUSES.includes("interrupted"));
  assert.deepEqual(THREAD_ROLES, ["user", "assistant", "system", "tool"]);
});

test("persisted host contracts carry sequencing, provenance, and ownership", () => {
  const workspace: WorkspaceInfo = {
    version: HOST_PROTOCOL_VERSION,
    id: "workspace-1",
    name: "Example",
    root: "/example",
    createdAt: 1,
    updatedAt: 1,
  };
  const message: ThreadMessage = {
    version: HOST_PROTOCOL_VERSION,
    id: "message-1",
    threadId: "thread-1",
    seq: 1,
    turn: 1,
    role: "user",
    content: "Inspect this project",
    createdAt: 1,
  };
  const event: ThreadEvent = {
    ...message,
    id: "event-2",
    seq: 2,
    role: "tool",
    type: "tool.finished",
    toolCall: { id: "call-1", name: "eng_inspect" },
    toolResult: { callId: "call-1", ok: true, output: { valid: true } },
  };
  const memory: MemoryEntry = {
    version: HOST_PROTOCOL_VERSION,
    id: "memory-1",
    scope: { kind: "project", projectId: workspace.id },
    topic: "verification",
    text: "The geometry check passed",
    details: [],
    evidence: [{ kind: "run", source: "run-1", runId: "run-1" }],
    origin: "tool",
    createdAt: 2,
    updatedAt: 2,
    revision: 1,
    status: "active",
  };
  const bot: BotInfo = {
    version: HOST_PROTOCOL_VERSION,
    id: "bot-1",
    name: "Checker",
    job: "Check verification evidence",
    workspaceId: workspace.id,
    threadId: message.threadId,
    routines: [],
    triggers: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const decision: ApprovalDecision = {
    version: HOST_PROTOCOL_VERSION,
    requestId: "approval-1",
    approved: true,
    decidedAt: 3,
  };
  const run: AgentRunResult = {
    version: HOST_PROTOCOL_VERSION,
    runId: "run-1",
    threadId: message.threadId,
    status: "completed",
    output: "Done",
    createdAt: 1,
    updatedAt: 3,
  };

  assert.equal(event.seq, message.seq + 1);
  assert.equal(memory.evidence[0].runId, run.runId);
  assert.equal(bot.threadId, run.threadId);
  assert.equal(decision.approved, true);
});

test("host wire additions retain camelCase claims and authenticated decision metadata", () => {
  const routine = {
    id: "routine-1",
    prompt: "Check evidence",
    schedule: { kind: "once", at: 10 },
    enabled: true,
    nextRunAt: 10,
    lastRunAt: null,
  } as const;
  const claim: BotRoutineClaim = {
    claimId: "claim-1",
    botId: "bot-1",
    threadId: "thread-1",
    workspaceId: "workspace-1",
    routine,
    scheduledFor: 10,
    claimedAt: 11,
    claimExpiresAt: 12,
  };
  const match: BotTriggerMatch = {
    botId: claim.botId,
    threadId: claim.threadId,
    workspaceId: claim.workspaceId,
    trigger: {
      id: "trigger-1",
      event: "run.completed",
      prompt: "Review",
      enabled: true,
      lastFiredAt: null,
    },
    event: { event: "run.completed", at: 13, fields: { status: "passed" } },
  };
  const request: ApprovalRequest = {
    version: HOST_PROTOCOL_VERSION,
    id: "approval-1",
    method: "eng_build",
    input: { project_path: "/example" },
    projectPath: "/example",
    status: "pending",
    createdAt: 1,
    rev: 4,
    readOnly: false,
  };
  const authenticated: ApprovalDecision = {
    version: HOST_PROTOCOL_VERSION,
    id: "decision-1",
    requestId: request.id,
    approved: true,
    actor: "authenticated-user",
    decidedAt: 2,
    rev: 5,
  };
  const proposal: MemoryProposalDecisionResult = {
    proposal: {
      version: HOST_PROTOCOL_VERSION,
      id: "proposal-1",
      scope: { kind: "user" },
      change: { kind: "remove", entryId: "memory-1" },
      origin: "agent",
      evidence: [],
      status: "approved",
      createdAt: 1,
      updatedAt: 2,
      decision: authenticated,
    },
    entry: null,
  };

  assert.equal(claim.claimId, "claim-1");
  assert.equal("claim_id" in claim, false);
  assert.equal(match.event.at, 13);
  assert.equal(request.projectPath, "/example");
  assert.equal(request.readOnly, false);
  assert.equal(proposal.proposal.decision?.actor, "authenticated-user");
  assert.equal(proposal.proposal.decision?.rev, 5);
});

test("memory scope keys cover every tenant and resist delimiter collisions", () => {
  const scopes = [
    { kind: "user" },
    { kind: "repo", remote: "https://GitHub.com/Example/Repo.git" },
    { kind: "workspace", workspaceId: "project-a" },
    { kind: "group", workspaceId: "project-a", groupId: "group-a" },
    { kind: "system", name: "build-system" },
    { kind: "team", teamId: "team-a" },
    { kind: "org", orgId: "org-a" },
  ] as const;
  assert.equal(new Set(scopes.map(memoryScopeKey)).size, scopes.length);
  assert.equal(memoryScopeKey(scopes[2]), "workspace:project-a");
  assert.equal(memoryScopeKey(scopes[3]), "group:project-a:group-a");
  assert.equal(
    memoryScopeKey(scopes[1]),
    memoryScopeKey({ kind: "repo", remote: "git@github.com:Example/Repo.git" }),
  );
  assert.equal(
    canonicalMemoryRepoRemote(scopes[1].remote),
    "github.com/Example/Repo",
  );
  assert.notEqual(
    memoryScopeKey({ kind: "group", workspaceId: "a:b", groupId: "c" }),
    memoryScopeKey({ kind: "group", workspaceId: "a", groupId: "b:c" }),
  );
  assert.notEqual(
    memoryScopeKey({ kind: "workspace", workspaceId: "team:a" }),
    memoryScopeKey({ kind: "team", teamId: "team:a" }),
  );
});

test("durable memory wire fields retain Werk entry semantics", () => {
  const entry: MemoryEntry = {
    version: HOST_PROTOCOL_VERSION,
    id: "mem_expanded",
    scope: { kind: "group", projectId: "project-a", groupId: "group-a" },
    topic: "release",
    text: "Check the preview before release",
    details: [],
    evidence: [
      {
        kind: "transcript",
        source: "thread:thread-1",
        threadId: "thread-1",
        turn: 2,
      },
    ],
    origin: "user",
    createdAt: 1,
    updatedAt: 2,
    revision: 1,
    status: "active",
    confidence: "inferred",
    pinned: true,
    expires: MEMORY_GOAL_TTL_MS,
    links: ["mem_related"],
    kind: "goal",
    visibility: "team:core",
    authorId: "user-1",
    sourceUrl: "https://example.com/evidence",
    occurredAt: 1,
    supersededBy: "mem_next",
    cues: ["release", "preview"],
    when: [...MEMORY_MOMENTS],
    artifact: { name: "release.sql", body: "select 1" },
  };
  assert.deepEqual(MEMORY_MOMENTS, ["ui-edit", "commit", "release", "pr"]);
  assert.equal(MEMORY_GOAL_TTL_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(entry.confidence, "inferred");
  assert.equal(entry.visibility, "team:core");
  assert.equal(entry.supersededBy, "mem_next");
  assert.deepEqual(entry.when, MEMORY_MOMENTS);
  assert.deepEqual(entry.artifact, { name: "release.sql", body: "select 1" });
});
