// Bridge server — runs inside the MCP host process.
//
// Opens a local socket (Unix domain socket on POSIX, loopback TCP on
// Windows). The bundled CLI in code-api mode connects to it and
// forwards each call as a newline-delimited JSON request. The server
// resolves the operation against the manifest, executes via the
// supplied Client (and optional ExecuteFn hook), and sandboxes the
// raw response — returning a `SandboxResult` whose `ref` points at
// the full JSON on disk and whose `summary` carries the trim
// projection.
//
// Generalized from jira-mcp/src/codeapi/bridge.ts. No jira specifics
// remain: client, manifest, trim registry, sandbox instance, and
// socket env-var name are all parameters.

import type { ConfirmTokens } from "../confirm/index.js";
import * as net from "node:net";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import type { Client } from "../client/index.js";
import {
  invokeOperationRaw,
  type ExecuteFn,
  type Manifest,
} from "../core/manifest.js";
import type { SandboxInstance } from "../core/sandbox.js";
import type { TrimRegistry } from "../core/trim-registry.js";
import type { SandboxResult } from "../types/refs.js";
import type {
  BridgeRequest,
  BridgeResponse,
} from "./wire.js";

// --- Address resolution -----------------------------------------------

// Where the server listens. POSIX uses a Unix domain socket inside
// the session cache dir (auto-cleaned with the rest of the session);
// Windows lacks Unix sockets, so we fall back to loopback TCP.
//
// Returns a `net.ListenOptions`-shaped object plus a stable string
// representation suitable for setting in the host's socket env var.
// The string is what the client uses to reconnect; the listen options
// are what `net.createServer().listen()` consumes.
export interface BridgeAddress {
  // String form passed to clients. On POSIX, this is the abs path
  // to the socket file; on Windows, it's "tcp:127.0.0.1:<port>".
  // The "tcp:" prefix lets the client tell the two apart.
  display: string;
  listen: net.ListenOptions;
}

// macOS limits sockaddr_un.sun_path to 104 bytes; Linux to 108. Both
// return EINVAL if we try to bind a longer path. Session cache paths
// under tmpdir can edge over that on macOS for long session IDs, so
// we keep a short alternative under `${tmpdir}` keyed by a hash of
// the full session path.
const UNIX_SOCKET_PATH_MAX = 100;

export interface DefaultBridgeAddressOpts {
  // Absolute path of the session cache directory under which the
  // socket file is preferred. Comes from the sandbox instance.
  sessionCacheDir: string;
  // Prefix for the fallback short socket path under tmpdir.
  // Use a short slug, e.g. "jmcp", "bmcp", "cmcp" (4 chars + hash =
  // well under any sun_path limit). Defaults to "mcp".
  socketPrefix?: string;
}

function shortSocketPath(fullCachePath: string, prefix: string): string {
  const hash = createHash("sha256")
    .update(fullCachePath)
    .digest("hex")
    .slice(0, 12);
  return path.join(os.tmpdir(), `${prefix}-${hash}.sock`);
}

export function defaultBridgeAddress(
  opts: DefaultBridgeAddressOpts,
): BridgeAddress {
  if (process.platform === "win32") {
    // Port 0 = let the kernel pick an ephemeral free port. We
    // discover the actual port after `listen()` and rewrite
    // `display` then. Caller reads `address()` off the server.
    return {
      display: "tcp:127.0.0.1:0",
      listen: { host: "127.0.0.1", port: 0 },
    };
  }
  const preferred = path.join(opts.sessionCacheDir, "ipc.sock");
  const prefix = opts.socketPrefix ?? "mcp";
  const sockPath =
    Buffer.byteLength(preferred, "utf8") <= UNIX_SOCKET_PATH_MAX
      ? preferred
      : shortSocketPath(preferred, prefix);
  return {
    display: sockPath,
    listen: { path: sockPath },
  };
}

// --- Server -----------------------------------------------------------

export interface BridgeServer {
  // Path/host:port advertised to clients. Final form, after Windows
  // ephemeral-port resolution.
  address: string;
  // Stops accepting new connections, closes existing ones, and (on
  // POSIX) removes the socket file. Idempotent.
  close(): Promise<void>;
}

export interface StartBridgeOpts {
  manifest: Manifest;
  client: Client;
  sandbox: SandboxInstance;
  // The trim projection registry. The bridge looks up `op.trim` keys
  // here to derive the in-band `summary` field on each SandboxResult.
  // Servers without trim projections can pass `{}`.
  trimRegistry: TrimRegistry;
  address?: BridgeAddress;
  // The user's blocklist of operations. Forwarded to invokeOperationRaw
  // for every bridge call so disabling propagates from classic mode to
  // code-api mode uniformly.
  disabledActions?: readonly string[];
  // Optional per-server execution hook (multi-API routing). Forwarded
  // to invokeOperationRaw.
  execute?: ExecuteFn;
  // Rewrite args before dispatch, e.g. fill a default workspace. Same
  // contract as the classic dispatcher's `preprocess`, so a server can
  // pass one function to both. Runs after the confirm check, so a
  // confirm token covers the args the caller sent.
  preprocess?: (operation: string, args: Record<string, unknown>) => Record<string, unknown>;
  // Operations that need the user's confirmation. The bridge can't ask
  // (its callers aren't MCP requests), so it refuses them unless the
  // request carries a token from `confirmForCodeApi` (see /confirm).
  confirm?: BridgeConfirmOpts;
}

export interface BridgeConfirmOpts {
  actions: readonly string[];
  tokens: ConfirmTokens;
  // The code-api MCP tool that issues tokens, named in the refusal.
  toolName: string;
}

// Start the bridge server. Returns once it's listening. The caller
// owns the lifetime — call `.close()` at shutdown.
export async function startBridge(
  opts: StartBridgeOpts,
): Promise<BridgeServer> {
  const addr =
    opts.address ??
    defaultBridgeAddress({ sessionCacheDir: opts.sandbox.sessionCacheDir() });

  // POSIX: ensure the socket dir exists, and remove a stale entry
  // from a prior crashed session before binding (otherwise `listen()`
  // errors with EADDRINUSE even though no process is holding it).
  // `recursive: true` covers the case where something else has
  // pre-created a *directory* at the socket path — without it, `rm`
  // would throw EISDIR and kill startup. The hash-fallback path
  // under tmpdir is predictable from the session id, so this is
  // hardening against same-host availability attacks. Windows TCP
  // doesn't need this branch at all.
  if (addr.listen.path) {
    await fs.mkdir(path.dirname(addr.listen.path), { recursive: true });
    if (existsSync(addr.listen.path)) {
      await fs.rm(addr.listen.path, { force: true, recursive: true });
    }
  }

  const server = net.createServer((socket) => {
    handleConnection(socket, opts);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(addr.listen);
  });

  // Resolve the displayed address. On Windows, port=0 → real port
  // is now visible on `address()`.
  let display = addr.display;
  if (addr.listen.port === 0) {
    const a = server.address();
    if (a && typeof a === "object" && "port" in a) {
      display = `tcp:${a.address}:${a.port}`;
    }
  }

  // Track open sockets so close() can tear them down. Without this a
  // pending connection keeps the server alive past shutdown.
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  return {
    address: display,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (addr.listen.path) {
        // Best-effort cleanup. ENOENT is fine — the server may have
        // already removed it on close.
        await fs.rm(addr.listen.path, { force: true }).catch(() => {});
      }
    },
  };
}

// --- Connection handler -----------------------------------------------

// Per-connection request loop. Each line on the wire is a complete
// JSON request; we buffer until a newline arrives, parse, dispatch,
// and write back a single-line response. Connections are long-lived
// — the client may send many requests over one socket.
function handleConnection(
  socket: net.Socket,
  opts: StartBridgeOpts,
): void {
  let buffer = "";
  socket.setEncoding("utf8");

  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.length === 0) continue;
      void dispatchLine(line, socket, opts);
    }
  });

  socket.on("error", () => {
    // Client closed early or connection reset. We don't care —
    // the listener stays up for the next connection.
  });
}

async function dispatchLine(
  line: string,
  socket: net.Socket,
  opts: StartBridgeOpts,
): Promise<void> {
  let req: BridgeRequest | null = null;
  try {
    req = JSON.parse(line) as BridgeRequest;
  } catch (err) {
    // Can't tie an error to a request id when parsing failed.
    // Surface it with a synthetic id so the client sees *something*
    // rather than a silent drop.
    writeResponse(socket, {
      id: "<parse-error>",
      error: {
        name: "ParseError",
        message: err instanceof Error ? err.message : String(err),
      },
    });
    return;
  }

  if (!req || typeof req.id !== "string" || req.method !== "invoke") {
    writeResponse(socket, {
      id: req?.id ?? "<malformed>",
      error: {
        name: "ProtocolError",
        message: `Expected method "invoke" with string id, got: ${JSON.stringify(req)}`,
      },
    });
    return;
  }

  const refusal = confirmRefusal(opts.confirm, req.params);
  if (refusal) {
    writeResponse(socket, { id: req.id, error: { name: "ConfirmationRequired", message: refusal } });
    return;
  }

  try {
    const result = await invokeAndSandbox(
      opts,
      req.params.operation,
      req.params.args ?? {},
    );
    writeResponse(socket, { id: req.id, result });
  } catch (err) {
    writeResponse(socket, {
      id: req.id,
      error: {
        name: err instanceof Error ? err.name : "Error",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

// The refusal message for an operation that needs confirmation and has
// no valid token, or undefined to proceed. A valid token is consumed.
function confirmRefusal(confirm: BridgeConfirmOpts | undefined, params: BridgeRequest["params"]): string | undefined {
  if (!confirm || !confirm.actions.includes(params.operation)) return undefined;
  const args = params.args ?? {};
  if (params.confirmToken && confirm.tokens.consume(params.confirmToken, params.operation, args)) return undefined;
  const call = JSON.stringify({ confirm: { operation: params.operation, args } });
  const lead = params.confirmToken
    ? "The confirm token is expired, already used, or for different arguments."
    : `${params.operation} needs the user's confirmation first.`;
  return (
    `${lead} Call the ${confirm.toolName} tool with ${call}: it asks the user and returns a confirmToken. ` +
    `Then rerun this command unchanged plus --confirm-token=<confirmToken>.`
  );
}

function writeResponse(socket: net.Socket, resp: BridgeResponse): void {
  if (socket.destroyed) return;
  socket.write(`${JSON.stringify(resp)}\n`);
}

// --- Operation dispatch ------------------------------------------------

// Hash-based slug suitable as a filename for an operation. `issue.get`
// → `issue-get`. Used as the `kind` (subdir) under the sandbox so
// related responses cluster on disk.
function operationKind(operationName: string): string {
  return operationName.replace(/\./g, "-");
}

// Bridge dispatch primitive. Runs the op, then sandboxes the raw
// response with the trim projection (if any) supplying the in-band
// summary. Exported for testing and for direct mode reuse.
export async function invokeAndSandbox(
  opts: Pick<
    StartBridgeOpts,
    "manifest" | "client" | "sandbox" | "trimRegistry" | "disabledActions" | "execute" | "preprocess"
  >,
  operation: string,
  args: Record<string, unknown>,
): Promise<SandboxResult<unknown>> {
  const { op, response } = await invokeOperationRaw(
    opts.manifest,
    opts.client,
    operation,
    opts.preprocess ? opts.preprocess(operation, args) : args,
    {
      disabledActions: opts.disabledActions,
      execute: opts.execute,
    },
  );

  const summarize =
    op.trim && op.trim in opts.trimRegistry
      ? opts.trimRegistry[op.trim]
      : (x: unknown) => x;

  return opts.sandbox.sandbox(response, {
    kind: operationKind(op.name),
    summarize,
  });
}
