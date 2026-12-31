#!/usr/bin/env node
/** Reject AI attribution in commit messages without rewriting them. */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const AI_NAME = String.raw`(?:\bai\b|\bai[\s_-]*assistant\b|artificial\s+intelligence|copilot|claude|chatgpt|openai|anthropic|cursor|codeium|windsurf|devin|gemini|n8n[\s_-]*werk|\bwerk\b|\bbot\b|\bagent\b)`;
const ATTRIBUTION_TRAILER = new RegExp(
  String.raw`^\s*(?:co-?authored|authored|assisted|generated|created|made|powered)-by\s*:.*${AI_NAME}`,
  "i",
);
const AI_FOOTER = new RegExp(
  String.raw`^\s*(?:🤖\s*)?(?:generated|assisted|created|made|powered|written|authored)\s+(?:with|by|using|via)\s+.*${AI_NAME}`,
  "i",
);

/**
 * Return commit-message lines that attribute the work to an AI tool.
 * Commented lines are ignored so Git's commented examples do not block commits.
 *
 * @param {string} message
 * @returns {string[]}
 */
export function findAiAttribution(message) {
  return message
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*#/.test(line) &&
        (ATTRIBUTION_TRAILER.test(line) || AI_FOOTER.test(line)),
    );
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  try {
    const file = process.argv[2];
    if (!file)
      throw new Error("Usage: check-commit-message.mjs <message-file>");
    const matches = findAiAttribution(await readFile(file, "utf8"));
    if (matches.length > 0) {
      console.error(
        "Commit rejected: remove AI attribution from the commit message.\n" +
          matches.map((line) => "  " + line.trim()).join("\n"),
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
