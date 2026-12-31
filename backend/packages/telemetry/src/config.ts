import type { TelemetryEnvironment } from "./events.ts";

export const DEFAULT_POSTHOG_KEY = "";
export const DEFAULT_POSTHOG_HOST = "";

export interface ResolvedTelemetryConfig {
  enabled: boolean;
  env: TelemetryEnvironment;
  posthogKey: string;
  posthogHost: string;
}

function telemetryEnvironment(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): TelemetryEnvironment {
  if (options.env?.NODE_ENV === "test" || options.env?.CI) return "test";
  return options.isProduction ? "production" : "development";
}

/** Offline stub: never enables a remote telemetry provider. */
export function resolveNodeTelemetryConfig(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): ResolvedTelemetryConfig {
  return {
    enabled: false,
    env: telemetryEnvironment(options),
    posthogKey: "",
    posthogHost: "",
  };
}

export function isTelemetryDisabledByEnv(
  envVars?: Record<string, string | undefined>,
): boolean {
  void envVars;
  return true;
}

export function resolveBrowserTelemetryConfig(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): ResolvedTelemetryConfig {
  return {
    enabled: false,
    env: telemetryEnvironment(options),
    posthogKey: "",
    posthogHost: "",
  };
}
