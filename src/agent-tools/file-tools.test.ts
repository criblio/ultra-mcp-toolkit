import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import type { Tool } from "ai";
import { createFileTools } from "./file-tools.js";

let wd: string;
let tools: ReturnType<typeof createFileTools>;

beforeEach(async () => {
  wd = await fs.mkdtemp(path.join(os.tmpdir(), "file-tools-test-"));
  tools = createFileTools(wd);
});

afterEach(async () => {
  await fs.rm(wd, { recursive: true, force: true });
});

async function run<T = unknown>(t: Tool, args: unknown): Promise<T> {
  if (!t.execute) throw new Error("tool has no execute");
  return (await t.execute(args, {
    toolCallId: "t",
    messages: [],
    abortSignal: undefined,
  })) as T;
}

describe("readFile", () => {
  it("reads an ordinary file", async () => {
    await fs.writeFile(path.join(wd, "hello.txt"), "world", "utf-8");
    const r = await run<{ success: boolean; content?: string }>(tools.readFile as Tool, {
      filePath: "hello.txt",
    });
    expect(r.success).toBe(true);
    expect(r.content).toBe("world");
  });

  it("refuses absolute paths", async () => {
    const r = await run<{ success: boolean; error?: string }>(tools.readFile as Tool, {
      filePath: "/etc/passwd",
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/absolute/i);
  });

  it("refuses ../ traversal", async () => {
    const r = await run<{ success: boolean }>(tools.readFile as Tool, {
      filePath: "../../../etc/passwd",
    });
    expect(r.success).toBe(false);
  });

  it("refuses protected files (.env, lockfiles, .github)", async () => {
    expect(
      (await run<{ success: boolean }>(tools.readFile as Tool, { filePath: ".env" })).success,
    ).toBe(false);
    expect(
      (
        await run<{ success: boolean }>(tools.readFile as Tool, {
          filePath: "package-lock.json",
        })
      ).success,
    ).toBe(false);
    expect(
      (
        await run<{ success: boolean }>(tools.readFile as Tool, {
          filePath: ".github/workflows/foo.yml",
        })
      ).success,
    ).toBe(false);
  });

  it("refuses a symlink pointing outside the working dir", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "file-tools-outside-"));
    try {
      const outsideTarget = path.join(outside, "secret");
      await fs.writeFile(outsideTarget, "NOPE", "utf-8");
      await fs.symlink(outsideTarget, path.join(wd, "shortcut.txt"));
      const r = await run<{ success: boolean }>(tools.readFile as Tool, {
        filePath: "shortcut.txt",
      });
      expect(r.success).toBe(false);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses oversized files", async () => {
    const big = Buffer.alloc(1024 * 1024 + 1, "a");
    await fs.writeFile(path.join(wd, "big.bin"), big);
    const r = await run<{ success: boolean; error?: string }>(tools.readFile as Tool, {
      filePath: "big.bin",
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/too large/i);
  });

  it("honors a custom maxReadBytes", async () => {
    const small = createFileTools(wd, { maxReadBytes: 4 });
    await fs.writeFile(path.join(wd, "five.txt"), "hello", "utf-8");
    const r = await run<{ success: boolean; error?: string }>(small.readFile as Tool, {
      filePath: "five.txt",
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/too large/i);
  });
});

describe("writeFile", () => {
  it("writes an ordinary file and reports proposedChange", async () => {
    const r = await run<{ success: boolean; proposedChange?: unknown }>(
      tools.writeFile as Tool,
      { filePath: "src/new.ts", content: "export const x = 1;" },
    );
    expect(r.success).toBe(true);
    expect(r.proposedChange).toBeDefined();
    const written = await fs.readFile(path.join(wd, "src/new.ts"), "utf-8");
    expect(written).toBe("export const x = 1;");
  });

  it("refuses to write to .env", async () => {
    const r = await run<{ success: boolean }>(tools.writeFile as Tool, {
      filePath: ".env",
      content: "X=1",
    });
    expect(r.success).toBe(false);
  });

  it("refuses to write to .github/workflows", async () => {
    const r = await run<{ success: boolean }>(tools.writeFile as Tool, {
      filePath: ".github/workflows/x.yml",
      content: "on: push",
    });
    expect(r.success).toBe(false);
  });

  it("refuses to write a lockfile", async () => {
    expect(
      (
        await run<{ success: boolean }>(tools.writeFile as Tool, {
          filePath: "package-lock.json",
          content: "{}",
        })
      ).success,
    ).toBe(false);
    expect(
      (
        await run<{ success: boolean }>(tools.writeFile as Tool, {
          filePath: "yarn.lock",
          content: "",
        })
      ).success,
    ).toBe(false);
  });

  it("honors caller-supplied extra protected paths", async () => {
    const strict = createFileTools(wd, {
      safePathOptions: { extraProtected: [/^src$/] },
    });
    const r = await run<{ success: boolean }>(strict.writeFile as Tool, {
      filePath: "src/sneaky.ts",
      content: "// nope",
    });
    expect(r.success).toBe(false);
  });
});

// A branch or a planted file can carry symlinks. None may take a tool
// outside the working dir, including onto paths that don't exist yet.
describe("symlinks", () => {
  let outside: string;
  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "file-tools-outside-"));
    await fs.writeFile(path.join(outside, "victim.txt"), "original", "utf-8");
    await fs.mkdir(path.join(wd, "src"));
  });
  afterEach(async () => {
    await fs.rm(outside, { recursive: true, force: true });
  });

  const write = (filePath: string) =>
    run<{ success: boolean; error?: string }>(tools.writeFile as Tool, { filePath, content: "PWNED" });

  it("won't write through a symlinked file", async () => {
    await fs.symlink(path.join(outside, "victim.txt"), path.join(wd, "src/link.ts"));
    expect((await write("src/link.ts")).success).toBe(false);
    expect(await fs.readFile(path.join(outside, "victim.txt"), "utf-8")).toBe("original");
  });

  it("won't create directories under a symlinked directory", async () => {
    await fs.symlink(outside, path.join(wd, "src/dir"));
    expect((await write("src/dir/new/deep.ts")).success).toBe(false);
    await expect(fs.stat(path.join(outside, "new"))).rejects.toThrow();
  });

  it("won't write through a dangling symlink", async () => {
    await fs.symlink(path.join(outside, "created.txt"), path.join(wd, "src/dangling.ts"));
    const r = await write("src/dangling.ts");
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/dangling symlink/);
    await expect(fs.stat(path.join(outside, "created.txt"))).rejects.toThrow();
  });

  it("still writes through a symlink that stays inside the working dir", async () => {
    await fs.mkdir(path.join(wd, "src/real"));
    await fs.symlink(path.join(wd, "src/real"), path.join(wd, "src/alias"));
    expect((await write("src/alias/new/ok.ts")).success).toBe(true);
    expect(await fs.readFile(path.join(wd, "src/real/new/ok.ts"), "utf-8")).toBe("PWNED");
  });

  it("won't list a directory symlinked outside", async () => {
    await fs.symlink(outside, path.join(wd, "src/dir"));
    const r = await run<{ success: boolean; files: string[] }>(tools.listFiles as Tool, {
      dirPath: "src/dir",
      recursive: false,
    });
    expect(r.success).toBe(false);
    expect(r.files).toEqual([]);
  });

  it("won't report on files outside through a symlinked directory", async () => {
    await fs.symlink(outside, path.join(wd, "src/dir"));
    const r = await run<{ success: boolean; exists: boolean }>(tools.fileExists as Tool, {
      filePath: "src/dir/victim.txt",
    });
    expect(r.success).toBe(false);
    expect(r.exists).toBe(false);
  });
});

describe("listFiles", () => {
  it("lists files in the working dir", async () => {
    await fs.writeFile(path.join(wd, "a.txt"), "x");
    await fs.writeFile(path.join(wd, "b.txt"), "x");
    const r = await run<{ success: boolean; files: string[] }>(tools.listFiles as Tool, {
      dirPath: ".",
      recursive: false,
    });
    expect(r.success).toBe(true);
    expect(r.files.sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("skips protected paths when walking recursively", async () => {
    await fs.mkdir(path.join(wd, ".github/workflows"), { recursive: true });
    await fs.writeFile(path.join(wd, ".github/workflows/secret.yml"), "x");
    await fs.writeFile(path.join(wd, "normal.txt"), "x");
    const r = await run<{ files: string[] }>(tools.listFiles as Tool, {
      dirPath: ".",
      recursive: true,
    });
    expect(r.files).toContain("normal.txt");
    expect(r.files.join("|")).not.toMatch(/workflows/);
  });

  it("refuses to list a protected directory directly", async () => {
    await fs.mkdir(path.join(wd, ".github"), { recursive: true });
    const r = await run<{ success: boolean }>(tools.listFiles as Tool, {
      dirPath: ".github",
      recursive: false,
    });
    expect(r.success).toBe(false);
  });
});

describe("fileExists", () => {
  it("reports a file exists", async () => {
    await fs.writeFile(path.join(wd, "yes.txt"), "x");
    const r = await run<{ exists: boolean; isFile: boolean }>(tools.fileExists as Tool, {
      filePath: "yes.txt",
    });
    expect(r.exists).toBe(true);
    expect(r.isFile).toBe(true);
  });

  it("reports a non-existent file as exists=false", async () => {
    const r = await run<{ exists: boolean; success: boolean }>(tools.fileExists as Tool, {
      filePath: "ghost.txt",
    });
    expect(r.success).toBe(true);
    expect(r.exists).toBe(false);
  });

  it("refuses to probe a protected path", async () => {
    const r = await run<{ success: boolean }>(tools.fileExists as Tool, {
      filePath: ".env",
    });
    expect(r.success).toBe(false);
  });
});
