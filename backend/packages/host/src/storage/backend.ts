import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { withPathLock, writeFileAtomicUnlocked } from "./durable";
import { resolveDataPath, resolveDataPathAsync } from "./paths";

export interface RecordRow {
  id: string;
  rev?: number;
}

/** Whole-record changes to one collection in one atomic batch. */
export interface CollectionWrite {
  put?: readonly unknown[];
  delete?: readonly string[];
  /** Expected current record.rev (zero when rev is absent) for optimistic concurrency. */
  expectedRev?: Readonly<Record<string, number>>;
  /** Complete desired ID order. Unmentioned existing records retain their relative order at the end. */
  order?: readonly string[];
}

export type Batch = Readonly<Record<string, CollectionWrite>>;

/** Persistence for named collections of whole records. */
export interface DataBackend {
  load<T = unknown>(kind: string): Promise<T[]>;
  write(batch: Batch): Promise<void>;
  /** Zero when unknown/never written; changes whenever any host writes the collection. */
  collectionVersion(kind: string): Promise<number>;
  flush(): Promise<void>;
  close?(): Promise<void>;
}

/** A write named the revision it read, but the record changed or disappeared. */
export class RevConflict extends Error {
  constructor(
    readonly kind: string,
    readonly id: string,
    readonly expected: number,
    readonly actual: number | null,
  ) {
    super(
      actual === null
        ? `${kind} ${id} is gone (expected revision ${expected}).`
        : `${kind} ${id} changed meanwhile (expected revision ${expected}, actual ${actual}).`,
    );
    this.name = "RevConflict";
  }
}

/** The file changed after this backend last loaded/wrote it; reload before writing. */
export class StaleWriterError extends Error {
  constructor(
    readonly filePath: string,
    reason: string,
  ) {
    super(
      reason ||
        `Stale writer for ${filePath}; reload before writing to avoid overwriting concurrent changes.`,
    );
    this.name = "StaleWriterError";
  }
}

export class StorageCorruptionError extends Error {
  constructor(
    readonly filePath: string,
    options?: ErrorOptions,
  ) {
    super(
      `Storage file ${filePath} is corrupt or has an unsupported format; it was not overwritten.`,
      options,
    );
    this.name = "StorageCorruptionError";
  }
}

interface CollectionState {
  kind: string;
  version: number;
  records: unknown[];
}

interface BackendState {
  formatVersion: 1;
  counter: number;
  collections: CollectionState[];
}

function emptyState(): BackendState {
  return { formatVersion: 1, counter: 0, collections: [] };
}

function collection(
  state: BackendState,
  kind: string,
): CollectionState | undefined {
  return state.collections.find((candidate) => candidate.kind === kind);
}

function assertKind(kind: string): void {
  if (!kind || typeof kind !== "string")
    throw new TypeError("Collection names must be non-empty strings.");
}

function assertRecord(record: unknown): asserts record is RecordRow {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("Collection records must be objects with a string id.");
  }
  const row = record as Partial<RecordRow>;
  if (typeof row.id !== "string" || !row.id) {
    throw new TypeError("Collection records must have a non-empty string id.");
  }
  if (
    row.rev !== undefined &&
    (typeof row.rev !== "number" || !Number.isFinite(row.rev))
  ) {
    throw new TypeError(`Record ${row.id} has an invalid rev.`);
  }
}

function validateWrite(kind: string, write: CollectionWrite): void {
  assertKind(kind);
  if (!write || typeof write !== "object")
    throw new TypeError(`Invalid write for ${kind}.`);
  for (const record of write.put ?? []) assertRecord(record);
  for (const id of write.delete ?? []) {
    if (typeof id !== "string" || !id)
      throw new TypeError("Deleted record IDs must be non-empty strings.");
  }
  for (const id of write.order ?? []) {
    if (typeof id !== "string" || !id)
      throw new TypeError("Ordered record IDs must be non-empty strings.");
  }
  for (const [id, rev] of Object.entries(write.expectedRev ?? {})) {
    if (!id || typeof rev !== "number" || !Number.isFinite(rev)) {
      throw new TypeError(`Invalid expectedRev for ${kind}/${id}.`);
    }
  }
}

/** Clone, validate the entire batch, then apply it. Any error leaves the input untouched. */
function updatedState(state: BackendState, batch: Batch): BackendState {
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
    throw new TypeError("A batch must be an object keyed by collection name.");
  }
  const entries = Object.entries(batch);
  for (const [kind, write] of entries) validateWrite(kind, write);

  const next = structuredClone(state);
  // Check every revision before mutating even the cloned state.
  for (const [kind, write] of entries) {
    const rows = collection(next, kind)?.records ?? [];
    for (const [id, expected] of Object.entries(write.expectedRev ?? {})) {
      const current = rows.find((record) => (record as RecordRow).id === id) as
        RecordRow | undefined;
      const actual = current ? (current.rev ?? 0) : null;
      if (actual !== expected)
        throw new RevConflict(kind, id, expected, actual);
    }
  }

  for (const [kind, write] of entries) {
    let target = collection(next, kind);
    if (!target) {
      target = { kind, version: 0, records: [] };
      next.collections.push(target);
    }

    const deleted = new Set(write.delete ?? []);
    const byId = new Map<string, unknown>(
      target.records
        .filter((record) => !deleted.has((record as RecordRow).id))
        .map((record) => [(record as RecordRow).id, record]),
    );
    for (const record of write.put ?? []) {
      byId.set((record as RecordRow).id, structuredClone(record));
    }

    if (write.order) {
      const ordered: unknown[] = [];
      const seen = new Set<string>();
      for (const id of write.order) {
        const record = byId.get(id);
        if (record !== undefined && !seen.has(id)) {
          ordered.push(record);
          seen.add(id);
        }
      }
      for (const [id, record] of byId) {
        if (!seen.has(id)) ordered.push(record);
      }
      target.records = ordered;
    } else {
      target.records = [...byId.values()];
    }
    target.version = ++next.counter;
  }
  return next;
}

function parseState(buffer: Buffer, filePath: string): BackendState {
  try {
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(buffer),
    ) as BackendState;
    if (
      !value ||
      value.formatVersion !== 1 ||
      !Number.isInteger(value.counter) ||
      value.counter < 0 ||
      !Array.isArray(value.collections)
    ) {
      throw new Error("Invalid backend state header.");
    }
    const kinds = new Set<string>();
    for (const saved of value.collections) {
      assertKind(saved.kind);
      if (kinds.has(saved.kind))
        throw new Error("Duplicate collection " + saved.kind);
      kinds.add(saved.kind);
      if (
        !Number.isInteger(saved.version) ||
        saved.version < 0 ||
        !Array.isArray(saved.records)
      ) {
        throw new Error("Invalid collection " + saved.kind);
      }
      const ids = new Set<string>();
      for (const record of saved.records) {
        assertRecord(record);
        if (ids.has(record.id))
          throw new Error("Duplicate record " + saved.kind + "/" + record.id);
        ids.add(record.id);
      }
    }
    return value;
  } catch (error) {
    if (error instanceof StorageCorruptionError) throw error;
    throw new StorageCorruptionError(filePath, { cause: error });
  }
}

function fingerprint(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/** In-memory reference backend with the same atomic batch and revision semantics as files. */
export class MemoryDataBackend implements DataBackend {
  private state = emptyState();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  /** Number of attempted writes, useful for contract tests. */
  writes = 0;

  constructor(seed: Readonly<Record<string, readonly unknown[]>> = {}) {
    for (const [kind, records] of Object.entries(seed)) {
      assertKind(kind);
      const ids = new Set<string>();
      for (const record of records) {
        assertRecord(record);
        if (ids.has(record.id))
          throw new TypeError(
            "Duplicate seed record " + kind + "/" + record.id,
          );
        ids.add(record.id);
      }
      this.state.collections.push({
        kind,
        version: 0,
        records: structuredClone([...records]),
      });
    }
  }

  async load<T = unknown>(kind: string): Promise<T[]> {
    await this.tail;
    this.assertOpen();
    assertKind(kind);
    return structuredClone(collection(this.state, kind)?.records ?? []) as T[];
  }

  async collectionVersion(kind: string): Promise<number> {
    await this.tail;
    this.assertOpen();
    assertKind(kind);
    return collection(this.state, kind)?.version ?? 0;
  }

  async write(batch: Batch): Promise<void> {
    this.assertOpen();
    const next = this.tail.then(() => {
      this.assertOpen();
      this.writes++;
      this.state = updatedState(this.state, batch);
    });
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Data backend is closed.");
  }
}

export interface FileDataBackendOptions {
  /** Relative state filename below dataDir. Defaults to collections.json. */
  filename?: string;
}

/**
 * JSON-file backend. All collections share one state file, so each batch is one
 * atomic rename. OS flock serializes writers and content fingerprints reject stale writers.
 */
export class FileDataBackend implements DataBackend {
  readonly path: string;
  readonly filename: string;
  private state = emptyState();
  private fingerprint: string | undefined;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    readonly dataDir: string,
    options: FileDataBackendOptions | string = {},
  ) {
    this.filename =
      typeof options === "string"
        ? options
        : (options.filename ?? "collections.json");
    this.path = resolveDataPath(dataDir, this.filename);
  }

  async load<T = unknown>(kind: string): Promise<T[]> {
    await this.tail;
    this.assertOpen();
    assertKind(kind);
    const filePath = await resolveDataPathAsync(this.dataDir, this.filename);
    const current = await this.readCurrent(filePath);
    // Loading observes the latest complete state and rebases this writer on it.
    this.state = current.state;
    this.fingerprint = current.fingerprint;
    return structuredClone(
      collection(current.state, kind)?.records ?? [],
    ) as T[];
  }

  async collectionVersion(kind: string): Promise<number> {
    await this.tail;
    this.assertOpen();
    assertKind(kind);
    const filePath = await resolveDataPathAsync(this.dataDir, this.filename);
    const current = await this.readCurrent(filePath);
    return collection(current.state, kind)?.version ?? 0;
  }

  async write(batch: Batch): Promise<void> {
    this.assertOpen();
    const next = this.tail.then(() => this.writeSerialized(batch));
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** True when the bytes differ from those this instance last loaded or wrote. */
  async hasExternalChanges(): Promise<boolean> {
    await this.tail;
    this.assertOpen();
    if (this.fingerprint === undefined) return false;
    const filePath = await resolveDataPathAsync(this.dataDir, this.filename);
    return (await this.readCurrent(filePath)).fingerprint !== this.fingerprint;
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private async writeSerialized(batch: Batch): Promise<void> {
    this.assertOpen();
    const filePath = await resolveDataPathAsync(this.dataDir, this.filename, {
      createRoot: true,
    });
    return withPathLock(filePath, async () => {
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const current = await this.readCurrent(filePath);
      if (
        this.fingerprint !== undefined &&
        current.fingerprint !== this.fingerprint
      ) {
        throw new StaleWriterError(filePath, "");
      }
      // Validate/apply against the latest locked bytes. The fingerprint check above
      // prevents a previously stale instance from silently merging over new work.
      const next = updatedState(current.state, batch);
      const payload = JSON.stringify(next);
      await writeFileAtomicUnlocked(filePath, payload);
      this.state = next;
      this.fingerprint = fingerprint(Buffer.from(payload));
    });
  }

  private async readCurrent(
    filePath: string,
  ): Promise<{ state: BackendState; fingerprint: string }> {
    let buffer: Buffer;
    try {
      buffer = await readFile(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { state: emptyState(), fingerprint: "missing" };
      }
      throw error;
    }
    return {
      state: parseState(buffer, filePath),
      fingerprint: fingerprint(buffer),
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Data backend is closed.");
  }
}

/** Short compatibility name matching Werk's reference test backend. */
export { MemoryDataBackend as MemoryBackend };
