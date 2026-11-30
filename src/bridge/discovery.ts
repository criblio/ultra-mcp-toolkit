// Bridge discovery: let the CLI find a running server's socket without
// the socket env var.
//
// `bootCodeApi` sets the env var in the server's own environment, but
// hosts run shell commands as siblings of the MCP server, not as its
// children (Claude Code's Bash tool starts its own shells). So agents
// had to prefix every command with `<SOCKET_ENV>=<address>`, dropped it,
// and the CLI fell back to direct mode with a misleading credentials
// error. The server now publishes its address in a small record, and
// the CLI looks it up when the env var is unset.
//
// Records are keyed two ways:
//   - by a host session id (e.g. CLAUDE_CODE_SESSION_ID, which a host
//     passes to both its MCP servers and its shell commands), so the CLI
//     finds its own session's server;
//   - by the server's working directory, walked up from the CLI's cwd,
//     for hosts that don't pass a session id.
// A record names one server process and is used only while that
// process is alive.
//
// A record reveals only a socket path, which any process running as
// the same user can already find under tmpdir. Records live in a
// per-user directory that must be private (0700, owned by us) before
// we read or write it, which matters on a shared /tmp.

import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// Host session env vars checked in order. Claude Code sets this one
// for both MCP servers and shell commands in a session.
export const DEFAULT_SESSION_ENV_VARS: readonly string[] = ["CLAUDE_CODE_SESSION_ID"];

// Set to "0", "off", or "false" to turn discovery off, e.g. in a
// consumer's test suite so a CLI under test never reaches a real
// server running in the developer's session.
export const DISCOVERY_OPT_OUT_ENV = "ULTRA_MCP_DISCOVERY";

export interface DiscoveryOpts {
  // Keeps different servers apart, e.g. the socket env var name
  // ("JIRA_MCP_SOCKET"). Server and CLI must use the same value.
  namespace: string;
  sessionEnvVars?: readonly string[];
  // Defaults to a per-user directory under the OS temp dir.
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface DiscoveryRecord {
  address: string;
  pid: number;
  cwd: string;
  startedAt: string;
}

export interface DiscoveredBridge {
  address: string;
  pid: number;
  // Which key matched.
  via: "session" | "cwd";
}

export interface PublishedBridge {
  files: string[];
  remove(): Promise<void>;
}

export function discoveryDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[DISCOVERY_OPT_OUT_ENV]?.trim().toLowerCase();
  return v === "0" || v === "off" || v === "false";
}

export async function publishBridgeAddress(
  address: string,
  opts: DiscoveryOpts,
): Promise<PublishedBridge> {
  const env = opts.env ?? process.env;
  if (discoveryDisabled(env)) return { files: [], remove: async () => {} };

  const dir = namespaceDir(opts);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await isPrivateDir(dir))) {
    throw new Error(`discovery directory ${dir} is not private to this user; not publishing`);
  }

  // Lookups only clean up the keys they read, so records left by
  // crashed servers would otherwise pile up.
  await sweepDead(dir);

  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const record: DiscoveryRecord = { address, pid: process.pid, cwd, startedAt: new Date().toISOString() };
  const keys = [`cwd-${hash(cwd)}`];
  const sid = sessionId(opts.sessionEnvVars, env);
  if (sid) keys.unshift(`session-${hash(sid)}`);

  const files = keys.map((k) => path.join(dir, `${k}-${process.pid}.json`));
  for (const file of files) {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  // Best-effort cleanup if the process exits without close(); records
  // from a killed process are skipped later because its pid is gone.
  const onExit = () => {
    for (const file of files) rmSync(file, { force: true });
  };
  process.once("exit", onExit);

  return {
    files,
    async remove() {
      process.removeListener("exit", onExit);
      await Promise.all(files.map((f) => fs.rm(f, { force: true })));
    },
  };
}

export async function discoverBridgeAddress(opts: DiscoveryOpts): Promise<DiscoveredBridge | undefined> {
  const env = opts.env ?? process.env;
  if (discoveryDisabled(env)) return undefined;

  const dir = namespaceDir(opts);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return undefined;
  }
  if (!(await isPrivateDir(dir))) return undefined;

  const sid = sessionId(opts.sessionEnvVars, env);
  if (sid) {
    const found = await pickLive(dir, names, `session-${hash(sid)}-`);
    if (found) return { ...found, via: "session" };
  }
  for (let d = path.resolve(opts.cwd ?? process.cwd()); ; d = path.dirname(d)) {
    const found = await pickLive(dir, names, `cwd-${hash(d)}-`);
    if (found) return { ...found, via: "cwd" };
    if (path.dirname(d) === d) return undefined;
  }
}

// True when the address can't be used: a socket path that no longer
// exists. TCP addresses (Windows) can't be checked without connecting.
export function bridgeAddressGone(address: string): boolean {
  return !address.startsWith("tcp:") && !existsSync(address);
}

async function pickLive(
  dir: string,
  names: string[],
  prefix: string,
): Promise<{ address: string; pid: number } | undefined> {
  let best: DiscoveryRecord | undefined;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    let record: DiscoveryRecord;
    try {
      record = JSON.parse(await fs.readFile(file, "utf8")) as DiscoveryRecord;
    } catch {
      continue;
    }
    if (typeof record.address !== "string" || typeof record.pid !== "number") continue;
    if (!processAlive(record.pid) || bridgeAddressGone(record.address)) {
      await fs.rm(file, { force: true }).catch(() => {});
      continue;
    }
    if (!best || record.startedAt > best.startedAt) best = record;
  }
  return best ? { address: best.address, pid: best.pid } : undefined;
}

async function sweepDead(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    names.map(async (name) => {
      const pid = Number(/-(\d+)\.json$/.exec(name)?.[1]);
      if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) {
        await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
      }
    }),
  );
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sessionId(vars: readonly string[] | undefined, env: NodeJS.ProcessEnv): string | undefined {
  for (const name of vars ?? DEFAULT_SESSION_ENV_VARS) {
    const v = env[name];
    if (v) return v;
  }
  return undefined;
}

function namespaceDir(opts: DiscoveryOpts): string {
  return path.join(opts.rootDir ?? defaultRootDir(), opts.namespace.replace(/[^A-Za-z0-9_.-]/g, "_"));
}

function defaultRootDir(): string {
  let user = "user";
  try {
    const info = os.userInfo();
    user = info.uid >= 0 ? String(info.uid) : info.username;
  } catch {
    // Fall back to a shared name; isPrivateDir still guards it.
  }
  return path.join(os.tmpdir(), `ultra-mcp-${user}`, "discovery");
}

// The namespace dir must be ours and closed to others. A directory
// someone else pre-created on a shared /tmp, or a symlink to one (stat
// follows it), fails the owner check. Windows has no POSIX modes;
// tmpdir there is already per-user.
async function isPrivateDir(dir: string): Promise<boolean> {
  if (process.platform === "win32" || typeof process.getuid !== "function") return true;
  try {
    const st = await fs.stat(dir);
    return st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
