import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { EngineeringRpc } from "@engbench/protocol";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_MAX_CONTEXT_BYTES,
  executeToolOutputTool,
  PersistentAgentLoop,
  selectJsonPath,
  spillToolOutputIfLarge,
  summarizeJsonStructure,
  TOOL_OUTPUT_JSON_GET_TOOL,
  TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
  TOOL_OUTPUT_READ_LINES_TOOL,
  toolOutputToolDefinitions,
  validateToolInput,
} from "../src/agent/index.ts";
import { FileDataBackend, FileThreadLog } from "../src/storage/index.ts";
import { FileThreadAdapter } from "../src/threads/index.ts";

test("default agent context budget targets 200k tokens", () => {
  assert.equal(DEFAULT_CONTEXT_TOKENS, 200_000);
  assert.equal(DEFAULT_MAX_CONTEXT_BYTES, 800_000);
});

test("tool output inspection tool definitions have valid strict schemas", () => {
  const defs = toolOutputToolDefinitions();
  assert.deepEqual(
    defs.map((d) => d.name),
    [
      TOOL_OUTPUT_READ_LINES_TOOL,
      "output_grep",
      TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
      TOOL_OUTPUT_JSON_GET_TOOL,
    ],
  );
  for (const def of defs) {
    assert.equal(def.readOnly, true);
    assert.equal(def.inputSchema.type, "object");
    assert.equal(def.inputSchema.additionalProperties, false);
  }
  assert.equal(
    validateToolInput(
      { file_path: "/tmp/out.json", start_line: 1, end_line: 20 },
      defs[0]!.inputSchema,
    ),
    undefined,
  );
  assert.equal(
    validateToolInput(
      { file_path: "/tmp/out.json", pattern: "interference", context_lines: 2 },
      defs[1]!.inputSchema,
    ),
    undefined,
  );
  assert.equal(
    validateToolInput(
      { file_path: "/tmp/out.json", path: "$.nodes", max_depth: 2 },
      defs[2]!.inputSchema,
    ),
    undefined,
  );
  assert.equal(
    validateToolInput(
      { file_path: "/tmp/out.json", paths: ["$.nodes[0].id", "/meta/version"] },
      defs[3]!.inputSchema,
    ),
    undefined,
  );
});

test("spillToolOutputIfLarge keeps small outputs inline and spills large JSON outputs pretty-printed", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-spill-unit-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const small = await spillToolOutputIfLarge(
    { ok: true, count: 2 },
    {
      toolName: "eng_inspect",
      runId: "run-1",
      callId: "call-1",
      toolOutputDir: dir,
      maxInlineBytes: 1_000,
    },
  );
  assert.equal(small.spilled, false);
  assert.deepEqual(small.output, { ok: true, count: 2 });

  const largePayload = {
    project: "demo-bracket",
    meta: { version: 2, units: "mm" },
    nodes: Array.from({ length: 40 }, (_, i) => ({
      id: `node-${i}`,
      kind: i === 0 ? "assembly" : "part",
      mass_g: 10 + i,
      notes: "x".repeat(40),
    })),
  };

  const large = await spillToolOutputIfLarge(largePayload, {
    toolName: "eng_inspect",
    runId: "run-1",
    callId: "call-2",
    toolOutputDir: dir,
    maxInlineBytes: 500,
  });
  assert.equal(large.spilled, true);
  assert.ok(large.filePath);
  assert.ok(large.filePath.endsWith(".json"));

  const notice = large.output as Record<string, unknown>;
  assert.equal(notice._spilled_tool_output, true);
  assert.equal(notice.file_path, large.filePath);
  assert.equal(notice.format, "json");
  assert.equal(notice.tool_name, "eng_inspect");
  assert.ok(typeof notice.bytes === "number" && notice.bytes > 500);
  assert.ok(typeof notice.lines === "number" && notice.lines > 50);
  assert.ok(notice.json_structure);
  assert.match(String(notice.message), /output_read_lines/);
  assert.match(String(notice.message), /output_json_structure/);
  assert.match(String(notice.message), /output_json_get/);

  const saved = await readFile(large.filePath, "utf8");
  assert.deepEqual(JSON.parse(saved), largePayload);
  assert.ok(saved.includes('\n  "project": "demo-bracket"'));
});

test("tool_output_read_lines, tool_output_json_structure, and tool_output_json_get inspect spilled files accurately", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-spill-tools-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const payload = {
    project: "gimbal",
    "special.key": { ok: true },
    nodes: [
      { id: "root", mass: 120, reqs: [{ id: "R1", status: "pass" }] },
      { id: "yoke", mass: 45, reqs: [{ id: "R2", status: "fail" }] },
      { id: "base", mass: 75, reqs: [{ id: "R3", status: "pass" }] },
    ],
  };

  const spilled = await spillToolOutputIfLarge(payload, {
    toolName: "eng_inspect",
    runId: "r1",
    callId: "c1",
    toolOutputDir: dir,
    maxInlineBytes: 100,
  });
  assert.equal(spilled.spilled, true);
  const filePath = spilled.filePath!;

  // 1. Read specific line range
  const linesResult = (await executeToolOutputTool(
    TOOL_OUTPUT_READ_LINES_TOOL,
    { file_path: filePath, start_line: 2, end_line: 5 },
    { toolOutputDir: dir },
  )) as Record<string, unknown>;
  assert.equal(linesResult.start_line, 2);
  assert.equal(linesResult.end_line, 5);
  assert.equal(linesResult.truncated, false);
  assert.match(String(linesResult.content), /^2\| /m);
  assert.match(String(linesResult.content), /"project": "gimbal"/);

  // 2. Check JSON structure at root and at nested path
  const rootStruct = (await executeToolOutputTool(
    TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
    { file_path: filePath, max_depth: 2 },
    { toolOutputDir: dir },
  )) as Record<string, unknown>;
  assert.equal(rootStruct.found, true);
  assert.equal(rootStruct.type, "object");
  const rootKeys = (rootStruct.structure as { keys: Record<string, unknown> })
    .keys;
  assert.equal(rootKeys.project, "string");
  assert.equal((rootKeys.nodes as { length: number }).length, 3);

  const nestedStruct = (await executeToolOutputTool(
    TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
    { file_path: filePath, path: "/nodes/1", max_depth: 3 },
    { toolOutputDir: dir },
  )) as Record<string, unknown>;
  assert.equal(nestedStruct.found, true);
  assert.equal(nestedStruct.type, "object");

  // 3. Read specific JSON elements (dot, negative index, slice, wildcard, quoted key, JSON Pointer, multi-paths)
  const wildcard = (await executeToolOutputTool(
    TOOL_OUTPUT_JSON_GET_TOOL,
    { file_path: filePath, path: "$.nodes[*].id" },
    { toolOutputDir: dir },
  )) as { found: boolean; value: unknown };
  assert.equal(wildcard.found, true);
  assert.deepEqual(wildcard.value, ["root", "yoke", "base"]);

  const multi = (await executeToolOutputTool(
    TOOL_OUTPUT_JSON_GET_TOOL,
    {
      file_path: filePath,
      paths: [
        "nodes[-1].id",
        "nodes[0:2].mass",
        '["special.key"].ok',
        "/nodes/1/reqs/0/status",
      ],
    },
    { toolOutputDir: dir },
  )) as { results: Array<{ path: string; found: boolean; value?: unknown }> };
  assert.deepEqual(
    multi.results.map((r) => [r.found, r.value]),
    [
      [true, "base"],
      [true, [120, 45]],
      [true, true],
      [true, "fail"],
    ],
  );

  // Oversized selection returns structure summary instead of overflowing context
  const oversized = (await executeToolOutputTool(
    TOOL_OUTPUT_JSON_GET_TOOL,
    { file_path: filePath, path: "$", max_bytes: 512 },
    { toolOutputDir: dir },
  )) as Record<string, unknown>;
  // payload is < 512 bytes, so test with a bigger array for truncation
  assert.equal(oversized.found, true);

  const hugeSpill = await spillToolOutputIfLarge(
    {
      items: Array.from({ length: 100 }, (_, i) => ({
        id: i,
        text: "a".repeat(30),
      })),
    },
    {
      toolName: "eng_run",
      runId: "r2",
      callId: "c2",
      toolOutputDir: dir,
      maxInlineBytes: 100,
    },
  );
  const capped = (await executeToolOutputTool(
    TOOL_OUTPUT_JSON_GET_TOOL,
    { file_path: hugeSpill.filePath!, path: "$.items", max_bytes: 512 },
    { toolOutputDir: dir },
  )) as Record<string, unknown>;
  assert.equal(capped.truncated, true);
  assert.ok(capped.json_structure);
});

test("tool output inspection tools reject paths and symlinks outside toolOutputDir", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-spill-sec-"));
  const outsideDir = await mkdtemp(
    path.join(tmpdir(), "engbench-spill-outside-"),
  );
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  const secretFile = path.join(outsideDir, "secret.json");
  await writeFile(secretFile, JSON.stringify({ secret: "nope" }), "utf8");
  const escapedLink = path.join(dir, "link.json");
  await symlink(secretFile, escapedLink);

  await assert.rejects(
    executeToolOutputTool(
      TOOL_OUTPUT_READ_LINES_TOOL,
      { file_path: "relative.json", start_line: 1 },
      { toolOutputDir: dir },
    ),
    /absolute path/,
  );

  await assert.rejects(
    executeToolOutputTool(
      TOOL_OUTPUT_READ_LINES_TOOL,
      { file_path: secretFile, start_line: 1 },
      { toolOutputDir: dir },
    ),
    /outside the spilled tool output directory/,
  );

  await assert.rejects(
    executeToolOutputTool(
      TOOL_OUTPUT_JSON_GET_TOOL,
      { file_path: escapedLink, path: "$.secret" },
      { toolOutputDir: dir },
    ),
    /outside the spilled tool output directory/,
  );
});

test("selectJsonPath and summarizeJsonStructure handle edge cases cleanly", () => {
  assert.deepEqual(selectJsonPath({ a: [10, 20, 30] }, "a[1:3]"), {
    found: true,
    value: [20, 30],
  });
  assert.deepEqual(selectJsonPath({ a: 1 }, "$.missing"), {
    found: false,
    value: undefined,
  });
  const summary = summarizeJsonStructure(
    { a: 1, b: 2, c: 3, d: 4 },
    { maxDepth: 1, maxKeys: 2 },
  ) as { key_count: number; omitted_keys: number };
  assert.equal(summary.key_count, 4);
  assert.equal(summary.omitted_keys, 2);
});

test("PersistentAgentLoop spills large tool responses and lets the agent inspect them with the 3 tools", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-loop-spill-"));
  const spillDir = path.join(dir, "tool-output");
  const backend = new FileDataBackend(path.join(dir, "data"));
  const threadLog = new FileThreadLog(path.join(dir, "threads"));
  const threads = new FileThreadAdapter({ backend, threadLog });
  t.after(async () => {
    await threads.close();
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  });

  const largeInspectResult = {
    project: "sensor-pod",
    summary: { status: "pass", failed_count: 1 },
    nodes: Array.from({ length: 30 }, (_, i) => ({
      id: `part-${i}`,
      interference_mm3: i === 17 ? 1.25 : 0,
      description: "detailed engineering metadata ".repeat(3),
    })),
  };

  const rpc: EngineeringRpc = {
    async request<T = unknown>(method: string): Promise<T> {
      if (method === "eng_inspect") return largeInspectResult as T;
      throw new Error("Unexpected method: " + method);
    },
  };

  let capturedSpillPath = "";
  let stepIndex = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      stepIndex++;
      if (stepIndex === 1) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "tc-inspect",
              toolName: "project_inspect",
              input: JSON.stringify({ project_path: "/project" }),
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
          usage: {
            inputTokens: {
              total: 10,
              noCache: 10,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 5, text: 5, reasoning: undefined },
          },
          warnings: [],
        };
      }

      if (stepIndex === 2) {
        // Extract the spilled file_path from the tool result sent to the model
        const promptMessages = options.prompt as Array<{
          role: string;
          content: Array<{
            type: string;
            output?: { value?: Record<string, unknown> };
          }>;
        }>;
        const toolMsg = promptMessages.find((m) => m.role === "tool");
        const notice = toolMsg?.content?.[0]?.output?.value as
          Record<string, unknown> | undefined;
        assert.equal(notice?._spilled_tool_output, true);
        capturedSpillPath = String(notice?.file_path ?? "");
        assert.ok(capturedSpillPath.startsWith(spillDir));

        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "tc-struct",
              toolName: TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
              input: JSON.stringify({
                file_path: capturedSpillPath,
                path: "$.nodes",
              }),
            },
            {
              type: "tool-call" as const,
              toolCallId: "tc-get",
              toolName: TOOL_OUTPUT_JSON_GET_TOOL,
              input: JSON.stringify({
                file_path: capturedSpillPath,
                path: "$.nodes[17]",
              }),
            },
            {
              type: "tool-call" as const,
              toolCallId: "tc-lines",
              toolName: TOOL_OUTPUT_READ_LINES_TOOL,
              input: JSON.stringify({
                file_path: capturedSpillPath,
                start_line: 1,
                end_line: 5,
              }),
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
          usage: {
            inputTokens: {
              total: 10,
              noCache: 10,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 5, text: 5, reasoning: undefined },
          },
          warnings: [],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: "Found interference of 1.25 mm^3 on part-17.",
          },
        ],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });

  const loop = new PersistentAgentLoop({
    threads,
    backend,
    rpc,
    allowMethods: ["eng_inspect"],
    resolveModel: () => model as LanguageModel,
    toolOutputDir: spillDir,
    maxInlineToolOutputBytes: 400,
  });

  const run = await loop.run({
    workspaceId: "ws-1",
    projectPath: "/project",
    prompt: "Inspect the project and find any interference.",
  });

  assert.equal(run.status, "completed");
  assert.match(run.output ?? "", /part-17/);

  const resumed = await threads.resume({ threadId: run.threadId });
  const getResult = resumed.messages.find(
    (entry) => entry.role === "tool" && entry.toolResult?.callId === "tc-get",
  );
  assert.ok(getResult);
  assert.equal(getResult.toolResult?.ok, true);
  const getOutput = getResult.toolResult?.output as {
    value: { id: string; interference_mm3: number };
  };
  assert.equal(getOutput.value.id, "part-17");
  assert.equal(getOutput.value.interference_mm3, 1.25);

  const linesResult = resumed.messages.find(
    (entry) => entry.role === "tool" && entry.toolResult?.callId === "tc-lines",
  );
  assert.ok(linesResult);
  assert.equal(linesResult.toolResult?.ok, true);
  assert.match(
    String((linesResult.toolResult?.output as { content: string }).content),
    /"project": "sensor-pod"/,
  );
});
