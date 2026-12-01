// CLI help renderers.
//
// Top-level help lists categories, not operations: the full listing
// for a large manifest costs ~2k tokens on the first call of every
// session, and the agent usually needs one category. `<category>
// --help` lists that category's operations, and `--help --all` keeps
// the full listing.

import type { Manifest, Operation, ParamSpec } from "../core/manifest.js";

export interface TopLevelHelpOptions {
  cliName: string;
  socketEnvVar: string;
  manifest: Manifest;
  // Names of meta-commands (e.g. "install-skill") to surface in the
  // help text. Filled in by the CLI builder.
  metaCommands?: ReadonlyArray<{ name: string; description: string }>;
  // Server-specific env vars to mention in the direct-mode section.
  // E.g. for jira: ["JIRA_HOST", "JIRA_EMAIL", "JIRA_API_TOKEN"].
  directModeEnvVars?: readonly string[];
  // List every operation with its description instead of categories.
  all?: boolean;
}

// The category is the op-name prefix before the first dot. Re-derived
// rather than read from the manifest's order, so re-orderings don't
// surprise the help text.
export function operationCategories(manifest: Manifest): Map<string, Operation[]> {
  const byCategory = new Map<string, Operation[]>();
  for (const op of manifest) {
    const cat = op.name.split(".")[0];
    const list = byCategory.get(cat) ?? [];
    list.push(op);
    byCategory.set(cat, list);
  }
  return new Map([...byCategory.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function topLevelHelp(options: TopLevelHelpOptions): string {
  const { cliName } = options;
  const directEnvLine =
    options.directModeEnvVars && options.directModeEnvVars.length > 0
      ? `  direct   no server found → read ${options.directModeEnvVars.join("/")} from env\n           (or .env.local) and call the API directly. No server required.`
      : `  direct   no server found → call the API directly via this CLI's own env.`;

  const lines: string[] = [
    `${cliName} — call operations from a shell.`,
    "",
    "Two modes (auto-selected from env):",
    `  bridge   ${options.socketEnvVar} set, or a running MCP server found for this\n           session → forward to it. \`status\` shows which.`,
    directEnvLine,
    "",
    "Usage:",
    `  ${cliName} <op> [--flag=value ...]`,
    usageLine(cliName, "<category> --help", "list a category's operations"),
    usageLine(cliName, "<op> --help", "show args for one operation"),
    usageLine(cliName, "--help --all", "list every operation"),
  ];
  for (const meta of options.metaCommands ?? []) {
    lines.push(usageLine(cliName, meta.name, meta.description));
  }

  lines.push(
    "",
    "Flag forms:",
    "  --key=value         --key value         --key=@/path/to/file",
    "  --key=-             read value from stdin",
    "  --key=a --key=b     repeat to build an array (also: --key=a,b)",
    "",
    "On success: trimmed summary on stdout (JSON), full-response path",
    "on the final line as: ref: /tmp/.../...json",
    "  --select=a.b,c      print only these fields (arrays are mapped)",
    "  --select-from=ref   select from the full response instead",
    "",
  );

  const categories = operationCategories(options.manifest);
  if (options.all) {
    lines.push("Operations:");
    for (const [cat, ops] of categories) {
      lines.push(`  ${cat}`);
      for (const op of ops) lines.push(`    ${op.name.padEnd(38)} ${op.description}`);
    }
  } else {
    lines.push(`Categories (\`${cliName} <category> --help\` for descriptions):`);
    const width = Math.max(...[...categories.keys()].map((c) => c.length)) + 2;
    for (const [cat, ops] of categories) {
      const names = ops.map((op) => op.name.slice(cat.length + 1) || op.name);
      lines.push(`  ${cat.padEnd(width)}${names.join(", ")}`);
    }
  }
  return lines.join("\n");
}

export function categoryHelp(cliName: string, category: string, ops: readonly Operation[]): string {
  const lines = [`${category} — ${ops.length} operation${ops.length === 1 ? "" : "s"}`, ""];
  for (const op of ops) lines.push(`  ${op.name.padEnd(38)} ${op.description}`);
  lines.push("", `\`${cliName} <op> --help\` shows an operation's flags.`);
  return lines.join("\n");
}

export function operationHelp(op: Operation): string {
  const lines: string[] = [
    `${op.name} — ${op.description}`,
    `  HTTP: ${op.verb} ${op.pathTemplate}`,
    "",
    "Parameters:",
  ];
  if (op.params.length === 0) {
    lines.push("  (none)");
  } else {
    for (const p of op.params) {
      const req = p.required ? "required" : "optional";
      const desc = p.description ? ` — ${p.description}` : "";
      lines.push(
        `  --${p.name.padEnd(28)} ${(p.role as ParamSpec["role"]).padEnd(5)} ${req}${desc}`,
      );
    }
  }
  return lines.join("\n");
}

function usageLine(cliName: string, args: string, description: string): string {
  return `  ${cliName} ${args}`.padEnd(40) + description;
}
