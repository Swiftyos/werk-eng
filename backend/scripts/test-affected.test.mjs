import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildPlan, planCommands, parseArgs } from "./test-affected.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("JavaScript changes select only their package before push", async () => {
  const { selection } = await buildPlan(root, [
    "packages/protocol/src/index.ts",
  ]);
  assert.deepEqual([...selection.jsPackages], ["@engbench/protocol"]);
  assert.equal(selection.full, false);
});

test("filtered JavaScript tests build but do not test dependencies", async () => {
  const turbo = JSON.parse(
    await readFile(path.join(root, "turbo.json"), "utf8"),
  );
  assert.ok(turbo.tasks.test.dependsOn.includes("^build"));
  assert.equal(turbo.tasks.test.dependsOn.includes("^test"), false);
});

test("pre-commit file mode selects only changed JavaScript tests", async () => {
  const plan = await planCommands(
    root,
    [
      "apps/desktop/test/bridge.test.ts",
      "packages/host/package.json",
      "packages/workbench-ui/src/Dropdown.tsx",
    ],
    false,
    true,
    true,
  );
  assert.deepEqual(plan.commands, [
    {
      command: "pnpm",
      args: [
        "--filter",
        "@engbench/desktop",
        "exec",
        "node",
        "--import",
        "tsx",
        "--test",
        "test/bridge.test.ts",
      ],
      label: "Affected JavaScript tests (@engbench/desktop)",
    },
    {
      command: "pnpm",
      args: [
        "--filter",
        "@engbench/workbench-ui",
        "exec",
        "node",
        "--import",
        "tsx",
        "--test",
        "test/workbench-ui.test.ts",
      ],
      label: "Affected JavaScript tests (@engbench/workbench-ui)",
    },
  ]);
  assert.equal(plan.selection.jsPackages.size, 0);
});

test("file mode preserves package test setup", async () => {
  const plan = await planCommands(
    root,
    ["packages/host/test/shared-data.test.ts"],
    false,
    true,
    true,
  );
  assert.deepEqual(plan.commands, [
    {
      command: "pnpm",
      args: [
        "--filter",
        "@engbench/host",
        "exec",
        "node",
        "--import",
        "tsx",
        "--import",
        "./raw-loader.mjs",
        "--test",
        "test/shared-data.test.ts",
      ],
      label: "Affected JavaScript tests (@engbench/host)",
    },
  ]);
});

test("file mode follows literal dynamic imports", async () => {
  const { selection } = await buildPlan(
    root,
    ["packages/host/src/stores/workspace-store.ts"],
    false,
    true,
  );
  assert.ok(
    selection.jsTests
      .get("@engbench/host")
      ?.has(path.join(root, "packages/host/test/shared-data.test.ts")),
  );
});

test("file mode fails safe for paths outside the runnable test graph", async () => {
  for (const file of [
    "packages/host/package.json",
    "packages/core/scripts/tb41/budget.test.ts",
    "packages/protocol/src/removed.ts",
  ]) {
    const plan = await planCommands(root, [file], false, false, true);
    assert.deepEqual(plan.commands, [
      { command: "pnpm", args: ["test:fast"], label: "Full fast suite" },
    ]);
  }
});

test("shared JavaScript changes select transitive dependents for push", async () => {
  const { selection } = await buildPlan(
    root,
    ["packages/protocol/src/index.ts"],
    true,
  );
  assert.deepEqual([...selection.jsPackages].sort(), [
    "@engbench/core",
    "@engbench/desktop",
    "@engbench/host",
    "@engbench/mcp",
    "@engbench/protocol",
    "@engbench/sandbox",
    "@engbench/web",
  ]);
});

test("Python commit tests are nearest; push tests include importers", async () => {
  const changed = ["python/eng_core/src/eng_core/project_files.py"];
  const direct = await buildPlan(root, changed);
  assert.ok(
    direct.selection.pythonTests.has(
      "python/eng_core/tests/test_project_files.py",
    ),
  );
  assert.equal(
    direct.selection.pythonTests.has("python/eng_core/tests/test_core.py"),
    false,
  );
  assert.equal(direct.selection.full, false);
  const pushed = await buildPlan(root, changed, true);
  assert.ok(
    pushed.selection.pythonTests.has("python/eng_core/tests/test_core.py"),
  );
});

test("Rust changes select their crate and reverse dependencies", async () => {
  const direct = await buildPlan(root, [
    "rust/crates/engbench-numerics/src/lib.rs",
  ]);
  assert.deepEqual([...direct.selection.rustCrates], ["engbench-numerics"]);
  const pushed = await buildPlan(
    root,
    ["rust/crates/engbench-numerics/src/lib.rs"],
    true,
  );
  assert.ok(pushed.selection.rustCrates.has("engbench-aero"));
  assert.ok(pushed.selection.rustCrates.has("engbench-rust-robotics-sim"));
});

test("test tooling changes run their own regression tests", async () => {
  const plan = await planCommands(root, ["scripts/test-affected.mjs"]);
  assert.deepEqual(plan.commands, [
    {
      command: "node",
      args: ["--test", "scripts/test-affected.test.mjs"],
      label: "Test tooling",
    },
  ]);
});

test("commit-message tooling runs its regression tests", async () => {
  const plan = await planCommands(root, ["scripts/check-commit-message.mjs"]);
  assert.deepEqual(plan.commands, [
    {
      command: "node",
      args: ["--test", "scripts/check-commit-message.test.mjs"],
      label: "Test tooling",
    },
  ]);
});

test("documentation needs no tests and broad config fails safe", async () => {
  const docs = await planCommands(root, ["docs/testing.md"]);
  assert.equal(docs.commands.length, 0);
  const config = await planCommands(root, ["package.json"]);
  assert.deepEqual(config.commands, [
    { command: "pnpm", args: ["test:fast"], label: "Full fast suite" },
  ]);
});

test("affected-only mode suppresses the broad-config full-suite fallback", async () => {
  const plan = await planCommands(
    root,
    ["package.json", "scripts/check-commit-message.mjs"],
    false,
    true,
  );
  assert.deepEqual(plan.commands, [
    {
      command: "node",
      args: ["--test", "scripts/check-commit-message.test.mjs"],
      label: "Test tooling",
    },
  ]);
  const configOnly = await planCommands(root, ["package.json"], false, true);
  assert.equal(configOnly.commands.length, 0);
});

test("deleted Python paths fail safe to the fast Python suite", async () => {
  const source = await buildPlan(root, [
    "python/eng_core/src/eng_core/removed.py",
  ]);
  assert.equal(source.selection.allPython, true);
  const testFile = await buildPlan(root, [
    "python/eng_core/tests/test_removed.py",
  ]);
  assert.equal(testFile.selection.allPython, true);
});

test("CLI validates mutually exclusive and numeric options", () => {
  assert.deepEqual(parseArgs(["--staged", "--timeout", "55"]), {
    staged: true,
    dependents: false,
    affectedOnly: false,
    fileLevel: false,
    dryRun: false,
    timeout: 55,
    base: null,
  });
  assert.equal(parseArgs(["--affected-only"]).affectedOnly, true);
  assert.equal(parseArgs(["--file-level"]).fileLevel, true);
  assert.throws(() => parseArgs(["--staged", "--base", "main"]), /either/);
  assert.throws(() => parseArgs(["--timeout", "0"]), /positive/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
});
