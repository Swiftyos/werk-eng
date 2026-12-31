import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { StdioMcpEngineeringRpc } from "../src/index.ts";

const serverSource = [
  'const readline = require("node:readline");',
  'const fs = require("node:fs");',
  "const lines = readline.createInterface({ input: process.stdin });",
  "const send = message => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10));",
  "let heldId = null;",
  'lines.on("line", line => {',
  "  const message = JSON.parse(line);",
  '  if (message.method === "initialize") {',
  '    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });',
  "    return;",
  "  }",
  '  if (message.method === "notifications/initialized") return;',
  '  if (message.method === "notifications/cancelled") {',
  "    const id = message.params.requestId;",
  "    fs.writeFileSync(process.env.CANCEL_MARKER, String(id));",
  "    setTimeout(() => {",
  '      fs.writeFileSync(process.env.LATE_MARKER, "sent");',
  '      send({ jsonrpc: "2.0", id, result: { structuredContent: { result: { late: true } } } });',
  "    }, 40);",
  "    return;",
  "  }",
  '  if (message.method === "tools/call") {',
  "    const args = message.params.arguments || {};",
  "    if (args.hold) {",
  "      heldId = message.id;",
  "      fs.writeFileSync(process.env.HOLD_MARKER, String(heldId));",
  "      return;",
  "    }",
  '    send({ jsonrpc: "2.0", id: message.id, result: { structuredContent: { result: {',
  "      parentSecret: process.env.ARBITRARY_PARENT_SECRET || null,",
  "      explicit: process.env.EXPLICIT_TEST_VALUE || null,",
  "      pathPreserved: Boolean(process.env.PATH),",
  "      heldId,",
  "    } } } });",
  "  }",
  "});",
].join("\n");

function client(env: NodeJS.ProcessEnv = {}) {
  return new StdioMcpEngineeringRpc({
    command: process.execPath,
    args: ["-e", serverSource],
    env,
  });
}

test("stdio MCP child omits arbitrary parent secrets and receives explicit env", async () => {
  const previous = process.env.ARBITRARY_PARENT_SECRET;
  process.env.ARBITRARY_PARENT_SECRET = "must-not-leak";
  const rpc = client({ EXPLICIT_TEST_VALUE: "explicitly-supplied" });
  try {
    const result = await rpc.request<{
      parentSecret: string | null;
      explicit: string | null;
      pathPreserved: boolean;
    }>("eng_inspect", {});
    assert.equal(result.parentSecret, null);
    assert.equal(result.explicit, "explicitly-supplied");
    assert.equal(result.pathPreserved, Boolean(process.env.PATH));
  } finally {
    await rpc.close();
    if (previous === undefined) delete process.env.ARBITRARY_PARENT_SECRET;
    else process.env.ARBITRARY_PARENT_SECRET = previous;
  }
});

test("stdio MCP cancellation notifies the active request and ignores its late result", async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-stdio-cancel-"),
  );
  const holdMarker = path.join(directory, "held");
  const cancelMarker = path.join(directory, "cancelled");
  const lateMarker = path.join(directory, "late");
  const rpc = client({
    HOLD_MARKER: holdMarker,
    CANCEL_MARKER: cancelMarker,
    LATE_MARKER: lateMarker,
  });
  t.after(async () => {
    await rpc.close();
    await rm(directory, { recursive: true, force: true });
  });

  const abort = new AbortController();
  const pending = rpc.request(
    "eng_build",
    { hold: true },
    { signal: abort.signal },
  );
  const heldId = await waitForFile(holdMarker);
  const rejection = assert.rejects(pending, /stop active request/);
  abort.abort(new Error("stop active request"));
  await rejection;
  assert.equal(await waitForFile(cancelMarker), heldId);
  await waitForFile(lateMarker);
  await delay(20);

  const next = await rpc.request<{ heldId: number | null }>("eng_inspect", {
    after: true,
  });
  assert.equal(
    next.heldId,
    Number(heldId),
    "the transport remains usable after a late result",
  );
});

async function waitForFile(filename: string): Promise<string> {
  const deadline = Date.now() + 3_000;
  while (!existsSync(filename)) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for " + filename);
    await delay(10);
  }
  return (await readFile(filename, "utf8")).trim();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
