import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import {
  resolveSafePath,
  verifyResolvedRealpath,
  verifyRealTarget,
  isProtectedPath,
} from "./safe-path.js";

let wd: string;

beforeEach(async () => {
  wd = await fs.mkdtemp(path.join(os.tmpdir(), "safe-path-test-"));
});

afterEach(async () => {
  await fs.rm(wd, { recursive: true, force: true });
});

describe("resolveSafePath", () => {
  it("accepts a simple relative path", () => {
    const r = resolveSafePath(wd, "src/foo.ts");
    expect(r.safe).toBe(true);
    expect(r.resolved).toBe(path.join(wd, "src/foo.ts"));
  });

  it("rejects an absolute path", () => {
    const r = resolveSafePath(wd, "/etc/passwd");
    expect(r.safe).toBe(false);
    expect(r.reason).toMatch(/absolute/i);
  });

  it("rejects ../ traversal that escapes the working dir", () => {
    expect(resolveSafePath(wd, "../etc/passwd").safe).toBe(false);
    expect(resolveSafePath(wd, "../../etc/passwd").safe).toBe(false);
    expect(resolveSafePath(wd, "a/../../etc/passwd").safe).toBe(false);
  });

  it("rejects ../ even when it cancels out (defense in depth)", () => {
    const r = resolveSafePath(wd, "foo/../../bar");
    expect(r.safe).toBe(false);
  });

  it("rejects the empty string", () => {
    expect(resolveSafePath(wd, "").safe).toBe(false);
  });

  it("rejects a path that resolves to the working dir itself", () => {
    expect(resolveSafePath(wd, ".").safe).toBe(false);
  });

  it("rejects protected paths at the root", () => {
    expect(resolveSafePath(wd, ".env").safe).toBe(false);
    expect(resolveSafePath(wd, ".env.local").safe).toBe(false);
    expect(resolveSafePath(wd, "package-lock.json").safe).toBe(false);
  });

  it("rejects protected paths nested inside the tree", () => {
    expect(resolveSafePath(wd, ".github/workflows/anything.yml").safe).toBe(false);
    expect(resolveSafePath(wd, "scripts/agents/src/foo.ts").safe).toBe(false);
    expect(resolveSafePath(wd, "some/dir/.env").safe).toBe(false);
    expect(resolveSafePath(wd, "a/b/credentials.json").safe).toBe(false);
  });

  it("allows non-protected paths in non-protected dirs", () => {
    expect(resolveSafePath(wd, "src/index.ts").safe).toBe(true);
    expect(resolveSafePath(wd, "docs/README.md").safe).toBe(true);
    expect(resolveSafePath(wd, "tests/foo.test.ts").safe).toBe(true);
  });

  it("honors caller-supplied extraProtected patterns", () => {
    const opts = { extraProtected: [/^private$/i] };
    expect(resolveSafePath(wd, "private/notes.md", opts).safe).toBe(false);
    expect(resolveSafePath(wd, "private/notes.md").safe).toBe(true);
  });

  it("honors caller-supplied allowlist to override a default protected match", () => {
    // .npmrc is protected by default; allowlist a specific safe location.
    const opts = { allowlist: [/^config\/\.npmrc$/] };
    expect(resolveSafePath(wd, "config/.npmrc", opts).safe).toBe(true);
    expect(resolveSafePath(wd, "elsewhere/.npmrc", opts).safe).toBe(false);
  });

  it("supports fully replacing the default protected list", () => {
    const opts = { replaceProtected: [/^only-this$/] };
    expect(resolveSafePath(wd, ".env", opts).safe).toBe(true);
    expect(resolveSafePath(wd, "only-this/x", opts).safe).toBe(false);
  });
});

describe("verifyResolvedRealpath", () => {
  it("passes when realpath resolves inside workingDir", async () => {
    const target = path.join(wd, "allowed.txt");
    await fs.writeFile(target, "hi", "utf-8");
    const r = await verifyResolvedRealpath(wd, target);
    expect(r.safe).toBe(true);
  });

  it("rejects a symlink whose target is outside workingDir", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "safe-path-outside-"));
    const outsideTarget = path.join(outside, "secret.txt");
    await fs.writeFile(outsideTarget, "top secret", "utf-8");
    try {
      const linkPath = path.join(wd, "shortcut.txt");
      await fs.symlink(outsideTarget, linkPath);
      const r = await verifyResolvedRealpath(wd, linkPath);
      expect(r.safe).toBe(false);
      expect(r.reason).toMatch(/symlink/i);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects a symlink whose target is a protected path inside workingDir", async () => {
    const protectedTarget = path.join(wd, ".env");
    await fs.writeFile(protectedTarget, "SECRET=1", "utf-8");
    const link = path.join(wd, "config.txt");
    await fs.symlink(protectedTarget, link);
    const r = await verifyResolvedRealpath(wd, link);
    expect(r.safe).toBe(false);
  });

  it("returns safe=true for a non-existent path (nothing to symlink yet)", async () => {
    const ghost = path.join(wd, "does-not-exist.txt");
    const r = await verifyResolvedRealpath(wd, ghost);
    expect(r.safe).toBe(true);
  });
});

describe("verifyRealTarget", () => {
  let outside: string;
  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "safe-path-outside-"));
  });
  afterEach(async () => {
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("passes a path that doesn't exist yet, under real directories", async () => {
    await fs.mkdir(path.join(wd, "src"));
    const r = await verifyRealTarget(wd, path.join(wd, "src/new/deep.ts"));
    expect(r.safe).toBe(true);
    expect(r.resolved).toBe(path.join(await fs.realpath(wd), "src/new/deep.ts"));
  });

  it("rejects a new path under a directory symlinked outside", async () => {
    await fs.symlink(outside, path.join(wd, "link"));
    const r = await verifyRealTarget(wd, path.join(wd, "link/new/deep.ts"));
    expect(r.safe).toBe(false);
    expect(r.reason).toMatch(/outside working directory/);
  });

  it("rejects a dangling symlink, whose target can't be checked", async () => {
    await fs.symlink(path.join(outside, "not-yet"), path.join(wd, "dangling.ts"));
    const r = await verifyRealTarget(wd, path.join(wd, "dangling.ts"));
    expect(r.safe).toBe(false);
    expect(r.reason).toMatch(/dangling symlink/);
  });

  it("rejects a symlink that lands on a protected path inside workingDir", async () => {
    await fs.mkdir(path.join(wd, ".github"));
    await fs.symlink(path.join(wd, ".github"), path.join(wd, "ci"));
    const r = await verifyRealTarget(wd, path.join(wd, "ci/workflows/x.yml"));
    expect(r.safe).toBe(false);
    expect(r.reason).toMatch(/protected/);
  });

  it("passes a symlink that stays inside workingDir, resolving to the target", async () => {
    await fs.mkdir(path.join(wd, "real"));
    await fs.symlink(path.join(wd, "real"), path.join(wd, "alias"));
    const r = await verifyRealTarget(wd, path.join(wd, "alias/x.ts"));
    expect(r.safe).toBe(true);
    expect(r.resolved).toBe(path.join(await fs.realpath(wd), "real/x.ts"));
  });
});

describe("isProtectedPath", () => {
  it("matches protected basenames", () => {
    expect(isProtectedPath(".env")).toBe(true);
    expect(isProtectedPath("id_rsa")).toBe(true);
    expect(isProtectedPath("package-lock.json")).toBe(true);
  });

  it("matches protected directory segments", () => {
    expect(isProtectedPath(".github/workflows/foo.yml")).toBe(true);
    expect(isProtectedPath("scripts/agents/bug-fix.ts")).toBe(true);
    expect(isProtectedPath("a/b/.git/HEAD")).toBe(true);
  });

  it("lets ordinary paths through", () => {
    expect(isProtectedPath("src/index.ts")).toBe(false);
    expect(isProtectedPath("README.md")).toBe(false);
    expect(isProtectedPath("tests/foo.test.ts")).toBe(false);
  });

  it("matches the env/key/secrets patterns case-insensitively", () => {
    expect(isProtectedPath("Secrets.txt")).toBe(true);
    expect(isProtectedPath("CREDENTIALS")).toBe(true);
    expect(isProtectedPath("my.PEM")).toBe(true);
  });

  it("honors options.extraProtected", () => {
    expect(isProtectedPath("docs/internal.md", { extraProtected: [/^docs$/] })).toBe(true);
    expect(isProtectedPath("docs/internal.md")).toBe(false);
  });
});
