import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FileDataBackend, MemoryDataBackend } from "../src/storage/index.ts";
import {
  FileBotPort,
  type BotRoutineSave,
  type FileBotSaveInput,
} from "../src/bots/index.ts";

function botInput(overrides: Partial<FileBotSaveInput> = {}): FileBotSaveInput {
  return {
    name: "Helper",
    job: "Help with recurring work.",
    workspaceId: "w1",
    threadId: "t1",
    routines: [],
    triggers: [],
    ...overrides,
  };
}

function routine(overrides: Partial<BotRoutineSave> = {}): BotRoutineSave {
  return {
    id: "routine-1",
    prompt: "Report status.",
    schedule: { kind: "interval", everyMs: 1_000 },
    enabled: true,
    ...overrides,
  };
}

async function temporaryDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "engbench-bots-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("bot CRUD, protocol records, context callbacks, and validation", async () => {
  let now = 1_000;
  const checks: string[] = [];
  const backend = new MemoryDataBackend();
  const port = new FileBotPort(backend, {
    now: () => now,
    workspaceExists: async (workspaceId) => {
      checks.push("workspace:" + workspaceId);
      return workspaceId === "w1";
    },
    threadExists: (threadId, workspaceId) => {
      checks.push("thread:" + threadId + ":" + workspaceId);
      return threadId === "t1" && workspaceId === "w1";
    },
  });

  const created = await port.save(
    botInput({
      name: "  Helper  ",
      routines: [
        routine({
          id: "once",
          prompt: "  Run once.  ",
          schedule: { kind: "once", at: 5_000 },
        }),
      ],
      triggers: [
        {
          id: "trigger",
          event: "thread.finished",
          prompt: "  Inspect the result.  ",
          enabled: true,
          filter: { status: ["failed"] },
        },
      ],
      metadata: { team: "ops" },
    }),
  );
  assert.equal(created.version, 1);
  assert.equal(created.name, "Helper");
  assert.equal(created.enabled, true);
  assert.equal(created.createdAt, 1_000);
  assert.equal(created.updatedAt, 1_000);
  assert.equal(created.routines[0]!.nextRunAt, 5_000);
  assert.equal(created.routines[0]!.lastRunAt, null);
  assert.equal(created.routines[0]!.prompt, "Run once.");
  assert.equal(created.triggers[0]!.lastFiredAt, null);
  assert.equal("rev" in created, false);
  assert.deepEqual(checks, ["workspace:w1", "thread:t1:w1"]);
  assert.equal(
    (await port.list({ workspaceId: "w1", enabled: true })).length,
    1,
  );
  assert.equal((await port.list({ workspaceId: "other" })).length, 0);

  const fetched = await port.get(created.id);
  assert.ok(fetched);
  fetched.name = "mutated copy";
  assert.equal((await port.get(created.id))!.name, "Helper");

  now = 2_000;
  const updated = await port.save({
    id: created.id,
    name: "Helper updated",
    job: "Updated job.",
    workspaceId: "w1",
    threadId: "t1",
    enabled: false,
  });
  assert.equal(updated.createdAt, 1_000);
  assert.equal(updated.updatedAt, 2_000);
  assert.equal(updated.enabled, false);
  assert.equal(updated.routines.length, 1);
  assert.equal(updated.routines[0]!.nextRunAt, 5_000);
  assert.equal(updated.triggers.length, 1);
  assert.deepEqual(updated.metadata, { team: "ops" });
  assert.equal((await port.list({ enabled: false })).length, 1);

  await assert.rejects(
    port.save(botInput({ workspaceId: "missing" })),
    /Workspace missing/,
  );
  await assert.rejects(
    port.save(botInput({ threadId: "missing" })),
    /Thread missing/,
  );
  await assert.rejects(port.save(botInput({ name: " " })), /name/);
  await assert.rejects(port.save(botInput({ workspaceId: "" })), /workspaceId/);
  await assert.rejects(
    port.save(
      botInput({
        routines: [routine({ prompt: " " })],
      }),
    ),
    /prompt/,
  );
  await assert.rejects(
    port.save(
      botInput({
        routines: [routine({ schedule: { kind: "once", at: -1 } })],
      }),
    ),
    /at/,
  );
  await assert.rejects(
    port.save(
      botInput({
        routines: [routine({ schedule: { kind: "interval", everyMs: 0 } })],
      }),
    ),
    /everyMs/,
  );
  await assert.rejects(
    port.save(
      botInput({
        routines: [routine({ schedule: { kind: "unknown" } as never })],
      }),
    ),
    /unsupported kind/,
  );
  await assert.rejects(
    port.save(
      botInput({
        routines: [routine({ id: "duplicate" }), routine({ id: "duplicate" })],
      }),
    ),
    /Duplicate routine ID/,
  );
  await assert.rejects(
    port.save(
      botInput({
        triggers: [
          { id: "duplicate", event: "one", prompt: "One", enabled: true },
          { id: "duplicate", event: "two", prompt: "Two", enabled: true },
        ],
      }),
    ),
    /Duplicate trigger ID/,
  );
  assert.equal(
    (await port.list()).length,
    1,
    "failed saves must not persist partial bots",
  );

  await port.remove(created.id);
  await port.remove(created.id);
  assert.equal(await port.get(created.id), undefined);
  await port.flush();
  await port.close();
  await assert.rejects(port.list(), /closed/);
  assert.deepEqual(
    await backend.load("bots"),
    [],
    "close does not close a shared backend by default",
  );
});

test("once and interval schedules claim due work and coalesce missed intervals", async () => {
  let now = 10_000;
  const port = new FileBotPort(new MemoryDataBackend(), { now: () => now });
  const bot = await port.save(
    botInput({
      routines: [
        routine({ id: "once", schedule: { kind: "once", at: 11_000 } }),
        routine({
          id: "interval",
          schedule: { kind: "interval", everyMs: 1_000 },
        }),
        routine({
          id: "disabled",
          schedule: { kind: "interval", everyMs: 100 },
          enabled: false,
        }),
        routine({ id: "past", schedule: { kind: "once", at: 9_000 } }),
      ],
    }),
  );
  assert.equal(
    bot.routines.find((item) => item.id === "interval")!.nextRunAt,
    11_000,
  );
  assert.equal(
    bot.routines.find((item) => item.id === "disabled")!.nextRunAt,
    null,
  );
  assert.equal(bot.routines.find((item) => item.id === "past")!.enabled, false);
  assert.equal(
    bot.routines.find((item) => item.id === "past")!.nextRunAt,
    null,
  );

  assert.deepEqual(await port.tick({ now: 10_999 }), []);
  const claims = await port.tick({ now: 11_000 });
  assert.deepEqual(claims.map((claim) => claim.routine.id).sort(), [
    "interval",
    "once",
  ]);
  for (const claim of claims) {
    assert.equal(claim.botId, bot.id);
    assert.equal(claim.threadId, "t1");
    assert.equal(claim.workspaceId, "w1");
    assert.equal(claim.scheduledFor, 11_000);
  }
  assert.deepEqual(
    await port.tick({ now: 11_000 }),
    [],
    "an active claim is not returned twice",
  );

  const once = claims.find((claim) => claim.routine.id === "once")!;
  const interval = claims.find((claim) => claim.routine.id === "interval")!;
  assert.equal(
    await port.acknowledge({ claimId: once.claimId, now: 11_000 }),
    true,
  );
  assert.equal(
    await port.acknowledge({ claimId: once.claimId, now: 11_001 }),
    false,
  );
  assert.equal(
    (await port.get(bot.id))!.routines.some((item) => item.id === "once"),
    false,
  );

  assert.equal(
    await port.acknowledge({ claimId: interval.claimId, now: 12_500 }),
    true,
  );
  const advanced = (await port.get(bot.id))!.routines.find(
    (item) => item.id === "interval",
  )!;
  assert.equal(advanced.lastRunAt, 12_500);
  assert.equal(
    advanced.nextRunAt,
    13_000,
    "missed intervals coalesce rather than bursting",
  );
  assert.deepEqual(await port.tick({ now: 12_500 }), []);

  now = 12_500;
  await port.save({
    id: bot.id,
    name: bot.name,
    job: bot.job,
    workspaceId: bot.workspaceId,
    threadId: bot.threadId,
    enabled: false,
  });
  assert.deepEqual(await port.tick({ now: 13_000, botId: bot.id }), []);
  await port.save({
    id: bot.id,
    name: bot.name,
    job: bot.job,
    workspaceId: bot.workspaceId,
    threadId: bot.threadId,
    enabled: true,
  });
  const reenabled = await port.tick({ now: 13_000, botId: bot.id });
  assert.deepEqual(
    reenabled.map((claim) => claim.routine.id),
    ["interval"],
  );
  await port.close();
});

test("cron configs are rejected explicitly even when disabled", async () => {
  const port = new FileBotPort(new MemoryDataBackend(), { now: () => 1_000 });
  for (const enabled of [true, false]) {
    await assert.rejects(
      port.save(
        botInput({
          routines: [
            routine({
              schedule: { kind: "cron", expression: "* * * * *" },
              enabled,
            }),
          ],
        }),
      ),
      /Cron schedules are not supported/,
    );
  }
  assert.deepEqual(await port.list(), []);
  await port.close();
});

test("competing host instances atomically claim only one routine", async () => {
  const shared = new MemoryDataBackend();
  const memoryFirst = new FileBotPort(shared, { now: () => 0 });
  const memorySecond = new FileBotPort(shared, { now: () => 0 });
  await memoryFirst.save(
    botInput({
      routines: [routine({ schedule: { kind: "once", at: 1_000 } })],
    }),
  );
  const memoryResults = await Promise.all([
    memoryFirst.tick({ now: 1_000 }),
    memorySecond.tick({ now: 1_000 }),
  ]);
  assert.equal(memoryResults.flat().length, 1);
  assert.deepEqual(memoryResults.map((result) => result.length).sort(), [0, 1]);
  await memoryFirst.close();
  await memorySecond.close();
  await shared.close();

  await temporaryDirectory(async (directory) => {
    const firstBackend = new FileDataBackend(directory);
    const secondBackend = new FileDataBackend(directory);
    const first = new FileBotPort(firstBackend, { now: () => 0 });
    const second = new FileBotPort(secondBackend, { now: () => 0 });
    await first.save(
      botInput({
        routines: [routine({ schedule: { kind: "once", at: 1_000 } })],
      }),
    );
    const results = await Promise.all([
      first.tick({ now: 1_000 }),
      second.tick({ now: 1_000 }),
    ]);
    const claims = results.flat();
    assert.equal(claims.length, 1);
    assert.deepEqual(results.map((result) => result.length).sort(), [0, 1]);
    assert.deepEqual(await first.tick({ now: 1_000 }), []);
    assert.equal(
      await second.acknowledge({ claimId: claims[0]!.claimId, now: 1_001 }),
      true,
    );
    await first.close();
    await second.close();
    await firstBackend.close();
    await secondBackend.close();
  });
});

test("failure releases an occurrence and acknowledgement settles it exactly once", async () => {
  const port = new FileBotPort(new MemoryDataBackend(), {
    now: () => 0,
    claimTimeoutMs: 1_000,
  });
  const bot = await port.save(botInput({ routines: [routine()] }));
  const [first] = await port.tick({ now: 1_000 });
  assert.ok(first);
  assert.equal(first.claimExpiresAt, 2_000);
  assert.equal(
    await port.fail({
      claimId: first.claimId,
      now: 1_001,
      error: "worker stopped",
    }),
    true,
  );
  assert.equal(await port.fail({ claimId: first.claimId, now: 1_001 }), false);
  let saved = (await port.get(bot.id))!.routines[0]!;
  assert.equal(saved.nextRunAt, 1_000);
  assert.equal(saved.lastRunAt, null);

  const [second] = await port.tick({ now: 1_001 });
  assert.ok(second);
  assert.notEqual(second.claimId, first.claimId);
  assert.equal(second.scheduledFor, 1_000);
  assert.equal(
    await port.acknowledge({ claimId: second.claimId, now: 1_002 }),
    true,
  );
  assert.equal(
    await port.acknowledge({ claimId: second.claimId, now: 1_002 }),
    false,
  );
  saved = (await port.get(bot.id))!.routines[0]!;
  assert.equal(saved.nextRunAt, 2_000);
  assert.equal(saved.lastRunAt, 1_002);

  const [third] = await port.tick({ now: 2_000 });
  assert.ok(third);
  assert.equal(
    await port.acknowledge({ claimId: third.claimId, now: 3_000 }),
    false,
    "expired lease cannot ack",
  );
  const [fourth] = await port.tick({ now: 3_000 });
  assert.ok(fourth);
  assert.notEqual(fourth.claimId, third.claimId);
  assert.equal(
    await port.acknowledge({ claimId: fourth.claimId, now: 3_001 }),
    true,
  );
  saved = (await port.get(bot.id))!.routines[0]!;
  assert.equal(saved.nextRunAt, 4_000);
  assert.equal(saved.lastRunAt, 3_001);
  assert.equal(await port.fail({ claimId: "unknown", now: 3_001 }), false);
  await port.close();
});

test("indeterminate acknowledgement blocks leasing until an explicit retry", async () => {
  const port = new FileBotPort(new MemoryDataBackend(), {
    now: () => 0,
    claimTimeoutMs: 1_000,
  });
  const bot = await port.save(
    botInput({
      routines: [routine({ schedule: { kind: "once", at: 1_000 } })],
    }),
  );
  const [claim] = await port.tick({ now: 1_000 });
  assert.ok(claim);
  assert.equal(
    await port.acknowledge({
      claimId: claim.claimId,
      now: 2_000,
      indeterminateOnFailure: true,
    }),
    false,
  );
  assert.deepEqual(await port.tick({ now: 2_000 }), []);
  assert.equal(
    await port.fail({ claimId: claim.claimId, now: 2_001, retry: false }),
    false,
  );
  assert.deepEqual(await port.tick({ now: 2_001 }), []);
  assert.equal(
    await port.fail({
      claimId: claim.claimId,
      now: 2_002,
      error: "Reviewed manual retry",
      retry: true,
    }),
    true,
  );
  const [retry] = await port.tick({ now: 2_002 });
  assert.ok(retry);
  assert.notEqual(retry.claimId, claim.claimId);
  assert.equal(
    await port.acknowledge({ claimId: retry.claimId, now: 2_003 }),
    true,
  );
  assert.equal((await port.get(bot.id))?.routines.length, 0);
  await port.close();
});

test("trigger matching honors filters and disabled state and dispatch persists lastFiredAt", async () => {
  const port = new FileBotPort(new MemoryDataBackend(), { now: () => 600 });
  const bot = await port.save(
    botInput({
      triggers: [
        {
          id: "failed",
          event: "thread.finished",
          prompt: "Inspect failure.",
          enabled: true,
          filter: { status: ["failed", "cancelled"], workspaceId: "w1" },
        },
        {
          id: "disabled",
          event: "thread.finished",
          prompt: "Disabled.",
          enabled: false,
        },
        {
          id: "other-event",
          event: "thread.created",
          prompt: "Other.",
          enabled: true,
        },
      ],
    }),
  );
  await port.save(
    botInput({
      name: "Disabled bot",
      threadId: "t2",
      enabled: false,
      triggers: [
        {
          id: "disabled-bot",
          event: "thread.finished",
          prompt: "No",
          enabled: true,
        },
      ],
    }),
  );
  const event = {
    event: "thread.finished",
    at: 600,
    threadId: "other-thread",
    workspaceId: "w1",
    fields: { status: "failed" },
  };
  const matched = await port.match(event);
  assert.deepEqual(
    matched.map((match) => match.trigger.id),
    ["failed"],
  );
  assert.equal(matched[0]!.botId, bot.id);
  assert.equal(matched[0]!.threadId, "t1");
  assert.equal(
    (await port.get(bot.id))!.triggers[0]!.lastFiredAt,
    null,
    "match is side-effect free",
  );
  assert.deepEqual(
    await port.match({ ...event, fields: { status: "completed" } }),
    [],
  );
  assert.deepEqual(await port.match({ ...event, workspaceId: "w2" }), []);
  assert.deepEqual(
    await port.match({ ...event, threadId: "t1" }),
    [],
    "a bot ignores its own thread",
  );

  const dispatched = await port.dispatch(event);
  assert.deepEqual(
    dispatched.map((match) => match.trigger.id),
    ["failed"],
  );
  assert.equal(dispatched[0]!.trigger.lastFiredAt, 600);
  assert.equal(
    (await port.get(bot.id))!.triggers.find((item) => item.id === "failed")!
      .lastFiredAt,
    600,
  );
  assert.deepEqual(
    await port.dispatch({ ...event, fields: { status: "completed" } }),
    [],
  );
  await port.close();
});

test("bots, triggers, schedules, and active claims persist across reopen", async () => {
  await temporaryDirectory(async (directory) => {
    const first = new FileBotPort(new FileDataBackend(directory), {
      now: () => 0,
      closeBackend: true,
    });
    const bot = await first.save(
      botInput({
        routines: [routine()],
        triggers: [
          { id: "trigger", event: "ping", prompt: "Pong", enabled: true },
        ],
        metadata: { nested: { kept: true } },
      }),
    );
    await first.dispatch({ event: "ping", at: 500, threadId: "other" });
    await first.close();

    const second = new FileBotPort(new FileDataBackend(directory), {
      now: () => 0,
      closeBackend: true,
    });
    const reopened = await second.get(bot.id);
    assert.ok(reopened);
    assert.deepEqual(reopened.metadata, { nested: { kept: true } });
    assert.equal(reopened.createdAt, 0);
    assert.equal(reopened.updatedAt, 0);
    assert.equal(reopened.routines[0]!.nextRunAt, 1_000);
    assert.equal(reopened.triggers[0]!.lastFiredAt, 500);
    const [claim] = await second.tick({ now: 1_000 });
    assert.ok(claim);
    await second.close();

    const third = new FileBotPort(new FileDataBackend(directory), {
      now: () => 0,
      closeBackend: true,
    });
    assert.deepEqual(
      await third.tick({ now: 1_000 }),
      [],
      "active lease survives reopen",
    );
    assert.equal(
      await third.acknowledge({ claimId: claim.claimId, now: 1_001 }),
      true,
    );
    assert.equal((await third.get(bot.id))!.routines[0]!.nextRunAt, 2_000);
    await third.close();

    const fourth = new FileBotPort(new FileDataBackend(directory), {
      now: () => 0,
      closeBackend: true,
    });
    const settled = (await fourth.get(bot.id))!.routines[0]!;
    assert.equal(settled.nextRunAt, 2_000);
    assert.equal(settled.lastRunAt, 1_001);
    assert.equal(
      await fourth.acknowledge({ claimId: claim.claimId, now: 1_002 }),
      false,
    );
    await fourth.remove(bot.id);
    assert.equal(await fourth.get(bot.id), undefined);
    await fourth.close();
  });
});
