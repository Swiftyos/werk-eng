import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadAppendInput, ThreadEventInput } from "../src/index.ts";

test("thread append ports accept optional public idempotency keys", () => {
  const append: ThreadAppendInput = {
    threadId: "thread-1",
    role: "assistant",
    content: "hello",
    idempotencyKey: "message-retry-1",
  };
  const event: ThreadEventInput = {
    threadId: "thread-1",
    type: "test.event",
    role: "system",
    content: "event",
    turn: 1,
    idempotencyKey: "event-retry-1",
  };
  const legacyAppend: ThreadAppendInput = {
    threadId: "thread-1",
    role: "user",
    content: "legacy",
  };

  assert.equal(append.idempotencyKey, "message-retry-1");
  assert.equal(event.idempotencyKey, "event-retry-1");
  assert.equal(legacyAppend.idempotencyKey, undefined);
});
