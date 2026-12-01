// Drift check: every `<cli> <op> --flag` example in a skill's
// markdown must name a real operation and real params.
//
// Skill examples are the first thing an agent copies. A stale one
// costs a failed call plus a retry, and agents tend to trust the
// skill over `--help`. Run this from a unit test in each server repo
// so a renamed op or param fails CI instead of failing in a session.

import type { Manifest } from "../core/manifest.js";
import { skillText, type SkillDir } from "./files.js";

export interface SkillDriftIssue {
  // Skill-relative file path, e.g. "references/jql.md".
  file: string;
  // 1-based line where the command starts.
  line: number;
  // The command as found, from the CLI name to its end.
  command: string;
  kind: "unknown-operation" | "unknown-flag";
  operation: string;
  flag?: string;
}

export interface CheckSkillOpts {
  // CLI binary name as written in examples, e.g. "jira-cli".
  cliName: string;
  // Subcommands the CLI handles outside the manifest
  // (e.g. "install-skill"). Never reported.
  metaCommands?: readonly string[];
  // Flags every operation accepts, beyond the ones createCli handles
  // itself (CLI_GLOBAL_FLAGS), which are always allowed.
  globalFlags?: readonly string[];
}

interface CodeSnippet {
  line: number;
  text: string;
}

const OP_SHAPE_RE = /^[A-Za-z][\w-]*(?:\.[\w-]+)+$/;

// Flags createCli accepts on every operation.
export const CLI_GLOBAL_FLAGS = ["help", "all", "select", "select-from", "confirm-token"] as const;

export function checkSkillAgainstManifest(
  skill: SkillDir,
  manifest: Manifest,
  opts: CheckSkillOpts,
): SkillDriftIssue[] {
  const ops = new Map(manifest.map((op) => [op.name, new Set(op.params.map((p) => p.name))]));
  const meta = new Set(opts.metaCommands ?? []);
  const globalFlags = new Set<string>([...CLI_GLOBAL_FLAGS, ...(opts.globalFlags ?? [])]);
  // `<cli> issue --help` lists a category; it isn't an operation.
  const categories = new Set(manifest.map((op) => op.name.split(".")[0]));
  const cliRe = new RegExp(`(?:^|[\\s/;|&(])${escapeRegExp(opts.cliName)}(?=\\s|$)`, "g");

  const issues: SkillDriftIssue[] = [];
  for (const file of skill.files) {
    if (!/\.(md|markdown)$/i.test(file.path)) continue;
    const text = skillText(skill, file.path) ?? "";
    for (const snippet of extractCode(text)) {
      const commands = [...snippet.text.matchAll(cliRe)].map((match) => {
        const tokens = shellTokens(snippet.text.slice(match.index + match[0].length));
        return { tokens, command: `${opts.cliName} ${tokens.join(" ")}`.trim() };
      });
      // Skills also list operations without the CLI prefix
      // (`issue.get --issueIdOrKey=KEY-1`). Treat a snippet as one when
      // it starts with a known op, or with a dotted `resource.op`
      // followed by flags — the latter catches renamed ops.
      const lead = shellTokens(snippet.text);
      if (
        lead.length > 0 &&
        (ops.has(lead[0]) || (OP_SHAPE_RE.test(lead[0]) && lead.some((t) => t.startsWith("--"))))
      ) {
        commands.push({ tokens: lead, command: lead.join(" ") });
      }
      for (const { tokens, command } of commands) {
        const [op, ...rest] = tokens;
        // Placeholders (`<op>`), bare `--help`, variables, and meta
        // commands aren't operation references.
        if (!op || !/^[A-Za-z][\w.-]*$/.test(op) || meta.has(op)) continue;
        if (!ops.has(op) && categories.has(op)) continue;
        const params = ops.get(op);
        if (!params) {
          issues.push({ file: file.path, line: snippet.line, command, kind: "unknown-operation", operation: op });
          continue;
        }
        for (const token of rest) {
          if (!token.startsWith("--")) continue;
          const flag = token.slice(2).split("=")[0];
          if (!/^[A-Za-z][\w.-]*$/.test(flag)) continue;
          if (params.has(flag) || globalFlags.has(flag)) continue;
          issues.push({ file: file.path, line: snippet.line, command, kind: "unknown-flag", operation: op, flag });
        }
      }
    }
  }
  return issues;
}

// Fenced blocks (backslash continuations joined into one logical
// line) and inline code spans. Prose is skipped: "the jira-cli
// binary" in a sentence is not an invocation.
function extractCode(markdown: string): CodeSnippet[] {
  const lines = markdown.split(/\r?\n/);
  const out: CodeSnippet[] = [];
  let fence: string | null = null;
  let pending: CodeSnippet | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1].startsWith(fence)) {
        if (pending) out.push(pending);
        pending = null;
        fence = null;
        continue;
      }
      const continued = /\\\s*$/.test(line);
      const content = line.replace(/\\\s*$/, "");
      if (pending) pending.text += ` ${content.trim()}`;
      else pending = { line: i + 1, text: content };
      if (!continued) {
        out.push(pending);
        pending = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    for (const span of line.matchAll(/(`+)([^`]+?)\1(?!`)/g)) {
      out.push({ line: i + 1, text: span[2] });
    }
  }
  if (pending) out.push(pending);
  return out;
}

// Splits shell words up to the first unquoted operator (| ; & < > ) or
// comment. Quotes are removed; escapes are honored.
function shellTokens(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === "'" || c === '"') {
      const close = findClose(input, i, c);
      const body = input.slice(i + 1, close === -1 ? input.length : close);
      current += c === '"' ? body.replace(/\\(.)/g, "$1") : body;
      inToken = true;
      i = close === -1 ? input.length : close;
    } else if (c === "\\" && i + 1 < input.length) {
      current += input[++i];
      inToken = true;
    } else if (/\s/.test(c)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
    } else if ("|;&<>)".includes(c) || (c === "#" && !inToken)) {
      break;
    } else {
      current += c;
      inToken = true;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function findClose(input: string, open: number, quote: string): number {
  for (let i = open + 1; i < input.length; i++) {
    if (quote === '"' && input[i] === "\\") i++;
    else if (input[i] === quote) return i;
  }
  return -1;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
