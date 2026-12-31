import path from "node:path";
import {
  FileDataBackend,
  FileThreadLog,
  acquireFileLock,
  type Batch,
  type DataBackend,
} from "../src/storage/index.ts";
import {
  FileThreadAdapter,
  THREAD_COLLECTION,
  THREAD_IDEMPOTENCY_METADATA_KEY,
} from "../src/threads/index.ts";

const [mode, root, scope, threadId, content, idempotencyKey] =
  process.argv.slice(2);

function send(message: unknown): void {
  if (!process.send) throw new Error("Child process requires an IPC channel.");
  process.send(message);
}

async function barrier(): Promise<void> {
  send({ type: "ready", pid: process.pid });
  await new Promise<void>((resolve) => {
    const listener = (message: unknown) => {
      if (message === "go") {
        process.off("message", listener);
        resolve();
      }
    };
    process.on("message", listener);
  });
}

async function finish(message: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (!process.send) {
      resolve();
      return;
    }
    process.send(message, (error) => (error ? reject(error) : resolve()));
  });
  process.disconnect();
}

function threadAdapter(backend: DataBackend): FileThreadAdapter {
  if (!root || !threadId)
    throw new Error("thread mode requires root and threadId");
  return new FileThreadAdapter({
    backend,
    threadLog: new FileThreadLog(path.join(root, "logs")),
  });
}

async function main(): Promise<void> {
  if (!root) throw new Error("root dataDir is required");
  if (mode === "hold-lock") {
    await acquireFileLock(path.join(root, "collections.json"));
    send({ type: "locked", pid: process.pid });
    // The parent kills this process while the descriptor-owned flock is held.
    await new Promise<void>(() => {
      setInterval(() => {}, 1_000);
    });
    return;
  }

  if (mode === "collection-write") {
    const backend = new FileDataBackend(root);
    await barrier();
    await backend.write({
      items: {
        put: Array.from({ length: 5 }, (_, index) => ({
          id: `${scope}-${index}`,
          rev: 1,
          worker: scope,
          index,
        })),
      },
    });
    await backend.close();
    await finish({ type: "done", pid: process.pid });
    return;
  }

  if (mode === "thread-append") {
    const backend = new FileDataBackend(path.join(root, "data"));
    const adapter = threadAdapter(backend);
    await barrier();
    const record = await adapter.append({
      threadId: threadId!,
      role: "assistant",
      content: content ?? `message-${scope}`,
      turn: 1,
      metadata: {
        source: "durability-child",
        [THREAD_IDEMPOTENCY_METADATA_KEY]: idempotencyKey ?? `key-${scope}`,
      },
    });
    await finish({ type: "done", pid: process.pid, record });
    return;
  }

  if (mode === "crash-append") {
    const backend = new FileDataBackend(path.join(root, "data"));
    const crashingBackend: DataBackend = {
      load: (kind) => backend.load(kind),
      collectionVersion: (kind) => backend.collectionVersion(kind),
      flush: () => backend.flush(),
      close: () => backend.close(),
      write: async (batch: Batch) => {
        if (batch[THREAD_COLLECTION]?.expectedRev) {
          // appendRecord has already fsynced its journal event at this point.
          process.exit(23);
        }
        await backend.write(batch);
      },
    };
    const adapter = threadAdapter(crashingBackend);
    await barrier();
    await adapter.append({
      threadId: threadId!,
      role: "assistant",
      content: content ?? "crash exactly once",
      turn: 1,
      metadata: {
        source: "durability-child",
        [THREAD_IDEMPOTENCY_METADATA_KEY]: idempotencyKey ?? "crash-request-1",
      },
    });
    throw new Error("crash-append unexpectedly returned");
  }

  throw new Error("Unknown child mode: " + String(mode));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
