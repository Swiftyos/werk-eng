import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { isRecord } from "./engineering-tools";
import type {
  HistoryCheckpoint,
  HistoryPackInput,
  PackedHistory,
} from "./types";

export type UnansweredReason = "interrupted" | "cancelled" | "failed";

interface CallRef {
  id: string;
  name: string;
}

function parts(message: ModelMessage): Record<string, unknown>[] {
  return Array.isArray(message.content)
    ? message.content
        .filter(isRecord)
        .map((part) => part as unknown as Record<string, unknown>)
    : [];
}

function callsOf(message: ModelMessage): CallRef[] {
  if (message.role !== "assistant") return [];
  return parts(message).flatMap((part) => {
    if (
      part.type !== "tool-call" ||
      typeof part.toolCallId !== "string" ||
      typeof part.toolName !== "string"
    )
      return [];
    return [{ id: part.toolCallId, name: part.toolName }];
  });
}

function resultIdsOf(message: ModelMessage): string[] {
  if (message.role !== "tool") return [];
  return parts(message).flatMap((part) =>
    part.type === "tool-result" && typeof part.toolCallId === "string"
      ? [part.toolCallId]
      : [],
  );
}

function unansweredText(call: CallRef, reason: UnansweredReason): string {
  const detail =
    reason === "cancelled"
      ? "Cancelled before the call finished; whether it took effect is unknown."
      : reason === "failed"
        ? "The run failed before this call received a result; whether it took effect is unknown."
        : "Interrupted by host recovery; whether it took effect is unknown. Check current state before retrying.";
  return "Tool call " + call.id + " (" + call.name + "): " + detail;
}

/**
 * Close every unanswered call with an explicit failed result. No call is silently
 * removed during compaction, cancellation, or crash recovery.
 */
export function closeUnansweredToolCalls(
  input: readonly ModelMessage[],
  reason: UnansweredReason = "interrupted",
): ModelMessage[] {
  const messages = structuredClone([...input]);
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const calls = callsOf(message);
    if (calls.length === 0) continue;
    let end = index + 1;
    const answered = new Set<string>();
    while (end < messages.length && messages[end]!.role === "tool") {
      for (const id of resultIdsOf(messages[end]!)) answered.add(id);
      end++;
    }
    const missing = calls.filter((call) => !answered.has(call.id));
    if (missing.length === 0) continue;
    const result: ModelMessage = {
      role: "tool",
      content: missing.map((call) => ({
        type: "tool-result" as const,
        toolCallId: call.id,
        toolName: call.name,
        output: {
          type: "error-text" as const,
          value: unansweredText(call, reason),
        },
      })),
    };
    messages.splice(end, 0, result);
    index = end;
  }
  assertToolPairing(messages);
  return messages;
}

/** Throw on orphan results, duplicate ids, or calls without results. */
export function assertToolPairing(messages: readonly ModelMessage[]): void {
  const calls = new Map<string, number>();
  const answered = new Set<string>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    for (const call of callsOf(message)) {
      if (!call.id || !call.name)
        throw new TypeError("Tool calls require non-empty ids and names.");
      if (calls.has(call.id))
        throw new TypeError("Duplicate tool call id: " + call.id);
      calls.set(call.id, index);
    }
    if (message.role !== "tool") continue;
    for (const part of parts(message)) {
      if (part.type !== "tool-result") {
        throw new TypeError(
          "Unsupported tool-message content: " + String(part.type),
        );
      }
      const id = part.toolCallId;
      if (typeof id !== "string" || !calls.has(id)) {
        throw new TypeError("Orphan tool result: " + String(id));
      }
      if (answered.has(id)) throw new TypeError("Duplicate tool result: " + id);
      if (typeof part.toolName !== "string" || !isRecord(part.output)) {
        throw new TypeError("Malformed tool result: " + id);
      }
      answered.add(id);
    }
  }
  const missing = [...calls.keys()].filter((id) => !answered.has(id));
  if (missing.length > 0)
    throw new TypeError("Unanswered tool calls: " + missing.join(", "));
}

export function historyBytes(
  instructions: string,
  messages: readonly ModelMessage[],
): number {
  return Buffer.byteLength(JSON.stringify({ instructions, messages }), "utf8");
}

export function packHistory(input: HistoryPackInput): PackedHistory {
  const maxBytes = input.maxBytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("maxContextBytes must be a positive integer.");
  }
  if (typeof input.instructions !== "string")
    throw new TypeError("instructions must be a string.");
  input.abortSignal.throwIfAborted();
  const messages = closeUnansweredToolCalls(input.messages, "interrupted");
  if (historyBytes(input.instructions, messages) <= maxBytes) {
    return { instructions: input.instructions, messages };
  }
  const pinned = messages.filter((message) => message.role === "system");
  const nonSystem = messages.filter((message) => message.role !== "system");
  if (historyBytes(input.instructions, pinned) >= maxBytes) {
    throw new RangeError(
      "System instructions and pinned system messages exceed maxContextBytes; refusing to drop them.",
    );
  }

  const blocks = atomicBlocks(nonSystem);
  for (let split = 1; split < blocks.length; split++) {
    const omitted = blocks.slice(0, split).flat();
    const kept = [...structuredClone(pinned), ...blocks.slice(split).flat()];
    const checkpoint = checkpointFor(omitted, 0);
    const instructions = input.instructions + "\n\n" + checkpoint.summary;
    if (historyBytes(instructions, kept) <= maxBytes) {
      return { instructions, messages: kept, checkpoint };
    }
  }

  // Keep the latest atomic turn even when it is itself large. Only text and tool
  // outputs are middle-truncated; tool-call ids, names, arguments, and pairing remain.
  const omitted = blocks.slice(0, -1).flat();
  const kept = structuredClone([...pinned, ...(blocks.at(-1) ?? nonSystem)]);
  const base = checkpointFor(omitted, 0);
  const suffix =
    " The latest turn was middle-truncated where necessary to fit the byte budget.";
  const checkpoint: HistoryCheckpoint = {
    ...base,
    summary: base.summary + suffix,
  };
  const instructions = input.instructions + "\n\n" + checkpoint.summary;
  const truncated = truncateLatest(kept, instructions, maxBytes);
  checkpoint.truncatedMessages = truncated;
  input.abortSignal.throwIfAborted();
  assertToolPairing(kept);
  const actual = historyBytes(instructions, kept);
  if (actual > maxBytes) {
    throw new RangeError(
      "History cannot fit maxContextBytes=" +
        maxBytes +
        " without dropping instructions or tool pairing (need " +
        actual +
        " bytes).",
    );
  }
  return { instructions, messages: kept, checkpoint };
}

/** Validate custom compactors at the same boundary as the deterministic default. */
export function validatePackedHistory(
  input: HistoryPackInput,
  packed: PackedHistory,
): PackedHistory {
  input.abortSignal.throwIfAborted();
  if (
    !packed ||
    typeof packed.instructions !== "string" ||
    !Array.isArray(packed.messages)
  ) {
    throw new TypeError("Compactor returned an invalid history packet.");
  }
  if (!packed.instructions.startsWith(input.instructions)) {
    throw new TypeError(
      "Compactor must preserve the original system instructions as a prefix.",
    );
  }
  const messages = closeUnansweredToolCalls(packed.messages, "interrupted");
  assertToolPairing(messages);
  const size = historyBytes(packed.instructions, messages);
  if (size > input.maxBytes) {
    throw new RangeError(
      "Compactor returned " +
        size +
        " bytes, over budget " +
        input.maxBytes +
        ".",
    );
  }
  return { ...packed, messages };
}

function atomicBlocks(messages: readonly ModelMessage[]): ModelMessage[][] {
  const blocks: ModelMessage[][] = [];
  for (let index = 0; index < messages.length;) {
    const message = messages[index]!;
    if (message.role === "tool")
      throw new TypeError("Orphan tool result at history boundary.");
    const calls = callsOf(message);
    if (calls.length === 0) {
      blocks.push([message]);
      index++;
      continue;
    }
    const block: ModelMessage[] = [message];
    index++;
    while (index < messages.length && messages[index]!.role === "tool") {
      block.push(messages[index]!);
      index++;
    }
    blocks.push(block);
  }
  return blocks;
}

function checkpointFor(
  omitted: readonly ModelMessage[],
  truncatedMessages: number,
): HistoryCheckpoint {
  const serialized = JSON.stringify(omitted);
  const sha256 = createHash("sha256").update(serialized).digest("hex");
  const excerpts = omitted.slice(0, 8).map((message) => {
    const text =
      typeof message.content === "string"
        ? message.content
        : parts(message)
            .map((part) =>
              part.type === "tool-call"
                ? "call " +
                  String(part.toolName) +
                  " " +
                  String(part.toolCallId)
                : part.type === "tool-result"
                  ? "result " + String(part.toolCallId)
                  : part.type === "text" && typeof part.text === "string"
                    ? part.text
                    : String(part.type),
            )
            .join(" ");
    return (
      message.role +
      ": " +
      truncateMiddle(text.replace(/\s+/g, " ").trim(), 100)
    );
  });
  const more = omitted.length > excerpts.length ? "; ..." : "";
  const summary =
    "[Deterministic context checkpoint " +
    sha256.slice(0, 16) +
    "] " +
    omitted.length +
    " earlier message(s) remain in the persistent thread but are omitted from this model call" +
    (excerpts.length ? ": " + excerpts.join(" | ") + more : "") +
    ".";
  return {
    version: 1,
    omittedMessages: omitted.length,
    omittedBytes: Buffer.byteLength(serialized, "utf8"),
    truncatedMessages,
    sha256,
    summary,
  };
}

function truncateLatest(
  messages: ModelMessage[],
  instructions: string,
  maxBytes: number,
): number {
  const truncated = new Set<number>();
  for (let iteration = 0; iteration < 1_000; iteration++) {
    const overflow = historyBytes(instructions, messages) - maxBytes;
    if (overflow <= 0) return truncated.size;
    let largest:
      | { message: number; part?: number; length: number; kind: string }
      | undefined;
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      const message = messages[messageIndex]!;
      if (typeof message.content === "string") {
        if (!largest || message.content.length > largest.length) {
          largest = {
            message: messageIndex,
            length: message.content.length,
            kind: "content",
          };
        }
        continue;
      }
      for (let partIndex = 0; partIndex < parts(message).length; partIndex++) {
        const part = parts(message)[partIndex]!;
        let length = 0;
        let kind = "";
        if (part.type === "text" && typeof part.text === "string") {
          length = part.text.length;
          kind = "text";
        } else if (part.type === "tool-result" && isRecord(part.output)) {
          if (
            (part.output.type === "text" ||
              part.output.type === "error-text") &&
            typeof part.output.value === "string"
          ) {
            length = part.output.value.length;
            kind = "output-text";
          } else if (
            part.output.type === "json" ||
            part.output.type === "error-json"
          ) {
            length = JSON.stringify(part.output.value).length;
            kind = "output-json";
          } else if (
            part.output.type === "execution-denied" &&
            typeof part.output.reason === "string"
          ) {
            length = part.output.reason.length;
            kind = "denial";
          }
        }
        if (length > 32 && (!largest || length > largest.length)) {
          largest = { message: messageIndex, part: partIndex, length, kind };
        }
      }
    }
    if (!largest || largest.length <= 32) break;
    const nextLength = Math.max(
      32,
      largest.length - Math.max(48, Math.ceil(overflow * 1.5)),
    );
    const message = messages[largest.message]!;
    if (largest.kind === "content" && typeof message.content === "string") {
      message.content = truncateMiddle(message.content, nextLength);
    } else if (largest.part !== undefined && Array.isArray(message.content)) {
      const part = message.content[largest.part] as Record<string, unknown>;
      if (largest.kind === "text" && typeof part.text === "string") {
        part.text = truncateMiddle(part.text, nextLength);
      } else if (
        largest.kind === "output-text" &&
        isRecord(part.output) &&
        typeof part.output.value === "string"
      ) {
        part.output.value = truncateMiddle(part.output.value, nextLength);
      } else if (largest.kind === "output-json" && isRecord(part.output)) {
        const text = JSON.stringify(part.output.value);
        part.output = { type: "text", value: truncateMiddle(text, nextLength) };
      } else if (
        largest.kind === "denial" &&
        isRecord(part.output) &&
        typeof part.output.reason === "string"
      ) {
        part.output.reason = truncateMiddle(part.output.reason, nextLength);
      }
    }
    truncated.add(largest.message);
  }
  return truncated.size;
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 32) return text.slice(0, Math.max(0, maxChars));
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.floor(maxChars * 0.2);
  const omitted = text.length - head - tail;
  return (
    text.slice(0, head) +
    " [..." +
    omitted +
    " chars omitted...] " +
    text.slice(-tail)
  );
}
