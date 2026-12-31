import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Artifact, Inspection, SolverRun } from "@engbench/protocol";
import type { LanguageModel } from "ai";
import {
  createBrowserWorkflowServer,
  createEngineeringHost,
  type ModelAdapter,
  type ModelStep,
} from "../src/index.ts";

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function modelStep(
  text: string,
  toolCalls: ModelStep["toolCalls"] = [],
): ModelStep {
  return {
    text,
    toolCalls,
    finishReason: toolCalls.length ? "tool-calls" : "stop",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

const unusedModel = {
  modelId: "browser-workflow-scripted-model",
  specificationVersion: "v3",
  doGenerate: async () => {
    throw new Error("The scripted ModelAdapter must be used");
  },
} as unknown as LanguageModel;

const BOX_SOURCE = `def build(parameters, design):
    """Create one real parametric solid for the browser workflow test."""
    size = parameters["size"].to("mm").magnitude
    if size <= 0:
        raise ValueError("size must be positive")
    design.call(
        "solid.box",
        length=size,
        width=size,
        height=size,
        center=[0, 0, 0],
        body_name="box",
    )
`;

async function assertWebDist(staticDir: string): Promise<void> {
  const missing: string[] = [];
  for (const file of ["workflow.html", "workflow.js", "workflow.css"]) {
    try {
      const info = await stat(path.join(staticDir, file));
      if (!info.isFile()) missing.push(file);
    } catch {
      missing.push(file);
    }
  }
  if (missing.length) {
    throw new Error(
      "Browser workflow dist is missing " +
        missing.join(", ") +
        ". " +
        "Run pnpm --filter @engbench/web build before this integration test.",
    );
  }
}

async function chromeExecutable(): Promise<string> {
  const candidates = [
    process.env.CHROME_BIN,
    ...(process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : []),
    ...(process.platform === "linux"
      ? [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ]
      : []),
    ...(process.platform === "win32"
      ? [
          process.env.PROGRAMFILES &&
            path.join(
              process.env.PROGRAMFILES,
              "Google/Chrome/Application/chrome.exe",
            ),
          process.env["PROGRAMFILES(X86)"] &&
            path.join(
              process.env["PROGRAMFILES(X86)"],
              "Google/Chrome/Application/chrome.exe",
            ),
          process.env.LOCALAPPDATA &&
            path.join(
              process.env.LOCALAPPDATA,
              "Google/Chrome/Application/chrome.exe",
            ),
        ]
      : []),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next standard installation location.
    }
  }
  throw new Error(
    "Installed Chrome was not found. Set CHROME_BIN to a Chrome/Chromium executable.",
  );
}

async function unusedPort(): Promise<number> {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  listener.close();
  await once(listener, "close");
  return port;
}

interface ChromeHandle {
  child: ChildProcessWithoutNullStreams;
  port: number;
  cdp: CdpConnection | undefined;
  diagnostics(): string;
  close(): Promise<void>;
}

async function launchChrome(profileDir: string): Promise<ChromeHandle> {
  const executable = await chromeExecutable();
  const port = await unusedPort();
  let stderr = "";
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-extensions",
      "--disable-sync",
      "--metrics-recording-only",
      "--mute-audio",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-allow-origins=*",
      "--remote-debugging-port=" + port,
      "--user-data-dir=" + profileDir,
      "about:blank",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.on("error", (error) => {
    stderr += "\n" + String(error);
  });

  let closed = false;
  const handle: ChromeHandle = {
    child,
    port,
    cdp: undefined,
    diagnostics: () => stderr,
    async close() {
      if (closed) return;
      closed = true;
      handle.cdp?.close();
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const forced = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      }, 5_000);
      try {
        await exited;
      } finally {
        clearTimeout(forced);
      }
    },
  };

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("Chrome exited before CDP was ready: " + stderr);
    }
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/json/list");
      if (response.ok) return handle;
    } catch {
      // Chrome is still starting.
    }
    await delay(100);
  }
  await handle.close();
  throw new Error(
    "Timed out waiting for Chrome CDP; set CHROME_BIN if needed. " + stderr,
  );
}

interface CdpResponse {
  id?: number;
  result?: unknown;
  error?: { message?: string; data?: string };
}

class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  private closed = false;

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as CdpResponse;
      if (message.id === undefined) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error)
        pending.reject(
          new Error(message.error.message ?? "CDP request failed"),
        );
      else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      this.closed = true;
      for (const pending of this.pending.values())
        pending.reject(new Error("CDP socket closed"));
      this.pending.clear();
    });
  }

  static async connect(url: string): Promise<CdpConnection> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new Error("Could not connect to Chrome CDP at " + url)),
        { once: true },
      );
    });
    return new CdpConnection(socket);
  }

  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP socket is not open"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const response = await this.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string };
      };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          "Browser evaluation failed",
      );
    }
    return response.result?.value as T;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values())
      pending.reject(new Error("CDP connection closed"));
    this.pending.clear();
    this.socket.close();
  }
}

async function connectPage(handle: ChromeHandle): Promise<CdpConnection> {
  const response = await fetch(
    "http://127.0.0.1:" + handle.port + "/json/list",
  );
  assert.equal(
    response.ok,
    true,
    "Chrome /json/list failed: " + handle.diagnostics(),
  );
  const targets = (await response.json()) as Array<{
    type?: string;
    url?: string;
    webSocketDebuggerUrl?: string;
  }>;
  const page = targets.find(
    (target) => target.type === "page" && target.webSocketDebuggerUrl,
  );
  assert.ok(
    page?.webSocketDebuggerUrl,
    "Chrome did not expose a page CDP target",
  );
  const cdp = await CdpConnection.connect(page.webSocketDebuggerUrl);
  handle.cdp = cdp;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  return cdp;
}

async function browserSnapshot(cdp: CdpConnection): Promise<string> {
  try {
    const snapshot = await cdp.evaluate<unknown>(
      "(() => ({" +
        "text: document.body?.innerText ?? ''," +
        "workflowStatus: document.body?.dataset.workflowStatus," +
        "agentStatus: document.body?.dataset.agentStatus," +
        "error: document.getElementById('workflow-error')?.textContent," +
        "}))()",
    );
    return JSON.stringify(snapshot);
  } catch (error) {
    return String(error);
  }
}

async function waitFor(
  cdp: CdpConnection,
  expression: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await cdp.evaluate<boolean>("Boolean(" + expression + ")")) return;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(
    "Timed out waiting for " +
      label +
      "." +
      (lastError ? " Last browser error: " + String(lastError) + "." : "") +
      " Browser state: " +
      (await browserSnapshot(cdp)),
  );
}

async function setControl(
  cdp: CdpConnection,
  selector: string,
  value: string,
): Promise<void> {
  await cdp.evaluate<boolean>(
    "(() => {" +
      "const control = document.querySelector(" +
      JSON.stringify(selector) +
      ");" +
      "if (!(control instanceof HTMLInputElement) && !(control instanceof HTMLTextAreaElement)) {" +
      "throw new Error(" +
      JSON.stringify("Missing editable control: " + selector) +
      ");}" +
      "control.value = " +
      JSON.stringify(value) +
      ";" +
      "control.dispatchEvent(new Event('input', { bubbles: true }));" +
      "control.dispatchEvent(new Event('change', { bubbles: true }));" +
      "return true;})()",
  );
}

async function clickControl(
  cdp: CdpConnection,
  selector: string,
): Promise<void> {
  await cdp.evaluate<boolean>(
    "(() => {" +
      "const control = document.querySelector(" +
      JSON.stringify(selector) +
      ");" +
      "if (!(control instanceof HTMLButtonElement)) {" +
      "throw new Error(" +
      JSON.stringify("Missing button: " + selector) +
      ");}" +
      "if (control.disabled) throw new Error(" +
      JSON.stringify("Button is disabled: " + selector) +
      ");" +
      "control.click();return true;})()",
  );
}

async function approveNext(
  cdp: CdpConnection,
  method: string,
  approvedMethods: string[],
): Promise<void> {
  const present =
    "(() => [...document.querySelectorAll('#approval-list [data-request-id]')].some(item => {" +
    "if (item.dataset.method !== " +
    JSON.stringify(method) +
    ") return false;" +
    "const button = item.querySelector('[data-action=\"approve\"]');" +
    "return button instanceof HTMLButtonElement && !button.disabled;}))()";
  await waitFor(cdp, present, "pending browser approval for " + method, 60_000);
  const requestId = await cdp.evaluate<string | null>(
    "(() => {" +
      "const item = [...document.querySelectorAll('#approval-list [data-request-id]')].find(candidate =>" +
      "candidate.dataset.method === " +
      JSON.stringify(method) +
      ");" +
      "if (!item) return null;" +
      "const button = item.querySelector('[data-action=\"approve\"]');" +
      "if (!(button instanceof HTMLButtonElement) || button.disabled) return null;" +
      "const reason = item.querySelector('[data-field=\"reason\"]');" +
      "if (reason instanceof HTMLInputElement) {" +
      "reason.value = " +
      JSON.stringify("Chrome E2E approved " + method) +
      ";" +
      "reason.dispatchEvent(new Event('input', { bubbles: true }));}" +
      "const id = item.dataset.requestId;button.click();return id ?? null;})()",
  );
  assert.ok(
    requestId,
    "Approval button disappeared before it could be clicked for " + method,
  );
  approvedMethods.push(method);
  const removed =
    "(() => ![...document.querySelectorAll('#approval-list [data-request-id]')].some(item =>" +
    "item.dataset.requestId === " +
    JSON.stringify(requestId) +
    "))()";
  await waitFor(cdp, removed, "browser decision for " + method, 30_000);
}

test(
  "four-stage workflow runs in Chrome with real MCP, approvals, and evidence",
  {
    timeout: 240_000,
  },
  async (t) => {
    const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
    const staticDir = path.join(repositoryRoot, "apps/web/dist");
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), "engbench-browser-workflow-"),
    );
    const dataDir = path.join(temporaryDirectory, "host-data");
    const projectParent = path.join(temporaryDirectory, "projects");
    const requestedProjectPath = path.join(projectParent, "chrome-box");
    const chromeProfile = path.join(temporaryDirectory, "chrome-profile");
    await mkdir(projectParent, { recursive: true });

    let host: ReturnType<typeof createEngineeringHost> | undefined;
    let server:
      Awaited<ReturnType<typeof createBrowserWorkflowServer>> | undefined;
    let chrome: ChromeHandle | undefined;
    let failure: unknown;
    const cleanupErrors: unknown[] = [];
    const approvedMethods: string[] = [];
    const toolLists: string[][] = [];
    let generateCount = 0;

    const scriptedCalls: ModelStep["toolCalls"][] = [
      [
        {
          toolCallId: "browser-write-source",
          toolName: "eng_write_source",
          input: { path: "scripts/model.py", content: BOX_SOURCE },
        },
      ],
      [
        {
          toolCallId: "browser-update-root",
          toolName: "eng_update_node",
          input: {
            node_id: "root",
            patch: {
              kind: "part",
              description:
                "Parametric box created through the browser workflow",
              source: {
                script: "scripts/model.py",
                entrypoint: "build",
                language: "python",
                length_unit: "mm",
              },
              parameters: { size: { value: 10, unit: "mm" } },
              requirements: [
                {
                  id: "minimum_volume",
                  description: "The box must have real positive volume",
                  category: "performance",
                  metric: "volume",
                  adapter: "geometry_check",
                  operator: ">=",
                  target: { value: 1, unit: "mm^3" },
                },
              ],
              children: [],
            },
          },
        },
      ],
      [
        {
          toolCallId: "browser-run-geometry",
          toolName: "eng_run",
          input: { adapter: "geometry_check" },
        },
      ],
      [
        {
          toolCallId: "browser-inspect",
          toolName: "eng_inspect",
          input: {},
        },
      ],
    ];

    const modelAdapter: ModelAdapter = {
      async generate(input): Promise<ModelStep> {
        toolLists.push(input.tools.map((tool) => tool.name));
        generateCount++;
        if (generateCount <= scriptedCalls.length) {
          return modelStep("", scriptedCalls[generateCount - 1]);
        }
        if (generateCount === scriptedCalls.length + 1) {
          return modelStep(
            "Built and checked the box; evidence still requires human review.",
          );
        }
        throw new Error("Scripted model was called more than five times");
      },
    };

    try {
      await assertWebDist(staticDir);
      host = createEngineeringHost({
        cwd: repositoryRoot,
        fileRuntime: {
          dataDir,
          approvalHandler: () => undefined,
          approvalTimeoutMs: 120_000,
          approvalDefaultTtlMs: 120_000,
          botLoop: false,
          resolveModel: () => unusedModel,
          modelAdapter,
          actor: { id: "browser-e2e", memoryActor: "agent:browser-e2e" },
        },
      });
      assert.ok(host.hostRpc, "The real file runtime must expose HostRpc");
      server = await createBrowserWorkflowServer({
        engineering: host.rpc,
        host: host.hostRpc,
        staticDir,
        port: 0,
      });
      chrome = await launchChrome(chromeProfile);
      const cdp = await connectPage(chrome);
      await cdp.send("Page.navigate", { url: server.url });
      await waitFor(
        cdp,
        "document.readyState === 'complete' && Boolean(document.getElementById('workflow'))",
        "workflow page load",
        20_000,
      );
      assert.equal(
        await cdp.evaluate<number>(
          "document.querySelectorAll('#workflow > .stage').length",
        ),
        4,
      );

      await setControl(cdp, "#project-path", requestedProjectPath);
      await setControl(cdp, "#project-name", "Chrome workflow box");
      await setControl(
        cdp,
        "#project-description",
        "Real SolidCraft evidence driven only through browser controls",
      );
      await clickControl(cdp, "#create-project");
      await approveNext(cdp, "eng_create_project", approvedMethods);
      await waitFor(
        cdp,
        "document.getElementById('project-stage')?.dataset.status === 'ready'",
        "project creation",
        30_000,
      );
      const canonicalProjectPath = await realpath(requestedProjectPath);
      assert.equal(
        await cdp.evaluate<string>(
          "document.getElementById('project-path').value",
        ),
        canonicalProjectPath,
      );
      assert.equal(
        await cdp.evaluate<string>("document.body.dataset.projectPath"),
        canonicalProjectPath,
      );
      assert.ok(
        await cdp.evaluate<string>("document.body.dataset.workspaceId"),
      );

      await setControl(
        cdp,
        "#agent-prompt",
        "Create a parametric box, run its geometry check, and inspect the evidence.",
      );
      await clickControl(cdp, "#ask-agent");
      await approveNext(cdp, "eng_write_source", approvedMethods);
      await approveNext(cdp, "eng_update_node", approvedMethods);
      await approveNext(cdp, "eng_run", approvedMethods);
      await waitFor(
        cdp,
        "document.body.dataset.agentStatus === 'completed'",
        "scripted agent completion",
        150_000,
      );

      assert.equal(generateCount, 5);
      assert.deepEqual(approvedMethods, [
        "eng_create_project",
        "eng_write_source",
        "eng_update_node",
        "eng_run",
      ]);
      assert.ok(toolLists.length > 0);
      for (const tools of toolLists) {
        assert.ok(
          tools.includes("eng_create_project"),
          "Model tool list omitted eng_create_project",
        );
        assert.ok(
          tools.includes("eng_write_source"),
          "Model tool list omitted eng_write_source",
        );
      }
      for (const calls of scriptedCalls) {
        for (const call of calls) {
          assert.equal(
            Object.hasOwn(
              call.input as Record<string, unknown>,
              "project_path",
            ),
            false,
          );
        }
      }

      await clickControl(cdp, "#inspect-project");
      await waitFor(
        cdp,
        "(() => document.body.dataset.validationStatus === 'valid' &&" +
          "document.body.dataset.runStatus === 'succeeded' &&" +
          "document.body.dataset.requirementStatus === 'pass')()",
        "browser verification evidence",
        60_000,
      );
      const rendered = await cdp.evaluate<{
        validation: string;
        run: string;
        requirements: string;
        artifacts: string;
        artifactCount: number;
        verification: string;
      }>(
        "(() => ({" +
          "validation: document.getElementById('validation-status').textContent," +
          "run: document.getElementById('run-status').textContent," +
          "requirements: document.getElementById('requirement-list').textContent," +
          "artifacts: document.getElementById('artifact-list').textContent," +
          "artifactCount: Number(document.body.dataset.artifactCount)," +
          "verification: document.getElementById('verification-status').textContent," +
          "}))()",
      );
      assert.match(rendered.validation, /Valid/);
      assert.match(rendered.run, /succeeded/);
      assert.match(rendered.run, /pass/);
      assert.match(rendered.requirements, /minimum_volume/);
      assert.match(rendered.requirements, /pass/);
      for (const expected of [
        ".step",
        ".usda",
        ".gltf",
        ".mesh.json",
        "geometry-check.json",
        "sha256",
      ]) {
        assert.ok(
          rendered.artifacts.includes(expected),
          "Browser artifacts omitted " + expected + ": " + rendered.artifacts,
        );
      }
      assert.ok(rendered.artifactCount >= 5);
      assert.match(rendered.verification, /human review is separate/i);
      assert.doesNotMatch(
        rendered.verification,
        /project (?:is )?(?:released|finished)/i,
      );

      // Read the same real host/run/files independently of the DOM assertions.
      const inspection = await host.rpc.request<Inspection>("eng_inspect", {
        project_path: canonicalProjectPath,
      });
      assert.equal(inspection.validation.valid, true);
      assert.ok(inspection.latest_solver);
      assert.ok(inspection.latest_build);
      const solverRun = await host.rpc.request<SolverRun>("eng_get_run", {
        project_path: canonicalProjectPath,
        run_id: inspection.latest_solver.run_id,
      });
      const buildRun = await host.rpc.request<SolverRun>("eng_get_run", {
        project_path: canonicalProjectPath,
        run_id: inspection.latest_build.run_id,
      });
      assert.equal(solverRun.status, "succeeded");
      assert.equal(solverRun.verification_status, "pass");
      assert.equal(buildRun.status, "succeeded");
      assert.equal(buildRun.metadata?.cad_implementation, "solidcraft");
      assert.equal(buildRun.metadata?.solidcraft_version, "0.75.0");
      assert.ok(buildRun.metadata?.solidcraft_mcp_protocol);
      assert.ok(
        solverRun.requirement_results.some(
          (result) =>
            result.requirement_id === "minimum_volume" &&
            result.status === "pass",
        ),
      );

      const persistedRun = JSON.parse(
        await readFile(
          path.join(canonicalProjectPath, "runs", solverRun.run_id, "run.json"),
          "utf8",
        ),
      ) as SolverRun;
      assert.equal(persistedRun.run_id, solverRun.run_id);
      assert.equal(persistedRun.status, "succeeded");
      const source = await readFile(
        path.join(canonicalProjectPath, "scripts/model.py"),
        "utf8",
      );
      assert.match(source, /def build\(parameters, design\):/);

      const artifacts: Artifact[] = [
        ...buildRun.outputs,
        ...solverRun.inputs,
        ...solverRun.outputs,
      ];
      for (const role of [
        "step-ap242",
        "openusd-usphysics",
        "gltf-viewport",
        "geometry-exchange",
        "solver-report",
      ]) {
        assert.ok(
          artifacts.some((artifact) => artifact.role === role),
          "Missing real artifact role " + role,
        );
      }
      const verifiedFiles = new Set<string>();
      for (const artifact of artifacts) {
        assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
        const filename = path.resolve(canonicalProjectPath, artifact.path);
        assert.ok(
          filename.startsWith(canonicalProjectPath + path.sep),
          "Unsafe artifact path " + artifact.path,
        );
        const key = filename + ":" + artifact.sha256;
        if (verifiedFiles.has(key)) continue;
        verifiedFiles.add(key);
        const bytes = await readFile(filename);
        assert.equal(
          createHash("sha256").update(bytes).digest("hex"),
          artifact.sha256,
          artifact.path,
        );
      }

      const persistedApprovals = await host.runtime!.approvals.list({
        limit: 100,
      });
      for (const method of approvedMethods) {
        const request = persistedApprovals.find(
          (candidate) => candidate.method === method,
        );
        assert.ok(request, "Missing persisted approval request for " + method);
        const decision = await host.runtime!.approvals.getDecision(request.id);
        assert.equal(
          decision?.approved,
          true,
          "Browser decision was not persisted for " + method,
        );
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      for (const [label, cleanup] of [
        [
          "Chrome",
          async () => {
            await chrome?.close();
          },
        ],
        [
          "browser server",
          async () => {
            await server?.close();
          },
        ],
        [
          "engineering host",
          async () => {
            await host?.close();
          },
        ],
        [
          "temporary directory",
          async () => {
            await rm(temporaryDirectory, { recursive: true, force: true });
          },
        ],
      ] as const) {
        try {
          await cleanup();
        } catch (error) {
          cleanupErrors.push(new Error(label + " cleanup: " + String(error)));
        }
      }
      if (cleanupErrors.length) {
        if (failure) {
          for (const error of cleanupErrors) t.diagnostic(String(error));
        } else {
          throw new AggregateError(
            cleanupErrors,
            "Browser workflow cleanup failed",
          );
        }
      }
    }
  },
);
