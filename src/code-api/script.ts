// Script API: call operations from a Node script in one process.
//
// The CLI costs one Node startup (~0.1 s) per call and returns JSON on
// stdout to re-parse. A script that loops, polls, or joins across calls
// imports the server's module instead and awaits `call(op, args)`,
// which reaches the same bridge the CLI does (env var, then discovery,
// then the server's direct mode) and resolves to the same
// `{ summary, ref }`.
//
// Each server ships a small module built on createScriptApi and hands
// its path out in the code-api tool response. Annotate its exports
// (`export const call: ScriptApi["call"] = api.call`): destructuring
// fails declaration emit with TS2883.

import * as fs from "node:fs/promises";

import { callBridge } from "../bridge/client.js";
import type { DiscoveryOpts } from "../bridge/discovery.js";
import { resolveBridgeTarget } from "../bridge/resolve.js";
import type { SandboxResult } from "../types/refs.js";

export interface CreateScriptApiOpts {
  // The env var naming the bridge socket, e.g. "JIRA_MCP_SOCKET". Also
  // the discovery namespace, as for the CLI.
  socketEnvVar: string;
  // Called when no server is found, as in the CLI's direct mode.
  callDirect?: (operation: string, args: Record<string, unknown>) => Promise<SandboxResult<unknown>>;
  // The server's code-api tool, named in the no-server error.
  codeApiToolName?: string;
  // false turns discovery off; otherwise overrides for tests.
  discovery?: false | Omit<DiscoveryOpts, "namespace">;
}

export interface CallOpts {
  // For operations on the server's confirm list (see /confirm).
  confirmToken?: string;
}

export interface ScriptApi {
  // Run one operation. Rejects with the server's error (its `name` is
  // e.g. "ConfirmationRequired", "OperationError", "SocketError").
  call(operation: string, args?: Record<string, unknown>, opts?: CallOpts): Promise<SandboxResult<unknown>>;
  // Parse the full response a call left on disk.
  readRef(ref: string): Promise<unknown>;
}

export function createScriptApi(opts: CreateScriptApiOpts): ScriptApi {
  // Resolved on first use and kept, so a loop doesn't rescan discovery
  // records on every call. Dropped if the server goes away.
  let address: Promise<string | undefined> | undefined;

  async function resolve(): Promise<string | undefined> {
    const target = await resolveBridgeTarget({ socketEnvVar: opts.socketEnvVar, discovery: opts.discovery });
    return target.address;
  }

  async function call(
    operation: string,
    args: Record<string, unknown> = {},
    callOpts: CallOpts = {},
  ): Promise<SandboxResult<unknown>> {
    address ??= resolve();
    const addr = await address;
    if (addr) {
      try {
        return await callBridge(addr, operation, args, callOpts);
      } catch (err) {
        // The server restarted: look again once.
        if ((err as Error).name !== "SocketError") throw err;
        address = resolve();
        const next = await address;
        if (!next || next === addr) throw err;
        return callBridge(next, operation, args, callOpts);
      }
    }
    if (opts.callDirect) return opts.callDirect(operation, args);
    const hint = opts.codeApiToolName
      ? ` If the MCP server is connected, call its ${opts.codeApiToolName} tool and set ${opts.socketEnvVar} to the socket address it returns.`
      : "";
    const err = new Error(`No running server was found (${opts.socketEnvVar} is unset).${hint}`);
    err.name = "NotConnected";
    throw err;
  }

  async function readRef(ref: string): Promise<unknown> {
    return JSON.parse(await fs.readFile(ref, "utf8"));
  }

  return { call, readRef };
}
