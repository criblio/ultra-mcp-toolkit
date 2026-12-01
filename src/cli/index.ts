// CLI scaffolding for bundled `<server>-cli` binaries.
//
// Each server's CLI is a thin file:
//
//   #!/usr/bin/env node
//   import { createCli } from "ultra-mcp-toolkit/cli";
//   import { operations } from "../core/operations.js";
//   import { callDirect } from "./direct.js";
//   import { SKILL_CONTENT } from "./skill.js";
//   const cli = createCli({
//     cliName: "bitbucket-cli",
//     socketEnvVar: "BITBUCKET_MCP_SOCKET",
//     manifest: operations,
//     callDirect,
//     skillContent: SKILL_CONTENT,
//     skillSlug: "bitbucket",
//   });
//   void cli.run(process.argv.slice(2)).then(c => process.exit(c));
//
// The cli object exposes `run(argv)` — returns the exit code. Used
// directly by the CLI's main(), and by the integration tests.

import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";

import { callBridge, parseSocketAddress } from "../bridge/client.js";
import { bridgeAddressGone, discoverBridgeAddress, type DiscoveryOpts } from "../bridge/discovery.js";
import { findOperation, type Manifest, type ParamSpec } from "../core/manifest.js";
import { readSkillDir, skillText, type SkillDir } from "../skills/files.js";
import type { SandboxResult } from "../types/refs.js";
import { categoryHelp, operationCategories, operationHelp, topLevelHelp } from "./help.js";
import { installSkill } from "./install-skill.js";
import { parseArgv, type ParsedArgv } from "./parse-argv.js";
import { parseSelectPaths, selectPaths, topLevelKeys } from "./select.js";

// Servers without their own client (or running without an MCP server
// present) wire their own `callDirect` that builds a client in-process
// and dispatches through `invokeAndSandbox`. The SDK provides the
// signature; servers supply the implementation because Client
// construction is auth-specific.
const CONFIRM_TOKEN_FLAG = "confirm-token";
const SELECT_FLAG = "select";
const SELECT_FROM_FLAG = "select-from";

export type CallDirectFn = (
  operation: string,
  args: Record<string, unknown>,
) => Promise<SandboxResult<unknown>>;

export interface CreateCliOpts {
  // Display name of the CLI binary, e.g. "bitbucket-cli".
  cliName: string;
  // Env var the CLI consults to find the bridge socket. E.g.
  // "BITBUCKET_MCP_SOCKET". When unset, falls through to direct mode.
  socketEnvVar: string;
  // The operation manifest the CLI dispatches against.
  manifest: Manifest;
  // Hook the CLI invokes when no socket is present. The server
  // provides this. If omitted, direct mode is unsupported and the
  // CLI errors with a clear message when the socket is missing.
  callDirect?: CallDirectFn;
  // Skill directory (SKILL.md plus references/, ...) for the
  // `install-skill` meta-command: the same directory the server serves
  // with the SDK's `loadSkills`. Read only when install-skill runs.
  // Takes precedence over `skillContent`.
  skillDir?: string;
  // Single-file alternative to `skillDir`: the SKILL.md body. When
  // neither is set, `install-skill` is hidden from `--help`.
  skillContent?: string;
  // Install directory name (~/.claude/skills/<slug>/). Defaults to the
  // skill directory's name with `skillDir`; required with
  // `skillContent`.
  skillSlug?: string;
  // Find a running server's socket when the env var is unset, or when
  // it points at a server that is gone (see bridge/discovery.ts). On
  // by default, keyed by `socketEnvVar`; false turns it off. `rootDir` /
  // `env` / `cwd` are for tests.
  discovery?: false | Omit<DiscoveryOpts, "namespace">;
  // The server's code-api MCP tool (e.g. "jira_code_api"), named in
  // errors when no server can be reached.
  codeApiToolName?: string;
  // Env vars to mention in the direct-mode help text (e.g.
  // ["JIRA_HOST","JIRA_EMAIL","JIRA_API_TOKEN"]).
  directModeEnvVars?: readonly string[];
  // Override stdout/stderr writers (tests).
  stdout?: { write(s: string): void };
  stderr?: { write(s: string): void };
}

export interface Cli {
  // Run the CLI with the given argv (excluding the node/binary
  // entries). Returns the process exit code.
  run(argv: readonly string[]): Promise<number>;
}

export function createCli(opts: CreateCliOpts): Cli {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  const metaCommands: Array<{ name: string; description: string }> = [
    { name: "status", description: "show how this CLI would reach the server (no API call)" },
  ];
  const hasSkill = Boolean(opts.skillDir || opts.skillContent);
  if (hasSkill) {
    metaCommands.push({
      name: "install-skill",
      description: "install a Claude Code skill so agents discover this CLI",
    });
  }

  async function run(argv: readonly string[]): Promise<number> {
    let parsed: ParsedArgv;
    try {
      parsed = await parseArgv(argv);
    } catch (err) {
      stderr.write(`${opts.cliName}: ${(err as Error).message}\n`);
      return 2;
    }

    if (parsed.command === "" && parsed.help) {
      stdout.write(
        `${topLevelHelp({
          cliName: opts.cliName,
          socketEnvVar: opts.socketEnvVar,
          manifest: opts.manifest,
          metaCommands,
          directModeEnvVars: opts.directModeEnvVars,
          all: "all" in parsed.flags,
        })}\n`,
      );
      return 0;
    }
    if (parsed.command === "") {
      stderr.write(
        `${opts.cliName}: missing operation. Try \`${opts.cliName} --help\`.\n`,
      );
      return 2;
    }

    if (parsed.command === "install-skill" && hasSkill) {
      return runInstallSkill(parsed, opts, stdout, stderr);
    }
    if (parsed.command === "status") {
      return runStatus(opts, stdout);
    }

    const categories = operationCategories(opts.manifest);
    // An op without a dot is its own category; the op wins.
    const isOp = opts.manifest.some((o) => o.name === parsed.command);
    const categoryOps = isOp ? undefined : categories.get(parsed.command);
    if (categoryOps) {
      if (parsed.help) {
        stdout.write(`${categoryHelp(opts.cliName, parsed.command, categoryOps)}\n`);
        return 0;
      }
      stderr.write(
        `${opts.cliName}: "${parsed.command}" is a category, not an operation. ` +
          `Try \`${opts.cliName} ${parsed.command} --help\`.\n`,
      );
      return 2;
    }

    let op;
    try {
      op = findOperation(opts.manifest, parsed.command);
    } catch {
      // A typo'd op usually has a real category; its listing is a
      // tenth the size of the full one.
      const cat = parsed.command.split(".")[0];
      const next = categories.has(cat) ? `${cat} --help` : "--help";
      stderr.write(
        `${opts.cliName}: unknown operation "${parsed.command}". Try \`${opts.cliName} ${next}\`.\n`,
      );
      return 2;
    }

    if (parsed.help) {
      stdout.write(`${operationHelp(op)}\n`);
      return 0;
    }

    // Pre-flight: surface unknown flags before opening a socket. The
    // bridge would accept and silently drop them (splitArgs records
    // them in `unknown` but the dispatcher doesn't reject), and the
    // user would never know their typo did nothing.
    // --confirm-token is for the bridge, not the operation: it carries the
    // user's confirmation for operations on the server's confirm list.
    const rawToken = parsed.flags[CONFIRM_TOKEN_FLAG];
    delete parsed.flags[CONFIRM_TOKEN_FLAG];
    const confirmToken = Array.isArray(rawToken) ? rawToken[rawToken.length - 1] : rawToken;

    // --select / --select-from shape what this CLI prints; the operation
    // never sees them.
    const rawSelect = parsed.flags[SELECT_FLAG];
    const rawFrom = parsed.flags[SELECT_FROM_FLAG];
    delete parsed.flags[SELECT_FLAG];
    delete parsed.flags[SELECT_FROM_FLAG];
    const selectFrom = Array.isArray(rawFrom) ? rawFrom[rawFrom.length - 1] : rawFrom ?? "summary";
    if (selectFrom !== "summary" && selectFrom !== "ref") {
      stderr.write(`${opts.cliName}: --select-from must be "summary" or "ref", not "${selectFrom}".\n`);
      return 2;
    }
    const select = rawSelect === undefined ? undefined : parseSelectPaths(rawSelect);
    if (rawFrom !== undefined && !select?.length) {
      stderr.write(`${opts.cliName}: --select-from needs --select=<paths>.\n`);
      return 2;
    }

    const known = new Set(op.params.map((p: ParamSpec) => p.name));
    const unknown = Object.keys(parsed.flags).filter((k) => !known.has(k));
    if (unknown.length > 0) {
      stderr.write(
        `${opts.cliName}: unknown flag(s) for ${op.name}: ${unknown.join(", ")}. ` +
          `Try \`${opts.cliName} ${op.name} --help\`.\n`,
      );
      return 2;
    }

    // Two modes:
    //   bridge mode: a socket from the env var or discovery → forward
    //     to the running MCP server.
    //   direct mode: no server found → server's callDirect hook builds
    //     a client in-process and dispatches locally.
    const target = await resolveBridge(opts);
    if (target.stale) {
      stderr.write(
        `${opts.cliName}: ${opts.socketEnvVar} points at ${target.stale}, which no longer exists, ` +
          `and no running server was found for this session.${toolHint(opts)}\n`,
      );
      return 1;
    }
    if (target.note) stderr.write(target.note);

    let result: SandboxResult<unknown>;
    try {
      if (target.address) {
        result = await callBridge(target.address, op.name, parsed.flags, { confirmToken });
      } else if (opts.callDirect) {
        result = await opts.callDirect(op.name, parsed.flags);
      } else {
        stderr.write(
          `${opts.cliName}: ${opts.socketEnvVar} is not set, no running server was found for this session, ` +
            `and direct mode is not enabled for this CLI.${toolHint(opts)}\n`,
        );
        return 1;
      }
    } catch (err) {
      const e = err as Error;
      if (target.address && e.name === "SocketError") {
        stderr.write(
          `${opts.cliName}: can't reach the MCP server at ${target.address} (${e.message}). ` +
            `It may have exited or restarted.${toolHint(opts)}\n`,
        );
        return 1;
      }
      stderr.write(`${opts.cliName}: ${e.name}: ${e.message}\n`);
      return 1;
    }

    // Layout: the trimmed summary first (JSON, pretty-printed for
    // readability in a terminal), then a single trailing line pointing
    // at the on-disk ref. The `ref:` prefix is unambiguous and easy to
    // grep out programmatically.
    let output: unknown = result.summary;
    if (select?.length) {
      let source: unknown = result.summary;
      if (selectFrom === "ref") {
        try {
          source = JSON.parse(await fs.readFile(result.ref, "utf8"));
        } catch (err) {
          stderr.write(`${opts.cliName}: could not read ${result.ref} for --select-from=ref: ${(err as Error).message}\n`);
          stdout.write(`ref: ${result.ref}\n`);
          return 1;
        }
      }
      const picked = selectPaths(source, select);
      if (picked === undefined) {
        // An empty result with no hint sends the agent to `cat` the
        // ref, which is the cost --select exists to avoid.
        const keys = topLevelKeys(source);
        stderr.write(
          `${opts.cliName}: --select matched nothing in the ${selectFrom}.` +
            (keys.length > 0 ? ` Top-level keys: ${keys.join(", ")}.` : "") +
            "\n",
        );
      }
      output = picked ?? {};
    }
    stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    stdout.write(`ref: ${result.ref}\n`);
    return 0;
  }

  return { run };
}

interface BridgeTarget {
  address?: string;
  // How the address was found: the env var, or discovery.
  via?: "env" | "session" | "cwd";
  // Set when the env var names a socket that is gone and discovery
  // found nothing.
  stale?: string;
  // One-line stderr note when a gone env var address was replaced.
  note?: string;
}

// The env var wins while its socket exists. A socket that's gone
// usually means the server restarted, so discovery gets a chance to
// find the replacement before we give up.
async function resolveBridge(opts: CreateCliOpts): Promise<BridgeTarget> {
  const discover = () =>
    opts.discovery === false
      ? Promise.resolve(undefined)
      : discoverBridgeAddress({ ...opts.discovery, namespace: opts.socketEnvVar });

  const explicit = process.env[opts.socketEnvVar];
  if (explicit) {
    if (!bridgeAddressGone(explicit)) return { address: explicit, via: "env" };
    const found = await discover();
    if (!found) return { stale: explicit };
    return {
      address: found.address,
      via: found.via,
      note:
        `${opts.cliName}: ${opts.socketEnvVar} pointed at ${explicit}, which no longer exists; ` +
        `using the running server at ${found.address}.\n`,
    };
  }
  const found = await discover();
  return found ? { address: found.address, via: found.via } : {};
}

function toolHint(opts: CreateCliOpts): string {
  return opts.codeApiToolName
    ? ` If the MCP server is connected, call its ${opts.codeApiToolName} tool for the current socket address.`
    : "";
}

async function runStatus(opts: CreateCliOpts, stdout: { write(s: string): void }): Promise<number> {
  const target = await resolveBridge(opts);
  const lines: string[] = [];
  let usable: boolean;
  if (target.address) {
    const reachable = await canConnect(target.address);
    const via = target.via === "env" ? opts.socketEnvVar : `discovery (${target.via})`;
    lines.push(`mode: bridge, via ${via}`, `socket: ${target.address} (${reachable ? "reachable" : "not reachable"})`);
    usable = reachable;
  } else if (target.stale) {
    lines.push("mode: none", `socket: ${opts.socketEnvVar} points at ${target.stale}, which no longer exists`);
    usable = false;
  } else if (opts.callDirect) {
    lines.push("mode: direct (no running server found)");
    usable = (opts.directModeEnvVars ?? []).every((v) => Boolean(process.env[v]));
  } else {
    lines.push("mode: none (no running server found, and direct mode is not enabled)");
    usable = false;
  }
  const vars = opts.directModeEnvVars ?? [];
  if (opts.callDirect && vars.length > 0) {
    lines.push(
      `direct-mode env (process environment only): ${vars
        .map((v) => `${v}=${process.env[v] ? "set" : "missing"}`)
        .join(" ")}`,
    );
  }
  stdout.write(`${lines.join("\n")}\n`);
  return usable ? 0 : 1;
}

function canConnect(address: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let socket: net.Socket;
    try {
      socket = parseSocketAddress(address);
    } catch {
      resolve(false);
      return;
    }
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function runInstallSkill(
  parsed: ParsedArgv,
  opts: CreateCliOpts,
  stdout: { write(s: string): void },
  stderr: { write(s: string): void },
): Promise<number> {
  if (parsed.help) {
    const where = opts.skillSlug ?? (opts.skillDir ? "<skill-name>" : "<slug>");
    stdout.write(
      [
        `${opts.cliName} install-skill — install a Claude Code skill that`,
        "teaches the agent how to call this CLI.",
        "",
        `Writes ~/.claude/skills/${where}/. Once installed, the skill loads on`,
        "demand whenever the user mentions the domain. Hosts with MCP skills",
        "support get the same skill from the server and don't need this.",
        "",
        "Flags:",
        "  --force    overwrite an existing install",
        "  --print    print the skill's files to stdout (no write)",
        "  --check    compare the installed copy to this version; exit 1 if any",
        "             bundled file is missing or differs (files only in the",
        "             installed copy are listed but don't count as stale)",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const known = new Set(["force", "print", "check"]);
  const unknown = Object.keys(parsed.flags).filter((k) => !known.has(k));
  if (unknown.length > 0) {
    stderr.write(
      `${opts.cliName}: unknown flag(s) for install-skill: ${unknown.join(", ")}.\n`,
    );
    return 2;
  }

  let skill: SkillDir | undefined;
  if (opts.skillDir) {
    try {
      skill = await readSkillDir(opts.skillDir);
    } catch (err) {
      stderr.write(`${opts.cliName}: could not load bundled skill: ${(err as Error).message}\n`);
      return 1;
    }
  } else if (!opts.skillSlug) {
    stderr.write(`${opts.cliName}: install-skill is not configured for this CLI.\n`);
    return 2;
  }

  const print = "print" in parsed.flags;
  if (print) {
    stdout.write(renderSkillForPrint(skill, opts.skillContent ?? ""));
    return 0;
  }

  const result = await installSkill({
    skill,
    content: opts.skillContent,
    slug: opts.skillSlug,
    force: "force" in parsed.flags,
    check: "check" in parsed.flags,
  });
  const dir = path.dirname(result.path);
  switch (result.action) {
    case "wrote":
    case "overwrote": {
      const verb = result.action === "wrote" ? "Wrote" : "Overwrote";
      const n = result.files?.length ?? 1;
      stdout.write(n === 1 ? `${verb} ${result.path}\n` : `${verb} ${n} files in ${dir}\n`);
      return 0;
    }
    case "exists":
      stderr.write(
        `${result.path} already exists. Use --force to overwrite, --check to see whether it is out of date, or --print to dump the new content.\n`,
      );
      return 1;
    case "checked": {
      if (result.status === "missing") {
        stdout.write(`Not installed: ${result.path}\n`);
        return 1;
      }
      if (result.status === "current") {
        stdout.write(`Up to date: ${dir}\n`);
      } else {
        stdout.write(
          `Out of date: ${dir}\n` +
            (result.changed ?? []).map((f) => `  changed: ${f}\n`).join("") +
            `Run \`${opts.cliName} install-skill --force\` to update.\n`,
        );
      }
      for (const f of result.extra ?? []) stdout.write(`  not in this version (left in place): ${f}\n`);
      return result.status === "current" ? 0 : 1;
    }
    case "printed":
      return 0;
  }
}

// A single-file skill prints as-is so `--print > SKILL.md` keeps
// working; multi-file skills get a header per file.
function renderSkillForPrint(skill: SkillDir | undefined, content: string): string {
  if (!skill) return content;
  if (skill.files.length === 1) return skillText(skill, "SKILL.md") ?? "";
  return skill.files
    .map((f) => {
      const text = skillText(skill, f.path);
      return text === undefined
        ? `==> ${f.path} (binary, ${f.bytes.byteLength} bytes) <==\n`
        : `==> ${f.path} <==\n${text}${text.endsWith("\n") ? "" : "\n"}`;
    })
    .join("\n");
}

export { parseArgv, type ParsedArgv } from "./parse-argv.js";
export { topLevelHelp, operationHelp, categoryHelp, operationCategories } from "./help.js";
export { parseSelectPaths, selectPaths } from "./select.js";
export { installSkill, type InstallSkillOpts, type InstallSkillResult } from "./install-skill.js";
