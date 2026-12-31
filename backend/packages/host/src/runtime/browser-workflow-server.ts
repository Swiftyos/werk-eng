import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  ENGINEERING_METHODS,
  HOST_METHODS,
  type EngineeringMethod,
  type EngineeringRpc,
  type HostMethod,
  type HostRpc,
} from "@engbench/protocol";

const MAX_RPC_BYTES = 8 * 1024 * 1024;
const STATIC_FILES: Record<string, { file: string; contentType: string }> = {
  "/": { file: "workflow.html", contentType: "text/html; charset=utf-8" },
  "/workflow.html": {
    file: "workflow.html",
    contentType: "text/html; charset=utf-8",
  },
  "/workflow.js": {
    file: "workflow.js",
    contentType: "text/javascript; charset=utf-8",
  },
  "/workflow.css": {
    file: "workflow.css",
    contentType: "text/css; charset=utf-8",
  },
};

export interface BrowserWorkflowServerOptions {
  /** Approval-aware session RPC, never the raw engineering transport. */
  engineering: EngineeringRpc;
  host: HostRpc;
  /** Directory produced by the web package build. */
  staticDir: string;
  port?: number;
}

export interface BrowserWorkflowServer {
  readonly url: string;
  readonly server: Server;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  const payload = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  response.end(payload);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_RPC_BYTES)
      throw new RangeError("RPC request exceeds the 8 MiB limit");
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new TypeError("RPC body must be valid JSON");
  }
}

async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  staticDir: string,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, {
      error: { message: "Static resources require GET or HEAD" },
    });
    return;
  }
  const selected = STATIC_FILES[pathname];
  if (!selected) {
    sendJson(response, 404, { error: { message: "Not found" } });
    return;
  }
  const root = path.resolve(staticDir);
  const filename = path.resolve(root, selected.file);
  if (path.dirname(filename) !== root)
    throw new Error("Invalid static file configuration");
  const info = await stat(filename);
  if (!info.isFile())
    throw new Error("Static resource is not a file: " + selected.file);
  const body = await readFile(filename);
  response.writeHead(200, {
    "content-type": selected.contentType,
    "content-length": body.length,
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  response.end(request.method === "HEAD" ? undefined : body);
}

/**
 * Loopback-only composition for the focused browser workflow. The browser receives
 * same-origin RPC adapters; filesystem, model, MCP, and approval capabilities stay here.
 */
export async function createBrowserWorkflowServer(
  options: BrowserWorkflowServerOptions,
): Promise<BrowserWorkflowServer> {
  if (!options?.engineering || !options.host || !options.staticDir) {
    throw new TypeError(
      "createBrowserWorkflowServer requires engineering, host, and staticDir",
    );
  }
  const requestedPort = options.port ?? 0;
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65_535
  ) {
    throw new RangeError("port must be an integer from 0 through 65535");
  }
  const root = path.resolve(options.staticDir);
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory())
    throw new TypeError("staticDir must be a directory");
  const engineeringMethods = new Set<string>(ENGINEERING_METHODS);
  const hostMethods = new Set<string>(HOST_METHODS);
  let localOrigin = "";

  const server = createServer((request, response) => {
    void (async () => {
      const remote = request.socket.remoteAddress ?? "";
      if (
        !["::1", "::ffff:127.0.0.1"].includes(remote) &&
        !remote.startsWith("127.")
      ) {
        sendJson(response, 403, {
          error: { message: "Only loopback clients are allowed" },
        });
        return;
      }
      const url = new URL(
        request.url ?? "/",
        localOrigin || "http://127.0.0.1",
      );
      if (url.pathname.startsWith("/rpc/")) {
        if (request.method !== "POST") {
          sendJson(response, 405, { error: { message: "RPC requires POST" } });
          return;
        }
        const requestOrigin = request.headers.origin;
        if (!requestOrigin || new URL(requestOrigin).origin !== localOrigin) {
          sendJson(response, 403, {
            error: { message: "RPC requires the workflow same origin" },
          });
          return;
        }
        if (
          request.headers["content-type"]?.split(";", 1)[0].trim() !==
          "application/json"
        ) {
          sendJson(response, 415, {
            error: { message: "RPC requires application/json" },
          });
          return;
        }
        const body = await readJson(request);
        if (
          !isRecord(body) ||
          typeof body.method !== "string" ||
          !isRecord(body.params)
        ) {
          throw new TypeError("RPC body requires method and params object");
        }
        let result: unknown;
        if (url.pathname === "/rpc/engineering") {
          if (!engineeringMethods.has(body.method))
            throw new TypeError("Unknown engineering method");
          result = await options.engineering.request(
            body.method as EngineeringMethod,
            body.params,
          );
        } else if (url.pathname === "/rpc/host") {
          if (!hostMethods.has(body.method))
            throw new TypeError("Unknown host method");
          result = await options.host.request(
            body.method as HostMethod,
            body.params,
          );
        } else {
          sendJson(response, 404, { error: { message: "Not found" } });
          return;
        }
        sendJson(response, 200, { result: result ?? null });
        return;
      }
      await serveStatic(request, response, url.pathname, root);
    })().catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 400, { error: { message } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Browser workflow server did not bind a TCP port");
  }
  localOrigin = "http://127.0.0.1:" + address.port;
  let closePromise: Promise<void> | undefined;
  return {
    url: localOrigin,
    server,
    close: () => {
      closePromise ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closePromise;
    },
  };
}
