import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  BotInfo,
  BotRoutineConfig,
  BotTriggerConfig,
  HostRecord,
  RoutineSchedule,
} from "@engbench/protocol";
import type {
  BotListInput,
  BotPort,
  BotSaveInput,
  BotTickInput,
  DueBotRoutine,
} from "@engbench/core";
import {
  RevConflict,
  StaleWriterError,
  type CollectionWrite,
  type DataBackend,
} from "../storage/backend";

const PROTOCOL_VERSION = 1 as const;
const MAX_COLLECTION_ITEMS = 20;
const MAX_WRITE_ATTEMPTS = 16;
const DEFAULT_CLAIM_TIMEOUT_MS = 5 * 60_000;

/** Routine input also accepts the reference host's create shape, without storage cursors. */
export type BotRoutineSave = Omit<
  BotRoutineConfig,
  "id" | "nextRunAt" | "lastRunAt"
> &
  Partial<Pick<BotRoutineConfig, "id" | "nextRunAt" | "lastRunAt">>;

/** Trigger input also accepts the reference host's create shape, without its fired cursor. */
export type BotTriggerSave = Omit<BotTriggerConfig, "id" | "lastFiredAt"> &
  Partial<Pick<BotTriggerConfig, "id" | "lastFiredAt">>;

export interface FileBotSaveInput extends Omit<
  BotSaveInput,
  "routines" | "triggers"
> {
  routines?: BotRoutineSave[];
  triggers?: BotTriggerSave[];
}

export interface FileBotPortOptions {
  now?: () => number;
  createId?: () => string;
  /** Return false to reject a bot whose workspace no longer exists. */
  workspaceExists?: (workspaceId: string) => boolean | Promise<boolean>;
  /** Implementations should also verify that the thread belongs to workspaceId. */
  threadExists?: (
    threadId: string,
    workspaceId: string,
  ) => boolean | Promise<boolean>;
  /** A claimed routine becomes eligible for another host after this lease. */
  claimTimeoutMs?: number;
  botsCollection?: string;
  claimsCollection?: string;
  /** Defaults to false because host ports commonly share one DataBackend. */
  closeBackend?: boolean;
}

/** A due routine atomically leased to one host. No prompt has been executed by the port. */
export interface ClaimedBotRoutine extends DueBotRoutine {
  claimId: string;
  /** The nextRunAt value that made this occurrence due. */
  scheduledFor: number;
  claimedAt: number;
  claimExpiresAt: number;
}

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

/**
 * Host-neutral event input. Filter keys address fields and optional context IDs.
 * Arrays match any listed value (empty matches all); other values use deep equality.
 */
export interface BotHostEvent {
  event: string;
  at?: number;
  fields?: Record<string, unknown>;
  threadId?: string;
  workspaceId?: string;
}

export interface BotTriggerMatch {
  botId: string;
  threadId: string;
  workspaceId: string;
  trigger: BotTriggerConfig;
  event: BotHostEvent & { at: number };
}

interface StoredBot extends BotInfo {
  /** DataBackend optimistic revision; not part of the public protocol record. */
  rev: number;
}

type ClaimStatus =
  "claimed" | "acknowledged" | "failed" | "expired" | "indeterminate";

interface RoutineClaimRecord extends HostRecord {
  id: string;
  rev: number;
  botId: string;
  routineId: string;
  threadId: string;
  workspaceId: string;
  routine: BotRoutineConfig;
  scheduledFor: number;
  claimedAt: number;
  claimExpiresAt: number;
  status: ClaimStatus;
  acknowledgedAt?: number;
  failedAt?: number;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new TypeError(
      label + " must be a non-empty string of at most 200 characters.",
    );
  }
  return value;
}

function assertTimestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      label + " must be a non-negative safe integer epoch timestamp.",
    );
  }
  return value;
}

function assertNullableTimestamp(value: unknown, label: string): number | null {
  return value === null ? null : assertTimestamp(value, label);
}

function assertPrompt(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 20_000) {
    throw new TypeError(
      label + " must be a non-empty string of at most 20000 characters.",
    );
  }
  return value.trim();
}

function assertMetadata(value: unknown, label: string): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new TypeError(label + " must be an object.");
  try {
    if (typeof JSON.stringify(value) !== "string")
      throw new Error("not serializable");
  } catch (error) {
    throw new TypeError(label + " must be JSON serializable.", {
      cause: error,
    });
  }
}

function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new TypeError(label + " has unknown field " + key + ".");
  }
}

function assertSchedule(
  value: unknown,
  label = "Routine schedule",
): RoutineSchedule {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new TypeError(label + " must be an object with a kind.");
  }
  if (value.kind === "once") {
    assertExactKeys(value, ["kind", "at"], label);
    assertTimestamp(value.at, label + ".at");
    return structuredClone(value) as unknown as RoutineSchedule;
  }
  if (value.kind === "interval") {
    assertExactKeys(value, ["kind", "everyMs"], label);
    if (
      typeof value.everyMs !== "number" ||
      !Number.isSafeInteger(value.everyMs) ||
      value.everyMs <= 0
    ) {
      throw new TypeError(label + ".everyMs must be a positive safe integer.");
    }
    return structuredClone(value) as unknown as RoutineSchedule;
  }
  if (value.kind === "cron") {
    // Never persist a config this adapter cannot schedule correctly, even when disabled.
    throw new TypeError(
      "Cron schedules are not supported by FileBotPort; use once or interval.",
    );
  }
  throw new TypeError(
    label + " has unsupported kind " + String(value.kind) + ".",
  );
}

function assertRoutine(
  value: unknown,
  label: string,
): asserts value is BotRoutineConfig {
  if (!isRecord(value)) throw new TypeError(label + " must be an object.");
  assertExactKeys(
    value,
    ["id", "prompt", "schedule", "enabled", "nextRunAt", "lastRunAt"],
    label,
  );
  assertId(value.id, label + ".id");
  assertPrompt(value.prompt, label + ".prompt");
  assertSchedule(value.schedule, label + ".schedule");
  if (typeof value.enabled !== "boolean")
    throw new TypeError(label + ".enabled must be boolean.");
  assertNullableTimestamp(value.nextRunAt, label + ".nextRunAt");
  assertNullableTimestamp(value.lastRunAt, label + ".lastRunAt");
}

function assertTrigger(
  value: unknown,
  label: string,
): asserts value is BotTriggerConfig {
  if (!isRecord(value)) throw new TypeError(label + " must be an object.");
  assertExactKeys(
    value,
    ["id", "event", "prompt", "enabled", "filter", "lastFiredAt"],
    label,
  );
  assertId(value.id, label + ".id");
  assertId(value.event, label + ".event");
  assertPrompt(value.prompt, label + ".prompt");
  if (typeof value.enabled !== "boolean")
    throw new TypeError(label + ".enabled must be boolean.");
  assertMetadata(value.filter, label + ".filter");
  assertNullableTimestamp(value.lastFiredAt, label + ".lastFiredAt");
}

function assertUniqueIds(
  values: readonly { id: string }[],
  label: string,
): void {
  const ids = values.map((value) => value.id);
  if (new Set(ids).size !== ids.length)
    throw new TypeError("Duplicate " + label + " ID.");
}

function validateStoredBot(value: unknown): asserts value is StoredBot {
  if (!isRecord(value)) throw new TypeError("Stored bot must be an object.");
  assertExactKeys(
    value,
    [
      "version",
      "rev",
      "id",
      "name",
      "job",
      "threadId",
      "workspaceId",
      "routines",
      "triggers",
      "enabled",
      "createdAt",
      "updatedAt",
      "metadata",
    ],
    "Stored bot",
  );
  if (value.version !== PROTOCOL_VERSION)
    throw new TypeError("Unsupported bot protocol version.");
  if (
    typeof value.rev !== "number" ||
    !Number.isSafeInteger(value.rev) ||
    value.rev < 0
  ) {
    throw new TypeError("Stored bot has an invalid revision.");
  }
  assertId(value.id, "Bot ID");
  assertId(value.workspaceId, "Bot workspaceId");
  assertId(value.threadId, "Bot threadId");
  if (
    typeof value.name !== "string" ||
    !value.name.trim() ||
    value.name.length > 60
  ) {
    throw new TypeError(
      "Bot name must be a non-empty string of at most 60 characters.",
    );
  }
  if (typeof value.job !== "string" || value.job.length > 20_000) {
    throw new TypeError(
      "Bot job must be a string of at most 20000 characters.",
    );
  }
  if (typeof value.enabled !== "boolean")
    throw new TypeError("Bot enabled must be boolean.");
  assertTimestamp(value.createdAt, "Bot createdAt");
  assertTimestamp(value.updatedAt, "Bot updatedAt");
  assertMetadata(value.metadata, "Bot metadata");
  if (
    !Array.isArray(value.routines) ||
    value.routines.length > MAX_COLLECTION_ITEMS
  ) {
    throw new TypeError("Bot routines must be an array of at most 20 items.");
  }
  value.routines.forEach((routine, index) =>
    assertRoutine(routine, "Routine " + index),
  );
  assertUniqueIds(value.routines, "routine");
  if (
    !Array.isArray(value.triggers) ||
    value.triggers.length > MAX_COLLECTION_ITEMS
  ) {
    throw new TypeError("Bot triggers must be an array of at most 20 items.");
  }
  value.triggers.forEach((trigger, index) =>
    assertTrigger(trigger, "Trigger " + index),
  );
  assertUniqueIds(value.triggers, "trigger");
}

function validateClaim(value: unknown): asserts value is RoutineClaimRecord {
  if (!isRecord(value) || value.version !== PROTOCOL_VERSION) {
    throw new TypeError("Unsupported routine claim record.");
  }
  assertId(value.id, "Claim ID");
  if (
    typeof value.rev !== "number" ||
    !Number.isSafeInteger(value.rev) ||
    value.rev < 0
  ) {
    throw new TypeError("Routine claim has an invalid revision.");
  }
  for (const key of [
    "botId",
    "routineId",
    "threadId",
    "workspaceId",
  ] as const) {
    assertId(value[key], "Claim " + key);
  }
  assertRoutine(value.routine, "Claim routine");
  assertTimestamp(value.scheduledFor, "Claim scheduledFor");
  assertTimestamp(value.claimedAt, "Claim claimedAt");
  assertTimestamp(value.claimExpiresAt, "Claim claimExpiresAt");
  if (
    !["claimed", "acknowledged", "failed", "expired", "indeterminate"].includes(
      String(value.status),
    )
  ) {
    throw new TypeError("Routine claim has an invalid status.");
  }
  if (value.acknowledgedAt !== undefined)
    assertTimestamp(value.acknowledgedAt, "Claim acknowledgedAt");
  if (value.failedAt !== undefined)
    assertTimestamp(value.failedAt, "Claim failedAt");
  if (value.error !== undefined && typeof value.error !== "string") {
    throw new TypeError("Routine claim error must be a string.");
  }
}

function publicBot(record: StoredBot): BotInfo {
  const { rev: _rev, ...bot } = record;
  void _rev;
  return structuredClone(bot);
}

function publicClaim(record: RoutineClaimRecord): ClaimedBotRoutine {
  return {
    claimId: record.id,
    botId: record.botId,
    threadId: record.threadId,
    workspaceId: record.workspaceId,
    routine: structuredClone(record.routine),
    scheduledFor: record.scheduledFor,
    claimedAt: record.claimedAt,
    claimExpiresAt: record.claimExpiresAt,
  };
}

function claimKey(botId: string, routineId: string): string {
  return JSON.stringify([botId, routineId]);
}

function occurrenceKey(
  botId: string,
  routineId: string,
  scheduledFor: number,
): string {
  return JSON.stringify([botId, routineId, scheduledFor]);
}

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(label + " exceeds the safe timestamp range.");
  return value;
}

function intervalAfter(everyMs: number, anchor: number, after: number): number {
  if (after <= anchor)
    return safeTimestamp(anchor + everyMs, "Interval nextRunAt");
  const steps = Math.floor((after - anchor) / everyMs) + 1;
  return safeTimestamp(anchor + steps * everyMs, "Interval nextRunAt");
}

function isWriteConflict(error: unknown): boolean {
  return (
    error instanceof RevConflict ||
    error instanceof StaleWriterError ||
    (error instanceof Error &&
      (error.name === "RevConflict" || error.name === "StaleWriterError"))
  );
}

function normalizedEvent(
  input: BotHostEvent,
  fallbackNow: number,
): BotHostEvent & { at: number } {
  if (!isRecord(input)) throw new TypeError("Bot event must be an object.");
  const event = assertId(input.event, "Event name");
  const at =
    input.at === undefined
      ? assertTimestamp(fallbackNow, "Event at")
      : assertTimestamp(input.at, "Event at");
  assertMetadata(input.fields, "Event fields");
  if (input.threadId !== undefined) assertId(input.threadId, "Event threadId");
  if (input.workspaceId !== undefined)
    assertId(input.workspaceId, "Event workspaceId");
  return {
    event,
    at,
    ...(input.fields !== undefined && {
      fields: structuredClone(input.fields),
    }),
    ...(input.threadId !== undefined && { threadId: input.threadId }),
    ...(input.workspaceId !== undefined && { workspaceId: input.workspaceId }),
  };
}

function filterMatches(
  filter: Record<string, unknown> | undefined,
  event: BotHostEvent & { at: number },
): boolean {
  const fields: Record<string, unknown> = {
    ...(event.threadId !== undefined && { threadId: event.threadId }),
    ...(event.workspaceId !== undefined && { workspaceId: event.workspaceId }),
    ...event.fields,
  };
  return Object.entries(filter ?? {}).every(([key, expected]) => {
    if (Array.isArray(expected)) {
      return (
        expected.length === 0 ||
        (Object.prototype.hasOwnProperty.call(fields, key) &&
          expected.some((candidate) =>
            isDeepStrictEqual(candidate, fields[key]),
          ))
      );
    }
    return (
      Object.prototype.hasOwnProperty.call(fields, key) &&
      isDeepStrictEqual(expected, fields[key])
    );
  });
}

/**
 * File-backed bot persistence and scheduling over DataBackend.
 *
 * tick() claims due work with a lease but does not advance it. acknowledge()
 * advances exactly that occurrence; fail() releases it for a later tick. Once
 * routines are removed on acknowledgement, matching the reference host. Interval
 * catch-up is coalesced to one next occurrence strictly after acknowledgement.
 */
export class FileBotPort implements BotPort {
  private readonly botsCollection: string;
  private readonly claimsCollection: string;
  private readonly claimTimeoutMs: number;
  private readonly closeBackend: boolean;
  private tail: Promise<void> = Promise.resolve();
  private accepting = true;
  private closed = false;

  constructor(
    private readonly backend: DataBackend,
    private readonly options: FileBotPortOptions = {},
  ) {
    this.botsCollection = options.botsCollection ?? "bots";
    this.claimsCollection = options.claimsCollection ?? "bot-routine-claims";
    this.claimTimeoutMs = options.claimTimeoutMs ?? DEFAULT_CLAIM_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(this.claimTimeoutMs) ||
      this.claimTimeoutMs <= 0
    ) {
      throw new TypeError("claimTimeoutMs must be a positive safe integer.");
    }
    this.closeBackend = options.closeBackend ?? false;
    assertId(this.botsCollection, "botsCollection");
    assertId(this.claimsCollection, "claimsCollection");
  }

  list(input: BotListInput = {}): Promise<BotInfo[]> {
    return this.run(async () => {
      if (input.workspaceId !== undefined)
        assertId(input.workspaceId, "workspaceId");
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
        throw new TypeError("enabled filter must be boolean.");
      }
      const bots = await this.readBots();
      return bots
        .filter(
          (bot) =>
            input.workspaceId === undefined ||
            bot.workspaceId === input.workspaceId,
        )
        .filter(
          (bot) => input.enabled === undefined || bot.enabled === input.enabled,
        )
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(publicBot);
    });
  }

  get(botId: string): Promise<BotInfo | undefined> {
    return this.run(async () => {
      assertId(botId, "botId");
      const bot = (await this.readBots()).find(
        (candidate) => candidate.id === botId,
      );
      return bot && publicBot(bot);
    });
  }

  save(input: FileBotSaveInput): Promise<BotInfo> {
    return this.run(() => this.writeWithRetry(() => this.saveOnce(input)));
  }

  remove(botId: string): Promise<void> {
    return this.run(() =>
      this.writeWithRetry(async () => {
        assertId(botId, "botId");
        const bots = await this.readBots();
        const bot = bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        const claims = (await this.readClaims()).filter(
          (claim) => claim.botId === botId,
        );
        const batch: Record<string, CollectionWrite> = {
          [this.botsCollection]: {
            delete: [botId],
            expectedRev: { [botId]: bot.rev },
          },
        };
        if (claims.length) {
          batch[this.claimsCollection] = {
            delete: claims.map((claim) => claim.id),
            expectedRev: Object.fromEntries(
              claims.map((claim) => [claim.id, claim.rev]),
            ),
          };
        }
        await this.backend.write(batch);
      }),
    );
  }

  tick(input: BotTickInput = {}): Promise<ClaimedBotRoutine[]> {
    return this.run(() => this.writeWithRetry(() => this.tickOnce(input)));
  }

  /**
   * Completes a claimed occurrence. Returns false for unknown, stale, expired,
   * or already settled claims. Optional indeterminate handling blocks automatic retry.
   */
  acknowledge(input: string | BotAcknowledgeInput): Promise<boolean> {
    return this.run(() =>
      this.writeWithRetry(() => this.acknowledgeOnce(input)),
    );
  }

  /**
   * Releases an occurrence for retry by default. retry:false blocks automatic execution;
   * retry:true on an indeterminate claim is the explicit manual retry decision.
   */
  fail(input: string | BotFailInput): Promise<boolean> {
    return this.run(() => this.writeWithRetry(() => this.failOnce(input)));
  }

  /** Side-effect-free trigger matching; no prompt or agent run is executed. */
  match(input: BotHostEvent): Promise<BotTriggerMatch[]> {
    return this.run(async () => {
      const event = normalizedEvent(input, this.now());
      return this.matching(await this.readBots(), event);
    });
  }

  /**
   * Atomically marks all currently matching triggers fired and returns their work.
   * Each successful call is one dispatch; callers must deduplicate external event
   * delivery themselves if more than one host can receive the same occurrence.
   */
  dispatch(input: BotHostEvent): Promise<BotTriggerMatch[]> {
    return this.run(() =>
      this.writeWithRetry(async () => {
        const event = normalizedEvent(input, this.now());
        const bots = await this.readBots();
        const matches = this.matching(bots, event);
        if (!matches.length) return [];

        const byBot = new Map<string, BotTriggerMatch[]>();
        for (const match of matches) {
          const group = byBot.get(match.botId) ?? [];
          group.push(match);
          byBot.set(match.botId, group);
        }
        const put: StoredBot[] = [];
        const expectedRev: Record<string, number> = {};
        for (const [botId, botMatches] of byBot) {
          const original = bots.find((bot) => bot.id === botId)!;
          const updated = structuredClone(original);
          updated.rev++;
          for (const match of botMatches) {
            const trigger = updated.triggers.find(
              (candidate) => candidate.id === match.trigger.id,
            )!;
            trigger.lastFiredAt = event.at;
            match.trigger = structuredClone(trigger);
          }
          put.push(updated);
          expectedRev[botId] = original.rev;
        }
        await this.backend.write({
          [this.botsCollection]: { put, expectedRev },
        });
        return matches;
      }),
    );
  }

  async flush(): Promise<void> {
    await this.tail;
    await this.backend.flush();
  }

  /** Stops this port; closes the shared backend only when closeBackend was true. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.accepting = false;
    await this.tail;
    await this.backend.flush();
    if (this.closeBackend) await this.backend.close?.();
    this.closed = true;
  }

  private now(): number {
    return assertTimestamp(this.options.now?.() ?? Date.now(), "now");
  }

  private newId(used: ReadonlySet<string>): string {
    for (let attempt = 0; attempt < 100; attempt++) {
      const id = assertId(
        this.options.createId?.() ?? randomUUID(),
        "Generated ID",
      );
      if (!used.has(id)) return id;
    }
    throw new Error("Could not generate a unique ID.");
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.accepting)
      return Promise.reject(new Error("Bot port is closed."));
    const next = this.tail.then(operation, operation);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async writeWithRetry<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (!isWriteConflict(error) || attempt + 1 >= MAX_WRITE_ATTEMPTS)
          throw error;
        // FileBackend also uses this error for a live cross-process lock.
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(2 ** attempt, 25)),
        );
      }
    }
  }

  private async readBots(): Promise<StoredBot[]> {
    const rows = await this.backend.load<
      Omit<StoredBot, "rev"> & { rev?: number }
    >(this.botsCollection);
    return rows.map((row) => {
      const normalized = {
        ...structuredClone(row),
        rev: row.rev ?? 0,
      } as unknown;
      validateStoredBot(normalized);
      return normalized;
    });
  }

  private async readClaims(): Promise<RoutineClaimRecord[]> {
    const rows = await this.backend.load<
      Omit<RoutineClaimRecord, "rev"> & { rev?: number }
    >(this.claimsCollection);
    return rows.map((row) => {
      const normalized = {
        ...structuredClone(row),
        rev: row.rev ?? 0,
      } as unknown;
      validateClaim(normalized);
      return normalized;
    });
  }

  private async verifyContext(
    workspaceId: string,
    threadId: string,
  ): Promise<void> {
    if (
      this.options.workspaceExists &&
      !(await this.options.workspaceExists(workspaceId))
    ) {
      throw new Error("Workspace " + workspaceId + " does not exist.");
    }
    if (
      this.options.threadExists &&
      !(await this.options.threadExists(threadId, workspaceId))
    ) {
      throw new Error(
        "Thread " +
          threadId +
          " does not exist in workspace " +
          workspaceId +
          ".",
      );
    }
  }

  private async saveOnce(input: FileBotSaveInput): Promise<BotInfo> {
    if (!isRecord(input))
      throw new TypeError("Bot save input must be an object.");
    const now = this.now();
    if (
      typeof input.name !== "string" ||
      !input.name.trim() ||
      input.name.length > 60
    ) {
      throw new TypeError(
        "Bot name must be a non-empty string of at most 60 characters.",
      );
    }
    if (typeof input.job !== "string" || input.job.length > 20_000) {
      throw new TypeError(
        "Bot job must be a string of at most 20000 characters.",
      );
    }
    const workspaceId = assertId(input.workspaceId, "workspaceId");
    const threadId = assertId(input.threadId, "threadId");
    const requestedId =
      input.id === undefined ? undefined : assertId(input.id, "botId");
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
      throw new TypeError("Bot enabled must be boolean.");
    }
    assertMetadata(input.metadata, "Bot metadata");

    const bots = await this.readBots();
    const old = requestedId
      ? bots.find((bot) => bot.id === requestedId)
      : undefined;
    if (requestedId && !old)
      throw new Error("Bot " + requestedId + " not found.");
    const claims = old ? await this.readClaims() : [];
    await this.verifyContext(workspaceId, threadId);

    const id = old?.id ?? this.newId(new Set(bots.map((bot) => bot.id)));
    const routineInput = input.routines ?? old?.routines ?? [];
    const triggerInput = input.triggers ?? old?.triggers ?? [];
    if (
      !Array.isArray(routineInput) ||
      routineInput.length > MAX_COLLECTION_ITEMS
    ) {
      throw new TypeError("Bot routines must be an array of at most 20 items.");
    }
    if (
      !Array.isArray(triggerInput) ||
      triggerInput.length > MAX_COLLECTION_ITEMS
    ) {
      throw new TypeError("Bot triggers must be an array of at most 20 items.");
    }

    const usedRoutineIds = new Set<string>();
    const routines = routineInput.map((candidate, index): BotRoutineConfig => {
      if (!isRecord(candidate))
        throw new TypeError("Routine " + index + " must be an object.");
      const routineId =
        candidate.id === undefined
          ? this.newId(usedRoutineIds)
          : assertId(candidate.id, "Routine " + index + " ID");
      usedRoutineIds.add(routineId);
      const prompt = assertPrompt(
        candidate.prompt,
        "Routine " + index + " prompt",
      );
      const schedule = assertSchedule(
        candidate.schedule,
        "Routine " + index + " schedule",
      );
      if (typeof candidate.enabled !== "boolean") {
        throw new TypeError("Routine " + index + " enabled must be boolean.");
      }
      if (candidate.nextRunAt !== undefined) {
        assertNullableTimestamp(
          candidate.nextRunAt,
          "Routine " + index + " nextRunAt",
        );
      }
      const suppliedLastRunAt =
        candidate.lastRunAt === undefined
          ? null
          : assertNullableTimestamp(
              candidate.lastRunAt,
              "Routine " + index + " lastRunAt",
            );
      const had = old?.routines.find((routine) => routine.id === routineId);
      const sameSchedule = had && isDeepStrictEqual(had.schedule, schedule);
      let nextRunAt: number | null = null;
      if (candidate.enabled) {
        if (sameSchedule && had.enabled && had.nextRunAt !== null) {
          // Editing a prompt must not postpone or duplicate an already pending occurrence.
          nextRunAt = had.nextRunAt;
        } else if (schedule.kind === "once") {
          // A past one-off is saved disabled; one already due while closed remains claimable.
          nextRunAt = schedule.at >= now ? schedule.at : null;
        } else if (schedule.kind === "interval") {
          nextRunAt = safeTimestamp(
            now + schedule.everyMs,
            "Interval nextRunAt",
          );
        } else {
          throw new TypeError("Unsupported routine schedule.");
        }
      }
      return {
        id: routineId,
        prompt,
        schedule,
        enabled: candidate.enabled && nextRunAt !== null,
        nextRunAt,
        lastRunAt: had?.lastRunAt ?? suppliedLastRunAt,
      };
    });
    assertUniqueIds(routines, "routine");

    const usedTriggerIds = new Set<string>();
    const triggers = triggerInput.map((candidate, index): BotTriggerConfig => {
      if (!isRecord(candidate))
        throw new TypeError("Trigger " + index + " must be an object.");
      const triggerId =
        candidate.id === undefined
          ? this.newId(usedTriggerIds)
          : assertId(candidate.id, "Trigger " + index + " ID");
      usedTriggerIds.add(triggerId);
      const event = assertId(candidate.event, "Trigger " + index + " event");
      const prompt = assertPrompt(
        candidate.prompt,
        "Trigger " + index + " prompt",
      );
      if (typeof candidate.enabled !== "boolean") {
        throw new TypeError("Trigger " + index + " enabled must be boolean.");
      }
      assertMetadata(candidate.filter, "Trigger " + index + " filter");
      const suppliedLastFiredAt =
        candidate.lastFiredAt === undefined
          ? null
          : assertNullableTimestamp(
              candidate.lastFiredAt,
              "Trigger " + index + " lastFiredAt",
            );
      const had = old?.triggers.find((trigger) => trigger.id === triggerId);
      return {
        id: triggerId,
        event,
        prompt,
        enabled: candidate.enabled,
        ...(candidate.filter !== undefined && {
          filter: structuredClone(candidate.filter),
        }),
        lastFiredAt: had?.lastFiredAt ?? suppliedLastFiredAt,
      };
    });
    assertUniqueIds(triggers, "trigger");

    const metadata =
      input.metadata === undefined ? old?.metadata : input.metadata;
    const next: StoredBot = {
      version: PROTOCOL_VERSION,
      rev: (old?.rev ?? 0) + 1,
      id,
      name: input.name.trim(),
      job: input.job.trim(),
      workspaceId,
      threadId,
      routines,
      triggers,
      enabled: input.enabled ?? old?.enabled ?? true,
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
      ...(metadata !== undefined && { metadata: structuredClone(metadata) }),
    };

    const batch: Record<string, CollectionWrite> = {
      [this.botsCollection]: {
        put: [next],
        ...(old && { expectedRev: { [id]: old.rev } }),
      },
    };
    if (old) {
      // Invalidate outstanding work if its routine or ongoing context was replaced.
      const changedClaims = claims
        .filter((claim) => {
          if (claim.botId !== id || claim.status !== "claimed") return false;
          const routine = routines.find(
            (candidate) => candidate.id === claim.routineId,
          );
          return (
            !routine ||
            routine.nextRunAt !== claim.scheduledFor ||
            !isDeepStrictEqual(routine.schedule, claim.routine.schedule) ||
            next.threadId !== claim.threadId ||
            next.workspaceId !== claim.workspaceId
          );
        })
        .map((claim) => ({
          ...structuredClone(claim),
          rev: claim.rev + 1,
          status: "failed" as const,
          failedAt: now,
          error: "Routine or bot context changed before acknowledgement.",
        }));
      if (changedClaims.length) {
        batch[this.claimsCollection] = {
          put: changedClaims,
          expectedRev: Object.fromEntries(
            changedClaims.map((claim) => [claim.id, claim.rev - 1]),
          ),
        };
      }
    }
    await this.backend.write(batch);
    return publicBot(next);
  }

  private async tickOnce(input: BotTickInput): Promise<ClaimedBotRoutine[]> {
    if (!isRecord(input))
      throw new TypeError("Bot tick input must be an object.");
    const now =
      input.now === undefined
        ? this.now()
        : assertTimestamp(input.now, "tick.now");
    if (input.botId !== undefined) assertId(input.botId, "tick.botId");
    const claimExpiresAt = safeTimestamp(
      now + this.claimTimeoutMs,
      "Claim expiry",
    );

    const bots = await this.readBots();
    const claims = await this.readClaims();
    const active = new Set(
      claims
        .filter(
          (claim) => claim.status === "claimed" && claim.claimExpiresAt > now,
        )
        .map((claim) => claimKey(claim.botId, claim.routineId)),
    );
    const indeterminate = new Set(
      claims
        .filter((claim) => claim.status === "indeterminate")
        .map((claim) =>
          occurrenceKey(claim.botId, claim.routineId, claim.scheduledFor),
        ),
    );
    const expired = claims.filter(
      (claim) =>
        claim.status === "claimed" &&
        claim.claimExpiresAt <= now &&
        (input.botId === undefined || claim.botId === input.botId),
    );
    const expiredUpdates = expired.map((claim) => ({
      ...structuredClone(claim),
      rev: claim.rev + 1,
      status: "expired" as const,
    }));
    const usedClaimIds = new Set(claims.map((claim) => claim.id));
    const newClaims: RoutineClaimRecord[] = [];
    const botUpdates = new Map<
      string,
      { original: StoredBot; updated: StoredBot }
    >();

    const candidates = bots
      .filter((bot) => input.botId === undefined || bot.id === input.botId)
      .flatMap((bot) => bot.routines.map((routine) => ({ bot, routine })))
      .filter(
        ({ bot, routine }) =>
          bot.enabled &&
          routine.enabled &&
          routine.nextRunAt !== null &&
          routine.nextRunAt <= now &&
          !active.has(claimKey(bot.id, routine.id)) &&
          !indeterminate.has(
            occurrenceKey(bot.id, routine.id, routine.nextRunAt),
          ),
      )
      .sort(
        (a, b) =>
          (a.routine.nextRunAt ?? 0) - (b.routine.nextRunAt ?? 0) ||
          a.bot.id.localeCompare(b.bot.id) ||
          a.routine.id.localeCompare(b.routine.id),
      );

    for (const { bot, routine } of candidates) {
      const scheduledFor = routine.nextRunAt!;
      const claim: RoutineClaimRecord = {
        version: PROTOCOL_VERSION,
        rev: 1,
        id: this.newId(usedClaimIds),
        botId: bot.id,
        routineId: routine.id,
        threadId: bot.threadId,
        workspaceId: bot.workspaceId,
        routine: structuredClone(routine),
        scheduledFor,
        claimedAt: now,
        claimExpiresAt,
        status: "claimed",
      };
      usedClaimIds.add(claim.id);
      newClaims.push(claim);
      let update = botUpdates.get(bot.id);
      if (!update) {
        const updated = structuredClone(bot);
        updated.rev++;
        update = { original: bot, updated };
        botUpdates.set(bot.id, update);
      }
    }

    if (!newClaims.length && !expiredUpdates.length) return [];
    const batch: Record<string, CollectionWrite> = {};
    if (botUpdates.size) {
      batch[this.botsCollection] = {
        put: [...botUpdates.values()].map((update) => update.updated),
        expectedRev: Object.fromEntries(
          [...botUpdates.values()].map((update) => [
            update.original.id,
            update.original.rev,
          ]),
        ),
      };
    }
    const claimPuts = [...expiredUpdates, ...newClaims];
    if (claimPuts.length) {
      batch[this.claimsCollection] = {
        put: claimPuts,
        ...(expiredUpdates.length && {
          expectedRev: Object.fromEntries(
            expiredUpdates.map((claim) => [claim.id, claim.rev - 1]),
          ),
        }),
      };
    }
    await this.backend.write(batch);
    return newClaims
      .map(publicClaim)
      .sort(
        (a, b) =>
          a.scheduledFor - b.scheduledFor ||
          a.botId.localeCompare(b.botId) ||
          a.routine.id.localeCompare(b.routine.id),
      );
  }

  private claimInput(input: string | { claimId: string; now?: number }): {
    claimId: string;
    now: number;
  } {
    const claimId = assertId(
      typeof input === "string" ? input : input?.claimId,
      "claimId",
    );
    const suppliedNow = typeof input === "string" ? undefined : input.now;
    return {
      claimId,
      now:
        suppliedNow === undefined
          ? this.now()
          : assertTimestamp(suppliedNow, "now"),
    };
  }

  private async acknowledgeOnce(
    input: string | BotAcknowledgeInput,
  ): Promise<boolean> {
    const { claimId, now } = this.claimInput(input);
    const indeterminate =
      typeof input === "string"
        ? false
        : (input.indeterminateOnFailure ?? false);
    if (typeof indeterminate !== "boolean") {
      throw new TypeError("indeterminateOnFailure must be boolean.");
    }
    const claims = await this.readClaims();
    const claim = claims.find((candidate) => candidate.id === claimId);
    if (!claim || claim.status !== "claimed") return false;
    if (claim.claimExpiresAt <= now) {
      await this.backend.write({
        [this.claimsCollection]: {
          put: [
            {
              ...claim,
              rev: claim.rev + 1,
              status: indeterminate ? "indeterminate" : "expired",
              ...(indeterminate
                ? {
                    failedAt: now,
                    error:
                      "Completed claim lease expired before acknowledgement; explicit retry is required.",
                  }
                : {}),
            },
          ],
          expectedRev: { [claim.id]: claim.rev },
        },
      });
      return false;
    }

    const bots = await this.readBots();
    const bot = bots.find((candidate) => candidate.id === claim.botId);
    const routine = bot?.routines.find(
      (candidate) => candidate.id === claim.routineId,
    );
    const valid =
      bot &&
      routine &&
      bot.threadId === claim.threadId &&
      bot.workspaceId === claim.workspaceId &&
      routine.nextRunAt === claim.scheduledFor &&
      isDeepStrictEqual(routine.schedule, claim.routine.schedule);
    if (!valid || !bot || !routine) {
      const batch: Record<string, CollectionWrite> = {
        [this.claimsCollection]: {
          put: [
            {
              ...claim,
              rev: claim.rev + 1,
              status: indeterminate ? "indeterminate" : "failed",
              failedAt: now,
              error:
                "Routine or bot context changed before acknowledgement." +
                (indeterminate ? " Explicit retry is required." : ""),
            },
          ],
          expectedRev: { [claim.id]: claim.rev },
        },
      };
      if (bot)
        batch[this.botsCollection] = { expectedRev: { [bot.id]: bot.rev } };
      await this.backend.write(batch);
      return false;
    }

    const updatedBot = structuredClone(bot);
    updatedBot.rev++;
    if (routine.schedule.kind === "once") {
      updatedBot.routines = updatedBot.routines.filter(
        (candidate) => candidate.id !== routine.id,
      );
    } else if (routine.schedule.kind === "interval") {
      const updatedRoutine = updatedBot.routines.find(
        (candidate) => candidate.id === routine.id,
      )!;
      updatedRoutine.lastRunAt = now;
      updatedRoutine.nextRunAt = updatedRoutine.enabled
        ? intervalAfter(routine.schedule.everyMs, claim.scheduledFor, now)
        : null;
    } else {
      throw new TypeError("Unsupported claimed routine schedule.");
    }
    await this.backend.write({
      [this.botsCollection]: {
        put: [updatedBot],
        expectedRev: { [bot.id]: bot.rev },
      },
      [this.claimsCollection]: {
        put: [
          {
            ...claim,
            rev: claim.rev + 1,
            status: "acknowledged",
            acknowledgedAt: now,
          },
        ],
        expectedRev: { [claim.id]: claim.rev },
      },
    });
    return true;
  }

  private async failOnce(input: string | BotFailInput): Promise<boolean> {
    const { claimId, now } = this.claimInput(input);
    const error = typeof input === "string" ? undefined : input.error;
    const retry = typeof input === "string" ? true : (input.retry ?? true);
    if (typeof retry !== "boolean")
      throw new TypeError("retry must be boolean.");
    if (
      error !== undefined &&
      (typeof error !== "string" || error.length > 2_000)
    ) {
      throw new TypeError(
        "Failure error must be a string of at most 2000 characters.",
      );
    }
    const claims = await this.readClaims();
    const claim = claims.find((candidate) => candidate.id === claimId);
    if (!claim) return false;
    if (claim.status === "indeterminate") {
      if (!retry) return false;
      await this.backend.write({
        [this.claimsCollection]: {
          put: [
            {
              ...claim,
              rev: claim.rev + 1,
              status: "failed",
              failedAt: now,
              ...(error !== undefined ? { error } : {}),
            },
          ],
          expectedRev: { [claim.id]: claim.rev },
        },
      });
      return true;
    }
    if (claim.status !== "claimed") return false;
    if (!retry) {
      await this.backend.write({
        [this.claimsCollection]: {
          put: [
            {
              ...claim,
              rev: claim.rev + 1,
              status: "indeterminate",
              failedAt: now,
              error:
                error ??
                "Outcome is indeterminate; explicit retry is required.",
            },
          ],
          expectedRev: { [claim.id]: claim.rev },
        },
      });
      return false;
    }
    const expired = claim.claimExpiresAt <= now;
    await this.backend.write({
      [this.claimsCollection]: {
        put: [
          {
            ...claim,
            rev: claim.rev + 1,
            status: expired ? "expired" : "failed",
            ...(!expired && { failedAt: now }),
            ...(!expired && error !== undefined && { error }),
          },
        ],
        expectedRev: { [claim.id]: claim.rev },
      },
    });
    return !expired;
  }

  private matching(
    bots: readonly StoredBot[],
    event: BotHostEvent & { at: number },
  ): BotTriggerMatch[] {
    const matches: BotTriggerMatch[] = [];
    for (const bot of bots) {
      if (!bot.enabled || event.threadId === bot.threadId) continue;
      for (const trigger of bot.triggers) {
        if (
          !trigger.enabled ||
          trigger.event !== event.event ||
          !filterMatches(trigger.filter, event)
        )
          continue;
        matches.push({
          botId: bot.id,
          threadId: bot.threadId,
          workspaceId: bot.workspaceId,
          trigger: structuredClone(trigger),
          event: structuredClone(event),
        });
      }
    }
    return matches.sort(
      (a, b) =>
        a.botId.localeCompare(b.botId) ||
        a.trigger.id.localeCompare(b.trigger.id),
    );
  }
}
