// Script API end to end: createScriptApi reaches a real bridge through
// the env var or discovery, falls back to direct mode, finds a
// restarted server, and passes server errors and confirm tokens through.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Client } from "../src/client/index.js";
import { bootCodeApi, type BootedCodeApi } from "../src/code-api/boot.js";
import { createScriptApi } from "../src/code-api/script.js";
import { createCodeApiTool } from "../src/code-api/tool.js";
import { createConfirmTokens } from "../src/confirm/index.js";
import type { Manifest } from "../src/core/manifest.js";
import { createSandbox } from "../src/core/sandbox.js";
import { createTrimRegistry } from "../src/core/trim-registry.js";

const SOCKET_ENV = "SCRIPT_TEST_MCP_SOCKET";
const manifest: Manifest = [
  {
    name: "thing.get",
    description: "fetch one thing",
    verb: "GET",
    pathTemplate: "/things/{id}",
    params: [{ name: "id", role: "path", required: true }],
    trim: "thing",
  },
  {
    name: "thing.delete",
    description: "delete one thing",
    verb: "DELETE",
    pathTemplate: "/things/{id}",
    params: [{ name: "id", role: "path", required: true }],
  },
];
const trimRegistry = createTrimRegistry({
  thing: (raw: unknown) => ({ id: (raw as { id: string }).id }),
});

let tmp: string;
let rootDir: string;
let booted: BootedCodeApi[] = [];
let calls: string[];

function client(tag: string): Client {
  return {
    get: async (p) => {
      calls.push(`${tag} GET ${p}`);
      return { id: p.split("/").pop(), noise: "x".repeat(50) };
    },
    post: async () => ({}),
    put: async () => ({}),
    delete: async (p) => {
      calls.push(`${tag} DELETE ${p}`);
      return {};
    },
  };
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "script-api-")));
  rootDir = path.join(tmp, "discovery");
  calls = [];
});
afterEach(async () => {
  for (const b of booted) await b.bridge.close();
  booted = [];
  delete process.env[SOCKET_ENV];
  await fs.rm(tmp, { recursive: true, force: true });
});

const env = { CLAUDE_CODE_SESSION_ID: "sess-1" };

async function boot(tag: string, extra: Partial<Parameters<typeof bootCodeApi>[0]> = {}) {
  const b = await bootCodeApi({
    manifest,
    client: client(tag),
    sandbox: createSandbox({ rootName: "script-test", sessionId: `${tag}-${Date.now()}`, tmpDir: tmp }),
    trimRegistry,
    cliPath: "/unused/cli.js",
    modulePath: "/pkg/build/script.js",
    socketEnvVar: SOCKET_ENV,
    cleanupSessions: false,
    discovery: { rootDir, env, cwd: tmp },
    ...extra,
  });
  // A script runs in a host shell, which doesn't inherit the server's env.
  delete process.env[SOCKET_ENV];
  booted.push(b);
  return b;
}

const api = (extra: Partial<Parameters<typeof createScriptApi>[0]> = {}) =>
  createScriptApi({ socketEnvVar: SOCKET_ENV, discovery: { rootDir, env, cwd: tmp }, codeApiToolName: "t_code_api", ...extra });

describe("createScriptApi", () => {
  it("finds the server through discovery and returns summary + ref", async () => {
    await boot("a");
    const { call, readRef } = api();
    const r = await call("thing.get", { id: "1" });
    expect(r.summary).toEqual({ id: "1" });
    expect(await readRef(r.ref)).toMatchObject({ id: "1", noise: expect.any(String) });
  });

  it("runs calls in parallel from one process", async () => {
    await boot("a");
    const { call } = api();
    const ids = Array.from({ length: 20 }, (_, i) => String(i));
    const results = await Promise.all(ids.map((id) => call("thing.get", { id })));
    expect(results.map((r) => (r.summary as { id: string }).id)).toEqual(ids);
    expect(calls).toHaveLength(20);
  });

  it("uses the env var when it's set", async () => {
    const b = await boot("a", { discovery: false });
    process.env[SOCKET_ENV] = b.bridge.address;
    const r = await createScriptApi({ socketEnvVar: SOCKET_ENV, discovery: false }).call("thing.get", { id: "e" });
    expect(r.summary).toEqual({ id: "e" });
  });

  it("passes server errors through with their name", async () => {
    await boot("a");
    const { call } = api();
    await expect(call("thing.get", {})).rejects.toMatchObject({ message: expect.stringContaining("Missing required") });
    await expect(call("nope.op", {})).rejects.toBeInstanceOf(Error);
  });

  it("needs a confirm token for confirm-list operations and accepts one", async () => {
    const tokens = createConfirmTokens();
    await boot("a", { confirm: { actions: ["thing.delete"], tokens, toolName: "t_code_api" } });
    const { call } = api();
    await expect(call("thing.delete", { id: "9" })).rejects.toMatchObject({ name: "ConfirmationRequired" });
    expect(calls).toEqual([]);
    const { token } = tokens.issue("thing.delete", { id: "9" });
    await call("thing.delete", { id: "9" }, { confirmToken: token });
    expect(calls).toEqual(["a DELETE /things/9"]);
  });

  it("finds a restarted server", async () => {
    const first = await boot("a");
    const { call } = api();
    await call("thing.get", { id: "1" });
    await first.bridge.close();
    booted = booted.filter((b) => b !== first);
    await boot("b");
    await call("thing.get", { id: "2" });
    expect(calls).toEqual(["a GET /things/1", "b GET /things/2"]);
  });

  it("falls back to direct mode, then to a NotConnected error naming the tool", async () => {
    const direct = api({
      callDirect: async (op, args) => ({ summary: { op, args }, ref: "/r", hash: "h", fullSize: 1, fetchedAt: "t" }),
    });
    expect((await direct.call("thing.get", { id: "d" })).summary).toEqual({ op: "thing.get", args: { id: "d" } });
    await expect(api().call("thing.get", { id: "x" })).rejects.toMatchObject({
      name: "NotConnected",
      message: expect.stringContaining("t_code_api"),
    });
  });
});

describe("code-api tool response", () => {
  it("includes the module and an example when the server ships one", async () => {
    const b = await boot("a");
    const tool = createCodeApiTool({ toolName: "t_code_api", cliBinaryName: "t-cli", socketEnvVar: SOCKET_ENV });
    const res = tool.buildResponse(b.ctx);
    expect(res.module).toBe("/pkg/build/script.js");
    expect(res.usage).toContain(`import { call } from "/pkg/build/script.js"`);
    const without = tool.buildResponse({ cliPath: "/c", socketAddress: "/s" });
    expect(without.module).toBeUndefined();
    expect(without.usage).not.toContain("import");
  });
});
