import path from "node:path";
import { FileDataBackend, type DataBackend } from "./backend";
import { FileDocumentStore, type DocumentStore } from "./documents";
import { FileEntryLog, type EntryLog } from "./logs";
import { FileThreadLog, type ThreadLog } from "./thread-log";

/** Product-neutral host persistence, independent of protocol and engineering core. */
export interface Storage {
  documents: DocumentStore;
  logs: EntryLog;
  workspace: DataBackend;
  /** Alias of workspace for callers that use generic collection terminology. */
  collections: DataBackend;
  threadLog: ThreadLog;
  close(): Promise<void>;
}

export interface FileStorageOptions {
  /** Primarily useful for tests or a future remote backend. */
  backend?: DataBackend;
  /** State filename used when constructing the default FileDataBackend. */
  backendFilename?: string;
  documents?: DocumentStore;
  logs?: EntryLog;
  threadLog?: ThreadLog;
  /** Close the backend from close(); defaults to true only for an internally constructed backend. */
  closeBackend?: boolean;
}

/** Compose documents, logs, collections, and thread journals below one data directory. */
export class FileStorage implements Storage {
  readonly documents: DocumentStore;
  readonly logs: EntryLog;
  readonly workspace: DataBackend;
  readonly collections: DataBackend;
  readonly threadLog: ThreadLog;
  private readonly closeBackend: boolean;

  constructor(
    readonly dataDir: string,
    options: FileStorageOptions = {},
  ) {
    this.documents = options.documents ?? new FileDocumentStore(dataDir);
    this.logs = options.logs ?? new FileEntryLog(dataDir);
    this.workspace =
      options.backend ??
      new FileDataBackend(dataDir, {
        filename: options.backendFilename ?? "collections.json",
      });
    this.collections = this.workspace;
    this.threadLog =
      options.threadLog ?? new FileThreadLog(path.join(dataDir, "threads"));
    this.closeBackend = options.closeBackend ?? options.backend === undefined;
  }

  async close(): Promise<void> {
    await this.workspace.flush();
    if (this.closeBackend) await this.workspace.close?.();
  }
}

export function fileStorage(
  dataDir: string,
  options: FileStorageOptions = {},
): FileStorage {
  return new FileStorage(dataDir, options);
}

export const createFileStorage = fileStorage;
