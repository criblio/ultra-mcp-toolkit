// Stdio MCP-server startup helper.
//
// Serves both protocol eras over stdin/stdout: the 2025-11-25 handshake
// (`initialize`) and the stateless 2026-07-28 revision (`server/discover`
// plus a per-request envelope). The SDK's `serveStdio` picks the era from
// the opening exchange and pins one server instance for the connection.
//
// It takes a factory rather than a server because the SDK builds a fresh
// instance per connection, plus one for a `server/discover` probe that it
// then discards. Build the server inside the factory; don't hand it a
// module-level singleton.
//
// Also hides two footguns:
//   1. `process.exit(0)` after startup looks harmless but terminates the
//      process before any request can be handled. The transport keeps the
//      event loop alive; the only correct behavior is to return.
//   2. SIGINT / SIGTERM should call a cleanup hook (if any) and then exit
//      cleanly. Most servers forget this; the result is dangling sandbox
//      dirs, half-written caches, etc.

import type { McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

export interface StdioServerContext {
  // Which protocol era this instance will serve.
  era: McpRequestContext["era"];
}

export interface StdioBootOpts {
  createServer: (ctx: StdioServerContext) => McpServer | Promise<McpServer>;
  // One-line stderr banner, written once the transport is listening.
  // Convention: short name + mode/version, no trailing newline.
  banner?: string;
  // Optional cleanup on SIGINT/SIGTERM. Called before process.exit(0).
  // Errors are swallowed (best-effort cleanup on shutdown).
  onShutdown?: (signal: NodeJS.Signals) => Promise<void> | void;
}

export interface StdioServerHandle {
  // Closes the pinned server instance and the transport.
  close(): Promise<void>;
}

// Starts serving and returns at once; does NOT exit. The stdio transport
// keeps the loop alive and closes itself when stdin ends.
export async function startStdioServer(opts: StdioBootOpts): Promise<StdioServerHandle> {
  const handle = serveStdio((ctx) => opts.createServer({ era: ctx.era }), { legacy: "serve" });

  if (opts.banner) {
    // Stderr because stdout is the MCP transport channel; anything
    // written there is interpreted as a JSON-RPC frame.
    process.stderr.write(`${opts.banner}\n`);
  }

  if (opts.onShutdown) {
    const onShutdown = opts.onShutdown;
    const handler = (signal: NodeJS.Signals) => {
      void (async () => {
        try {
          await onShutdown(signal);
        } catch {
          // Best-effort: we're shutting down anyway, don't block exit.
        }
        process.exit(0);
      })();
    };
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  }

  return handle;
}
