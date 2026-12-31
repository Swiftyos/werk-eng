import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, stat } from "node:fs/promises";
import { TextDecoder } from "node:util";
import { withPathLock, writeFileAtomicUnlocked } from "./durable";
import { resolveDataPathAsync } from "./paths";

/** Whole named documents, replaced atomically and versioned by file identity. */
export interface DocumentStore {
  read(name: string): Promise<string | undefined>;
  write(name: string, text: string): Promise<void>;
  /** Zero for a missing document; nonzero and changed by replacement. */
  version(name: string): Promise<number>;
  /** Move an unreadable/corrupt document aside instead of discarding it. */
  setAside(name: string, reason: string): Promise<void>;
}

export interface FileDocumentStoreOptions {
  /** Additional document validation. Throw to classify existing text as corrupt. */
  validate?: (text: string, name: string) => void;
  /** Parse .json documents as JSON when reading/replacing. Defaults to true. */
  validateJson?: boolean;
}

/** Files below a data directory. Invalid existing documents are moved aside, never overwritten. */
export class FileDocumentStore implements DocumentStore {
  constructor(
    readonly dataDir: string,
    private readonly options: FileDocumentStoreOptions = {},
  ) {}

  async read(name: string): Promise<string | undefined> {
    const filePath = await resolveDataPathAsync(this.dataDir, name);
    return withPathLock(filePath, async () => {
      let buffer: Buffer;
      try {
        buffer = await readFile(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        await this.trySetAside(filePath, name, error);
        return undefined;
      }

      try {
        const text = this.decode(buffer);
        this.validate(name, text);
        return text;
      } catch (error) {
        await this.trySetAside(filePath, name, error);
        return undefined;
      }
    });
  }

  async write(name: string, text: string): Promise<void> {
    const filePath = await resolveDataPathAsync(this.dataDir, name, {
      createRoot: true,
    });
    return withPathLock(filePath, async () => {
      let existing: Buffer | undefined;
      try {
        existing = await readFile(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          // If preservation fails, abort the write rather than destroying the original.
          await this.setAsideUnlocked(filePath, name, error);
        }
      }

      if (existing) {
        try {
          this.validate(name, this.decode(existing));
        } catch (error) {
          await this.setAsideUnlocked(filePath, name, error);
        }
      }
      await writeFileAtomicUnlocked(filePath, text);
    });
  }

  async version(name: string): Promise<number> {
    const filePath = await resolveDataPathAsync(this.dataDir, name);
    try {
      const info = await stat(filePath, { bigint: true });
      // Atomic replacements can share an mtime but have different inodes. Six bytes
      // remain an exact JS integer; zero is reserved for a missing document.
      return (
        1 +
        createHash("sha256")
          .update(`${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`)
          .digest()
          .readUIntBE(0, 6)
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  async setAside(name: string, reason: string): Promise<void> {
    const filePath = await resolveDataPathAsync(this.dataDir, name);
    return withPathLock(filePath, async () => {
      await this.setAsideUnlocked(filePath, name, reason);
    });
  }

  private decode(buffer: Buffer): string {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  }

  private validate(name: string, text: string): void {
    this.options.validate?.(text, name);
    if (
      this.options.validateJson !== false &&
      name.toLowerCase().endsWith(".json")
    ) {
      JSON.parse(text);
    }
  }

  private async trySetAside(
    filePath: string,
    name: string,
    reason: unknown,
  ): Promise<void> {
    try {
      await this.setAsideUnlocked(filePath, name, reason);
    } catch {
      // Reads still report no usable document. A later write retries preservation and
      // aborts if the original cannot be moved, so it cannot silently replace it.
    }
  }

  private async setAsideUnlocked(
    filePath: string,
    name: string,
    reason: unknown,
  ): Promise<void> {
    const aside = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`;
    try {
      await rename(filePath, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      const detail = reason instanceof Error ? reason.message : String(reason);
      throw new Error(
        `Could not set aside ${name} (${detail}); the original was preserved.`,
        { cause: error },
      );
    }
  }
}

/** Compatibility name matching the Werk file document store. */
export class FileDocuments extends FileDocumentStore {}
