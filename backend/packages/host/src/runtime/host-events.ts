import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HostPushEvent } from "@engbench/protocol";

export type HostEventListener = (event: HostPushEvent) => void;

/** In-process publish/subscribe bus for real-time host events. */
export class HostEventBus {
  private readonly listeners = new Set<HostEventListener>();

  emit(event: HostPushEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from host execution.
      }
    }
  }

  onEvent(listener: HostEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    this.listeners.clear();
  }
}

export interface PendingRestartResume {
  threadId: string;
  runId: string;
  interruptedAt: number;
}

const RESTART_RESUME_FILENAME = "resume-after-restart.json";
/** Match Werk's 15-minute window for automatic/prompted post-restart continuation. */
export const RESTART_RESUME_WINDOW_MS = 15 * 60_000;

export async function writePendingRestartResumes(
  dataDir: string,
  entries: PendingRestartResume[],
): Promise<void> {
  const filePath = path.join(dataDir, RESTART_RESUME_FILENAME);
  if (entries.length === 0) {
    await rm(filePath, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    filePath,
    JSON.stringify({ version: 1, entries }, null, 2),
    "utf8",
  );
}

export async function readPendingRestartResumes(
  dataDir: string,
  now = Date.now(),
): Promise<PendingRestartResume[]> {
  const filePath = path.join(dataDir, RESTART_RESUME_FILENAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as {
      entries?: unknown;
    };
    if (!Array.isArray(parsed.entries)) return [];
    const valid: PendingRestartResume[] = [];
    for (const item of parsed.entries) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.threadId === "string" &&
        typeof rec.runId === "string" &&
        typeof rec.interruptedAt === "number" &&
        now - rec.interruptedAt <= RESTART_RESUME_WINDOW_MS
      ) {
        valid.push({
          threadId: rec.threadId,
          runId: rec.runId,
          interruptedAt: rec.interruptedAt,
        });
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export async function clearPendingRestartResumes(
  dataDir: string,
): Promise<void> {
  const filePath = path.join(dataDir, RESTART_RESUME_FILENAME);
  await rm(filePath, { force: true }).catch(() => undefined);
}
