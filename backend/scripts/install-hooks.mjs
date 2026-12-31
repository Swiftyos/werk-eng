#!/usr/bin/env node
/** Point Git at the repository's versioned, auditable commit hooks. */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hooksPath = ".githooks";
let current = "";
try {
  current = (
    await execFileAsync("git", ["config", "--get", "core.hooksPath"], {
      cwd: root,
      encoding: "utf8",
    })
  ).stdout.trim();
} catch (error) {
  if (/** @type {{code?: number}} */ (error).code !== 1) throw error;
}
if (current && path.resolve(root, current) !== path.join(root, hooksPath)) {
  throw new Error(
    "core.hooksPath is already " +
      current +
      "; refusing to replace it. Merge these hooks manually or unset it first.",
  );
}
await execFileAsync("git", ["config", "core.hooksPath", hooksPath], {
  cwd: root,
});
console.log(
  "Installed pre-commit (55s), commit-msg (AI attribution), and pre-push (280s) hooks.",
);
