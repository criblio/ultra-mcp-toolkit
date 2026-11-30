// Socket discovery end to end: bootCodeApi publishes the bridge
// address, and createCli finds it with the socket env var unset, the
// way a host shell (a sibling of the MCP server) runs the CLI.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCli, type CreateCliOpts } from "../src/cli/index.js";
import type { Client } from "../src/client/index.js";
import { bootCodeApi, type BootedCodeApi } from "../src/code-api/boot.js";
import type { Manifest } from "../src/core/manifest.js";
import { createSandbox } from "../src/core/sandbox.js";
import { createTrimRegistry } from "../src/core/trim-registry.js";

const SOCKET_ENV = "DISC_TEST_MCP_SOCKET";
const manifest: Manifest = [
  {
    name: "thing.get",
    description: "fetch one thing",
    verb: "GET",
    pathTemplate: "/things/{id}",
    params: [{ name: "id", role: "path", required: true }],
  },
];
const client: Client = {
  get: async (p) => ({ fetched: p }),
  post: async () => ({}),
  put: async () => ({}),
  delete: async () => ({}),
};

let tmp: string;
let rootDir: string;
let booted: BootedCodeApi | undefined;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "disc-int-")));
  rootDir = path.join(tmp, "discovery");
});
afterEach(async () => {
  await booted?.bridge.close();
  booted = undefined;
  delete process.env[SOCKET_ENV];
  await fs.rm(tmp, { recursive: true, force: true });
});

async function boot(env: NodeJS.ProcessEnv, cwd: string, discovery = true) {
  booted = await bootCodeApi({
    manifest,
    client,
    sandbox: createSandbox({ rootName: "disc-test", sessionId: `s${Date.now()}`, tmpDir: tmp }),
    trimRegistry: createTrimRegistry({}),
    cliPath: "/unused/cli.js",
    socketEnvVar: SOCKET_ENV,
    cleanupSessions: false,
    discovery: discovery ? { rootDir, env, cwd } : false,
  });
  // bootCodeApi sets the variable in this (the server's) process; a
  // host shell wouldn't have it.
  delete process.env[SOCKET_ENV];
  return booted;
}

async function run(argv: string[], extra: Partial<CreateCliOpts> = {}) {
  let out = "";
  let err = "";
  const cli = createCli({
    cliName: "disc-cli",
    socketEnvVar: SOCKET_ENV,
    manifest,
    codeApiToolName: "disc_code_api",
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (err += s) },
    ...extra,
  });
  const code = await cli.run(argv);
  return { code, out, err };
}

describe("CLI finds the bridge without the env var", () => {
  it("by host session id", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "sess-1" };
    await boot(env, path.join(tmp, "server"));
    const r = await run(["thing.get", "--id=7"], { discovery: { rootDir, env, cwd: "/" } });
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toContain('"fetched": "/things/7"');
  });

  it("by working directory when the host passes no session id", async () => {
    const project = path.join(tmp, "project");
    await boot({}, project);
    const r = await run(["thing.get", "--id=8"], { discovery: { rootDir, env: {}, cwd: path.join(project, "sub") } });
    expect(r.code).toBe(0);
  });

  it("replaces a stale env var with the running server, with a note", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "sess-2" };
    const { bridge } = await boot(env, tmp);
    process.env[SOCKET_ENV] = path.join(tmp, "old-server", "ipc.sock");
    const r = await run(["thing.get", "--id=9"], { discovery: { rootDir, env, cwd: "/" } });
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `disc-cli: ${SOCKET_ENV} pointed at ${path.join(tmp, "old-server", "ipc.sock")}, which no longer exists; ` +
        `using the running server at ${bridge.address}.\n`,
    );
  });

  it("reports a stale env var when no server is running", async () => {
    process.env[SOCKET_ENV] = path.join(tmp, "gone.sock");
    const r = await run(["thing.get", "--id=1"], { discovery: { rootDir, env: {}, cwd: tmp } });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`points at ${path.join(tmp, "gone.sock")}, which no longer exists`);
    expect(r.err).toContain("call its disc_code_api tool");
  });

  it("explains an unreachable socket instead of a bare SocketError", async () => {
    const notASocket = path.join(tmp, "file.sock");
    await fs.writeFile(notASocket, "");
    process.env[SOCKET_ENV] = notASocket;
    const r = await run(["thing.get", "--id=1"], { discovery: false });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^disc-cli: can't reach the MCP server at .*file\.sock \(.+\)\. It may have exited or restarted\./);
  });

  it("names the code-api tool when nothing can be reached", async () => {
    const r = await run(["thing.get", "--id=1"], { discovery: { rootDir, env: {}, cwd: tmp } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not set, no running server was found for this session");
    expect(r.err).toContain("disc_code_api");
  });

  it("removes its records when the bridge closes", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "sess-3" };
    const b = await boot(env, tmp);
    await b.bridge.close();
    booted = undefined;
    const r = await run(["thing.get", "--id=1"], { discovery: { rootDir, env, cwd: tmp } });
    expect(r.code).toBe(1);
  });

  it("publishes nothing when discovery is off", async () => {
    await boot({ CLAUDE_CODE_SESSION_ID: "sess-4" }, tmp, false);
    await expect(fs.readdir(path.join(rootDir, SOCKET_ENV))).rejects.toThrow();
  });
});

describe("status", () => {
  it("reports a discovered, reachable bridge", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "sess-5" };
    const { bridge } = await boot(env, tmp);
    const r = await run(["status"], { discovery: { rootDir, env, cwd: "/" } });
    expect(r.code).toBe(0);
    expect(r.out).toBe(`mode: bridge, via discovery (session)\nsocket: ${bridge.address} (reachable)\n`);
  });

  it("reports direct mode and which credentials are missing", async () => {
    const r = await run(["status"], {
      discovery: { rootDir, env: {}, cwd: tmp },
      callDirect: async () => ({ summary: {}, ref: "" }),
      directModeEnvVars: ["DISC_TEST_HOST_UNSET"],
    });
    expect(r.code).toBe(1);
    expect(r.out).toBe(
      "mode: direct (no running server found)\ndirect-mode env (process environment only): DISC_TEST_HOST_UNSET=missing\n",
    );
  });

  it("is listed in --help", async () => {
    expect((await run(["--help"], { discovery: false })).out).toContain("status");
  });
});
