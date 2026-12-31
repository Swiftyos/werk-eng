import assert from "node:assert/strict";
import test from "node:test";
import {
  HOST_PROTOCOL_VERSION,
  THREAD_IDEMPOTENCY_KEY_PATTERN,
  THREAD_IDEMPOTENCY_METADATA_KEY,
} from "../src/index.ts";
import type { ThreadEvent, ThreadMessage } from "../src/index.ts";

test("thread wire records expose an optional top-level idempotency key", () => {
  const message: ThreadMessage = {
    version: HOST_PROTOCOL_VERSION,
    id: "message-1",
    threadId: "thread-1",
    seq: 1,
    turn: 1,
    role: "assistant",
    content: "hello",
    createdAt: 1,
    idempotencyKey: "message-retry-1",
  };
  const event: ThreadEvent = {
    ...message,
    id: "event-2",
    seq: 2,
    role: "system",
    type: "test.event",
    idempotencyKey: "event-retry-1",
  };
  const legacyMessage: ThreadMessage = { ...message };
  delete legacyMessage.idempotencyKey;

  assert.equal(message.idempotencyKey, "message-retry-1");
  assert.equal(event.idempotencyKey, "event-retry-1");
  assert.equal(legacyMessage.idempotencyKey, undefined);
  assert.equal(THREAD_IDEMPOTENCY_METADATA_KEY, "$engbench.idempotencyKey");
});

test("thread idempotency key pattern enforces the safe 1-128 character boundary", () => {
  for (const valid of ["a", "A0._-", "a".repeat(128)]) {
    assert.equal(THREAD_IDEMPOTENCY_KEY_PATTERN.test(valid), true, valid);
  }
  for (const invalid of [
    "",
    ".leading",
    "-leading",
    "contains spaces",
    "a".repeat(129),
  ]) {
    assert.equal(THREAD_IDEMPOTENCY_KEY_PATTERN.test(invalid), false, invalid);
  }
});
