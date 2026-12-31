import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { HOST_PROTOCOL_VERSION, type ThreadInfo } from "@engbench/protocol";
import { FileDataBackend, FileThreadLog } from "../src/storage/index.ts";
import {
  FileThreadAdapter,
  THREAD_COLLECTION,
  THREAD_IDEMPOTENCY_METADATA_KEY,
  ThreadIdempotencyConflictError,
} from "../src/threads/index.ts";

interface Fixture {
  directory: string;
  backend: FileDataBackend;
  log: FileThreadLog;
  adapter: FileThreadAdapter;
}

async function fixture(t: test.TestContext): Promise<Fixture> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-thread-runtime-"),
  );
  const backend = new FileDataBackend(path.join(directory, "data"));
  const log = new FileThreadLog(path.join(directory, "logs"));
  const adapter = new FileThreadAdapter({ backend, threadLog: log });
  t.after(async () => {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, backend, log, adapter };
}

async function setRuntimeState(
  backend: FileDataBackend,
  threadId: string,
  patch: Partial<ThreadInfo>,
): Promise<void> {
  const threads = await backend.load<ThreadInfo & { rev: number }>(
    THREAD_COLLECTION,
  );
  const current = threads.find((thread) => thread.id === threadId);
  assert.ok(current);
  const next = { ...current, ...patch, rev: current.rev + 1 };
  await backend.write({
    [THREAD_COLLECTION]: {
      put: [next],
      expectedRev: { [threadId]: current.rev },
    },
  });
}

test("thread start/append/resume persists messages and events in one sequence space", async (t) => {
  const { backend, log, adapter } = await fixture(t);
  const started = await adapter.start({
    workspaceId: "workspace",
    worktreeId: "worktree",
    title: " Persistent thread ",
    prompt: "initial prompt",
    owner: { kind: "bot", id: "bot-1" },
    metadata: { source: "test" },
  });
  assert.equal(started.version, 1);
  assert.equal(started.title, "Persistent thread");
  assert.equal(started.workspaceId, "workspace");
  assert.equal(started.worktreeId, "worktree");
  assert.deepEqual(started.owner, { kind: "bot", id: "bot-1" });
  assert.equal(started.status, "idle");
  assert.equal(started.archivedAt, null);

  const initial = await adapter.resume({ threadId: started.id });
  assert.equal(initial.resumed, true);
  assert.equal(initial.messages.length, 1);
  assert.equal(initial.messages[0]?.seq, 1);
  assert.equal(initial.messages[0]?.turn, 1);
  assert.equal(initial.messages[0]?.content, "initial prompt");
  assert.equal(initial.messages[0]?.version, 1);
  assert.equal(initial.events.length, 0);

  const assistant = await adapter.append({
    threadId: started.id,
    role: "assistant",
    content: "answer",
    turn: 1,
  });
  const event = await adapter.appendEvent({
    threadId: started.id,
    type: "ui.notice",
    role: "system",
    content: "visible event",
    turn: 1,
    data: { tone: "info" },
  });
  const nextUser = await adapter.append({
    threadId: started.id,
    role: "user",
    content: "next turn",
    turn: 2,
  });
  assert.deepEqual(
    [initial.messages[0]?.seq, assistant.seq, event.seq, nextUser.seq],
    [1, 2, 3, 4],
  );
  assert.equal(event.type, "ui.notice");
  assert.deepEqual(event.data, { tone: "info" });

  const suffix = await adapter.resume({ threadId: started.id, afterSeq: 2 });
  assert.equal(suffix.resumed, true);
  assert.deepEqual(
    suffix.messages.map((message) => message.seq),
    [4],
  );
  assert.deepEqual(
    suffix.events.map((item) => item.seq),
    [3],
  );
  const atEnd = await adapter.resume({ threadId: started.id, afterSeq: 4 });
  assert.equal(atEnd.resumed, true);
  assert.equal(atEnd.messages.length + atEnd.events.length, 0);
  const missing = await adapter.resume({ threadId: started.id, afterSeq: 999 });
  assert.equal(missing.resumed, false);
  assert.equal(missing.messages.length, 3);
  assert.equal(missing.events.length, 1);

  await assert.rejects(
    adapter.append({
      threadId: started.id,
      role: "assistant",
      content: "backwards",
      turn: 1,
    }),
    /older than the latest turn/,
  );
  await assert.rejects(
    adapter.append({
      threadId: randomUUID(),
      role: "user",
      content: "missing",
    }),
    /Thread not found/,
  );
  assert.equal(
    (await adapter.list({ workspaceId: "workspace", owner: { kind: "bot" } }))
      .length,
    1,
  );
  assert.equal((await adapter.list({ workspaceId: "other" })).length, 0);

  const reloaded = new FileThreadAdapter({ backend, threadLog: log });
  const persisted = await reloaded.resume({ threadId: started.id });
  assert.deepEqual(
    [...persisted.messages, ...persisted.events]
      .map((record) => record.seq)
      .sort((a, b) => a - b),
    [1, 2, 3, 4],
  );
});

test("thread rewind preserves removed failures in a journal and never reuses seq", async (t) => {
  const { log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Rewind",
    prompt: "start",
  });
  const initial = (await adapter.resume({ threadId: thread.id })).messages[0]!;
  await adapter.append({
    threadId: thread.id,
    role: "tool",
    content: "failed tool history",
    turn: 1,
    toolResult: { callId: "call-1", ok: false, error: "boom" },
  });
  await adapter.append({
    threadId: thread.id,
    role: "user",
    content: "second",
    turn: 2,
  });
  await adapter.appendEvent({
    threadId: thread.id,
    type: "ui.after",
    role: "system",
    content: "remove me from active view",
    turn: 2,
  });

  await adapter.rewind({ threadId: thread.id, messageId: initial.id });
  const active = await adapter.resume({ threadId: thread.id });
  assert.deepEqual(
    active.messages.map((message) => message.id),
    [initial.id],
  );
  assert.equal(active.events.length, 0);
  const journal = await adapter.rewindJournal(thread.id);
  assert.equal(journal.length, 1);
  assert.equal(journal[0]?.removed.length, 3);
  assert.equal(journal[0]?.removed[0]?.role, "tool");
  assert.equal(
    (journal[0]?.removed[0] as { toolResult?: { ok: boolean } }).toolResult?.ok,
    false,
  );
  assert.equal(
    (await log.read(thread.id)).events.length,
    4,
    "canonical history must remain intact",
  );

  const removedCursor = await adapter.resume({
    threadId: thread.id,
    afterSeq: 2,
  });
  assert.equal(removedCursor.resumed, false);
  assert.deepEqual(
    removedCursor.messages.map((message) => message.id),
    [initial.id],
  );

  const appended = await adapter.append({
    threadId: thread.id,
    role: "assistant",
    content: "new active history",
  });
  assert.equal(appended.seq, 5);
  assert.equal(
    appended.turn,
    2,
    "turn validation includes retained rewind history",
  );
  const afterRewind = await adapter.resume({
    threadId: thread.id,
    afterSeq: 1,
  });
  assert.deepEqual(
    afterRewind.messages.map((message) => message.seq),
    [5],
  );

  await adapter.rewind({ threadId: thread.id, turn: 1 });
  assert.deepEqual(
    (await adapter.resume({ threadId: thread.id })).messages.map(
      (message) => message.id,
    ),
    [initial.id],
  );
  assert.equal((await adapter.rewindJournal(thread.id)).length, 2);
  await assert.rejects(
    adapter.rewind({ threadId: thread.id, turn: 1, seq: 1 }),
    /exactly one/,
  );

  const archived = await adapter.archive({ threadId: thread.id });
  assert.ok(archived.archivedAt !== null);
  assert.equal((await adapter.list({ archived: false })).length, 0);
  assert.equal((await adapter.list({ archived: true })).length, 1);
  const unarchived = await adapter.archive({
    threadId: thread.id,
    archived: false,
  });
  assert.equal(unarchived.archivedAt, null);
  assert.equal((await adapter.list({ archived: false })).length, 1);
});

test("thread append idempotency reconciles retries without duplicate events", async (t) => {
  const { backend, log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Idempotent",
    prompt: "start",
  });
  const input = {
    threadId: thread.id,
    role: "assistant" as const,
    content: "commit exactly once",
    turn: 1,
    metadata: {
      source: "retry-test",
      [THREAD_IDEMPOTENCY_METADATA_KEY]: "append-request-1",
    },
  };
  const first = await adapter.append(input);
  assert.equal(first.idempotencyKey, "append-request-1");
  assert.deepEqual(first.metadata, { source: "retry-test" });
  assert.equal(Object.hasOwn(first, "recordKind"), false);
  const storedFirst = (await log.read(thread.id)).events.find(
    (event) => event.id === first.id,
  );
  assert.equal(storedFirst?.idempotencyKey, "append-request-1");
  assert.deepEqual(storedFirst?.metadata, { source: "retry-test" });
  assert.equal((await log.read(thread.id)).events.length, 2);
  const revBeforeRetry = (
    await backend.load<ThreadInfo & { rev: number }>(THREAD_COLLECTION)
  )[0]!.rev;

  const retry = await adapter.append(input);
  assert.equal(retry.id, first.id);
  assert.equal(retry.seq, first.seq);
  assert.equal((await log.read(thread.id)).events.length, 2);
  const revAfterRetry = (
    await backend.load<ThreadInfo & { rev: number }>(THREAD_COLLECTION)
  )[0]!.rev;
  assert.equal(
    revAfterRetry,
    revBeforeRetry,
    "an already-reconciled retry does not mutate metadata",
  );

  await assert.rejects(
    adapter.append({ ...input, content: "different payload" }),
    ThreadIdempotencyConflictError,
  );
  for (const invalid of ["", "contains spaces", 42, null]) {
    await assert.rejects(
      adapter.append({
        ...input,
        metadata: { [THREAD_IDEMPOTENCY_METADATA_KEY]: invalid },
      }),
      TypeError,
    );
  }
  assert.equal((await log.read(thread.id)).events.length, 2);

  await adapter.recover({ threadId: thread.id, strategy: "mark-idle" });
  assert.equal(
    (await log.journal(thread.id)).length,
    0,
    "startup recovery compacts the journal",
  );
  const afterRecovery = await adapter.append(input);
  assert.equal(afterRecovery.id, first.id);
  assert.equal(afterRecovery.seq, first.seq);
  assert.equal((await log.read(thread.id)).events.length, 2);
  assert.equal(
    (
      await adapter.append({
        threadId: thread.id,
        role: "user",
        content: "next",
        turn: 1,
      })
    ).seq,
    3,
  );
});

test("a rewound append key conflicts instead of resurrecting removed history", async (t) => {
  const { log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Rewound key",
    prompt: "start",
  });
  const initial = (await adapter.resume({ threadId: thread.id })).messages[0]!;
  const input = {
    threadId: thread.id,
    role: "assistant" as const,
    content: "removed append",
    turn: 1,
    metadata: {
      source: "legacy-retry",
      [THREAD_IDEMPOTENCY_METADATA_KEY]: "rewound-request",
    },
  };
  const first = await adapter.append(input);
  assert.equal(first.seq, 2);
  assert.deepEqual(
    await adapter.append(input),
    first,
    "active legacy-key retries remain idempotent",
  );

  await adapter.rewind({ threadId: thread.id, messageId: initial.id });
  await assert.rejects(adapter.append(input), (error) => {
    assert.ok(error instanceof ThreadIdempotencyConflictError);
    assert.match(error.message, /original append that was rewound/);
    assert.match(error.message, /new idempotency key is required/);
    return true;
  });
  assert.equal(
    (await log.read(thread.id)).events.length,
    2,
    "rejected retry allocates no seq",
  );
  const resumed = await adapter.resume({ threadId: thread.id });
  assert.equal(resumed.resumed, true);
  assert.deepEqual(
    resumed.messages.map((message) => message.id),
    [initial.id],
  );
  assert.equal(
    resumed.messages.some((message) => message.id === first.id),
    false,
  );
  assert.equal(resumed.events.length, 0);

  const replacement = await adapter.append({
    ...input,
    metadata: {
      source: "legacy-retry",
      [THREAD_IDEMPOTENCY_METADATA_KEY]: "replacement-request",
    },
  });
  assert.equal(replacement.seq, 3);
  assert.notEqual(replacement.id, first.id);
  assert.deepEqual(
    (await adapter.resume({ threadId: thread.id })).messages.map(
      (message) => message.id,
    ),
    [initial.id, replacement.id],
  );
});

test("top-level idempotency keys persist and reconcile message and event retries", async (t) => {
  const { log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Public keys",
    prompt: "start",
  });
  const messageInput = {
    threadId: thread.id,
    idempotencyKey: "message-request-1",
    role: "assistant" as const,
    content: "public message",
    turn: 1,
    metadata: {
      source: "public-wire",
      [THREAD_IDEMPOTENCY_METADATA_KEY]: "message-request-1",
    },
  };
  const message = await adapter.append(messageInput);
  assert.equal(message.idempotencyKey, "message-request-1");
  assert.deepEqual(message.metadata, { source: "public-wire" });
  assert.equal(Object.hasOwn(message, "recordKind"), false);
  assert.deepEqual(
    await adapter.append({
      ...messageInput,
      metadata: { source: "public-wire" },
    }),
    message,
  );
  await assert.rejects(
    adapter.append({ ...messageInput, content: "conflicting message" }),
    ThreadIdempotencyConflictError,
  );

  const eventInput = {
    threadId: thread.id,
    idempotencyKey: "e",
    type: "test.public",
    role: "system" as const,
    content: "public event",
    turn: 1,
    data: { attempt: 1 },
    metadata: { source: "public-wire" },
  };
  const event = await adapter.appendEvent(eventInput);
  assert.equal(event.idempotencyKey, "e");
  assert.equal(event.type, "test.public");
  assert.equal(Object.hasOwn(event, "recordKind"), false);
  assert.deepEqual(await adapter.appendEvent(eventInput), event);
  await assert.rejects(
    adapter.appendEvent({ ...eventInput, data: { attempt: 2 } }),
    ThreadIdempotencyConflictError,
  );

  const stored = (await log.read(thread.id)).events;
  assert.equal(
    stored.length,
    3,
    "retries and conflicts do not allocate sequences",
  );
  for (const record of stored.slice(1)) {
    assert.equal(typeof record.idempotencyKey, "string");
    assert.equal(Object.hasOwn(record, "recordKind"), true);
    assert.equal(
      Object.hasOwn(
        record.metadata as Record<string, unknown>,
        THREAD_IDEMPOTENCY_METADATA_KEY,
      ),
      false,
    );
  }

  for (const invalid of [
    "",
    "contains spaces",
    ".leading",
    "a".repeat(129),
    42,
    null,
  ]) {
    await assert.rejects(
      adapter.append({
        ...messageInput,
        idempotencyKey: invalid as unknown as string,
      }),
      TypeError,
    );
    await assert.rejects(
      adapter.appendEvent({
        ...eventInput,
        idempotencyKey: invalid as unknown as string,
      }),
      TypeError,
    );
  }
  await assert.rejects(
    adapter.append({
      ...messageInput,
      idempotencyKey: "top-level-key",
      metadata: { [THREAD_IDEMPOTENCY_METADATA_KEY]: "different-legacy-key" },
    }),
    /must match/,
  );
  await assert.rejects(
    adapter.appendEvent({
      ...eventInput,
      metadata: { [THREAD_IDEMPOTENCY_METADATA_KEY]: "invalid legacy key" },
    }),
    TypeError,
  );
  assert.equal((await log.read(thread.id)).events.length, 3);
});

test("legacy persisted records expose top-level keys and accept public retries", async (t) => {
  const { log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Legacy keys",
    prompt: "start",
  });
  const legacyMessage = {
    version: HOST_PROTOCOL_VERSION,
    id: randomUUID(),
    threadId: thread.id,
    seq: 0,
    turn: 1,
    role: "assistant",
    content: "legacy message",
    createdAt: Date.now(),
    recordKind: "message",
    metadata: {
      source: "legacy-log",
      [THREAD_IDEMPOTENCY_METADATA_KEY]: "legacy-message-key",
    },
  };
  const legacyEvent = {
    ...legacyMessage,
    id: randomUUID(),
    role: "system",
    content: "legacy event",
    recordKind: "event",
    type: "test.legacy",
    data: { legacy: true },
    metadata: {
      source: "legacy-log",
      [THREAD_IDEMPOTENCY_METADATA_KEY]: "legacy-event-key",
    },
  };
  const appended = await log.append(thread.id, [legacyMessage, legacyEvent]);
  assert.ok(appended.every((record) => record.idempotencyKey === undefined));

  const resumed = await adapter.resume({ threadId: thread.id });
  const publicMessage = resumed.messages.find(
    (record) => record.id === legacyMessage.id,
  );
  const publicEvent = resumed.events.find(
    (record) => record.id === legacyEvent.id,
  );
  assert.equal(publicMessage?.idempotencyKey, "legacy-message-key");
  assert.equal(publicEvent?.idempotencyKey, "legacy-event-key");
  assert.deepEqual(publicMessage?.metadata, { source: "legacy-log" });
  assert.deepEqual(publicEvent?.metadata, { source: "legacy-log" });
  assert.equal(
    publicMessage && Object.hasOwn(publicMessage, "recordKind"),
    false,
  );
  assert.equal(publicEvent && Object.hasOwn(publicEvent, "recordKind"), false);

  const messageRetry = await adapter.append({
    threadId: thread.id,
    idempotencyKey: "legacy-message-key",
    role: "assistant",
    content: "legacy message",
    turn: 1,
    metadata: { source: "legacy-log" },
  });
  const eventRetry = await adapter.appendEvent({
    threadId: thread.id,
    idempotencyKey: "legacy-event-key",
    type: "test.legacy",
    role: "system",
    content: "legacy event",
    turn: 1,
    data: { legacy: true },
    metadata: { source: "legacy-log" },
  });
  assert.equal(messageRetry.id, legacyMessage.id);
  assert.equal(messageRetry.seq, appended[0]!.seq);
  assert.equal(eventRetry.id, legacyEvent.id);
  assert.equal(eventRetry.seq, appended[1]!.seq);
  assert.equal((await log.read(thread.id)).events.length, 3);
  assert.equal(
    (await log.read(thread.id)).events[1]!.idempotencyKey,
    undefined,
    "reading and retrying a legacy record does not rewrite canonical history",
  );
});

test("concurrent public-key retries across adapters return one original record", async (t) => {
  const { backend, log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Concurrent keys",
    prompt: "start",
  });
  const second = new FileThreadAdapter({ backend, threadLog: log });
  const input = {
    threadId: thread.id,
    idempotencyKey: "concurrent-public-key",
    role: "assistant" as const,
    content: "one concurrent append",
    turn: 1,
    metadata: { source: "concurrent-test" },
  };
  const records = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      (index % 2 === 0 ? adapter : second).append(input),
    ),
  );
  assert.equal(new Set(records.map((record) => record.id)).size, 1);
  assert.equal(new Set(records.map((record) => record.seq)).size, 1);
  assert.ok(
    records.every((record) => record.idempotencyKey === input.idempotencyKey),
  );
  assert.equal((await log.read(thread.id)).events.length, 2);
});

test("thread recovery makes running/waiting states safe without dropping history", async (t) => {
  const { backend, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Recovery",
    prompt: "start",
  });
  await adapter.append({
    threadId: thread.id,
    role: "assistant",
    content: "partial answer",
    turn: 1,
  });
  const history = await adapter.resume({ threadId: thread.id });

  await setRuntimeState(backend, thread.id, { status: "running" });
  const marked = await adapter.recover({
    threadId: thread.id,
    strategy: "mark-idle",
    reason: "host exited",
  });
  assert.equal(marked.status, "idle");
  assert.equal(marked.interrupted, true);
  assert.equal(marked.interruption?.reason, "host exited");
  assert.equal(
    (await adapter.resume({ threadId: thread.id })).messages.length,
    history.messages.length,
  );

  await setRuntimeState(backend, thread.id, {
    status: "waiting",
    interrupted: true,
  });
  const resumed = await adapter.recover({
    threadId: thread.id,
    strategy: "resume",
  });
  assert.equal(resumed.status, "idle");
  assert.equal(resumed.interrupted, false);
  assert.ok(
    resumed.interruption,
    "the interruption evidence remains available",
  );
  assert.equal(
    (await adapter.resume({ threadId: thread.id })).messages.length,
    history.messages.length,
  );

  await setRuntimeState(backend, thread.id, {
    status: "running",
    failed: true,
    failure: { at: 10, message: "crashed", recoverable: true },
  });
  const restarted = await adapter.recover({
    threadId: thread.id,
    strategy: "restart",
  });
  assert.equal(restarted.status, "idle");
  assert.equal(restarted.interrupted, false);
  assert.equal(restarted.failed, false);
  assert.equal(restarted.failure?.message, "crashed");
  assert.equal(
    (await adapter.resume({ threadId: thread.id })).messages.length,
    history.messages.length,
  );
});

test("concurrent adapters allocate unique monotonic seq across messages and events", async (t) => {
  const { backend, log, adapter } = await fixture(t);
  const thread = await adapter.start({
    workspaceId: "ws",
    title: "Concurrent",
    prompt: "start",
  });
  const second = new FileThreadAdapter({ backend, threadLog: log });
  const operations = Array.from({ length: 24 }, (_, index) => {
    const target = index % 2 === 0 ? adapter : second;
    if (index % 3 === 0) {
      return target.appendEvent({
        threadId: thread.id,
        type: "ui.concurrent",
        role: "system",
        content: "event-" + index,
        turn: 1,
        data: { index },
      });
    }
    return target.append({
      threadId: thread.id,
      role: "assistant",
      content: "message-" + index,
      turn: 1,
    });
  });
  const appended = await Promise.all(operations);
  assert.equal(
    new Set(appended.map((record) => record.seq)).size,
    appended.length,
  );

  const resumed = await adapter.resume({ threadId: thread.id });
  const records = [...resumed.messages, ...resumed.events].sort(
    (a, b) => a.seq - b.seq,
  );
  assert.equal(records.length, 25);
  assert.deepEqual(
    records.map((record) => record.seq),
    Array.from({ length: 25 }, (_, index) => index + 1),
  );
  assert.ok(records.every((record) => record.turn === 1));
  assert.equal(resumed.messages.length, 17);
  assert.equal(resumed.events.length, 8);
});
