import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { skillDirFromFiles } from "../skills/files.js";
import { createCli } from "./index.js";
import { installSkill } from "./install-skill.js";

const SKILL_MD = "---\nname: demo\ndescription: Demo.\n---\n# Demo\n";

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "install-skill-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tmp, { recursive: true, force: true });
});

const read = (rel: string) => fs.readFile(path.join(tmp, rel), "utf8");

describe("installSkill", () => {
  const skill = skillDirFromFiles("demo", { "SKILL.md": SKILL_MD, "references/a.md": "A\n" });

  it("writes every file of a skill directory, slug defaulting to the name", async () => {
    const target = path.join(tmp, "demo");
    const res = await installSkill({ skill, targetDir: target });
    expect(res).toMatchObject({ action: "wrote", files: ["SKILL.md", "references/a.md"] });
    expect(res.path).toBe(path.join(target, "SKILL.md"));
    expect(await read("demo/references/a.md")).toBe("A\n");
  });

  it("keeps the single-file content form working", async () => {
    const res = await installSkill({ content: "x", slug: "s", targetDir: tmp });
    expect(res).toMatchObject({ action: "wrote", files: ["SKILL.md"] });
    expect(await read("SKILL.md")).toBe("x");
  });

  it("requires a slug with content, and some source", async () => {
    await expect(installSkill({ content: "x", targetDir: tmp })).rejects.toThrow(/slug/);
    await expect(installSkill({ slug: "s", targetDir: tmp })).rejects.toThrow(/skill.*content/);
  });

  it("refuses to overwrite without force, overwrites with it", async () => {
    await installSkill({ skill, targetDir: tmp });
    await fs.writeFile(path.join(tmp, "SKILL.md"), "customized");
    expect((await installSkill({ skill, targetDir: tmp })).action).toBe("exists");
    expect(await read("SKILL.md")).toBe("customized");
    expect((await installSkill({ skill, targetDir: tmp, force: true })).action).toBe("overwrote");
    expect(await read("SKILL.md")).toBe(SKILL_MD);
  });

  it("refuses paths that would land outside the install directory, writing nothing", async () => {
    const target = path.join(tmp, "demo");
    for (const bad of ["../escaped.md", "a/../../escaped.md"]) {
      const sneaky = { name: "demo", files: [{ path: "SKILL.md", bytes: new TextEncoder().encode(SKILL_MD) }, { path: bad, bytes: new Uint8Array([1]) }] };
      await expect(installSkill({ skill: sneaky, targetDir: target })).rejects.toThrow(/outside/);
    }
    await expect(fs.access(path.join(tmp, "escaped.md"))).rejects.toThrow();
    await expect(fs.access(path.join(target, "SKILL.md"))).rejects.toThrow();
  });

  it("print mode touches nothing", async () => {
    const res = await installSkill({ skill, targetDir: path.join(tmp, "nope"), print: true });
    expect(res.action).toBe("printed");
    await expect(fs.access(path.join(tmp, "nope"))).rejects.toThrow();
  });

  describe("check", () => {
    it("reports missing when nothing is installed", async () => {
      const res = await installSkill({ skill, targetDir: path.join(tmp, "none"), check: true });
      expect(res).toMatchObject({
        action: "checked",
        status: "missing",
        changed: ["SKILL.md", "references/a.md"],
        extra: [],
      });
    });

    it("reports current for an identical install", async () => {
      await installSkill({ skill, targetDir: tmp });
      expect(await installSkill({ skill, targetDir: tmp, check: true })).toMatchObject({
        status: "current",
        changed: [],
        extra: [],
      });
    });

    it("reports stale files and extra files without touching them", async () => {
      await installSkill({ skill, targetDir: tmp });
      await fs.writeFile(path.join(tmp, "SKILL.md"), "edited");
      await fs.rm(path.join(tmp, "references/a.md"));
      await fs.writeFile(path.join(tmp, "references/old.md"), "from a previous version");
      const res = await installSkill({ skill, targetDir: tmp, check: true });
      expect(res).toMatchObject({
        status: "stale",
        changed: ["SKILL.md", "references/a.md"],
        extra: ["references/old.md"],
      });
      expect(await read("SKILL.md")).toBe("edited");
    });
  });
});

describe("createCli install-skill", () => {
  async function run(argv: string[], opts: Partial<Parameters<typeof createCli>[0]> = {}) {
    vi.stubEnv("HOME", tmp);
    let out = "";
    let err = "";
    const cli = createCli({
      cliName: "demo-cli",
      socketEnvVar: "DEMO_SOCKET",
      manifest: [],
      stdout: { write: (s) => void (out += s) },
      stderr: { write: (s) => void (err += s) },
      ...opts,
    });
    const code = await cli.run(argv);
    return { code, out, err };
  }

  async function skillDir() {
    const dir = path.join(tmp, "src", "demo");
    await fs.mkdir(path.join(dir, "references"), { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), SKILL_MD);
    await fs.writeFile(path.join(dir, "references", "a.md"), "A\n");
    return dir;
  }

  const installed = (rel: string) => fs.readFile(path.join(tmp, ".claude", "skills", "demo", rel), "utf8");

  it("installs a skill directory and checks it", async () => {
    const dir = await skillDir();
    const first = await run(["install-skill"], { skillDir: dir });
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/Wrote 2 files in .*\.claude\/skills\/demo/);
    expect(await installed("references/a.md")).toBe("A\n");

    expect(await run(["install-skill", "--check"], { skillDir: dir })).toMatchObject({
      code: 0,
      out: expect.stringMatching(/^Up to date/),
    });

    await fs.writeFile(path.join(dir, "references", "a.md"), "A v2\n");
    const stale = await run(["install-skill", "--check"], { skillDir: dir });
    expect(stale.code).toBe(1);
    expect(stale.out).toContain("changed: references/a.md");
    expect(stale.out).toContain("demo-cli install-skill --force");

    const again = await run(["install-skill"], { skillDir: dir });
    expect(again.code).toBe(1);
    expect(again.err).toContain("--check");
  });

  it("prints multi-file skills with per-file headers", async () => {
    const res = await run(["install-skill", "--print"], { skillDir: await skillDir() });
    expect(res.out).toBe(`==> SKILL.md <==\n${SKILL_MD}\n==> references/a.md <==\nA\n`);
  });

  it("keeps the skillContent form working", async () => {
    const res = await run(["install-skill"], { skillContent: SKILL_MD, skillSlug: "demo" });
    expect(res.code).toBe(0);
    expect(await installed("SKILL.md")).toBe(SKILL_MD);
    expect((await run(["install-skill", "--print"], { skillContent: "raw", skillSlug: "demo" })).out).toBe("raw");
  });

  it("reports a broken bundled skill instead of throwing", async () => {
    const dir = path.join(tmp, "broken");
    await fs.mkdir(dir);
    const res = await run(["install-skill"], { skillDir: dir });
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/could not load bundled skill: .*missing SKILL.md/);
  });

  it("lists install-skill in --help only when a skill is configured", async () => {
    expect((await run(["--help"])).out).not.toContain("install-skill");
    expect((await run(["--help"], { skillDir: "/x" })).out).toContain("install-skill");
  });

  it("rejects unknown install-skill flags", async () => {
    expect(await run(["install-skill", "--nope"], { skillDir: "/x" })).toMatchObject({ code: 2 });
  });
});
