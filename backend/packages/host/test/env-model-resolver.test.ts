import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createEnvModelResolver,
  describeEnvModelConfig,
  loadDotEnvFile,
} from "../src/agent/env-model-resolver";

test("describeEnvModelConfig detects OpenRouter and explicit ENGBENCH_MODEL specs", () => {
  const empty = describeEnvModelConfig({ env: {} });
  assert.equal(empty.configured, false);
  assert.match(empty.reason ?? "", /No LLM API key configured/);

  const openrouter = describeEnvModelConfig({
    env: { OPENROUTER_API_KEY: "sk-or-test-key" },
  });
  assert.equal(openrouter.configured, true);
  assert.equal(openrouter.providerId, "openrouter");
  assert.equal(openrouter.modelId, "anthropic/claude-sonnet-4");

  const explicit = describeEnvModelConfig({
    env: {
      OPENROUTER_API_KEY: "sk-or-test-key",
      ENGBENCH_MODEL: "openrouter/openai/gpt-4.1",
    },
  });
  assert.equal(explicit.configured, true);
  assert.equal(explicit.providerId, "openrouter");
  assert.equal(explicit.modelId, "openai/gpt-4.1");
});

test("createEnvModelResolver builds an AI SDK model without network calls", async () => {
  const resolver = createEnvModelResolver({
    env: { OPENROUTER_API_KEY: "sk-or-test-key" },
  });
  const model = await resolver({
    run: {
      version: 1,
      id: "run-1",
      runId: "run-1",
      threadId: "thread-1",
      workspaceId: "ws-1",
      prompt: "Inspect project",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    },
    prompt: "Inspect project",
    abortSignal: new AbortController().signal,
  });
  assert.ok(model && typeof model === "object");
  assert.equal(typeof (model as { modelId?: unknown }).modelId, "string");
});

test("loadDotEnvFile populates missing env vars without overwriting existing values", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "engbench-dotenv-"));
  try {
    const envPath = path.join(tmpDir, ".env");
    await writeFile(
      envPath,
      [
        "# comment line",
        "OPENROUTER_API_KEY='from-file'",
        'export ENGBENCH_MODEL="openrouter/anthropic/claude-sonnet-4"',
        "EXISTING_KEY=should-not-overwrite",
      ].join("\n"),
      "utf8",
    );

    const target: NodeJS.ProcessEnv = { EXISTING_KEY: "already-set" };
    const loaded = await loadDotEnvFile(envPath, target);
    assert.equal(loaded, true);
    assert.equal(target["OPENROUTER_API_KEY"], "from-file");
    assert.equal(
      target["ENGBENCH_MODEL"],
      "openrouter/anthropic/claude-sonnet-4",
    );
    assert.equal(target["EXISTING_KEY"], "already-set");

    const missing = await loadDotEnvFile(
      path.join(tmpDir, "missing.env"),
      target,
    );
    assert.equal(missing, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
