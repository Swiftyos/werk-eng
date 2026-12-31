import type {
  ApprovalAdminPort,
  ApprovalDecisionInput,
  ApprovalListInput,
  ApprovalRequestInput,
  BotAcknowledgeInput,
  BotFailInput,
  BotHostEvent,
  BotListInput,
  BotSaveInput,
  BotTickInput,
  HostPorts,
  MemoryPort,
  MemoryProposalListInput,
  MemoryRevertInput,
  MemoryUndoInput,
  ThreadAppendInput,
  ThreadArchiveInput,
  ThreadEventInput,
  ThreadListInput,
  ThreadRecoverInput,
  ThreadResumeInput,
  ThreadRewindInput,
  ThreadStartInput,
  WorkspaceListInput,
  WorkspaceRegisterInput,
  WorkspaceUpdateInput,
  WorktreeCreateInput,
  WorktreeRemoveInput,
} from "@engbench/core";
import {
  HOST_METHODS,
  THREAD_IDEMPOTENCY_KEY_PATTERN,
  THREAD_IDEMPOTENCY_METADATA_KEY,
  THREAD_ROLES,
  type HostMethod,
  type AgentCancelInput,
  type AgentResumeInput,
  type AgentRunInput,
  type AgentSteerInput,
  type HostRpc,
  type ThreadForkInput,
} from "@engbench/protocol";
import type { MemoryActor } from "@engbench/protocol/host";
import {
  assertMemoryHistoryCurrent,
  assertMemoryRemovalAllowed,
  assertMemoryRestoreAllowed,
  cleanMemoryActor,
  cleanMemoryHistory,
  cleanMemoryReason,
} from "../memory/validation";
import { RevConflict } from "../storage/backend";
import {
  assertDirectMemoryApplyAllowed,
  assertDirectMemoryRememberAllowed,
  authenticateMemoryApply,
  authenticateMemoryProposal,
  authenticateMemoryRemember,
  cleanMemoryChange,
  cleanWireMemoryId,
  preserveMemoryProposalProvenance,
  validateMemoryApply,
  validateMemoryList,
  validateMemoryProposal,
  validateMemoryProposalDecision,
  validateMemoryProposalList,
  validateMemoryRecall,
  validateMemoryRemember,
} from "./memory-validation";
import {
  asInput,
  assertParams,
  optionalArray,
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalNullableRecord,
  optionalNullableString,
  optionalRecord,
  optionalString,
  requiredBoolean,
  requiredInteger,
  requiredRecord,
  requiredString,
  requiredText,
  type HostParams,
} from "./validation";

export interface HostActor {
  /** Stable authenticated identity recorded on approval decisions. */
  id: string;
  /** Host-neutral memory identity recorded in revision history. */
  memoryActor: MemoryActor;
}

export interface HostActorContext {
  method: HostMethod;
  params: Readonly<HostParams>;
}

export type HostActorResolver = (
  context: HostActorContext,
) => HostActor | Promise<HostActor>;

/** Explicit local identity for single-user compositions; shared hosts must inject their own resolver. */
export function localHostActor(id = "local-user"): HostActor {
  return { id, memoryActor: "user" };
}

export interface HostRpcRouterOptions {
  ports: HostPorts;
  resolveActor?: HostActorResolver;
  /** Clock used for router-boundary restore expiry checks. */
  now?: () => number;
  /** Additional host-known values scanned before a permissive port can restore them. */
  memoryKnownSecrets?: () => Iterable<string>;
}

type MemoryRestoreInput = Omit<MemoryRevertInput, "actor"> & {
  revisionId?: string;
};

export class HostNotConfiguredError extends Error {
  constructor(
    readonly method: HostMethod,
    readonly capability: string,
  ) {
    super(
      'Host method "' + method + '" is not configured: ' + capability + ".",
    );
    this.name = "HostNotConfiguredError";
  }
}

/**
 * Explicit host-method boundary. It exposes no engineering transport and never accepts
 * mutation and approval/proposal decision actors from wire params.
 */
export class HostRpcRouter implements HostRpc {
  constructor(private readonly options: HostRpcRouterOptions) {
    if (!options?.ports)
      throw new TypeError("HostRpcRouter requires host ports.");
  }

  async request<T = unknown>(
    method: HostMethod,
    params: Record<string, unknown>,
  ): Promise<T> {
    assertParams(params);
    if (!(HOST_METHODS as readonly string[]).includes(method as string)) {
      throw new TypeError("Unknown host RPC method: " + String(method));
    }
    return (await this.dispatch(method, params)) as T;
  }

  private async dispatch(
    method: HostMethod,
    params: HostParams,
  ): Promise<unknown> {
    switch (method) {
      case "workspace.list": {
        optionalString(params, "query");
        optionalInteger(params, "limit", { min: 0 });
        const port = this.requiredPort("workspace", method);
        return port.list(asInput<WorkspaceListInput>(params));
      }
      case "workspace.open": {
        const port = this.requiredPort("workspace", method);
        return port.open(requiredString(params, "projectPath"));
      }
      case "workspace.register": {
        requiredString(params, "name");
        requiredString(params, "root");
        optionalNullableRecord(params, "repository");
        optionalRecord(params, "metadata");
        optionalString(params, "id");
        const port = this.requiredPort("workspace", method);
        return port.register(asInput<WorkspaceRegisterInput>(params));
      }
      case "workspace.update": {
        requiredString(params, "id");
        optionalString(params, "name");
        optionalString(params, "root");
        optionalNullableRecord(params, "repository");
        optionalRecord(params, "metadata");
        const port = this.requiredPort("workspace", method);
        return port.update(asInput<WorkspaceUpdateInput>(params));
      }
      case "worktree.create": {
        requiredString(params, "workspaceId");
        requiredString(params, "repositoryId");
        requiredString(params, "branch");
        optionalString(params, "name");
        optionalString(params, "path");
        optionalNullableString(params, "baseBranch");
        optionalNullableString(params, "baseCommit");
        const port = this.requiredPort("workspace", method);
        return port.createWorktree(asInput<WorktreeCreateInput>(params));
      }
      case "worktree.remove": {
        requiredString(params, "workspaceId");
        requiredString(params, "worktreeId");
        optionalBoolean(params, "removeFiles");
        const port = this.requiredPort("workspace", method);
        return port.removeWorktree(asInput<WorktreeRemoveInput>(params));
      }
      case "thread.list": {
        optionalString(params, "workspaceId");
        optionalRecord(params, "owner");
        optionalBoolean(params, "archived");
        optionalInteger(params, "limit", { min: 0 });
        const port = this.requiredPort("threads", method);
        return port.list(asInput<ThreadListInput>(params));
      }
      case "thread.get": {
        const port = this.requiredPort("threads", method);
        return port.get(requiredString(params, "threadId"));
      }
      case "thread.start": {
        requiredString(params, "title");
        requiredString(params, "prompt");
        const workspaceId = optionalString(params, "workspaceId");
        const projectPath = optionalString(params, "projectPath");
        if (!workspaceId && !projectPath) {
          throw new TypeError(
            "thread.start requires workspaceId or projectPath.",
          );
        }
        optionalNullableString(params, "worktreeId");
        optionalRecord(params, "owner");
        optionalRecord(params, "metadata");
        const port = this.requiredPort("threads", method);
        return port.start(asInput<ThreadStartInput>(params));
      }
      case "thread.append": {
        this.validateThreadRecord(params, false);
        const port = this.requiredPort("threads", method);
        return port.append(asInput<ThreadAppendInput>(params));
      }
      case "thread.appendEvent": {
        this.validateThreadRecord(params, true);
        requiredString(params, "type");
        requiredInteger(params, "turn", { min: 1 });
        optionalRecord(params, "data");
        const port = this.requiredPort("threads", method);
        if (!port.appendEvent)
          throw new HostNotConfiguredError(
            method,
            "thread event append support",
          );
        return port.appendEvent(asInput<ThreadEventInput>(params));
      }
      case "thread.resume": {
        requiredString(params, "threadId");
        optionalInteger(params, "afterSeq", { min: 0 });
        const port = this.requiredPort("threads", method);
        return port.resume(asInput<ThreadResumeInput>(params));
      }
      case "thread.rewind": {
        requiredString(params, "threadId");
        const targets = ["turn", "seq", "messageId"].filter(
          (key) => params[key] !== undefined,
        );
        if (targets.length !== 1)
          throw new TypeError(
            "Specify exactly one of turn, seq, or messageId.",
          );
        optionalInteger(params, "turn", { min: 1 });
        optionalInteger(params, "seq", { min: 0 });
        optionalString(params, "messageId");
        const port = this.requiredPort("threads", method);
        return port.rewind(asInput<ThreadRewindInput>(params));
      }
      case "thread.fork": {
        requiredString(params, "threadId");
        optionalInteger(params, "upToTurn", { min: 1 });
        optionalInteger(params, "upToSeq", { min: 1 });
        optionalString(params, "title");
        const port = this.requiredPort("threads", method);
        if (!port.fork) {
          throw new HostNotConfiguredError(method, "thread fork support");
        }
        return port.fork(asInput<ThreadForkInput>(params));
      }
      case "thread.archive": {
        requiredString(params, "threadId");
        optionalBoolean(params, "archived");
        const port = this.requiredPort("threads", method);
        return port.archive(asInput<ThreadArchiveInput>(params));
      }
      case "thread.recover": {
        requiredString(params, "threadId");
        optionalEnum(params, "strategy", [
          "resume",
          "restart",
          "mark-idle",
        ] as const);
        optionalString(params, "reason");
        const port = this.requiredPort("threads", method);
        return port.recover(asInput<ThreadRecoverInput>(params));
      }
      case "memory.recall": {
        const { query, projectPath, options } = validateMemoryRecall(params);
        const port = this.requiredPort("memory", method);
        return port.recall(query, projectPath, options);
      }
      case "memory.list": {
        const input = validateMemoryList(params);
        const port = this.requiredPort("memory", method);
        return port.list(input);
      }
      case "memory.remember": {
        const { text, projectPath, options } = validateMemoryRemember(params);
        const actor = await this.memoryActor(method, params);
        // Check wire provenance before replacing it so outside-content denial cannot be laundered.
        assertDirectMemoryRememberAllowed(options);
        const port = this.requiredPort("memory", method);
        return port.remember(
          text,
          projectPath,
          authenticateMemoryRemember(options, actor),
        );
      }
      case "memory.propose": {
        const input = validateMemoryProposal(params);
        const actor = await this.memoryActor(method, params);
        const port = this.requiredPort("memory", method);
        return port.propose(authenticateMemoryProposal(input, actor));
      }
      case "memory.listProposals": {
        const input = validateMemoryProposalList(params);
        const status = optionalEnum(params, "status", [
          "pending",
          "approved",
          "rejected",
          "expired",
        ] as const);
        const port = this.requiredPort("memory", method);
        if (!port.listProposals)
          throw new HostNotConfiguredError(
            method,
            "memory proposal list support",
          );
        return port.listProposals({
          ...input,
          status,
        } as MemoryProposalListInput);
      }
      case "memory.getProposal": {
        const proposalId = cleanWireMemoryId(
          requiredString(params, "proposalId"),
          "Memory proposal id",
        );
        const port = this.requiredPort("memory", method);
        if (!port.getProposal)
          throw new HostNotConfiguredError(
            method,
            "memory proposal get support",
          );
        return port.getProposal(proposalId);
      }
      case "memory.decideProposal": {
        const { proposalId, decision } = validateMemoryProposalDecision(params);
        const actor = await this.memoryActor(method, params);
        const port = this.requiredPort("memory", method);
        if (!port.decideProposal)
          throw new HostNotConfiguredError(
            method,
            "memory proposal decision support",
          );
        let change = decision.change;
        if (change) {
          if (!port.getProposal) {
            throw new HostNotConfiguredError(
              method,
              "memory proposal get support for revised changes",
            );
          }
          const proposal = await port.getProposal(proposalId);
          if (!proposal) throw new Error("Memory proposal not found.");
          change = preserveMemoryProposalProvenance(
            proposal,
            cleanMemoryChange(change, proposal.scope),
          );
        }
        return port.decideProposal(proposalId, {
          ...decision,
          change,
          actor: actor.memoryActor,
        });
      }
      case "memory.apply": {
        const input = validateMemoryApply(params);
        const actor = await this.memoryActor(method, params);
        // Validate the original wire input and inherited entry before authenticated replacement.
        assertDirectMemoryApplyAllowed(input);
        const port = this.requiredPort("memory", method);
        let before;
        if (input.change.kind !== "add") {
          if (!port.get) {
            throw new HostNotConfiguredError(
              method,
              "memory entry get support for direct-write provenance checks",
            );
          }
          before = await port.get(input.change.entryId);
        }
        assertDirectMemoryApplyAllowed(input, before);
        return port.apply(authenticateMemoryApply(input, actor));
      }
      case "memory.revert": {
        const input = this.validateMemoryRevision(params, false);
        const actor = await this.memoryActor(method, params);
        const port = this.requiredPort("memory", method);
        await this.assertMemoryRestoreAllowed(method, port, input, false);
        return port.revert({ ...input, actor: actor.memoryActor });
      }
      case "memory.history": {
        const entryId = cleanWireMemoryId(
          requiredString(params, "entryId"),
          "Memory entry id",
        );
        const port = this.requiredPort("memory", method);
        if (!port.history)
          throw new HostNotConfiguredError(method, "memory history support");
        return port.history(entryId);
      }
      case "memory.undo": {
        const input = this.validateMemoryRevision(params, true);
        const actor = await this.memoryActor(method, params);
        const port = this.requiredPort("memory", method);
        if (!port.undo)
          throw new HostNotConfiguredError(method, "memory undo support");
        await this.assertMemoryRestoreAllowed(method, port, input, true);
        return port.undo({ ...input, actor: actor.memoryActor });
      }
      case "bot.list": {
        optionalString(params, "workspaceId");
        optionalBoolean(params, "enabled");
        const port = this.requiredPort("bots", method);
        return port.list(asInput<BotListInput>(params));
      }
      case "bot.get": {
        const port = this.requiredPort("bots", method);
        return port.get(requiredString(params, "botId"));
      }
      case "bot.save": {
        requiredString(params, "name");
        requiredText(params, "job");
        requiredString(params, "workspaceId");
        requiredString(params, "threadId");
        optionalString(params, "id");
        optionalArray(params, "routines");
        optionalArray(params, "triggers");
        optionalBoolean(params, "enabled");
        optionalRecord(params, "metadata");
        const port = this.requiredPort("bots", method);
        return port.save(asInput<BotSaveInput>(params));
      }
      case "bot.remove": {
        const port = this.requiredPort("bots", method);
        return port.remove(requiredString(params, "botId"));
      }
      case "bot.tick": {
        optionalInteger(params, "now", { min: 0 });
        optionalString(params, "botId");
        const port = this.requiredPort("bots", method);
        const claims = await port.tick(asInput<BotTickInput>(params));
        for (const claim of claims) {
          if (
            typeof claim.claimId !== "string" ||
            !claim.claimId ||
            typeof claim.scheduledFor !== "number" ||
            !Number.isSafeInteger(claim.scheduledFor) ||
            typeof claim.claimedAt !== "number" ||
            !Number.isSafeInteger(claim.claimedAt) ||
            typeof claim.claimExpiresAt !== "number" ||
            !Number.isSafeInteger(claim.claimExpiresAt)
          ) {
            throw new HostNotConfiguredError(
              method,
              "bot ports must return full claim metadata for claim settlement",
            );
          }
        }
        return claims;
      }
      case "bot.acknowledge": {
        requiredString(params, "claimId");
        optionalInteger(params, "now", { min: 0 });
        optionalBoolean(params, "indeterminateOnFailure");
        const port = this.requiredPort("bots", method);
        if (!port.acknowledge)
          throw new HostNotConfiguredError(
            method,
            "bot claim acknowledgement support",
          );
        return port.acknowledge(asInput<BotAcknowledgeInput>(params));
      }
      case "bot.fail": {
        requiredString(params, "claimId");
        optionalInteger(params, "now", { min: 0 });
        optionalString(params, "error");
        optionalBoolean(params, "retry");
        const port = this.requiredPort("bots", method);
        if (!port.fail)
          throw new HostNotConfiguredError(method, "bot claim failure support");
        return port.fail(asInput<BotFailInput>(params));
      }
      case "bot.dispatch": {
        requiredString(params, "event");
        optionalInteger(params, "at", { min: 0 });
        optionalRecord(params, "fields");
        optionalString(params, "threadId");
        optionalString(params, "workspaceId");
        const port = this.requiredPort("bots", method);
        if (!port.dispatch)
          throw new HostNotConfiguredError(
            method,
            "bot trigger dispatch support",
          );
        return port.dispatch(asInput<BotHostEvent>(params));
      }
      case "approval.request": {
        requiredString(params, "method");
        requiredRecord(params, "input");
        requiredString(params, "projectPath");
        optionalString(params, "workspaceId");
        optionalString(params, "threadId");
        optionalString(params, "runId");
        optionalString(params, "reason");
        optionalInteger(params, "expiresAt", { min: 0 });
        optionalBoolean(params, "readOnly");
        const admin = this.approvalAdmin(method);
        const request = this.requiredCapability(
          admin.request,
          method,
          "non-waiting approval request support",
        );
        return request.call(admin, asInput<ApprovalRequestInput>(params));
      }
      case "approval.list": {
        optionalEnum(params, "status", [
          "pending",
          "approved",
          "denied",
          "expired",
        ] as const);
        optionalString(params, "method");
        optionalString(params, "projectPath");
        optionalString(params, "workspaceId");
        optionalString(params, "threadId");
        optionalString(params, "runId");
        optionalInteger(params, "limit", { min: 1, max: 500 });
        const port = this.requiredPort("approvals", method);
        if (!port.list)
          throw new HostNotConfiguredError(method, "approval list support");
        return port.list(asInput<ApprovalListInput>(params));
      }
      case "approval.get": {
        const port = this.requiredPort("approvals", method);
        if (!port.get)
          throw new HostNotConfiguredError(method, "approval get support");
        return port.get(requiredString(params, "requestId"));
      }
      case "approval.decide": {
        requiredString(params, "requestId");
        requiredBoolean(params, "approved");
        optionalString(params, "reason");
        optionalRecord(params, "revisedInput");
        optionalInteger(params, "expectedRev", { min: 1 });
        const admin = this.approvalAdmin(method);
        const decide = this.requiredCapability(
          admin.decide,
          method,
          "approval decision support",
        );
        const actor = await this.authenticatedActor(method, params);
        const { actor: _untrustedActor, ...decision } = params;
        void _untrustedActor;
        return decide.call(admin, {
          ...decision,
          actor: actor.id,
        } as unknown as ApprovalDecisionInput);
      }
      case "agent.run": {
        requiredString(params, "prompt");
        optionalString(params, "threadId");
        optionalString(params, "workspaceId");
        optionalString(params, "projectPath");
        optionalInteger(params, "resumeFromSeq", { min: 0 });
        optionalEnum(params, "intent", [
          "normal",
          "resume",
          "continue",
          "retry",
          "condense",
        ] as const);
        optionalBoolean(params, "condense");
        optionalRecord(params, "metadata");
        const port = this.requiredPort("agentLoop", method);
        return port.run(asInput<AgentRunInput>(params));
      }
      case "agent.resume": {
        requiredString(params, "threadId");
        optionalString(params, "runId");
        optionalString(params, "prompt");
        optionalInteger(params, "fromSeq", { min: 0 });
        optionalEnum(params, "intent", [
          "normal",
          "resume",
          "continue",
          "retry",
          "condense",
        ] as const);
        optionalBoolean(params, "condense");
        const port = this.requiredPort("agentLoop", method);
        return port.resume(asInput<AgentResumeInput>(params));
      }
      case "agent.steer": {
        requiredString(params, "threadId");
        optionalString(params, "runId");
        requiredString(params, "prompt");
        optionalRecord(params, "metadata");
        const port = this.requiredPort("agentLoop", method);
        if (!port.steer) {
          throw new HostNotConfiguredError(method, "agent steer support");
        }
        return port.steer(asInput<AgentSteerInput>(params));
      }
      case "agent.cancel": {
        requiredString(params, "threadId");
        optionalString(params, "runId");
        optionalString(params, "reason");
        const port = this.requiredPort("agentLoop", method);
        return port.cancel(asInput<AgentCancelInput>(params));
      }
      case "agent.get": {
        const port = this.requiredPort("agentLoop", method);
        if (!port.getRun)
          throw new HostNotConfiguredError(method, "agent run get support");
        return port.getRun(requiredString(params, "runId"));
      }
      case "agent.list": {
        optionalString(params, "threadId");
        const port = this.requiredPort("agentLoop", method);
        if (!port.listRuns)
          throw new HostNotConfiguredError(method, "agent run list support");
        return port.listRuns(optionalString(params, "threadId"));
      }
      case "agent.recover": {
        optionalString(params, "reason");
        const port = this.requiredPort("agentLoop", method);
        if (!port.recoverInterrupted) {
          throw new HostNotConfiguredError(
            method,
            "agent interrupted-run recovery support",
          );
        }
        return port.recoverInterrupted(optionalString(params, "reason"));
      }
    }
    return assertNever(method);
  }

  private requiredPort<K extends keyof HostPorts>(
    key: K,
    method: HostMethod,
  ): NonNullable<HostPorts[K]> {
    const port = this.options.ports[key];
    if (!port)
      throw new HostNotConfiguredError(method, "missing " + key + " port");
    return port;
  }

  private requiredCapability<T>(
    value: T | undefined,
    method: HostMethod,
    capability: string,
  ): T {
    if (value === undefined)
      throw new HostNotConfiguredError(method, capability);
    return value;
  }

  private approvalAdmin(method: HostMethod): Partial<ApprovalAdminPort> {
    if (this.options.ports.approvalAdmin)
      return this.options.ports.approvalAdmin;
    const approvals = this.requiredPort("approvals", method);
    // PersistentApprovalPort has overloaded request/decide methods plus list/get.
    // The list/get check prevents accidentally invoking a basic waiting-only port.
    if (approvals.list && approvals.get) {
      return approvals as unknown as Partial<ApprovalAdminPort>;
    }
    return {};
  }

  /** Fail closed before any injected port can activate a historical state. */
  private async assertMemoryRestoreAllowed(
    method: HostMethod,
    port: MemoryPort,
    input: MemoryRestoreInput,
    undo: boolean,
  ): Promise<void> {
    const get = port.get;
    const history = port.history;
    if (!get || !history) {
      throw new HostNotConfiguredError(
        method,
        "memory entry get and immutable history support for restore validation",
      );
    }
    const currentValue = await get.call(port, input.entryId);
    if (!currentValue)
      throw new Error(
        "Memory entry not found; removed entries cannot be restored.",
      );
    const records = cleanMemoryHistory(
      await history.call(port, input.entryId),
      input.entryId,
    );
    const current = assertMemoryHistoryCurrent(records, currentValue);
    if (
      input.expectedRev !== undefined &&
      input.expectedRev !== current.revision
    ) {
      throw new RevConflict(
        "memory.entries",
        input.entryId,
        input.expectedRev,
        current.revision,
      );
    }
    const target = records.find(
      (record) =>
        record.revision === input.revision &&
        (!undo || record.id === input.revisionId),
    );
    if (!target) throw new Error("Memory revision not found in entry history.");
    if (undo && current.revision !== target.revision) {
      throw new RevConflict(
        "memory.entries",
        input.entryId,
        target.revision,
        current.revision,
      );
    }
    const restored = undo ? target.before : target.after;
    const policy = {
      now: (this.options.now ?? Date.now)(),
      knownSecrets: this.options.memoryKnownSecrets?.(),
    };
    if (restored === null) {
      if (!undo || target.before !== null) {
        throw new Error("Memory revision has no state to restore.");
      }
      assertMemoryRemovalAllowed(current, policy);
      return;
    }
    assertMemoryRestoreAllowed(current, restored, policy);
  }

  private async authenticatedActor(
    method: HostMethod,
    params: HostParams,
  ): Promise<HostActor> {
    if (!this.options.resolveActor) {
      throw new HostNotConfiguredError(
        method,
        "an authenticated actor resolver",
      );
    }
    const actor = await this.options.resolveActor({ method, params });
    if (
      !actor ||
      typeof actor.id !== "string" ||
      !actor.id.trim() ||
      typeof actor.memoryActor !== "string" ||
      !actor.memoryActor
    ) {
      throw new TypeError(
        "Authenticated actor resolver must return non-empty id and memoryActor strings.",
      );
    }
    return { id: actor.id, memoryActor: actor.memoryActor };
  }

  private async memoryActor(
    method: HostMethod,
    params: HostParams,
  ): Promise<HostActor> {
    const actor = await this.authenticatedActor(method, params);
    return { id: actor.id, memoryActor: cleanMemoryActor(actor.memoryActor) };
  }

  private validateThreadRecord(params: HostParams, event: boolean): void {
    requiredString(params, "threadId");
    const role = requiredString(params, "role");
    if (!(THREAD_ROLES as readonly string[]).includes(role))
      throw new TypeError("Invalid thread role: " + role);
    if (typeof params.content !== "string")
      throw new TypeError("content must be a string.");
    if (!event) optionalInteger(params, "turn", { min: 1 });
    optionalRecord(params, "toolCall");
    optionalRecord(params, "toolResult");
    const metadata = optionalRecord(params, "metadata");
    this.validateThreadIdempotency(params, metadata);
  }

  private validateThreadIdempotency(
    params: HostParams,
    metadata: Record<string, unknown> | undefined,
  ): void {
    const key = optionalString(params, "idempotencyKey");
    if (key !== undefined && !THREAD_IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new TypeError(
        "idempotencyKey must be 1-128 safe characters (letters, digits, ., _, -).",
      );
    }
    const legacy =
      metadata !== undefined &&
      Object.hasOwn(metadata, THREAD_IDEMPOTENCY_METADATA_KEY)
        ? metadata[THREAD_IDEMPOTENCY_METADATA_KEY]
        : undefined;
    if (
      metadata !== undefined &&
      Object.hasOwn(metadata, THREAD_IDEMPOTENCY_METADATA_KEY) &&
      (typeof legacy !== "string" ||
        !THREAD_IDEMPOTENCY_KEY_PATTERN.test(legacy))
    ) {
      throw new TypeError(
        THREAD_IDEMPOTENCY_METADATA_KEY +
          " must be 1-128 safe characters (letters, digits, ., _, -).",
      );
    }
    if (key !== undefined && legacy !== undefined && key !== legacy) {
      throw new TypeError(
        "idempotencyKey and " +
          THREAD_IDEMPOTENCY_METADATA_KEY +
          " must match when both are supplied.",
      );
    }
  }

  private validateMemoryRevision(
    params: HostParams,
    undo: false,
  ): Omit<MemoryRevertInput, "actor">;
  private validateMemoryRevision(
    params: HostParams,
    undo: true,
  ): Omit<MemoryUndoInput, "actor">;
  private validateMemoryRevision(
    params: HostParams,
    undo: boolean,
  ): Omit<MemoryRevertInput, "actor"> | Omit<MemoryUndoInput, "actor"> {
    const input = {
      entryId: cleanWireMemoryId(
        requiredString(params, "entryId"),
        "Memory entry id",
      ),
      revision: requiredInteger(params, "revision", { min: 1 }),
      reason: cleanMemoryReason(optionalString(params, "reason")),
      expectedRev: optionalInteger(params, "expectedRev", { min: 1 }),
    };
    if (undo) {
      return {
        ...input,
        revisionId: cleanWireMemoryId(
          requiredString(params, "revisionId"),
          "Memory revision id",
        ),
      };
    }
    return input;
  }
}

function assertNever(value: never): never {
  throw new TypeError("Unhandled host RPC method: " + String(value));
}

export function createHostRpcRouter(
  options: HostRpcRouterOptions,
): HostRpcRouter {
  return new HostRpcRouter(options);
}
