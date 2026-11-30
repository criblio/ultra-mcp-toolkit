import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bridgeAddressGone,
  discoverBridgeAddress,
  discoveryDisabled,
  publishBridgeAddress,
  type DiscoveryOpts,
} from "./discovery.js";

let tmp: string;
let rootDir: string;
let socket: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "discovery-")));
  rootDir = path.join(tmp, "root");
  // discover() only checks that the socket path exists.
  socket = path.join(tmp, "ipc.sock");
  await fs.writeFile(socket, "");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const ns = "TEST_MCP_SOCKET";
const opts = (extra: Partial<DiscoveryOpts> = {}): DiscoveryOpts => ({ namespace: ns, rootDir, env: {}, ...extra });

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => child.once("exit", r));
  return child.pid!;
}

// The record key publish uses for these opts (the cwd key), so tests
// can plant records exactly where a lookup will read them.
async function realKey(o: DiscoveryOpts): Promise<string> {
  const p = await publishBridgeAddress(socket, o);
  const name = path.basename(p.files[p.files.length - 1]);
  await p.remove();
  return name.slice(0, name.lastIndexOf("-"));
}

async function writeRecord(key: string, record: { address: string; pid: number; startedAt: string }) {
  const dir = path.join(rootDir, ns);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const file = path.join(dir, `${key}-${record.pid}.json`);
  await fs.writeFile(file, JSON.stringify({ cwd: "/", ...record }), { mode: 0o600 });
  return file;
}

describe("publishBridgeAddress / discoverBridgeAddress", () => {
  it("finds the server for the same host session", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "session-a" };
    await publishBridgeAddress(socket, opts({ env, cwd: path.join(tmp, "server-cwd") }));
    expect(await discoverBridgeAddress(opts({ env, cwd: "/" }))).toEqual({
      address: socket,
      pid: process.pid,
      via: "session",
    });
  });

  it("does not hand one session's server to another session in a different directory", async () => {
    await publishBridgeAddress(socket, opts({ env: { CLAUDE_CODE_SESSION_ID: "a" }, cwd: path.join(tmp, "p1") }));
    expect(
      await discoverBridgeAddress(opts({ env: { CLAUDE_CODE_SESSION_ID: "b" }, cwd: path.join(tmp, "p2") })),
    ).toBeUndefined();
  });

  it("falls back to the server's working directory, walking up from the CLI's", async () => {
    const project = path.join(tmp, "project");
    await publishBridgeAddress(socket, opts({ cwd: project }));
    expect(await discoverBridgeAddress(opts({ cwd: path.join(project, "src", "deep") }))).toMatchObject({
      address: socket,
      via: "cwd",
    });
    expect(await discoverBridgeAddress(opts({ cwd: path.join(tmp, "elsewhere") }))).toBeUndefined();
  });

  it("honors custom session env vars", async () => {
    const custom = opts({ sessionEnvVars: ["MY_HOST_SESSION"] });
    await publishBridgeAddress(socket, { ...custom, env: { MY_HOST_SESSION: "x" }, cwd: path.join(tmp, "a") });
    expect(await discoverBridgeAddress({ ...custom, env: { MY_HOST_SESSION: "x" }, cwd: "/" })).toMatchObject({
      via: "session",
    });
  });

  it("keeps namespaces apart", async () => {
    await publishBridgeAddress(socket, opts({ cwd: tmp }));
    expect(await discoverBridgeAddress({ ...opts({ cwd: tmp }), namespace: "OTHER_SOCKET" })).toBeUndefined();
  });

  it("skips and deletes records whose process is gone", async () => {
    const key = await realKey(opts({ cwd: tmp }));
    const file = await writeRecord(key, { address: socket, pid: await deadPid(), startedAt: "2026-01-01" });
    expect(await discoverBridgeAddress(opts({ cwd: tmp }))).toBeUndefined();
    await expect(fs.access(file)).rejects.toThrow();
  });

  it("sweeps dead records under any key when a server publishes", async () => {
    const orphan = await writeRecord("cwd-0000000000000000", { address: socket, pid: await deadPid(), startedAt: "2026-01-01" });
    const live = await writeRecord("cwd-1111111111111111", { address: socket, pid: process.ppid, startedAt: "2026-01-01" });
    await publishBridgeAddress(socket, opts({ cwd: tmp }));
    await expect(fs.access(orphan)).rejects.toThrow();
    await expect(fs.access(live)).resolves.toBeUndefined();
  });

  it("skips records whose socket path is gone", async () => {
    await publishBridgeAddress(path.join(tmp, "missing.sock"), opts({ cwd: tmp }));
    expect(await discoverBridgeAddress(opts({ cwd: tmp }))).toBeUndefined();
  });

  it("prefers the newest live server", async () => {
    const cwdKey = await realKey(opts({ cwd: tmp }));
    const newer = path.join(tmp, "newer.sock");
    await fs.writeFile(newer, "");
    await writeRecord(cwdKey, { address: socket, pid: process.pid, startedAt: "2026-01-01T00:00:00Z" });
    await writeRecord(cwdKey, { address: newer, pid: process.ppid, startedAt: "2026-06-01T00:00:00Z" });
    expect((await discoverBridgeAddress(opts({ cwd: tmp })))?.address).toBe(newer);
  });

  it("writes private files and removes them", async () => {
    const published = await publishBridgeAddress(socket, opts({ env: { CLAUDE_CODE_SESSION_ID: "s" }, cwd: tmp }));
    expect(published.files).toHaveLength(2);
    if (process.platform !== "win32") {
      expect((await fs.stat(path.join(rootDir, ns))).mode & 0o777).toBe(0o700);
      for (const f of published.files) expect((await fs.stat(f)).mode & 0o777).toBe(0o600);
    }
    await published.remove();
    expect(await fs.readdir(path.join(rootDir, ns))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses a directory others can read", async () => {
    await publishBridgeAddress(socket, opts({ cwd: tmp }));
    await fs.chmod(path.join(rootDir, ns), 0o755);
    expect(await discoverBridgeAddress(opts({ cwd: tmp }))).toBeUndefined();
    await expect(publishBridgeAddress(socket, opts({ cwd: tmp }))).rejects.toThrow(/not private/);
  });

  it("does nothing when opted out", async () => {
    const env = { ULTRA_MCP_DISCOVERY: "0" };
    const published = await publishBridgeAddress(socket, opts({ env, cwd: tmp }));
    expect(published.files).toEqual([]);
    await publishBridgeAddress(socket, opts({ cwd: tmp }));
    expect(await discoverBridgeAddress(opts({ env, cwd: tmp }))).toBeUndefined();
  });
});

describe("helpers", () => {
  it("discoveryDisabled accepts 0, off, and false", () => {
    for (const v of ["0", "off", "FALSE", " false "]) expect(discoveryDisabled({ ULTRA_MCP_DISCOVERY: v })).toBe(true);
    for (const v of [undefined, "", "1", "on"]) expect(discoveryDisabled({ ULTRA_MCP_DISCOVERY: v })).toBe(false);
  });

  it("bridgeAddressGone checks socket paths and trusts TCP addresses", () => {
    expect(bridgeAddressGone(socket)).toBe(false);
    expect(bridgeAddressGone(path.join(tmp, "nope.sock"))).toBe(true);
    expect(bridgeAddressGone("tcp:127.0.0.1:1234")).toBe(false);
  });
});
