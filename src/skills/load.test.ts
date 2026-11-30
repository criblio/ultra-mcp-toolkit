import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadSkill, loadSkills, skillFileText, skillFromFiles, SkillLoadError } from "./load.js";

const SKILL_MD = "---\nname: demo\ndescription: A demo skill.\n---\n# Demo\n";

describe("skillFromFiles", () => {
  it("computes sha256 digests, sizes, and mime types", () => {
    const skill = skillFromFiles({
      "SKILL.md": SKILL_MD,
      "references/a.md": "a",
      "scripts/run.py": "print(1)",
      "assets/logo.png": new Uint8Array([1, 2, 3]),
      "data.bin": new Uint8Array([0]),
    });
    expect(skill.name).toBe("demo");
    expect(skill.description).toBe("A demo skill.");
    const entry = skill.files[0];
    expect(entry.path).toBe("SKILL.md");
    expect(entry.size).toBe(Buffer.byteLength(SKILL_MD));
    expect(entry.digest).toBe(`sha256:${createHash("sha256").update(SKILL_MD).digest("hex")}`);
    expect(entry.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const byPath = Object.fromEntries(skill.files.map((f) => [f.path, f]));
    expect(byPath["references/a.md"]).toMatchObject({ mimeType: "text/markdown", isText: true });
    expect(byPath["scripts/run.py"]).toMatchObject({ mimeType: "text/x-python", isText: true });
    expect(byPath["assets/logo.png"]).toMatchObject({ mimeType: "image/png", isText: false });
    expect(byPath["data.bin"]).toMatchObject({ mimeType: "application/octet-stream", isText: false });
  });

  it("sorts SKILL.md first, then by path", () => {
    const skill = skillFromFiles({ "z.md": "", "SKILL.md": SKILL_MD, "a/b.md": "" });
    expect(skill.files.map((f) => f.path)).toEqual(["SKILL.md", "a/b.md", "z.md"]);
  });

  it("forwards every frontmatter field", () => {
    const skill = skillFromFiles({
      "SKILL.md": "---\nname: demo\ndescription: d\nmetadata:\n  version: 1.2.3\n---\n",
    });
    expect(skill.frontmatter).toEqual({ name: "demo", description: "d", metadata: { version: "1.2.3" } });
  });

  it.each([
    ["missing SKILL.md", { "README.md": "x" }, /missing SKILL.md/],
    ["bad name", { "SKILL.md": "---\nname: Bad_Name\ndescription: d\n---\n" }, /frontmatter name/],
    ["leading hyphen", { "SKILL.md": "---\nname: -x\ndescription: d\n---\n" }, /frontmatter name/],
    ["double hyphen", { "SKILL.md": "---\nname: a--b\ndescription: d\n---\n" }, /frontmatter name/],
    ["missing description", { "SKILL.md": "---\nname: demo\n---\n" }, /description is required/],
    [
      "oversized description",
      { "SKILL.md": `---\nname: demo\ndescription: ${"x".repeat(1025)}\n---\n` },
      /limit is 1024/,
    ],
    ["bad frontmatter", { "SKILL.md": "---\nname: {x}\n---\n" }, /frontmatter: line 2/],
    ["path traversal", { "SKILL.md": SKILL_MD, "../escape.md": "x" }, /escapes the skill root/],
  ])("rejects %s", (_label, files, message) => {
    expect(() => skillFromFiles(files as Record<string, string>)).toThrow(message);
  });

  it("returns text for text files only", () => {
    const skill = skillFromFiles({ "SKILL.md": SKILL_MD, "x.png": new Uint8Array([1]) });
    expect(skillFileText(skill, "SKILL.md")).toBe(SKILL_MD);
    expect(skillFileText(skill, "x.png")).toBeUndefined();
    expect(skillFileText(skill, "nope.md")).toBeUndefined();
  });
});

describe("loadSkill / loadSkills", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-load-"));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function write(rel: string, content: string) {
    const file = path.join(root, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }

  it("walks nested files and skips dotfiles", async () => {
    await write("demo/SKILL.md", SKILL_MD);
    await write("demo/references/deep/x.md", "x");
    await write("demo/.DS_Store", "junk");
    await write("demo/references/.gitkeep", "");
    const skill = await loadSkill(path.join(root, "demo"));
    expect(skill.files.map((f) => f.path)).toEqual(["SKILL.md", "references/deep/x.md"]);
  });

  it("requires the directory name to match the frontmatter name", async () => {
    await write("other/SKILL.md", SKILL_MD);
    await expect(loadSkill(path.join(root, "other"))).rejects.toThrow(SkillLoadError);
  });

  it("loads every subdirectory with a SKILL.md, sorted", async () => {
    await write("demo/SKILL.md", SKILL_MD);
    await write("alpha/SKILL.md", "---\nname: alpha\ndescription: a\n---\n");
    await write("shared/notes.md", "not a skill");
    await write(".hidden/SKILL.md", SKILL_MD);
    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(["alpha", "demo"]);
  });
});
