import { describe, expect, it } from "vitest";

import type { Manifest } from "../core/manifest.js";
import { checkSkillAgainstManifest } from "./drift.js";
import { skillDirFromFiles } from "./files.js";

const manifest: Manifest = [
  {
    name: "issue.get",
    description: "",
    verb: "GET",
    pathTemplate: "/issue/{issueIdOrKey}",
    params: [
      { name: "issueIdOrKey", role: "path", required: true },
      { name: "fields", role: "query" },
    ],
  },
  {
    name: "issue.create",
    description: "",
    verb: "POST",
    pathTemplate: "/issue",
    params: [{ name: "fields", role: "body", required: true }],
  },
  {
    name: "search.issues",
    description: "",
    verb: "GET",
    pathTemplate: "/search/jql",
    params: [
      { name: "jql", role: "query", required: true },
      { name: "fields", role: "query" },
      { name: "maxResults", role: "query" },
    ],
  },
];

function check(body: string, files: Record<string, string> = {}) {
  const skill = skillDirFromFiles("jira", {
    "SKILL.md": `---\nname: jira\ndescription: d\n---\n${body}`,
    ...files,
  });
  return checkSkillAgainstManifest(skill, manifest, { cliName: "jira-cli", metaCommands: ["install-skill"] });
}

describe("checkSkillAgainstManifest", () => {
  it("passes valid inline and fenced examples", () => {
    const body = [
      "Run `jira-cli issue.get --issueIdOrKey=KEY-1 --fields=summary`.",
      "```bash",
      "jira-cli search.issues --jql='project = PROJ ORDER BY updated DESC' \\",
      "  --fields=summary,status --maxResults 10 | jq .",
      "npx -y -p github:x/y#codeapi jira-cli issue.get --issueIdOrKey=X-1",
      "```",
    ].join("\n");
    expect(check(body)).toEqual([]);
  });

  it("flags flags that the operation doesn't accept", () => {
    const issues = check("- `jira-cli issue.create --summary='...' --projectKey=PROJ --fields=@p.json`");
    expect(issues.map((i) => [i.kind, i.operation, i.flag])).toEqual([
      ["unknown-flag", "issue.create", "summary"],
      ["unknown-flag", "issue.create", "projectKey"],
    ]);
    expect(issues[0]).toMatchObject({ file: "SKILL.md", line: 5 });
  });

  it("checks bare operation examples without the CLI prefix", () => {
    const body = [
      "## Common operations",
      "- `issue.get --issueIdOrKey=KEY-123` — fetch one ticket",
      "- `issue.create --summary='...' --projectKey=PROJ --issueType=Task` — create a ticket",
      "- `search.jql --jql=x` — renamed op",
      "```",
      "search.issues --jql=x --bogus=1",
      "```",
    ].join("\n");
    expect(check(body).map((i) => [i.kind, i.operation, i.flag ?? null])).toEqual([
      ["unknown-flag", "issue.create", "summary"],
      ["unknown-flag", "issue.create", "projectKey"],
      ["unknown-flag", "issue.create", "issueType"],
      ["unknown-operation", "search.jql", null],
      ["unknown-flag", "search.issues", "bogus"],
    ]);
  });

  it("ignores dotted identifiers that aren't invocations", () => {
    const body = "The `fields.subtasks` array, `package.json`, and `parent = \"KEY-1\"` JQL.";
    expect(check(body)).toEqual([]);
  });

  it("flags unknown operations", () => {
    expect(check("`jira-cli searchAndReconcileIssuesUsingJql --jql=x`")).toMatchObject([
      { kind: "unknown-operation", operation: "searchAndReconcileIssuesUsingJql" },
    ]);
  });

  it("checks continuation lines as part of one command and reports its first line", () => {
    const body = ["```", "jira-cli search.issues \\", "  --jql=x \\", "  --bogus=1", "```"].join("\n");
    expect(check(body)).toMatchObject([{ kind: "unknown-flag", flag: "bogus", line: 6 }]);
  });

  it("ignores placeholders, --help, meta commands, and prose", () => {
    const body = [
      "The jira-cli binary bogus.op --nope is prose.",
      "`jira-cli --help`, `jira-cli <op> --help`, `jira-cli <op> [--flag=value ...]`",
      "`jira-cli issue.get --help`",
      "`jira-cli install-skill --force`",
      "`jira-cli`",
    ].join("\n");
    expect(check(body)).toEqual([]);
  });

  it("stops at shell operators and comments", () => {
    const body = [
      "```",
      "jira-cli issue.get --issueIdOrKey=X | grep --count key",
      "jira-cli issue.get --issueIdOrKey=X > out.json; other --flag",
      "jira-cli issue.get --issueIdOrKey=X # --not-a-flag",
      "```",
    ].join("\n");
    expect(check(body)).toEqual([]);
  });

  it("keeps quoted operators inside one token", () => {
    expect(check("`jira-cli search.issues --jql='a | b; c > d' --fields=x`")).toEqual([]);
  });

  it("scans reference files and skips non-markdown files", () => {
    const issues = check("", {
      "references/jql.md": "`jira-cli search.issues --jqlx=1`",
      "scripts/run.sh": "jira-cli nope.op",
    });
    expect(issues).toMatchObject([{ file: "references/jql.md", flag: "jqlx" }]);
  });

  it("does not match CLI names embedded in longer words", () => {
    expect(check("`my-jira-cli bogus.op` and `jira-cli2 bogus.op`")).toEqual([]);
  });
});
