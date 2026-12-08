import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Manifest } from "../core/manifest.js";
import { checkSkillAgainstManifest } from "../skills/drift.js";
import { skillDirFromFiles } from "../skills/files.js";
import { createCli } from "./index.js";
import { parseSelectPaths, selectPaths } from "./select.js";

const manifest: Manifest = [
  {
    name: "issue.get",
    description: "Get an issue",
    verb: "GET",
    pathTemplate: "/issue/{key}",
    params: [{ name: "key", role: "path", required: true }],
  },
  { name: "issue.delete", description: "Delete an issue", verb: "DELETE", pathTemplate: "/issue/{key}", params: [{ name: "key", role: "path", required: true }] },
  { name: "search.issues", description: "Search with JQL", verb: "GET", pathTemplate: "/search", params: [{ name: "jql", role: "query" }] },
  { name: "myself", description: "Current user", verb: "GET", pathTemplate: "/myself", params: [] },
];

const summary = {
  key: "PROJ-1",
  fields: { status: { name: "Done", id: "3" }, assignee: { displayName: "Ada", accountId: "a1" }, labels: ["x"] },
};
const full = { ...summary, expand: "renderedFields", renderedFields: { description: "<p>long</p>" } };

let tmp: string;
let refPath: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cli-help-select-"));
  refPath = path.join(tmp, "issue-get.json");
  await fs.writeFile(refPath, JSON.stringify(full, null, 2));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function run(argv: string[], ref = refPath, isTTY?: boolean) {
  let out = "";
  let err = "";
  const calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  const cli = createCli({
    cliName: "x-cli",
    socketEnvVar: "X_CLI_TEST_SOCKET",
    manifest,
    discovery: false,
    callDirect: async (op, args) => {
      calls.push({ op, args });
      return { summary, ref, hash: "h", fullSize: 1, fetchedAt: "t" };
    },
    stdout: { write: (s) => void (out += s), isTTY },
    stderr: { write: (s) => void (err += s) },
  });
  const code = await cli.run(argv);
  return { code, out, err, calls };
}

// Everything before the final `ref:` line.
function body(out: string): unknown {
  const lines = out.trimEnd().split("\n");
  expect(lines[lines.length - 1]).toBe(`ref: ${refPath}`);
  return JSON.parse(lines.slice(0, -1).join("\n"));
}

describe("help", () => {
  it("--help lists categories with their op names, not every description", async () => {
    const { code, out } = await run(["--help"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^ {2}issue +get, delete$/m);
    expect(out).toMatch(/^ {2}search +issues$/m);
    // A dotless op is listed under its own name.
    expect(out).toMatch(/^ {2}myself +myself$/m);
    expect(out).not.toContain("Get an issue");
    expect(out).toContain("x-cli <category> --help");
  });

  it("--help --all keeps the full listing", async () => {
    const { code, out } = await run(["--help", "--all"]);
    expect(code).toBe(0);
    expect(out).toContain("Operations:");
    expect(out).toMatch(/issue\.get +Get an issue/);
    expect(out).toMatch(/search\.issues +Search with JQL/);
  });

  it("<category> --help lists that category only", async () => {
    const { code, out } = await run(["issue", "--help"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^issue — 2 operations/);
    expect(out).toMatch(/issue\.get +Get an issue/);
    expect(out).toMatch(/issue\.delete +Delete an issue/);
    expect(out).not.toContain("search.issues");
  });

  it("a category without --help points at its listing", async () => {
    const { code, err, calls } = await run(["issue"]);
    expect(code).toBe(2);
    expect(err).toContain('"issue" is a category');
    expect(err).toContain("x-cli issue --help");
    expect(calls).toHaveLength(0);
  });

  it("an op named like a category still runs", async () => {
    const { code, calls } = await run(["myself"]);
    expect(code).toBe(0);
    expect(calls[0].op).toBe("myself");
  });

  it("a typo'd op points at its category's help", async () => {
    const { code, err } = await run(["issue.gett", "--key=A-1"]);
    expect(code).toBe(2);
    expect(err).toContain("x-cli issue --help");
    const other = await run(["nope.get"]);
    expect(other.err).toContain("Try `x-cli --help`");
  });

  it("<op> --help is unchanged", async () => {
    const { out } = await run(["issue.get", "--help"]);
    expect(out).toMatch(/^issue\.get — Get an issue/);
    expect(out).toContain("--key");
  });
});

describe("--select", () => {
  it("projects the summary and keeps the ref line last", async () => {
    const { code, out, err, calls } = await run([
      "issue.get",
      "--key=PROJ-1",
      "--select=key,fields.status.name",
    ]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(body(out)).toEqual({ key: "PROJ-1", fields: { status: { name: "Done" } } });
    // The operation never sees the select flags.
    expect(calls[0].args).toEqual({ key: "PROJ-1" });
  });

  it("repeated --select flags merge", async () => {
    const { out } = await run(["issue.get", "--key=A", "--select=key", "--select", "fields.assignee.displayName"]);
    expect(body(out)).toEqual({ key: "PROJ-1", fields: { assignee: { displayName: "Ada" } } });
  });

  it("--select-from=ref projects the full response", async () => {
    const { code, out } = await run([
      "issue.get",
      "--key=A",
      "--select=renderedFields.description",
      "--select-from=ref",
    ]);
    expect(code).toBe(0);
    expect(body(out)).toEqual({ renderedFields: { description: "<p>long</p>" } });
  });

  it("a select that matches nothing prints {} and names the available keys", async () => {
    const { code, out, err } = await run(["issue.get", "--key=A", "--select=nope.x"]);
    expect(code).toBe(0);
    expect(body(out)).toEqual({});
    expect(err).toContain("matched nothing in the summary");
    expect(err).toContain("Top-level keys: key, fields");
  });

  it("rejects a bad --select-from, or one without --select, before calling", async () => {
    const bad = await run(["issue.get", "--key=A", "--select=key", "--select-from=disk"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--select-from must be "summary" or "ref"');
    const alone = await run(["issue.get", "--key=A", "--select-from=ref"]);
    expect(alone.code).toBe(2);
    expect(alone.err).toContain("--select-from needs --select");
    expect(bad.calls.length + alone.calls.length).toBe(0);
  });

  it("reports an unreadable ref and still prints the ref line", async () => {
    const missing = path.join(tmp, "gone.json");
    const { code, out, err } = await run(["issue.get", "--key=A", "--select=key", "--select-from=ref"], missing);
    expect(code).toBe(1);
    expect(err).toContain(`could not read ${missing}`);
    expect(out).toBe(`ref: ${missing}\n`);
  });
});

describe("selectPaths", () => {
  const search = {
    total: 2,
    issues: [
      { key: "A-1", fields: { summary: "one", status: { name: "Done" } } },
      { key: "A-2", fields: { summary: "two" } },
    ],
  };

  it("maps through arrays", () => {
    expect(selectPaths(search, parseSelectPaths("issues.key,issues.fields.status.name"))).toEqual({
      issues: [{ key: "A-1", fields: { status: { name: "Done" } } }, { key: "A-2" }],
    });
  });

  it("keeps whole subtrees, nulls, and scalars at the end of a path", () => {
    expect(selectPaths({ a: { b: 1, c: 2 }, n: null, s: "x" }, parseSelectPaths("a,n,s"))).toEqual({
      a: { b: 1, c: 2 },
      n: null,
      s: "x",
    });
  });

  it("drops paths that run into a scalar or a missing key", () => {
    expect(selectPaths({ a: 1 }, parseSelectPaths("a.b,z"))).toBeUndefined();
    expect(selectPaths(search, parseSelectPaths("total,issues.nope"))).toEqual({ total: 2 });
  });

  it("works on a top-level array", () => {
    expect(selectPaths([{ id: 1, x: 2 }, { id: 3 }], parseSelectPaths("id"))).toEqual([{ id: 1 }, { id: 3 }]);
  });

  it("ignores empty segments and whitespace", () => {
    expect(parseSelectPaths([" key , fields..status ", ""])).toEqual([["key"], ["fields", "status"]]);
  });

  it("doesn't read inherited properties", () => {
    expect(selectPaths({}, parseSelectPaths("constructor,toString"))).toBeUndefined();
  });
});

describe("skill drift check", () => {
  it("accepts category help and the CLI-wide flags", () => {
    const skill = skillDirFromFiles("x", {
      "SKILL.md":
        "---\nname: x\ndescription: d\n---\n" +
        "```bash\nx-cli issue --help\nx-cli issue.get --key=A-1 --select=key,fields.status.name --select-from=ref\n" +
        "x-cli issue.delete --key=A-1 --confirm-token=t\nx-cli --help --all\n```\n",
    });
    expect(checkSkillAgainstManifest(skill, manifest, { cliName: "x-cli" })).toEqual([]);
  });

  it("still flags an unknown op in a known category", () => {
    const skill = skillDirFromFiles("x", {
      "SKILL.md": "---\nname: x\ndescription: d\n---\n`x-cli issue.gett --key=A`\n",
    });
    expect(checkSkillAgainstManifest(skill, manifest, { cliName: "x-cli" })).toMatchObject([
      { kind: "unknown-operation", operation: "issue.gett" },
    ]);
  });
});

describe("result formatting", () => {
  it("prints compact JSON when stdout is not a terminal", async () => {
    const { code, out } = await run(["issue.get", "--key=PROJ-1"]);
    expect(code).toBe(0);
    expect(out).toBe(`${JSON.stringify(summary)}\nref: ${refPath}\n`);
  });

  it("pretty-prints JSON for a person at a terminal", async () => {
    const { code, out } = await run(["issue.get", "--key=PROJ-1"], refPath, true);
    expect(code).toBe(0);
    expect(out).toBe(`${JSON.stringify(summary, null, 2)}\nref: ${refPath}\n`);
  });
});
