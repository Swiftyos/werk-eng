import type {
  AgentLoopPort,
  BotPort,
  BotTickInput,
  DueBotRoutine,
} from "@engbench/core";

export interface BotAgentRunnerOptions {
  bots: BotPort;
  agent: AgentLoopPort;
  now?: () => number;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export type BotRoutineRunStatus =
  "acknowledged" | "retry_scheduled" | "failed" | "settlement_failed";

export interface BotRoutineRunResult {
  botId: string;
  routineId: string;
  threadId: string;
  workspaceId: string;
  claimId?: string;
  runId?: string;
  status: BotRoutineRunStatus;
  error?: string;
}

/** Executes leased routines through the same host-owned agent as interactive turns. */
export class BotAgentRunner {
  private readonly bots: BotPort;
  private readonly agent: AgentLoopPort;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly onError: (error: unknown) => void;
  private timer: NodeJS.Timeout | undefined;
  private active: Promise<BotRoutineRunResult[]> | undefined;
  private closed = false;
  private lastError: string | undefined;

  constructor(options: BotAgentRunnerOptions) {
    if (!options?.bots || !options.agent) {
      throw new TypeError("BotAgentRunner requires bots and agent ports.");
    }
    this.bots = options.bots;
    this.agent = options.agent;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    if (
      !Number.isSafeInteger(this.pollIntervalMs) ||
      this.pollIntervalMs <= 0
    ) {
      throw new RangeError("pollIntervalMs must be a positive safe integer.");
    }
    this.onError = options.onError ?? (() => undefined);
  }

  get error(): string | undefined {
    return this.lastError;
  }

  /** Start polling. The timer is unreferenced so it cannot keep a CLI process alive. */
  start(): void {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => {
      void this.runDue().catch((error) => {
        this.lastError = errorMessage(error);
        this.onError(error);
      });
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Stop future polls and wait for already claimed work to settle. */
  async close(): Promise<void> {
    this.stop();
    this.closed = true;
    await this.active;
  }

  /**
   * Claim and execute currently due routines sequentially. Concurrent callers share
   * one drain, preventing duplicate local execution of the same claimed occurrence.
   */
  async runDue(input: BotTickInput = {}): Promise<BotRoutineRunResult[]> {
    if (this.closed) throw new Error("Bot agent runner is closed.");
    if (this.active) return this.active;
    const pending = this.executeDue(input);
    this.active = pending;
    try {
      const results = await pending;
      this.lastError = undefined;
      return results;
    } catch (error) {
      this.lastError = errorMessage(error);
      throw error;
    } finally {
      if (this.active === pending) this.active = undefined;
    }
  }

  private async executeDue(
    input: BotTickInput,
  ): Promise<BotRoutineRunResult[]> {
    const claims = await this.bots.tick(input);
    const results: BotRoutineRunResult[] = [];
    for (const claim of claims) results.push(await this.executeClaim(claim));
    return results;
  }

  private async blockAutomaticRetry(
    claimId: string,
    detail: string,
  ): Promise<string> {
    try {
      await this.bots.fail?.({
        claimId,
        now: this.now(),
        error: detail.slice(0, 2_000),
        retry: false,
      });
      return "";
    } catch (error) {
      return " Claim settlement failed: " + errorMessage(error);
    }
  }

  private async executeClaim(
    claim: DueBotRoutine,
  ): Promise<BotRoutineRunResult> {
    const base = {
      botId: claim.botId,
      routineId: claim.routine.id,
      threadId: claim.threadId,
      workspaceId: claim.workspaceId,
      ...(claim.claimId ? { claimId: claim.claimId } : {}),
    };
    if (!claim.claimId || !this.bots.acknowledge || !this.bots.fail) {
      return {
        ...base,
        status: "failed",
        error:
          "A full claim id and acknowledge/fail support are required; the routine was not executed.",
      };
    }
    const claimId = claim.claimId;
    let run: Awaited<ReturnType<AgentLoopPort["run"]>>;
    try {
      const bot = await this.bots.get(claim.botId);
      if (
        !bot ||
        !bot.enabled ||
        bot.threadId !== claim.threadId ||
        bot.workspaceId !== claim.workspaceId
      ) {
        throw new Error("Bot or routine context changed before execution.");
      }
      run = await this.agent.run({
        threadId: claim.threadId,
        workspaceId: claim.workspaceId,
        prompt: routinePrompt(bot.job, claim.routine.prompt),
        metadata: {
          botId: claim.botId,
          routineId: claim.routine.id,
          claimId,
          ...(claim.scheduledFor !== undefined
            ? { scheduledFor: claim.scheduledFor }
            : {}),
        },
      });
    } catch (error) {
      const detail = errorMessage(error);
      try {
        const released = await this.bots.fail({
          claimId,
          now: this.now(),
          error: detail.slice(0, 2_000),
        });
        return {
          ...base,
          status: released ? "retry_scheduled" : "settlement_failed",
          error: released
            ? detail
            : detail + " Claim failure could not be settled.",
        };
      } catch (settlementError) {
        return {
          ...base,
          status: "settlement_failed",
          error:
            detail +
            "; claim settlement failed: " +
            errorMessage(settlementError),
        };
      }
    }

    if (run.status === "completed") {
      // Engineering side effects may already have committed even if acknowledgement was lost.
      const detail =
        "Completed claim acknowledgement failed; it was not released for automatic retry.";
      try {
        const acknowledged = await this.bots.acknowledge({
          claimId,
          now: this.now(),
          indeterminateOnFailure: true,
        });
        if (acknowledged)
          return { ...base, runId: run.runId, status: "acknowledged" };
        const settlement = await this.blockAutomaticRetry(claimId, detail);
        return {
          ...base,
          runId: run.runId,
          status: "settlement_failed",
          error: detail + settlement,
        };
      } catch (error) {
        const settlement = await this.blockAutomaticRetry(
          claimId,
          detail + " " + errorMessage(error),
        );
        return {
          ...base,
          runId: run.runId,
          status: "settlement_failed",
          error: detail + " " + errorMessage(error) + settlement,
        };
      }
    }

    if (run.status === "cancelled") {
      const detail =
        run.error ??
        "Agent run was cancelled after possible engineering side effects.";
      const settlement = await this.blockAutomaticRetry(claimId, detail);
      return {
        ...base,
        runId: run.runId,
        status: "settlement_failed",
        error:
          detail +
          " Automatic retry is blocked pending manual settlement." +
          settlement,
      };
    }

    const detail =
      run.error ?? "Agent run ended with status " + run.status + ".";
    try {
      const released = await this.bots.fail({
        claimId,
        now: this.now(),
        error: detail.slice(0, 2_000),
      });
      return {
        ...base,
        runId: run.runId,
        status: released ? "retry_scheduled" : "settlement_failed",
        error: released
          ? detail
          : detail + " Claim failure could not be settled.",
      };
    } catch (error) {
      return {
        ...base,
        runId: run.runId,
        status: "settlement_failed",
        error: detail + "; claim settlement failed: " + errorMessage(error),
      };
    }
  }
}

function routinePrompt(job: string, prompt: string): string {
  const newline = String.fromCharCode(10);
  return [
    job.trim() ? "Bot job:" + newline + job.trim() : "",
    "Scheduled routine:" + newline + prompt.trim(),
    "The host has already bound this run to the bot thread and workspace. " +
      "Use the provided engineering tools; project scope and approvals are enforced by the host.",
  ]
    .filter(Boolean)
    .join(newline + newline);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
