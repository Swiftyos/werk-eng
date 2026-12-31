import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  appendJsonLines,
  jsonLines,
  readJsonLines,
  writeFileAtomic,
} from "./durable";
import { resolveDataPathAsync } from "./paths";

/** Append-only JSON Lines streams with atomic whole-stream replacement. */
export interface EntryLog {
  append(stream: string, entries: readonly unknown[]): Promise<void>;
  replace(stream: string, entries: readonly unknown[]): Promise<void>;
  read<T = unknown>(stream: string): Promise<T[]>;
  /** Sorted .jsonl stream names starting with prefix. */
  streams(prefix?: string): Promise<string[]>;
}

export class FileEntryLog implements EntryLog {
  constructor(readonly dataDir: string) {}

  async append(stream: string, entries: readonly unknown[]): Promise<void> {
    if (entries.length === 0) return;
    const filePath = await resolveDataPathAsync(this.dataDir, stream, {
      createRoot: true,
    });
    await appendJsonLines(filePath, entries);
  }

  async replace(stream: string, entries: readonly unknown[]): Promise<void> {
    const payload = jsonLines(entries);
    const filePath = await resolveDataPathAsync(this.dataDir, stream, {
      createRoot: true,
    });
    await writeFileAtomic(filePath, payload);
  }

  async read<T = unknown>(stream: string): Promise<T[]> {
    const filePath = await resolveDataPathAsync(this.dataDir, stream);
    return readJsonLines<T>(filePath);
  }

  async streams(prefix = ""): Promise<string[]> {
    const portablePrefix = prefix.replaceAll("\\", "/");
    const slash = portablePrefix.lastIndexOf("/");
    const base = slash < 0 ? "" : portablePrefix.slice(0, slash);
    const basePath = await resolveDataPathAsync(this.dataDir, base || ".", {
      allowRoot: true,
    });
    const found: string[] = [];

    const visit = async (
      directory: string,
      relativeDirectory: string,
    ): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (
          ["ENOENT", "ENOTDIR"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const relative = relativeDirectory
          ? `${relativeDirectory}/${entry.name}`
          : entry.name;
        if (entry.isDirectory())
          await visit(path.join(directory, entry.name), relative);
        else if (
          entry.isFile() &&
          entry.name.endsWith(".jsonl") &&
          relative.startsWith(portablePrefix)
        ) {
          found.push(relative);
        }
      }
    };

    await visit(basePath, base);
    return found.sort();
  }
}
