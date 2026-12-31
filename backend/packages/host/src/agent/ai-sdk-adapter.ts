import {
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type JSONSchema7,
  type LanguageModel,
} from "ai";
import { errorMessage, isRecord } from "./engineering-tools";
import type {
  ModelAdapter,
  ModelGenerateInput,
  ModelStep,
  ModelToolCall,
  ModelUsage,
} from "./types";

/** Real AI SDK provider boundary. It generates one step; the host persists and executes tools. */
export class AiSdkModelAdapter implements ModelAdapter {
  async generate(input: ModelGenerateInput): Promise<ModelStep> {
    const tools = Object.fromEntries(
      input.tools.map((definition) => [
        definition.name,
        tool({
          description: definition.description,
          inputSchema: jsonSchema(definition.inputSchema as JSONSchema7),
          // AI SDK v7 requires an output schema when execute is intentionally absent.
          // Execution is deliberately performed by PersistentAgentLoop, not by the SDK.
          outputSchema: jsonSchema({
            type: "object",
            additionalProperties: true,
          }),
        }),
      ]),
    );

    const callOptions = {
      model: input.model as LanguageModel,
      system: input.instructions,
      messages: [...input.messages],
      tools,
      toolChoice: "auto" as const,
      stopWhen: stepCountIs(1),
      maxRetries: 0,
      abortSignal: input.abortSignal,
      ...(input.maxOutputTokens !== undefined
        ? { maxOutputTokens: input.maxOutputTokens }
        : {}),
    };

    let resultText: unknown;
    let resultToolCalls: unknown;
    let resultContent: unknown;
    let resultFinishReason: unknown;
    let resultUsage: unknown;

    if (input.onTextDelta) {
      const stream = streamText(callOptions);
      for await (const delta of stream.textStream) {
        if (delta) {
          try {
            input.onTextDelta(delta);
          } catch {
            // Isolate observer errors from model streaming.
          }
        }
      }
      [
        resultText,
        resultToolCalls,
        resultContent,
        resultFinishReason,
        resultUsage,
      ] = await Promise.all([
        stream.text,
        stream.toolCalls,
        stream.content,
        stream.finishReason,
        stream.usage,
      ]);
    } else {
      const result = await generateText({
        ...callOptions,
        toolCallConcurrency: 1,
      });
      resultText = result.text;
      resultToolCalls = result.toolCalls;
      resultContent = result.content;
      resultFinishReason = result.finishReason;
      resultUsage = result.usage;
    }

    if (typeof resultText !== "string" || !Array.isArray(resultToolCalls)) {
      throw new TypeError("Model returned an invalid generateText result.");
    }
    if (!Array.isArray(resultContent)) {
      throw new TypeError("Model returned an invalid content array.");
    }
    for (const part of resultContent) {
      if (!isRecord(part) || typeof part.type !== "string") {
        throw new TypeError("Model returned an invalid content part.");
      }
      if (
        ["file", "image", "tool-result", "tool-approval-request"].includes(
          part.type,
        )
      ) {
        throw new TypeError(
          "Unsupported or provider-executed model content: " + part.type,
        );
      }
    }

    const toolCalls: ModelToolCall[] = resultToolCalls.map((call) => {
      if (
        !isRecord(call) ||
        typeof call.toolCallId !== "string" ||
        !call.toolCallId ||
        typeof call.toolName !== "string" ||
        !call.toolName
      ) {
        throw new TypeError("Model returned a malformed tool call.");
      }
      if (call.providerExecuted === true) {
        throw new TypeError(
          "Provider-executed engineering tools are forbidden.",
        );
      }
      const validationError =
        call.invalid === true
          ? "Invalid tool call: " +
            errorMessage(call.error ?? "unknown SDK validation error")
          : undefined;
      return {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        ...(validationError ? { validationError } : {}),
      };
    });

    const ids = new Set<string>();
    for (const call of toolCalls) {
      if (ids.has(call.toolCallId))
        throw new TypeError("Model returned duplicate tool call ids.");
      ids.add(call.toolCallId);
    }

    return {
      text: resultText,
      toolCalls,
      finishReason: String(resultFinishReason),
      usage: normalizeUsage(resultUsage),
    };
  }
}

function normalizeUsage(usage: unknown): ModelUsage {
  if (!isRecord(usage))
    throw new TypeError("Model returned invalid token usage.");
  const inputTokens = usageNumber(usage.inputTokens, "inputTokens");
  const outputTokens = usageNumber(usage.outputTokens, "outputTokens");
  const reportedTotal =
    usage.totalTokens === undefined
      ? inputTokens + outputTokens
      : usageNumber(usage.totalTokens, "totalTokens");
  return { inputTokens, outputTokens, totalTokens: reportedTotal };
}

function usageNumber(value: unknown, label: string): number {
  // Some providers omit a usage dimension. AI SDK normalizes that to undefined; zero
  // is explicit here, and the host can still enforce its independent byte/step budgets.
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError("Model returned invalid " + label + ".");
  }
  return value;
}
