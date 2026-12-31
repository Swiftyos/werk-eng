import { NoopTelemetryAdapter, type TelemetryAdapter } from "./types.ts";

export interface PostHogNodeAdapterOptions {
  apiKey: string;
  host: string;
}

/** Offline stub: retains the adapter boundary without network access. */
export function createPostHogNodeAdapter(
  options: PostHogNodeAdapterOptions,
): TelemetryAdapter {
  void options;
  return new NoopTelemetryAdapter();
}
