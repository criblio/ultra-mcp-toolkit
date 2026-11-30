// Skill installer: writes a skill under `~/.claude/skills/<slug>/` so
// hosts without MCP skills support (claude -p, the Agent SDK,
// Desktop-config servers, other agents) still get it on demand.
//
// Takes either a skill directory (SKILL.md plus references/, scripts/,
// ...), the same directory the server serves with the SDK's
// `loadSkills`, or a bare SKILL.md string (the original single-file
// form). `check` compares an installed copy against the bundled one,
// because an installed skill silently outlives the server version it
// was written for.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { listSkillDirFiles, type SkillDir } from "../skills/files.js";

export interface InstallSkillOpts {
  // Single-file form: the SKILL.md body. Ignored when `skill` is set.
  content?: string;
  // A skill directory (see readSkillDir). Every file is installed.
  skill?: SkillDir;
  // Directory name under `~/.claude/skills/`. Defaults to the skill's
  // name; required with `content`.
  slug?: string;
  // Overwrite an existing install. Without it an existing SKILL.md
  // aborts the install, protecting local customizations.
  force?: boolean;
  // Resolve the target path only; the caller prints the content.
  print?: boolean;
  // Compare the installed copy to the bundled one. Writes nothing.
  check?: boolean;
  // Override target dir. Production uses ~/.claude/skills/<slug>;
  // tests pass a tmpdir. Not exposed as a CLI flag.
  targetDir?: string;
}

export interface InstallSkillResult {
  // Absolute path of the installed (or would-be) SKILL.md.
  path: string;
  // "wrote" (new install), "overwrote" (force replaced an install),
  // "exists" (refused: already installed and force not set),
  // "printed" (print mode, nothing touched), "checked" (check mode).
  action: "wrote" | "overwrote" | "exists" | "printed" | "checked";
  // Relative paths written, for "wrote" / "overwrote".
  files?: string[];
  // check mode: "missing" (no SKILL.md installed), "stale" (some
  // bundled file is absent or differs), or "current".
  status?: "current" | "stale" | "missing";
  // check mode: bundled files that are absent or differ locally.
  changed?: string[];
  // check mode: installed files the bundle doesn't contain. Reported,
  // never deleted — they may be the user's own additions.
  extra?: string[];
}

interface BundledFile {
  path: string;
  bytes: Uint8Array;
}

export async function installSkill(opts: InstallSkillOpts): Promise<InstallSkillResult> {
  const files = bundledFiles(opts);
  const slug = opts.slug ?? opts.skill?.name;
  if (!slug) throw new Error("installSkill: `slug` is required when installing from `content`");

  const dir = opts.targetDir ?? path.join(os.homedir(), ".claude", "skills", slug);
  const entry = path.join(dir, "SKILL.md");

  if (opts.print) return { path: entry, action: "printed" };
  if (opts.check) return { path: entry, action: "checked", ...(await compare(dir, files)) };

  const existed = await exists(entry);
  if (existed && !opts.force) return { path: entry, action: "exists" };

  // A SkillDir can come from anywhere (skillDirFromFiles, a generated
  // skill), so check every path stays inside the install directory
  // before writing any. Writes do follow symlinks that already exist
  // inside it, which suits skills kept in a dotfiles repo.
  const root = path.resolve(dir);
  const targets = files.map((file) => {
    const target = path.resolve(root, ...file.path.split("/"));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`installSkill: ${file.path} would be written outside ${root}`);
    }
    return { file, target };
  });
  for (const { file, target } of targets) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.bytes);
  }
  return {
    path: entry,
    action: existed ? "overwrote" : "wrote",
    files: files.map((f) => f.path),
  };
}

function bundledFiles(opts: InstallSkillOpts): BundledFile[] {
  if (opts.skill) return opts.skill.files.map((f) => ({ path: f.path, bytes: f.bytes }));
  if (opts.content !== undefined) {
    return [{ path: "SKILL.md", bytes: new TextEncoder().encode(opts.content) }];
  }
  throw new Error("installSkill: pass `skill` or `content`");
}

async function compare(
  dir: string,
  files: BundledFile[],
): Promise<Pick<InstallSkillResult, "status" | "changed" | "extra">> {
  const changed: string[] = [];
  for (const file of files) {
    let local: Buffer;
    try {
      local = await fs.readFile(path.join(dir, ...file.path.split("/")));
    } catch {
      changed.push(file.path);
      continue;
    }
    if (!local.equals(file.bytes)) changed.push(file.path);
  }

  let installed: string[] = [];
  try {
    installed = await listSkillDirFiles(dir);
  } catch {
    // No install directory at all — every bundled file is "changed".
  }
  const bundled = new Set(files.map((f) => f.path));
  const extra = installed.filter((p) => !bundled.has(p)).sort();

  const status = !(await exists(path.join(dir, "SKILL.md")))
    ? "missing"
    : changed.length > 0
      ? "stale"
      : "current";
  return { status, changed, extra };
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
