import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isTextPath, readSkillDir, skillDirFromFiles, skillText } from "./files.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-files-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(rel: string, content: string) {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), content);
}

describe("readSkillDir", () => {
  it("reads nested files, SKILL.md first, skipping dotfiles and symlinks", async () => {
    await write("demo/SKILL.md", "---\nname: demo\ndescription: d\n---\n");
    await write("demo/references/deep/b.md", "b");
    await write("demo/references/a.md", "a");
    await write("demo/.DS_Store", "junk");
    await write("outside.md", "secret");
    await fs.symlink(path.join(root, "outside.md"), path.join(root, "demo/references/link.md"));
    const skill = await readSkillDir(path.join(root, "demo"));
    expect(skill.name).toBe("demo");
    expect(skill.files.map((f) => f.path)).toEqual(["SKILL.md", "references/a.md", "references/deep/b.md"]);
  });

  it("requires SKILL.md", async () => {
    await write("empty/README.md", "x");
    await expect(readSkillDir(path.join(root, "empty"))).rejects.toThrow(/missing SKILL\.md/);
  });
});

describe("skillDirFromFiles", () => {
  it("normalizes paths and refuses ones that leave the skill root", () => {
    expect(skillDirFromFiles("d", { "SKILL.md": "x", "a/./b/../c.md": "y" }).files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "a/c.md",
    ]);
    for (const bad of ["../x.md", "a/../../x.md", "/etc/passwd", "..\\x.md"]) {
      expect(() => skillDirFromFiles("d", { "SKILL.md": "x", [bad]: "y" })).toThrow(/escapes the skill root/);
    }
  });
});

describe("skillText", () => {
  it("decodes text files only", () => {
    const skill = skillDirFromFiles("d", { "SKILL.md": "hi", "logo.png": new Uint8Array([1]) });
    expect(skillText(skill, "SKILL.md")).toBe("hi");
    expect(skillText(skill, "logo.png")).toBeUndefined();
    expect(skillText(skill, "nope.md")).toBeUndefined();
    expect(isTextPath("scripts/run.PY")).toBe(true);
  });
});
