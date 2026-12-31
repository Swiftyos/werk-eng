/**
 * Product-neutral local host runtime wire contracts. No host or Node imports belong here.
 * Timestamps are epoch milliseconds; persisted records carry HOST_PROTOCOL_VERSION.
 */

export const HOST_PROTOCOL_VERSION = 1 as const;
export type HostProtocolVersion = typeof HOST_PROTOCOL_VERSION;

/** Persisted host records carry an explicit wire version for forward-compatible storage. */
export interface HostRecord {
  version: HostProtocolVersion;
}

export interface RepositoryRef {
  id: string;
  root: string;
  remote?: string | null;
  defaultBranch?: string | null;
}

export interface WorktreeRef extends HostRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  name: string;
  path: string;
  branch: string;
  baseBranch?: string | null;
  baseCommit?: string | null;
  createdAt: number;
}

export interface WorkspaceInfo extends HostRecord {
  id: string;
  name: string;
  root: string;
  repository?: RepositoryRef | null;
  worktrees?: WorktreeRef[];
  createdAt: number;
  updatedAt: number;
  metadata?: Record<string, unknown>;
}

export const THREAD_ROLES = ["user", "assistant", "system", "tool"] as const;
export type ThreadRole = (typeof THREAD_ROLES)[number];

/** Safe syntax for public thread idempotency keys, shared by RPC and adapter boundaries. */
export const THREAD_IDEMPOTENCY_KEY_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** @deprecated Legacy wire location; new records persist the top-level idempotencyKey. */
export const THREAD_IDEMPOTENCY_METADATA_KEY = "$engbench.idempotencyKey";
export type ThreadStatus =
  "idle" | "running" | "waiting" | "interrupted" | "failed";

export interface ThreadOwner {
  kind: "user" | "bot" | "system";
  id?: string;
}

export interface ThreadInterruption {
  at: number;
  reason?: string;
  recoverable: boolean;
}

export interface ThreadFailure {
  at: number;
  message: string;
  recoverable?: boolean;
}

export interface ThreadInfo extends HostRecord {
  id: string;
  workspaceId: string;
  worktreeId?: string | null;
  title: string;
  status: ThreadStatus;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  interrupted: boolean;
  failed: boolean;
  owner: ThreadOwner;
  interruption?: ThreadInterruption;
  failure?: ThreadFailure;
  metadata?: Record<string, unknown>;
}

export interface ThreadToolCall {
  id: string;
  name: string;
  input?: unknown;
  status?: "pending" | "running" | "completed" | "failed" | "cancelled";
}

export interface ThreadToolResult {
  callId: string;
  ok: boolean;
  output?: unknown;
  error?: string;
  finishedAt?: number;
}

interface PersistedThreadRecord extends HostRecord {
  id: string;
  threadId: string;
  /** Monotonically increasing within a thread; clients can resume after this sequence. */
  seq: number;
  turn: number;
  role: ThreadRole;
  content: string;
  createdAt: number;
  /** Stable caller-supplied identity used to reconcile retries without a new sequence. */
  idempotencyKey?: string;
  toolCall?: ThreadToolCall;
  toolResult?: ThreadToolResult;
  metadata?: Record<string, unknown>;
}

export interface ThreadMessage extends PersistedThreadRecord {
  editedAt?: number;
}

export interface ThreadEvent extends PersistedThreadRecord {
  /** Host-defined event name; unknown names must be preserved by older clients. */
  type: string;
  data?: Record<string, unknown>;
}

export type MemoryScope =
  | { kind: "user" }
  | { kind: "repo"; remote: string }
  | { kind: "project"; projectId: string }
  | { kind: "group"; projectId: string; groupId: string }
  | { kind: "system"; name: string }
  | { kind: "team"; teamId: string }
  | { kind: "org"; orgId: string };

export const MEMORY_MOMENTS = ["ui-edit", "commit", "release", "pr"] as const;
export type MemoryMoment = (typeof MEMORY_MOMENTS)[number];
export type MemoryConfidence = "observed" | "inferred";
export type MemoryKindField = "fact" | "goal";
export const MEMORY_GOAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Encode path segments so delimiter-containing ids cannot alias another scope. */
function memoryScopePart(value: string): string {
  return encodeURIComponent(value);
}

/** Stable, deterministic key shared by every host memory adapter. */
export function memoryScopeKey(scope: MemoryScope): string {
  switch (scope.kind) {
    case "user":
      return "user";
    case "repo":
      return `repo:${memoryScopePart(canonicalMemoryRepoRemote(scope.remote))}`;
    case "project":
      return `project:${memoryScopePart(scope.projectId)}`;
    case "group":
      return `group:${memoryScopePart(scope.projectId)}:${memoryScopePart(scope.groupId)}`;
    case "system":
      return `system:${memoryScopePart(scope.name)}`;
    case "team":
      return `team:${memoryScopePart(scope.teamId)}`;
    case "org":
      return `org:${memoryScopePart(scope.orgId)}`;
  }
}

/**
 * Canonicalize common HTTPS/SSH/scp Git remotes to host[:port]/path. Scheme, user,
 * a trailing slash, and a final .git do not create separate repository memories.
 */
export function canonicalMemoryRepoRemote(remote: string): string {
  if (typeof remote !== "string")
    throw new TypeError("Repository remote must be a string.");
  const value = remote.trim();
  if (!value || value.length > 500 || /[\s\\\0]/.test(value)) {
    throw new TypeError(
      "Repository remote must be a canonical Git remote of at most 500 characters.",
    );
  }

  let host = "";
  let port = "";
  let remotePath = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new TypeError("Repository remote is not a valid Git URL.");
    }
    if (
      !["http:", "https:", "ssh:", "git:", "git+ssh:"].includes(url.protocol) ||
      !url.hostname ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new TypeError(
        "Repository remote must be an HTTP(S) or SSH Git remote without credentials or query parts.",
      );
    }
    host = url.hostname.toLowerCase();
    port = url.port;
    remotePath = url.pathname;
  } else {
    // Accept our canonical form first so a numeric port is not mistaken for an scp path.
    const canonical = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d+))?\/(.+)$/i.exec(
      value,
    );
    const scp = /^(?:[^@/\s]+@)?(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(.+)$/i.exec(
      value,
    );
    const match = canonical ?? scp;
    if (!match)
      throw new TypeError(
        "Repository remote must be an absolute Git URL, scp remote, or canonical host/path.",
      );
    host = match[1].toLowerCase();
    port = canonical ? (match[2] ?? "") : "";
    remotePath = canonical ? match[3] : match[2];
  }

  if (
    !/^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/i.test(host) ||
    host.includes("..")
  ) {
    throw new TypeError("Repository remote has an invalid host.");
  }
  if (
    port &&
    (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
  ) {
    throw new TypeError("Repository remote has an invalid port.");
  }
  if (port === "22" || port === "80" || port === "443") port = "";

  const parts = remotePath.split("/");
  while (parts[0] === "") parts.shift();
  while (parts.at(-1) === "") parts.pop();
  if (parts.length === 0 || parts.some((part) => !part)) {
    throw new TypeError(
      "Repository remote must include a non-empty repository path.",
    );
  }
  const segments = parts.map((part) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw new TypeError("Repository remote contains invalid path encoding.");
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      /[\s\\/\0?#]/.test(decoded)
    ) {
      throw new TypeError("Repository remote contains an unsafe path segment.");
    }
    return decoded;
  });
  segments[segments.length - 1] = segments[segments.length - 1].replace(
    /\.git$/,
    "",
  );
  if (!segments[segments.length - 1])
    throw new TypeError("Repository remote has an empty repository name.");
  const canonical = `${host}${port ? ":" + port : ""}/${segments.join("/")}`;
  if (canonical.length > 500)
    throw new TypeError("Canonical repository remote exceeds 500 characters.");
  return canonical;
}

export interface MemoryDetail {
  key: string;
  value: string;
}

export type MemoryEvidenceKind =
  "user-said" | "command-passed" | "file-read" | "transcript" | "run" | "other";

export interface MemoryEvidence {
  kind: MemoryEvidenceKind;
  /** Stable source locator, such as a run id, transcript id, or project-relative file. */
  source: string;
  note?: string;
  threadId?: string;
  turn?: number;
  runId?: string;
  at?: number;
}

export type MemoryOrigin = "user" | "agent" | "tool" | "system";
export type MemoryStatus = "active" | "stale" | "removed";
export type MemoryActor =
  "user" | "system" | `thread:${string}` | `agent:${string}`;

export interface MemoryArtifact {
  /** Reusable file name; the body is searched and secret-scanned with the entry. */
  name: string;
  body: string;
}

export interface MemoryEntryFields {
  scope: MemoryScope;
  topic: string;
  text: string;
  details?: MemoryDetail[];
  evidence?: MemoryEvidence[];
  origin: MemoryOrigin;
  status?: MemoryStatus;
  source?: string;
  metadata?: Record<string, unknown>;
  confidence?: MemoryConfidence;
  pinned?: boolean;
  /** Epoch milliseconds after which the entry is no longer active. */
  expires?: number;
  links?: string[];
  /** Facts are durable; goals receive a deterministic seven-day expiry when omitted. */
  kind?: MemoryKindField;
  visibility?: string;
  authorId?: string;
  sourceUrl?: string;
  occurredAt?: number;
  supersededBy?: string;
  cues?: string[];
  when?: MemoryMoment[];
  artifact?: MemoryArtifact;
}

export interface MemoryEntry extends HostRecord, MemoryEntryFields {
  id: string;
  details: MemoryDetail[];
  evidence: MemoryEvidence[];
  createdAt: number;
  updatedAt: number;
  /** Starts at 1 and increases on every mutation. */
  revision: number;
  status: MemoryStatus;
}

export type MemoryChange =
  | { kind: "add"; fields: MemoryEntryFields }
  | { kind: "update"; entryId: string; fields: Partial<MemoryEntryFields> }
  | { kind: "remove"; entryId: string };

export type MemoryProposalStatus =
  "pending" | "approved" | "rejected" | "expired";

export interface MemoryProposalInput {
  scope: MemoryScope;
  change: MemoryChange;
  origin: MemoryOrigin;
  evidence?: MemoryEvidence[];
  source?: string;
  reason?: string;
}

export interface MemoryProposal extends HostRecord {
  id: string;
  scope: MemoryScope;
  change: MemoryChange;
  origin: MemoryOrigin;
  evidence: MemoryEvidence[];
  source?: string;
  reason?: string;
  status: MemoryProposalStatus;
  createdAt: number;
  updatedAt: number;
  decidedAt?: number;
  decision?: ApprovalDecision;
}

export interface MemoryProposalDecisionResult {
  proposal: MemoryProposal;
  entry: MemoryEntry | null;
}

/** One immutable before/after record in an entry's history. */
export interface MemoryRevision extends HostRecord {
  id: string;
  entryId: string;
  revision: number;
  before: MemoryEntry | null;
  after: MemoryEntry | null;
  actor: MemoryActor;
  reason?: string;
  createdAt: number;
}

export type MemoryHistoryRecord = MemoryRevision;

export interface MemoryUndoRecord extends HostRecord {
  id: string;
  revisionId: string;
  entryId: string;
  revision: number;
  actor: MemoryActor;
  status: "pending" | "applied" | "failed";
  createdAt: number;
  completedAt?: number;
  error?: string;
  result?: MemoryEntry | null;
}

export type RoutineSchedule =
  | { kind: "once"; at: number }
  | { kind: "interval"; everyMs: number }
  | { kind: "cron"; expression: string; timezone?: string };

export interface BotRoutineConfig {
  id: string;
  prompt: string;
  schedule: RoutineSchedule;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
}

export interface BotTriggerConfig {
  id: string;
  /** Host-neutral event name and optional host-defined matching configuration. */
  event: string;
  prompt: string;
  enabled: boolean;
  filter?: Record<string, unknown>;
  lastFiredAt: number | null;
}

export interface BotHostEvent {
  event: string;
  at?: number;
  fields?: Record<string, unknown>;
  threadId?: string;
  workspaceId?: string;
}

export interface BotRoutineClaim {
  claimId: string;
  botId: string;
  threadId: string;
  workspaceId: string;
  routine: BotRoutineConfig;
  scheduledFor: number;
  claimedAt: number;
  claimExpiresAt: number;
}

export interface BotTriggerMatch {
  botId: string;
  threadId: string;
  workspaceId: string;
  trigger: BotTriggerConfig;
  event: BotHostEvent & { at: number };
}

export interface BotInfo extends HostRecord {
  id: string;
  name: string;
  job: string;
  /** The bot's ongoing conversation and the workspace that conversation belongs to. */
  threadId: string;
  workspaceId: string;
  routines: BotRoutineConfig[];
  triggers: BotTriggerConfig[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  metadata?: Record<string, unknown>;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalRequest extends HostRecord {
  id: string;
  method: string;
  input: Record<string, unknown>;
  projectPath?: string;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
  reason?: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt?: number;
  decidedAt?: number;
  /** Optional adapter concurrency and classification metadata returned by HostRpc. */
  rev?: number;
  readOnly?: boolean;
}

export interface ApprovalDecision extends HostRecord {
  requestId: string;
  approved: boolean;
  actor?: string;
  reason?: string;
  decidedAt: number;
  /** An approver may narrow or revise the requested input. */
  revisedInput?: Record<string, unknown>;
  /** Optional persistent adapter identity and concurrency metadata. */
  id?: string;
  rev?: number;
}

export const AGENT_RUN_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export type AgentRunIntent =
  "normal" | "resume" | "continue" | "retry" | "condense";

export const HOST_CONTINUATION_MESSAGES: Record<
  Exclude<AgentRunIntent, "normal">,
  string
> = {
  resume:
    "Your previous turn was interrupted before finishing. Check what already took effect and continue the task from where you left off.",
  continue:
    "Continue from where you left off and finish the task without repeating completed work.",
  retry:
    "The previous model call failed before completing. Retry the step and continue the task.",
  condense:
    "Earlier conversation history was condensed to fit the context window. Review the summary checkpoint and continue the task from where you left off.",
};

export interface AgentRunInput {
  /** Absent when the host should create a thread for a new run. */
  threadId?: string;
  workspaceId?: string;
  /** Local adapters may use a canonical project path instead of a workspace id. */
  projectPath?: string;
  prompt: string;
  resumeFromSeq?: number;
  intent?: AgentRunIntent;
  condense?: boolean;
  metadata?: Record<string, unknown>;
}

export interface AgentResumeInput {
  threadId: string;
  runId?: string;
  prompt?: string;
  fromSeq?: number;
  intent?: AgentRunIntent;
  condense?: boolean;
}

export interface AgentSteerInput {
  threadId: string;
  runId?: string;
  prompt: string;
  metadata?: Record<string, unknown>;
}

export interface AgentSteerResult {
  accepted: boolean;
  runId?: string;
  queued?: boolean;
}

export interface ThreadForkInput {
  threadId: string;
  upToTurn?: number;
  upToSeq?: number;
  title?: string;
}

export interface ThreadForkResult {
  thread: ThreadInfo;
  copiedRecords: number;
}

export interface AgentCancelInput {
  threadId: string;
  runId?: string;
  reason?: string;
}

export type HostAgentStatusKind =
  "thinking" | "waiting" | "retrying" | "streaming" | "condensing" | "steered";

export type HostPushEvent =
  | {
      type: "thread.record";
      threadId: string;
      record: ThreadMessage | ThreadEvent;
    }
  | {
      type: "thread.updated";
      thread: ThreadInfo;
    }
  | {
      type: "agent.run";
      run: AgentRun;
    }
  | {
      type: "agent.status";
      threadId: string;
      runId: string;
      status: HostAgentStatusKind;
      message?: string;
      attempt?: number;
      maxAttempts?: number;
      retryDelayMs?: number;
    }
  | {
      type: "agent.delta";
      threadId: string;
      runId: string;
      step: number;
      delta: string;
    }
  | {
      type: "approval.updated";
      approval: ApprovalRequest;
    }
  | {
      type: "bot.updated";
      bot: BotInfo;
    }
  | {
      type: "host.resumed";
      recoveredRuns: number;
      reason?: string;
    };

export interface AgentRun extends HostRecord {
  runId: string;
  threadId: string;
  status: AgentRunStatus;
  output?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  metadata?: Record<string, unknown>;
}

export type AgentRunResult = AgentRun;

export const HOST_METHODS = [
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
export type HostMethod = (typeof HOST_METHODS)[number];

/** Host commands are deliberately separate from the engineering-only RPC channel. */
export interface HostRpc {
  request<T = unknown>(
    method: HostMethod,
    params: Record<string, unknown>,
  ): Promise<T>;
}
