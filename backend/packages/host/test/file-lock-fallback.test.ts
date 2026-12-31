import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FileLockContentionError,
  FileLockError,
  acquireExclusiveLockFile,
} from "../src/storage/index.ts";

test("acquireExclusiveLockFile enforces nonblocking contention and releases cleanly", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engbench-excl-lock-"));
  try {
    const target = path.join(dir, "collections.json");
    const release = await acquireExclusiveLockFile(target);

    await assert.rejects(
      () => acquireExclusiveLockFile(target, { nonBlocking: true }),
      FileLockContentionError,
    );

    let acquiredSecond = false;
    const waiter = acquireExclusiveLockFile(target).then(async (release2) => {
      acquiredSecond = true;
      await release2();
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(acquiredSecond, false);

    await release();
    await waiter;
    assert.equal(acquiredSecond, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquireExclusiveLockFile reclaims stale locks left by dead PIDs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engbench-excl-stale-"));
  try {
    const target = path.join(dir, "collections.json");
    const lockPath = `${target}.excl.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: 999_999_999,
        token: "dead-owner",
        acquiredAt: Date.now() - 5_000,
      }),
      "utf8",
    );

    const release = await acquireExclusiveLockFile(target, {
      nonBlocking: true,
    });
    await release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquireExclusiveLockFile rejects symlinked lock paths via O_NOFOLLOW", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "engbench-excl-symlink-"));
  try {
    const target = path.join(dir, "collections.json");
    const decoy = path.join(dir, "decoy.txt");
    await writeFile(decoy, "do-not-touch", "utf8");
    await symlink(decoy, `${target}.excl.lock`);

    await assert.rejects(
      () => acquireExclusiveLockFile(target, { nonBlocking: true }),
      FileLockError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
