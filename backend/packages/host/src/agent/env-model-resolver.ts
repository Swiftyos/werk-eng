import { readFile } from "node:fs/promises";
import { wrapLanguageModel, type LanguageModel } from "ai";
import {
  findApiKey,
  modelFromSpec,
  resolveModel,
  snapshotCatalog,
  type ModelConfig,
  type ModelKeys,
  type ResolvedModel,
} from "@engbench/core";
import type { SettingsStore } from "../stores/settings-store";
import type { ModelResolver } from "./types";

const PROVIDER_PREFERENCE = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "deepseek",
] as const;

const PROVIDER_DEFAULT_MODEL: Record<string, string> = {
  openrouter: "anthropic/claude-sonnet-4",
  deepseek: "deepseek-chat",
};

export interface EnvModelResolverOptions {
  /** Explicit model spec such as "openrouter/anthropic/claude-sonnet-4" or "anthropic/claude-sonnet-5-5". */
  spec?: string;
  /** Optional reasoning effort override (e.g. "low", "medium", "high", "max", "off"). */
  effort?: string;
  /** Optional key overrides; defaults to reading from env. */
  keys?: ModelKeys;
  /** Environment object to read keys and ENGBENCH_MODEL from (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

export interface EnvModelConfigSummary {
  configured: boolean;
  providerId?: string;
  providerName?: string;
  modelId?: string;
  label: string;
  reason?: string;
}

function selectModelConfig(options: EnvModelResolverOptions = {}): ModelConfig {
  const env = options.env ?? process.env;
  const keys = options.keys ?? {};
  const catalog = snapshotCatalog();
  const explicitSpec = (options.spec ?? env["ENGBENCH_MODEL"] ?? "").trim();

  if (explicitSpec) {
    return modelFromSpec(catalog, explicitSpec, keys, env);
  }

  for (const providerId of PROVIDER_PREFERENCE) {
    const provider = catalog[providerId];
    if (!provider) continue;
    const found = findApiKey(
      {
        providerId,
        envKey: provider.env[0],
        adapter: provider.adapter,
      },
      keys,
      env,
    );
    if (!found) continue;
    const defaultModel = PROVIDER_DEFAULT_MODEL[providerId];
    const spec = defaultModel ? `${providerId}/${defaultModel}` : providerId;
    return modelFromSpec(catalog, spec, keys, env);
  }

  throw new Error(
    "No LLM API key configured. Set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY (and optionally ENGBENCH_MODEL).",
  );
}

/**
 * Resolves a callable AI SDK LanguageModel from environment variables using
 * @engbench/core's catalog and provider adapters.
 */
export function withResolvedProviderOptions(
  resolved: ResolvedModel,
): LanguageModel {
  const baseOptions = resolved.providerOptions;
  if (!baseOptions || Object.keys(baseOptions).length === 0) {
    return resolved.model;
  }
  return wrapLanguageModel({
    model: resolved.model as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: {
      specificationVersion: "v3",
      transformParams: async ({ params }) => {
        const merged: Record<string, Record<string, unknown>> = {
          ...(baseOptions as Record<string, Record<string, unknown>>),
        };
        if (params.providerOptions) {
          for (const [k, v] of Object.entries(params.providerOptions)) {
            if (v && typeof v === "object" && !Array.isArray(v)) {
              merged[k] = {
                ...(merged[k] ?? {}),
                ...(v as Record<string, unknown>),
              };
            }
          }
        }
        return {
          ...params,
          providerOptions: merged as typeof params.providerOptions,
        };
      },
    },
  });
}

export function applyEffortToModelConfig(
  config: ModelConfig,
  effort?: string,
): ModelConfig {
  if (!effort || effort === "auto") return config;
  if (effort === "off") {
    return { ...config, effort: "off" };
  }
  const reasoning =
    config.reasoning ??
    (config.adapter === "openai-compatible" || config.adapter === "openai"
      ? { via: "effort" as const, levels: ["low", "medium", "high", "max"] }
      : null);
  return {
    ...config,
    reasoning,
    effort,
  };
}

export function createEnvModelResolver(
  options: EnvModelResolverOptions = {},
): ModelResolver {
  return () => {
    const env = options.env ?? process.env;
    const keys = options.keys ?? {};
    const config = applyEffortToModelConfig(
      selectModelConfig(options),
      options.effort,
    );
    const resolved = resolveModel(config, keys, env);
    return withResolvedProviderOptions(resolved);
  };
}

/**
 * Safe, key-free summary of which provider/model the environment resolves to.
 */
export function describeEnvModelConfig(
  options: EnvModelResolverOptions = {},
): EnvModelConfigSummary {
  try {
    const config = selectModelConfig(options);
    return {
      configured: true,
      providerId: config.providerId,
      providerName: config.providerName,
      modelId: config.modelId,
      label: `${config.providerName} · ${config.name || config.modelId}`,
    };
  } catch (error) {
    return {
      configured: false,
      label: "No model configured",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Best-effort .env loader for local desktop/host startups. Never overwrites
 * variables that are already present in targetEnv.
 */
export async function loadDotEnvFile(
  filePath: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return false;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (targetEnv[key] !== undefined && targetEnv[key] !== "") continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    targetEnv[key] = value;
  }
  return true;
}

/** Resolves the saved Werk-style default model and its own credential and endpoint. */
export function createStoredModelResolver(
  settings: SettingsStore,
  fallback: ModelResolver,
): ModelResolver {
  return (context) => {
    const config = settings.modelFor(null);
    if (!config) return fallback(context);

    const connection = settings.connection(config.id);
    if (!connection) {
      throw new Error("The credential for " + config.name + " is unavailable.");
    }

    return resolveModel(connection.config, connection.keys, connection.env)
      .model;
  };
}
