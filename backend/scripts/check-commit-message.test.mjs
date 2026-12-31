import assert from "node:assert/strict";
import test from "node:test";
import { findAiAttribution } from "./check-commit-message.mjs";

test("rejects common AI co-author trailers", () => {
  const messages = [
    "Add feature\n\nCo-authored-by: Copilot <copilot@example.com>",
    "Add feature\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
    "Add feature\n\nCo-authored-by: AI Assistant <ai@example.com>",
    "Add feature\n\nGenerated-by: ChatGPT",
  ];
  for (const message of messages)
    assert.ok(findAiAttribution(message).length > 0, message);
});

test("rejects AI tool footers", () => {
  const messages = [
    "Add feature\n\n🤖 Generated with [Claude Code](https://claude.com)",
    "Add feature\n\nAssisted by Cursor",
    "Add feature\n\nMade with n8n Werk",
  ];
  for (const message of messages)
    assert.ok(findAiAttribution(message).length > 0, message);
});

test("allows human co-authors and AI topic mentions", () => {
  const message =
    "Add AI adapter support\n\nCo-authored-by: Ada Lovelace <ada@example.com>";
  assert.deepEqual(findAiAttribution(message), []);
});

test("ignores commented attribution examples", () => {
  const message =
    "Add feature\n\n# Co-authored-by: Copilot <copilot@example.com>\n# Generated with Claude Code";
  assert.deepEqual(findAiAttribution(message), []);
});
