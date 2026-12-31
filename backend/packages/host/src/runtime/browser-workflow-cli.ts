import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createEngineeringHost } from "../index";
import type { ModelAdapter, ModelResolver } from "../agent/types";
import {
  createBrowserWorkflowServer,
  type BrowserWorkflowServer,
} from "./browser-workflow-server";
import { createDisposableTestApprovalHandler } from "./disposable-approval";

interface WorkflowModelModule {
  resolveModel?: ModelResolver;
  model?: Awaited<ReturnType<ModelResolver>>;
  modelAdapter?: ModelAdapter;
}

const WORKFLOW_INSTRUCTIONS =
  "Work only in the canonical project scope supplied by the host. " +
  "Use eng_write_source for project-owned Python below scripts/, eng_update_node for spine changes, " +
  "and eng_run for build/test execution. Use eng_inspect and eng_get_run to read evidence. " +
  "Every write requires its own exact-input approval. Never claim a write or verification succeeded " +
  "without a successful tool result. Verification evidence is not overall project release.";

function configuredPort(): number {
  const value = process.env.ENGBENCH_WORKFLOW_PORT ?? "4173";
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError(
      "ENGBENCH_WORKFLOW_PORT must be an integer from 0 through 65535",
    );
  }
  return port;
}

async function main(): Promise<void> {
  const modulePath = process.env.ENGBENCH_WORKFLOW_MODEL_MODULE;
  if (!modulePath) {
    throw new Error(
      "Set ENGBENCH_WORKFLOW_MODEL_MODULE to a local ES module exporting resolveModel " +
        "(and optionally modelAdapter). Provider credentials remain in that module's environment.",
    );
  }
  const provider = (await import(
    pathToFileURL(path.resolve(modulePath)).href
  )) as WorkflowModelModule;
  const resolveModel =
    provider.resolveModel ??
    (provider.model ? () => provider.model! : undefined);
  if (!resolveModel) {
    throw new TypeError(
      "The workflow model module must export resolveModel or model",
    );
  }

  const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");
  const dataDir = process.env.ENGBENCH_WORKFLOW_DATA_DIR
    ? path.resolve(process.env.ENGBENCH_WORKFLOW_DATA_DIR)
    : path.join(repositoryRoot, ".runs", "browser-workflow");
  await mkdir(dataDir, { recursive: true });
  const autoApproveRoot = process.env.ENGBENCH_WORKFLOW_AUTO_APPROVE_ROOT;
  const approvalHandler = autoApproveRoot
    ? await createDisposableTestApprovalHandler({
        root: autoApproveRoot,
        actor: process.env.ENGBENCH_WORKFLOW_APPROVAL_ACTOR ?? "local-e2e-test",
      })
    : () => undefined;
  const instructions = autoApproveRoot
    ? WORKFLOW_INSTRUCTIONS +
      " Disposable E2E mode automatically records non-hardware write decisions only below the configured root. Do not call eng_execute_hardware; hardware, fabrication, and flight are forbidden."
    : WORKFLOW_INSTRUCTIONS;
  const host = createEngineeringHost({
    cwd: repositoryRoot,
    fileRuntime: {
      dataDir,
      resolveModel,
      modelAdapter: provider.modelAdapter,
      approvalHandler,
      approvalTimeoutMs: 600_000,
      approvalDefaultTtlMs: 600_000,
      instructions,
      botLoop: false,
      actor: { id: "local-browser-user", memoryActor: "user" },
    },
  });
  if (!host.hostRpc) throw new Error("The file runtime did not expose HostRpc");
  let server: BrowserWorkflowServer | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const errors: unknown[] = [];
      try {
        await server?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await host.close();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length)
        throw new AggregateError(errors, "Browser workflow shutdown failed");
    })();
    return closing;
  };

  try {
    server = await createBrowserWorkflowServer({
      engineering: host.rpc,
      host: host.hostRpc,
      staticDir: path.join(repositoryRoot, "apps", "web", "dist"),
      port: configuredPort(),
    });
  } catch (error) {
    await host.close();
    throw error;
  }
  console.log("Engineering workflow: " + server.url);
  console.log("Host data: " + dataDir);
  if (autoApproveRoot) {
    console.log(
      "Disposable E2E auto-approval root (non-hardware only): " +
        path.resolve(autoApproveRoot),
    );
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void close().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
}

await main();
