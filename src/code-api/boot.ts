// Code-api startup glue.
//
// Encapsulates the wiring (cleanup → resolve CLI path → start bridge
// → publish socket env var) so the host server's `index.ts` just
// imports `bootCodeApi` and forwards a client + manifest + sandbox.
//
// Generalized from jira-mcp/src/codeapi/boot.ts. Server-specific bits
// (CLI binary location, socket env var name) are parameters.

import type { Client } from "../client/index.js";
import type { ExecuteFn, Manifest } from "../core/manifest.js";
import type { SandboxInstance } from "../core/sandbox.js";
import type { TrimRegistry } from "../core/trim-registry.js";
import { publishBridgeAddress, type DiscoveryOpts } from "../bridge/discovery.js";
import { startBridge, type BridgeConfirmOpts, type BridgeServer } from "../bridge/server.js";
import type { CodeApiToolContext } from "./tool.js";

export interface BootedCodeApi {
  bridge: BridgeServer;
  ctx: CodeApiToolContext;
}

export interface BootCodeApiOpts {
  manifest: Manifest;
  client: Client;
  sandbox: SandboxInstance;
  // Looked up by `op.trim` keys to build summaries on bridge results.
  trimRegistry: TrimRegistry;
  // Absolute path to the bundled CLI binary. Resolve in the host
  // server (it knows its own package layout) and pass it in.
  cliPath: string;
  // Absolute path to the server's script module (see script.ts), if it
  // ships one. Passed through to the tool context.
  modulePath?: string;
  // Env var the CLI consults for the socket address. Set in the host
  // process env so child shells inherit it. E.g. "BITBUCKET_MCP_SOCKET".
  socketEnvVar: string;
  // Forwarded to startBridge so disabled-actions rules apply to
  // bridge dispatch.
  disabledActions?: readonly string[];
  // Optional execute hook for multi-API routing.
  execute?: ExecuteFn;
  // Rewrite args before dispatch (see StartBridgeOpts.preprocess).
  preprocess?: (operation: string, args: Record<string, unknown>) => Record<string, unknown>;
  // Confirm list enforced at the bridge (see StartBridgeOpts.confirm).
  confirm?: BridgeConfirmOpts;
  // Publish the bridge address so the CLI can find it without the
  // socket env var (see bridge/discovery.ts). On by default, keyed by
  // `socketEnvVar`; false turns it off. `rootDir` / `env` / `cwd` are
  // for tests.
  discovery?: false | Omit<DiscoveryOpts, "namespace">;
  // When false, skip the cleanup-stale-sessions sweep at startup.
  // Defaults to true. Tests turn this off to avoid touching siblings
  // of their session dir.
  cleanupSessions?: boolean;
}

export async function bootCodeApi(
  opts: BootCodeApiOpts,
): Promise<BootedCodeApi> {
  if (opts.cleanupSessions !== false) {
    await opts.sandbox.cleanupStaleSessions().catch(() => {
      // Best-effort. Permission failures on a stale dir shouldn't
      // block startup.
    });
  }

  const bridge = await startBridge({
    manifest: opts.manifest,
    client: opts.client,
    sandbox: opts.sandbox,
    trimRegistry: opts.trimRegistry,
    disabledActions: opts.disabledActions,
    execute: opts.execute,
    preprocess: opts.preprocess,
    confirm: opts.confirm,
  });

  // Children of the server process inherit this. Host shells are
  // siblings, not children, so they find the bridge through discovery.
  process.env[opts.socketEnvVar] = bridge.address;

  if (opts.discovery !== false) {
    try {
      const published = await publishBridgeAddress(bridge.address, {
        ...opts.discovery,
        namespace: opts.socketEnvVar,
      });
      const close = bridge.close.bind(bridge);
      bridge.close = async () => {
        await published.remove().catch(() => {});
        await close();
      };
    } catch (err) {
      // Discovery is a convenience; the env var prefix still works.
      process.stderr.write(`code-api: bridge discovery unavailable: ${(err as Error).message}\n`);
    }
  }

  return {
    bridge,
    ctx: {
      cliPath: opts.cliPath,
      socketAddress: bridge.address,
      ...(opts.modulePath ? { modulePath: opts.modulePath } : {}),
    },
  };
}
