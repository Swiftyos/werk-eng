import type { HostPorts } from "@engbench/core";
import {
  ENGINEERING_METHODS,
  type EngineeringMethod,
  type EngineeringRpc,
} from "@engbench/protocol";
import { PersistentAgentLoop } from "../agent/agent-loop";
import type { ModelAdapter, ModelResolver } from "../agent/types";
import { PersistentApprovalPort } from "../approvals/persistent-approval-port";
import type { ApprovalHandler } from "../approvals/persistent-approval-port";
import { FileBotPort } from "../bots/file-bot-port";
import { BotAgentRunner } from "../bots/bot-agent-runner";
import { FileMemoryPort } from "../memory/file-memory-port";
import type {
  FileMemoryPortOptions,
  ProjectScopeResolver,
} from "../memory/file-memory-port";
import { FileStorage } from "../storage/storage";
import { FileThreadAdapter } from "../threads/file-thread";
import { FileWorkspaceAdapter } from "../workspaces/file-workspace";
import { HostEventBus } from "./host-events";
import {
  HostRpcRouter,
  type HostActor,
  type HostActorResolver,
} from "./host-router";

export interface FileHostRuntimeOptions {
  /** Used to construct owned FileStorage when storage is not injected. */
  dataDir?: string;
  /** Base directory for resolving relative workspace and project paths. Defaults to process.cwd(). */
  cwd?: string;
  /** Existing storage remains caller-owned unless closeStorage is explicitly true. */
  storage?: FileStorage;
  closeStorage?: boolean;
  resolveModel?: ModelResolver;
  approvalHandler?: ApprovalHandler;
  /** Direct CAD MCP calls: ask, auto (asks for run_script code mode), or full/yolo. */
  cadMcpApprovalPolicy?: import("@engbench/protocol").CadMcpApprovalPolicy;
  /** Interactive approval wait and request lifetime. Defaults remain 30s and 5min. */
  approvalTimeoutMs?: number;
  approvalDefaultTtlMs?: number;
  /** Enable Chief Engineer instructions and project-scoped specialist subagents. */
  chiefEngineer?: boolean;
  /** Maximum model calls in one agent turn. Defaults to the agent loop default. */
  maxSteps?: number;
  /** Explicit project-scoped specialist subagent roles for PersistentAgentLoop. */
  specialists?: readonly import("../agent/specialists").EngineeringSpecialist[];
  /** Optional host-owned system instructions for the persistent agent. */
  instructions?:
    | string
    | ((
        run: import("../agent/types").AgentRunRecord,
      ) => string | Promise<string>);
  /**
   * Caller-supplied EngineeringSession.agentRpc (or an equivalent approval-aware
   * host-only wrapper), never a raw transport or the public UI/wire RPC.
   */
  sessionRpc?: EngineeringRpc | ((ports: HostPorts) => EngineeringRpc);
  /** Model tool allowlist. Defaults to every MCP method; writes and hardware remain approval-gated. */
  allowMethods?: readonly EngineeringMethod[];
  /** Set false to disable autonomous routines, or tune the poll/auto-start behavior. */
  botLoop?:
    | false
    | {
        pollIntervalMs?: number;
        autoStart?: boolean;
        onError?: (error: unknown) => void;
      };
  modelAdapter?: ModelAdapter;
  recoverOnStart?: boolean;
  projectScopeResolver?: ProjectScopeResolver;
  /** Alias for projectScopeResolver, matching FileMemoryPort composition. */
  resolveProjectScope?: ProjectScopeResolver;
  /** Extra repo/group/system/team/org scopes included in default recall only. */
  additionalRecallScopes?: FileMemoryPortOptions["additionalRecallScopes"];
  /** Additional host-known values to refuse without exposing them in errors. */
  knownSecrets?: FileMemoryPortOptions["knownSecrets"];
  worktreeRoot?: string;
  claimTimeoutMs?: number;
  /** Explicit local actor, or an authenticated resolver for a shared host. */
  actor?: HostActor;
  resolveActor?: HostActorResolver;
  now?: () => number;
  idGenerator?: () => string;
}

export interface FileHostRuntime {
  readonly router: HostRpcRouter;
  readonly eventBus: HostEventBus;
  onEvent(
    listener: (event: import("@engbench/protocol").HostPushEvent) => void,
  ): () => void;
  prepareForRestart(): Promise<Array<{ threadId: string; runId: string }>>;
  readonly ports: HostPorts;
  readonly storage: FileStorage;
  readonly workspace: FileWorkspaceAdapter;
  readonly threads: FileThreadAdapter;
  readonly memory: FileMemoryPort;
  readonly bots: FileBotPort;
  readonly approvals: PersistentApprovalPort;
  readonly agent: PersistentAgentLoop | undefined;
  readonly botLoop: BotAgentRunner | undefined;
  /** Idempotent. Does not close the caller-owned session RPC or model provider. */
  close(): Promise<void>;
}

/** Construct all file adapters over one backend and expose only the host router boundary. */
export function createFileHostRuntime(
  options: FileHostRuntimeOptions,
): FileHostRuntime {
  if (!options || (!options.storage && !options.dataDir)) {
    throw new TypeError(
      "createFileHostRuntime requires dataDir or FileStorage.",
    );
  }
  if (options.actor && options.resolveActor) {
    throw new TypeError("Configure exactly one of actor or resolveActor.");
  }
  if (options.resolveModel && !options.sessionRpc) {
    throw new TypeError(
      "sessionRpc is required with resolveModel; supply EngineeringSession.agentRpc, never a raw transport or public RPC.",
    );
  }

  const storage = options.storage ?? new FileStorage(options.dataDir!);
  const closeStorage = options.closeStorage ?? !options.storage;
  const backend = storage.workspace;
  const approvals = new PersistentApprovalPort({
    backend,
    handler: options.approvalHandler,
    timeoutMs: options.approvalTimeoutMs,
    defaultTtlMs: options.approvalDefaultTtlMs,
    now: options.now,
    idGenerator: options.idGenerator,
    closeBackend: false,
  });
  const workspace = new FileWorkspaceAdapter({
    backend,
    cwd: options.cwd,
    worktreeRoot: options.worktreeRoot,
    now: options.now,
    closeBackend: false,
    approveWorktreeRemoval: (request) =>
      approvals.authorize({
        method: "worktree.remove",
        projectPath: request.path,
        readOnly: false,
        workspaceId: request.workspace.id,
        input: {
          worktreeId: request.worktree.id,
          path: request.path,
          workspaceId: request.workspace.id,
        },
      }),
  });
  const eventBus = new HostEventBus();
  const threads = new FileThreadAdapter({
    backend,
    threadLog: storage.threadLog,
    workspaces: workspace,
    now: options.now,
    closeBackend: false,
    onEvent: (event) => eventBus.emit(event),
  });
  const memory = new FileMemoryPort({
    backend,
    cwd: options.cwd,
    projectScopeResolver: options.projectScopeResolver,
    resolveProjectScope: options.resolveProjectScope,
    additionalRecallScopes: options.additionalRecallScopes,
    knownSecrets: options.knownSecrets,
    now: options.now,
    idGenerator: options.idGenerator,
    closeBackend: false,
  });
  const bots = new FileBotPort(backend, {
    now: options.now,
    createId: options.idGenerator,
    claimTimeoutMs: options.claimTimeoutMs,
    closeBackend: false,
    workspaceExists: async (workspaceId) =>
      (await workspace.list()).some(
        (candidate) => candidate.id === workspaceId,
      ),
    threadExists: async (threadId, workspaceId) =>
      (await threads.get(threadId))?.workspaceId === workspaceId,
  });

  const ports: HostPorts = {
    workspace,
    threads,
    memory,
    bots,
    approvals,
    approvalAdmin: approvals,
  };
  let agent: PersistentAgentLoop | undefined;
  let botLoop: BotAgentRunner | undefined;
  let autoStartBotLoop = false;
  if (options.resolveModel) {
    const sessionRpc =
      typeof options.sessionRpc === "function"
        ? options.sessionRpc(ports)
        : options.sessionRpc;
    if (!sessionRpc || typeof sessionRpc.request !== "function") {
      throw new TypeError(
        "sessionRpc must supply an approval-aware EngineeringRpc request method.",
      );
    }
    agent = new PersistentAgentLoop({
      threads,
      backend,
      resolveModel: options.resolveModel,
      allowMethods: options.allowMethods ?? ENGINEERING_METHODS,
      rpc: sessionRpc,
      memory,
      approvals,
      cadMcpApprovalPolicy: options.cadMcpApprovalPolicy,
      maxSteps: options.maxSteps,
      workspaces: workspace,
      cwd: options.cwd,
      modelAdapter: options.modelAdapter,
      recoverOnStart: options.recoverOnStart,
      chiefEngineer: options.chiefEngineer,
      specialists: options.specialists,
      instructions: options.instructions,
      now: options.now,
      idGenerator: options.idGenerator,
      onEvent: (event) => eventBus.emit(event),
      dataDir: options.dataDir,
    });
    ports.agentLoop = agent;
    if (options.botLoop !== false) {
      const config = options.botLoop ?? {};
      botLoop = new BotAgentRunner({
        bots,
        agent,
        now: options.now,
        pollIntervalMs: config.pollIntervalMs,
        onError: config.onError,
      });
      autoStartBotLoop = config.autoStart ?? true;
    }
  }

  const resolveActor =
    options.resolveActor ?? (options.actor ? () => options.actor! : undefined);
  const router = new HostRpcRouter({ ports, resolveActor });
  if (botLoop && autoStartBotLoop) botLoop.start();
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      const errors: unknown[] = [];
      const attempt = async (
        operation: () => Promise<unknown>,
      ): Promise<void> => {
        try {
          await operation();
        } catch (error) {
          errors.push(error);
        }
      };

      // Stop polling and drain claimed bot work before cancelling interactive agent runs.
      await attempt(async () => {
        await botLoop?.close();
      });
      if (agent) {
        await attempt(async () => {
          const active = (await agent.listRuns()).filter(
            (run) => run.status === "pending" || run.status === "running",
          );
          for (const run of active) {
            await agent.cancel({
              threadId: run.threadId,
              runId: run.runId,
              reason: "Host runtime closed",
            });
          }
        });
      }
      await attempt(() => approvals.close());
      await attempt(() => bots.close());
      await attempt(() => memory.close());
      await attempt(() => threads.close());
      await attempt(() => workspace.close());
      if (closeStorage) await attempt(() => storage.close());
      if (errors.length) {
        throw new AggregateError(
          errors,
          "One or more host runtime components failed to close.",
        );
      }
    })();
    return closePromise;
  };

  return {
    router,
    eventBus,
    onEvent: (
      listener: (event: import("@engbench/protocol").HostPushEvent) => void,
    ) => eventBus.onEvent(listener),
    prepareForRestart: () =>
      agent ? agent.prepareForRestart() : Promise.resolve([]),
    ports,
    storage,
    workspace,
    threads,
    memory,
    bots,
    approvals,
    agent,
    botLoop,
    close,
  };
}
