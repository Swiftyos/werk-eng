import { generateText, type LanguageModel } from "ai";

import { withTimeout } from "../../shared/signal.ts";
import type { ProviderOptions } from "./model-config.ts";
import { withUsage } from "./usage/meter.ts";

const MAX_TITLE_CHARS = 60;

/**
 * Clean a raw LLM-generated project title into a short, plain-text label.
 * Returns null if the output is empty or unusable.
 */
export function sanitizeProjectTitle(raw: string): string | null {
  if (!raw) return null;
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/^#+\s*/, "")
    .replace(/^(?:title|project(?:\s+title|\s+name)?)\s*:\s*/i, "")
    .replace(/^[`"'“”‘’*\-_]+/, "")
    .replace(/[`"'“”‘’*\-_]+$/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/[.!?:;]+$/, "")
    .trim();

  if (cleaned.length < 2) return null;
  if (cleaned.length > MAX_TITLE_CHARS) {
    const sliced = cleaned.slice(0, MAX_TITLE_CHARS);
    const lastSpace = sliced.lastIndexOf(" ");
    cleaned = (lastSpace > 20 ? sliced.slice(0, lastSpace) : sliced).trim();
  }
  return cleaned.length >= 2 ? cleaned : null;
}

export interface GenerateProjectTitleOptions {
  model: LanguageModel;
  prompt: string;
  attachmentNames?: string[];
  providerOptions?: ProviderOptions;
  abortSignal?: AbortSignal;
  /** Maximum time to wait for the LLM title call (defaults to 8 seconds). */
  timeoutMs?: number;
}

/**
 * Bounded, standalone LLM call to turn a user's initial engineering prompt
 * (and optional attached filenames) into a concise 2–5 word project title.
 * Never throws; returns null on timeout, cancellation, or provider error.
 */
export async function generateProjectTitle(
  opts: GenerateProjectTitleOptions,
): Promise<string | null> {
  const trimmedPrompt = opts.prompt.trim();
  const names = (opts.attachmentNames ?? [])
    .map((n) => n.trim())
    .filter(Boolean)
    .slice(0, 6);

  if (!trimmedPrompt && names.length === 0) return null;

  const signal = withTimeout(opts.abortSignal, opts.timeoutMs ?? 8_000);

  const userParts: string[] = [];
  if (trimmedPrompt) {
    userParts.push(`User request: ${trimmedPrompt.slice(0, 800)}`);
  }
  if (names.length > 0) {
    userParts.push(`Attached files: ${names.join(", ")}`);
  }

  try {
    signal.throwIfAborted();
    const result = await withUsage({ feature: "title" }, () =>
      generateText({
        model: opts.model,
        providerOptions: opts.providerOptions,
        system:
          "You name engineering projects. Reply with ONLY a concise 2 to 5 word title in Title Case describing the physical part, assembly, or system being built. No quotes, no markdown, no trailing punctuation, no explanation.",
        prompt: userParts.join("\n"),
        maxOutputTokens: 32,
        maxRetries: 0,
        abortSignal: signal,
      }),
    );

    if (signal.aborted || result.finishReason === "error") return null;
    return sanitizeProjectTitle(result.text);
  } catch {
    return null;
  }
}
