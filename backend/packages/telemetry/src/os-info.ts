import type { TelemetryDistribution } from "./events.ts";

export interface TelemetryOsInfo {
  os_version?: string;
  os_distro?: string;
  distribution?: TelemetryDistribution;
}

export interface DetectNodeOsInfoOptions {
  isPackaged?: boolean;
  env?: Record<string, string | undefined>;
}

/** Offline stub: omit host OS details from telemetry properties. */
export function detectNodeOsInfo(
  options: DetectNodeOsInfoOptions = {},
): TelemetryOsInfo {
  void options;
  return {};
}
