import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  EngineeringMethod,
  EngineeringRpc,
  HostMethod,
  HostRpc,
} from "@engbench/protocol";
import { createBrowserWorkflowServer } from "../src/index.ts";

test("browser server enforces loopback origin, method allowlists, and static confinement", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-browser-server-"),
  );
  await Promise.all([
    writeFile(
      path.join(directory, "workflow.html"),
      "<!doctype html><title>Workflow</title>",
    ),
    writeFile(path.join(directory, "workflow.js"), "export {};"),
    writeFile(path.join(directory, "workflow.css"), "body {}"),
    writeFile(path.join(directory, "private.txt"), "not public"),
  ]);
  const calls: Array<{ channel: string; method: string }> = [];
  const engineering: EngineeringRpc = {
    async request<T>(method: EngineeringMethod): Promise<T> {
      calls.push({ channel: "engineering", method });
      return { ok: true } as T;
    },
  };
  const host: HostRpc = {
    async request<T>(method: HostMethod): Promise<T> {
      calls.push({ channel: "host", method });
      return [] as T;
    },
  };
  const server = await createBrowserWorkflowServer({
    engineering,
    host,
    staticDir: directory,
    port: 0,
  });
  const post = (method: string, origin = server.url, channel = "engineering") =>
    fetch(server.url + "/rpc/" + channel, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({ method, params: {} }),
    });
  try {
    const page = await fetch(server.url + "/");
    assert.equal(page.status, 200);
    assert.match(
      page.headers.get("content-security-policy") ?? "",
      /default-src 'self'/,
    );
    assert.equal((await fetch(server.url + "/private.txt")).status, 404);

    assert.equal((await post("eng_inspect", "")).status, 403);
    assert.equal(
      (await post("eng_inspect", "https://attacker.invalid")).status,
      403,
    );
    assert.equal((await post("not_a_method")).status, 400);
    assert.equal(
      (await post("workspace.list", server.url, "host")).status,
      200,
    );
    assert.equal(
      calls.length,
      1,
      "Rejected requests must not reach either RPC port",
    );

    const engineeringResult = await post("eng_inspect");
    assert.equal(engineeringResult.status, 200);
    assert.deepEqual(await engineeringResult.json(), { result: { ok: true } });
    assert.deepEqual(calls, [
      { channel: "host", method: "workspace.list" },
      { channel: "engineering", method: "eng_inspect" },
    ]);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
