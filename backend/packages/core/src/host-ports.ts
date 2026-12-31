import type {
  AgentCancelInput,
  AgentResumeInput,
  AgentRunInput,
  AgentRunResult,
  AgentSteerInput,
  AgentSteerResult,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStatus,
  BotHostEvent as ProtocolBotHostEvent,
  BotInfo,
  BotRoutineClaim as ProtocolBotRoutineClaim,
  BotRoutineConfig,
  BotTriggerConfig,
  BotTriggerMatch as ProtocolBotTriggerMatch,
  HumanApproval,
  RepositoryRef,
  ThreadEvent,
  ThreadForkInput,
  ThreadForkResult,
  ThreadInfo,
  ThreadMessage,
  ThreadOwner,
  ThreadRole,
  ThreadToolCall,
  ThreadToolResult,
  WorktreeRef,
  WorkspaceInfo,
} from "@engbench/protocol";
import type {
  MemoryActor,
  MemoryChange,
  MemoryEntry,
  MemoryEntryFields,
  MemoryHistoryRecord,
  MemoryMoment,
  MemoryOrigin,
  MemoryProposal,
  MemoryProposalDecisionResult as ProtocolMemoryProposalDecisionResult,
  MemoryProposalInput,
  MemoryProposalStatus,
  MemoryScope,
  MemoryStatus,
} from "@engbench/protocol/host";

/** Application ports only: persistence, subprocesses, and model providers live in host adapters. */

export interface WorkspaceListInput {
  query?: string;
  limit?: number;
}

export interface WorkspaceRegisterInput {
  id?: string;
  name: string;
  root: string;
  repository?: RepositoryRef | null;
  metadata?: Record<string, unknown>;
}

export interface WorkspaceUpdateInput {
  id: string;
  name?: string;
  root?: string;
  repository?: RepositoryRef | null;
  metadata?: Record<string, unknown>;
}

export interface WorktreeCreateInput {
  workspaceId: string;
  repositoryId: string;
  name?: string;
  path?: string;
  branch: string;
  baseBranch?: string | null;
  baseCommit?: string | null;
}

export interface WorktreeRemoveInput {
  workspaceId: string;
  worktreeId: string;
  /** Host adapters must require explicit approval before honoring filesystem removal. */
  removeFiles?: boolean;
}

export interface WorkspacePort {
  list(input?: WorkspaceListInput): Promise<WorkspaceInfo[]>;
  open(projectPath: string): Promise<WorkspaceInfo>;
  register(input: WorkspaceRegisterInput): Promise<WorkspaceInfo>;
  update(input: WorkspaceUpdateInput): Promise<WorkspaceInfo>;
  createWorktree(input: WorktreeCreateInput): Promise<WorktreeRef>;
  removeWorktree(input: WorktreeRemoveInput): Promise<void>;
}

export interface ThreadListInput {
  workspaceId?: string;
  owner?: ThreadOwner;
  /** Omit to return both active and archived threads. */
  archived?: boolean;
  limit?: number;
}

interface ThreadStartBase {
  title: string;
  prompt: string;
  worktreeId?: string | null;
  owner?: ThreadOwner;
  metadata?: Record<string, unknown>;
}

export type ThreadStartInput = ThreadStartBase &
  (
    | { workspaceId: string; projectPath?: string }
    | { workspaceId?: string; projectPath: string }
  );

export interface ThreadAppendInput {
  threadId: string;
  /** Optional stable retry identity; equal keys must have equal append payloads. */
  idempotencyKey?: string;
  role: ThreadRole;
  content: string;
  turn?: number;
  toolCall?: ThreadToolCall;
  toolResult?: ThreadToolResult;
  metadata?: Record<string, unknown>;
}

export interface ThreadEventInput {
  threadId: string;
  /** Optional stable retry identity; equal keys must have equal event payloads. */
  idempotencyKey?: string;
  type: string;
  role: ThreadRole;
  content: string;
  turn: number;
  data?: Record<string, unknown>;
  toolCall?: ThreadToolCall;
  toolResult?: ThreadToolResult;
  metadata?: Record<string, unknown>;
}

export interface ThreadResumeInput {
  threadId: string;
  afterSeq?: number;
}

export interface ThreadResumeResult {
  thread: ThreadInfo;
  messages: ThreadMessage[];
  events: ThreadEvent[];
  /** False means the host could not resume at afterSeq and returned a replacement snapshot. */
  resumed: boolean;
}

export interface ThreadRewindInput {
  threadId: string;
  /** Exactly one target should be supplied by the caller. */
  turn?: number;
  seq?: number;
  messageId?: string;
}

export interface ThreadArchiveInput {
  threadId: string;
  archived?: boolean;
}

export interface ThreadRecoverInput {
  threadId: string;
  strategy?: "resume" | "restart" | "mark-idle";
  reason?: string;
}

export interface ThreadPort {
  list(input?: ThreadListInput): Promise<ThreadInfo[]>;
  get(threadId: string): Promise<ThreadInfo | undefined>;
  start(input: ThreadStartInput): Promise<ThreadInfo>;
  append(input: ThreadAppendInput): Promise<ThreadMessage>;
  appendEvent?(input: ThreadEventInput): Promise<ThreadEvent>;
  resume(input: ThreadResumeInput): Promise<ThreadResumeResult>;
  rewind(input: ThreadRewindInput): Promise<ThreadInfo>;
  fork?(input: ThreadForkInput): Promise<ThreadForkResult>;
  archive(input: ThreadArchiveInput): Promise<ThreadInfo>;
  /** Recovers state left by a host exit or crashed run without discarding its persisted history. */
  recover(input: ThreadRecoverInput): Promise<ThreadInfo>;
}

export interface MemoryRecallOptions {
  scopes?: MemoryScope[];
  limit?: number;
  includeStale?: boolean;
  /** When supplied, act as an ACL filter; entries without a listed visibility are excluded. */
  visibilities?: string[];
  /** Restrict results to entries applicable to at least one of these work moments. */
  moments?: MemoryMoment[];
}

/** Backward-compatible recall view; full host adapters return complete MemoryEntry records. */
export type MemoryRecallEntry = Pick<MemoryEntry, "text"> &
  Partial<Omit<MemoryEntry, "text">>;

export interface MemoryListInput {
  scopes?: MemoryScope[];
  /** Singular scope alias accepted by the file adapter and HostRpc wire. */
  scope?: MemoryScope;
  topic?: string;
  status?: MemoryStatus;
  query?: string;
  limit?: number;
  visibilities?: string[];
  moments?: MemoryMoment[];
}

/** All durable entry fields are accepted by the neutral remember port. */
export type MemoryRememberOptions = Omit<
  Partial<MemoryEntryFields>,
  "scope" | "text" | "origin" | "status"
> & {
  scope?: MemoryScope;
  origin?: MemoryOrigin;
  status?: "active" | "stale";
  /** Trusted internal composition identity; wire validators must never accept this field. */
  actor?: MemoryActor;
};

export interface MemoryApplyInput {
  scope: MemoryScope;
  change: MemoryChange;
  actor: MemoryActor;
  reason?: string;
  source?: string;
  origin?: MemoryOrigin;
  expectedRev?: number;
}

export interface MemoryRevertInput {
  entryId: string;
  revision: number;
  actor: MemoryActor;
  reason?: string;
  expectedRev?: number;
}

export interface MemoryUndoInput extends MemoryRevertInput {
  revisionId: string;
}

export interface MemoryProposalListInput {
  scopes?: MemoryScope[];
  status?: MemoryProposalStatus;
  limit?: number;
}

export interface MemoryProposalDecisionInput {
  approved: boolean;
  actor: MemoryActor;
  reason?: string;
  expectedRev?: number;
  expectedEntryRev?: number;
  change?: MemoryChange;
}

export type MemoryProposalDecisionResult = ProtocolMemoryProposalDecisionResult;

export interface MemoryPort {
  recall(
    query: string,
    projectPath: string,
    options?: MemoryRecallOptions,
  ): Promise<MemoryRecallEntry[]>;
  list(input?: MemoryListInput): Promise<MemoryEntry[]>;
  get?(entryId: string): Promise<MemoryEntry | undefined>;
  /**
   * The original two-argument form remains valid for generic host composition.
   * Outside/tool-originated content must use propose() and an explicit decision;
   * adapters and routers should refuse unapproved direct writes of that content.
   */
  remember(
    text: string,
    projectPath: string,
    options?: MemoryRememberOptions,
  ): Promise<MemoryEntry | void>;
  /** Proposal-oriented entry point for outside content and other changes needing review. */
  propose(input: MemoryProposalInput): Promise<MemoryProposal>;
  getProposal?(proposalId: string): Promise<MemoryProposal | undefined>;
  listProposals?(input?: MemoryProposalListInput): Promise<MemoryProposal[]>;
  decideProposal?(
    proposalId: string,
    decision: MemoryProposalDecisionInput,
  ): Promise<MemoryProposalDecisionResult>;
  apply(input: MemoryApplyInput): Promise<MemoryEntry | null>;
  revert(input: MemoryRevertInput): Promise<MemoryEntry | null>;
  history?(entryId: string): Promise<MemoryHistoryRecord[]>;
  undo?(input: MemoryUndoInput): Promise<MemoryEntry | null>;
}

export interface ApprovalAction {
  method: string;
  projectPath: string;
  readOnly: boolean;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
  input?: Record<string, unknown>;
}

export interface ApprovalRequestInput {
  method: string;
  input: Record<string, unknown>;
  projectPath: string;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
  reason?: string;
  expiresAt?: number;
  readOnly?: boolean;
}

export interface ApprovalDecisionInput {
  requestId: string;
  approved: boolean;
  actor?: string;
  reason?: string;
  revisedInput?: Record<string, unknown>;
  expectedRev?: number;
}

export interface ApprovalListInput {
  status?: ApprovalStatus;
  method?: string;
  projectPath?: string;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
  limit?: number;
}

/** Non-waiting request creation and result-returning decisions for HostRpc adapters. */
export interface ApprovalAdminPort {
  request(input: ApprovalRequestInput): Promise<ApprovalRequest>;
  decide(input: ApprovalDecisionInput): Promise<ApprovalDecision>;
}

export interface ApprovalAuthorizeOptions {
  signal?: AbortSignal;
}

export interface ApprovalPort {
  /**
   * Only an explicit true authorizes an engineering write. Implementations with the legacy
   * one-argument form remain compatible. Adapters that ignore options.signal can leave their
   * own wait pending; callers must stop waiting and must not dispatch after cancellation.
   */
  authorize(
    action: ApprovalAction,
    options?: ApprovalAuthorizeOptions,
  ): Promise<boolean>;
  /** Trusted explicit human approval for Tier A hardware; caller input is never authoritative. */
  authorizeHuman?(
    action: ApprovalAction,
    options?: ApprovalAuthorizeOptions,
  ): Promise<HumanApproval | undefined>;
  /** Optional interactive approval flow for hosts that persist approval cards. */
  request?(request: ApprovalRequest): Promise<ApprovalDecision>;
  decide?(decision: ApprovalDecision): Promise<void>;
  list?(input?: ApprovalListInput): Promise<ApprovalRequest[]>;
  get?(requestId: string): Promise<ApprovalRequest | undefined>;
}

export interface BotListInput {
  workspaceId?: string;
  enabled?: boolean;
}

export type BotRoutineSaveInput = Omit<
  BotRoutineConfig,
  "id" | "nextRunAt" | "lastRunAt"
> &
  Partial<Pick<BotRoutineConfig, "id" | "nextRunAt" | "lastRunAt">>;

export type BotTriggerSaveInput = Omit<BotTriggerConfig, "id" | "lastFiredAt"> &
  Partial<Pick<BotTriggerConfig, "id" | "lastFiredAt">>;

export interface BotSaveInput {
  id?: string;
  name: string;
  job: string;
  workspaceId: string;
  threadId: string;
  routines?: BotRoutineSaveInput[];
  triggers?: BotTriggerSaveInput[];
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface BotTickInput {
  now?: number;
  botId?: string;
}

export interface DueBotRoutine {
  botId: string;
  threadId: string;
  workspaceId: string;
  routine: BotRoutineConfig;
  /** Full claim metadata when the port supports claim settlement; legacy ports may omit it. */
  claimId?: string;
  scheduledFor?: number;
  claimedAt?: number;
  claimExpiresAt?: number;
}

export type BotHostEvent = ProtocolBotHostEvent;
export type BotRoutineClaim = ProtocolBotRoutineClaim;
export type BotTriggerMatch = ProtocolBotTriggerMatch;

export interface BotAcknowledgeInput {
  claimId: string;
  now?: number;
  /** Block automatic retry when a completed occurrence cannot be acknowledged. */
  indeterminateOnFailure?: boolean;
}

export interface BotFailInput {
  claimId: string;
  now?: number;
  error?: string;
  /** False records an indeterminate outcome; true explicitly releases it for retry. */
  retry?: boolean;
}

export interface BotPort {
  list(input?: BotListInput): Promise<BotInfo[]>;
  get(botId: string): Promise<BotInfo | undefined>;
  save(input: BotSaveInput): Promise<BotInfo>;
  remove(botId: string): Promise<void>;
  /** Returns due work without executing it; the host decides how to dispatch each routine. */
  tick(input?: BotTickInput): Promise<DueBotRoutine[]>;
  acknowledge?(input: BotAcknowledgeInput): Promise<boolean>;
  fail?(input: BotFailInput): Promise<boolean>;
  /** Atomically marks matching triggers fired and returns work; no agent run is executed. */
  dispatch?(input: BotHostEvent): Promise<BotTriggerMatch[]>;
}

export interface AgentGetInput {
  runId: string;
}

export interface AgentListInput {
  threadId?: string;
}

export interface AgentRecoverInput {
  reason?: string;
}

export interface AgentLoopPort {
  run(input: AgentRunInput): Promise<AgentRunResult>;
  resume(input: AgentResumeInput): Promise<AgentRunResult>;
  steer?(input: AgentSteerInput): Promise<AgentSteerResult>;
  cancel(input: AgentCancelInput): Promise<AgentRunResult>;
  getRun?(runId: string): Promise<AgentRunResult | undefined>;
  listRuns?(threadId?: string): Promise<AgentRunResult[]>;
  recoverInterrupted?(reason?: string): Promise<AgentRunResult[]>;
}

export interface HostPorts {
  workspace?: WorkspacePort;
  threads?: ThreadPort;
  bots?: BotPort;
  memory?: MemoryPort;
  approvals?: ApprovalPort;
  /** Optional separate admin facade; persistent approvals also satisfy this structurally. */
  approvalAdmin?: Partial<ApprovalAdminPort>;
  agentLoop?: AgentLoopPort;
}
