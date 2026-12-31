import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FILE_GREP_TOOL,
  FILE_READ_LINES_TOOL,
  TOOL_OUTPUT_GREP_TOOL,
  executeProjectFileTool,
  executeToolOutputTool,
  isProjectFileTool,
  projectFileToolDefinitions,
  spillToolOutputIfLarge,
} from "../src/agent/index.ts";

test("file_read_lines reads N lines at a time with pagination and rejects path escapes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engbench-file-tools-"));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), "engbench-outside-"));
  try {
    const lines = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`);
    await mkdir(path.join(dir, "scripts"), { recursive: true });
    await writeFile(path.join(dir, "scripts/part.py"), lines.join("\n"), "utf8");
    await writeFile(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(dir, "leak.txt"),
    );

    assert.equal(isProjectFileTool(FILE_READ_LINES_TOOL), true);
    assert.equal(isProjectFileTool(FILE_GREP_TOOL), true);
    assert.equal(projectFileToolDefinitions().length, 2);

    const page1 = (await executeProjectFileTool(
      FILE_READ_LINES_TOOL,
      { path: "scripts/part.py", start_line: 1, num_lines: 10 },
      { projectPath: dir },
    )) as Record<string, unknown>;
    assert.equal(page1.start_line, 1);
    assert.equal(page1.end_line, 10);
    assert.equal(page1.total_lines, 25);
    assert.equal(page1.has_more, true);
    assert.equal(page1.next_start_line, 11);
    assert.match(String(page1.content), /^1\| line-1\n/);
    assert.match(String(page1.content), /\n10\| line-10$/);

    const page3 = (await executeProjectFileTool(
      FILE_READ_LINES_TOOL,
      { path: "scripts/part.py", start_line: 21, num_lines: 10 },
      { projectPath: dir },
    )) as Record<string, unknown>;
    assert.equal(page3.start_line, 21);
    assert.equal(page3.end_line, 25);
    assert.equal(page3.has_more, false);
    assert.equal(page3.next_start_line, undefined);

    // Path escape and symlink escape must be rejected.
    await assert.rejects(
      () =>
        executeProjectFileTool(
          FILE_READ_LINES_TOOL,
          { path: "../secret.txt" },
          { projectPath: dir },
        ),
      /escapes the project workspace boundary/,
    );
    await assert.rejects(
      () =>
        executeProjectFileTool(
          FILE_READ_LINES_TOOL,
          { path: "leak.txt" },
          { projectPath: dir },
        ),
      /outside the project workspace boundary/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("file_grep searches project files with literal, regex, glob, and context lines", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engbench-grep-"));
  try {
    await mkdir(path.join(dir, "scripts"), { recursive: true });
    await writeFile(
      path.join(dir, "spine.yaml"),
      "id: root\nparameters:\n  wall_thickness: 2.5\n",
      "utf8",
    );
    await writeFile(
      path.join(dir, "scripts/housing.py"),
      "SPLIT_Z = 14.0\nWALL_MM = 2.5\ndef build():\n    return SPLIT_Z\n",
      "utf8",
    );

    const literal = (await executeProjectFileTool(
      FILE_GREP_TOOL,
      { pattern: "SPLIT_Z", glob: "*.py", context_lines: 1 },
      { projectPath: dir },
    )) as {
      total_matches: number;
      matches: Array<{ path: string; line: number; text: string; context?: string }>;
    };
    assert.equal(literal.total_matches, 2);
    assert.equal(literal.matches[0]?.path, path.join("scripts", "housing.py"));
    assert.equal(literal.matches[0]?.line, 1);
    assert.match(literal.matches[0]?.context ?? "", />1\| SPLIT_Z = 14\.0/);

    const regexRes = (await executeProjectFileTool(
      FILE_GREP_TOOL,
      { pattern: "wall_thickness|WALL_MM", regex: true },
      { projectPath: dir },
    )) as { total_matches: number; matches: Array<{ path: string }> };
    assert.equal(regexRes.total_matches, 2);
    assert.deepEqual(
      regexRes.matches.map((m) => m.path).sort(),
      [path.join("scripts", "housing.py"), "spine.yaml"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("output_grep searches spilled tool output files by literal or regex", async () => {
  const toolOutputDir = await mkdtemp(path.join(os.tmpdir(), "engbench-outgrep-"));
  try {
    const bigText = Array.from(
      { length: 400 },
      (_, i) => `row ${i + 1}: ${i === 250 ? "ERROR: interference_pair_count=2" : "ok"}`,
    ).join("\n");
    const spilled = await spillToolOutputIfLarge(bigText, {
      toolName: "solver_geometry_check",
      runId: "run-1",
      callId: "call-1",
      toolOutputDir,
      maxInlineBytes: 256,
    });
    assert.equal(spilled.spilled, true);
    assert.ok(spilled.filePath);

    const grepRes = (await executeToolOutputTool(
      TOOL_OUTPUT_GREP_TOOL,
      {
        file_path: spilled.filePath,
        pattern: "interference_pair_count",
        context_lines: 1,
      },
      { toolOutputDir },
    )) as {
      total_matches: number;
      matches: Array<{ line: number; text: string; context?: string }>;
    };
    assert.equal(grepRes.total_matches, 1);
    assert.equal(grepRes.matches[0]?.line, 251);
    assert.match(grepRes.matches[0]?.text ?? "", /interference_pair_count=2/);
    assert.match(grepRes.matches[0]?.context ?? "", />251\| /);
  } finally {
    await rm(toolOutputDir, { recursive: true, force: true });
  }
});
