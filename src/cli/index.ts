// CLI scaffolding for bundled `<server>-cli` binaries.
//
// Each server's CLI is a thin file:
//
//   #!/usr/bin/env node
//   import { createCli } from "ultra-mcp-toolkit/cli";
//   import { operations } from "../core/operations.js";
//   import { callDirect } from "./direct.js";
//   const cli = createCli({
//     cliName: "bitbucket-cli",
//     socketEnvVar: "BITBUCKET_MCP_SOCKET",
//     manifest: operations,
//     callDirect,
//     // Same directory the server passes to registerSkills.
//     skillDir: fileURLToPath(new URL("../../skills/bitbucket", import.meta.url)),
//   });
//   void cli.run(process.argv.slice(2)).then(c => process.exit(c));
//
// The cli object exposes `run(argv)` — returns the exit code. Used
// directly by the CLI's main(), and by the integration tests.

import * as path from "node:path";

import { callBridge } from "../bridge/client.js";
import { findOperation, type Manifest, type ParamSpec } from "../core/manifest.js";
import { loadSkill, skillFileText, type Skill } from "../skills/load.js";
import type { SandboxResult } from "../types/refs.js";
import { operationHelp, topLevelHelp } from "./help.js";
import { installSkill } from "./install-skill.js";
import { parseArgv, type ParsedArgv } from "./parse-argv.js";

// Servers without their own client (or running without an MCP server
// present) wire their own `callDirect` that builds a client in-process
// and dispatches through `invokeAndSandbox`. The SDK provides the
// signature; servers supply the implementation because Client
// construction is auth-specific.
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
  // `install-skill` meta-command — the same directory the server
  // serves via `registerSkills`. Loaded only when install-skill runs.
  // Takes precedence over `skillContent`.
  skillDir?: string;
  // Single-file alternative to `skillDir`: the SKILL.md body. When
  // neither is set, `install-skill` is hidden from `--help`.
  skillContent?: string;
  // Install directory name (~/.claude/skills/<slug>/). Defaults to the
  // skill's frontmatter name with `skillDir`; required with
  // `skillContent`.
  skillSlug?: string;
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

  const metaCommands: Array<{ name: string; description: string }> = [];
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

    let op;
    try {
      op = findOperation(opts.manifest, parsed.command);
    } catch {
      stderr.write(
        `${opts.cliName}: unknown operation "${parsed.command}". Try \`${opts.cliName} --help\`.\n`,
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
    //   bridge mode: socket env var set → forward to running MCP server.
    //   direct mode: no socket → server's callDirect hook builds a
    //     client in-process and dispatches locally.
    const address = process.env[opts.socketEnvVar];
    let result: SandboxResult<unknown>;
    try {
      if (address) {
        result = await callBridge(address, op.name, parsed.flags);
      } else if (opts.callDirect) {
        result = await opts.callDirect(op.name, parsed.flags);
      } else {
        stderr.write(
          `${opts.cliName}: ${opts.socketEnvVar} is not set and direct mode is not enabled for this CLI.\n`,
        );
        return 1;
      }
    } catch (err) {
      stderr.write(
        `${opts.cliName}: ${(err as Error).name}: ${(err as Error).message}\n`,
      );
      return 1;
    }

    // Layout: the trimmed summary first (JSON, pretty-printed for
    // readability in a terminal), then a single trailing line pointing
    // at the on-disk ref. The `ref:` prefix is unambiguous and easy to
    // grep out programmatically.
    stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
    stdout.write(`ref: ${result.ref}\n`);
    return 0;
  }

  return { run };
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
        "  --check    compare the installed copy to this version; exit 1 if stale",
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

  let skill: Skill | undefined;
  if (opts.skillDir) {
    try {
      skill = await loadSkill(opts.skillDir);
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
function renderSkillForPrint(skill: Skill | undefined, content: string): string {
  if (!skill) return content;
  if (skill.files.length === 1) return skillFileText(skill, "SKILL.md") ?? "";
  return skill.files
    .map((f) => {
      const text = skillFileText(skill, f.path);
      return text === undefined
        ? `==> ${f.path} (binary, ${f.size} bytes) <==\n`
        : `==> ${f.path} <==\n${text}${text.endsWith("\n") ? "" : "\n"}`;
    })
    .join("\n");
}

export { parseArgv, type ParsedArgv } from "./parse-argv.js";
export { topLevelHelp, operationHelp } from "./help.js";
export { installSkill, type InstallSkillOpts, type InstallSkillResult } from "./install-skill.js";
