// Load Agent Skills (a directory with SKILL.md plus optional
// references/, scripts/, ...) into memory, once, at server boot.
//
// The same loaded `Skill` feeds every surface: the MCP skills
// extension (`registerSkills`), the CLI's `install-skill` fallback for
// hosts without MCP skills support, and the drift check that keeps
// skill examples honest against the manifest. One source directory,
// so the served copy and the installed copy can't diverge.

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { FrontmatterError, parseFrontmatter, type FrontmatterValue } from "./frontmatter.js";

export interface SkillFile {
  // Path relative to the skill root, `/`-separated. "SKILL.md" for
  // the entry point.
  path: string;
  bytes: Uint8Array;
  // Byte length of `bytes`.
  size: number;
  // `sha256:<64 lowercase hex>` over the raw bytes — the format the
  // skills extension's resource manifest requires.
  digest: string;
  mimeType: string;
  // True when the file is served as `text` in resources/read; false
  // means base64 `blob`.
  isText: boolean;
}

export interface Skill {
  name: string;
  description: string;
  // Every frontmatter field, as parsed. Forwarded verbatim to hosts.
  frontmatter: Record<string, FrontmatterValue>;
  // Sorted by path, with SKILL.md first.
  files: readonly SkillFile[];
}

export class SkillLoadError extends Error {
  constructor(message: string, readonly skillPath: string) {
    super(`${skillPath}: ${message}`);
    this.name = "SkillLoadError";
  }
}

// Agent Skills naming rule: 1-64 chars of lowercase letters, digits,
// and single hyphens, not starting or ending with a hyphen.
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
// Skills-extension per-skill ceilings (spec: SHOULD NOT exceed).
const MAX_FILES = 512;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const TEXT_TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/x-typescript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".sql": "application/sql",
  ".toml": "application/toml",
};

const BINARY_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};

function classify(filePath: string): { mimeType: string; isText: boolean } {
  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext in TEXT_TYPES) return { mimeType: TEXT_TYPES[ext], isText: true };
  if (ext in BINARY_TYPES) return { mimeType: BINARY_TYPES[ext], isText: false };
  return { mimeType: "application/octet-stream", isText: false };
}

function toSkillFile(filePath: string, bytes: Uint8Array): SkillFile {
  const { mimeType, isText } = classify(filePath);
  return {
    path: filePath,
    bytes,
    size: bytes.byteLength,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    mimeType,
    isText,
  };
}

// Build a Skill from in-memory files keyed by relative path. Useful
// for tests and for servers that generate a skill at build time
// rather than shipping a directory.
export function skillFromFiles(
  files: Record<string, string | Uint8Array>,
  opts: { label?: string } = {},
): Skill {
  const label = opts.label ?? "<in-memory skill>";
  const entries = Object.entries(files).map(([p, content]) => {
    const normalized = normalizeRelPath(p, label);
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    return toSkillFile(normalized, bytes);
  });
  return buildSkill(entries, label);
}

// Load one skill from `dir`. The directory name must equal the
// frontmatter `name` (Agent Skills rule, and what keeps the skill's
// URI and its name in agreement).
export async function loadSkill(dir: string): Promise<Skill> {
  const root = path.resolve(dir);
  const relPaths = await listSkillDirFiles(root);
  const entries = await Promise.all(
    relPaths.map(async (rel) => toSkillFile(rel, await fs.readFile(path.join(root, ...rel.split("/"))))),
  );
  const skill = buildSkill(entries, root);
  if (path.basename(root) !== skill.name) {
    throw new SkillLoadError(
      `directory name "${path.basename(root)}" must match frontmatter name "${skill.name}"`,
      root,
    );
  }
  return skill;
}

// Load every immediate subdirectory of `rootDir` that contains a
// SKILL.md. Subdirectories without one are ignored, so a skills root
// can hold shared assets.
export async function loadSkills(rootDir: string): Promise<Skill[]> {
  const root = path.resolve(rootDir);
  const dirents = await fs.readdir(root, { withFileTypes: true });
  const dirs = dirents
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
  const skills: Skill[] = [];
  for (const name of dirs) {
    const dir = path.join(root, name);
    try {
      await fs.access(path.join(dir, "SKILL.md"));
    } catch {
      continue;
    }
    skills.push(await loadSkill(dir));
  }
  return skills;
}

// Text of a skill file, or undefined if absent or binary.
export function skillFileText(skill: Skill, filePath: string): string | undefined {
  const file = skill.files.find((f) => f.path === filePath);
  if (!file || !file.isText) return undefined;
  return new TextDecoder().decode(file.bytes);
}

function buildSkill(files: SkillFile[], label: string): Skill {
  const entry = files.find((f) => f.path === "SKILL.md");
  if (!entry) throw new SkillLoadError("missing SKILL.md", label);

  let frontmatter: Record<string, FrontmatterValue>;
  try {
    frontmatter = parseFrontmatter(new TextDecoder().decode(entry.bytes)).data;
  } catch (err) {
    if (err instanceof FrontmatterError) {
      throw new SkillLoadError(`SKILL.md frontmatter: ${err.message}`, label);
    }
    throw err;
  }

  const { name, description } = frontmatter;
  if (typeof name !== "string" || name.length > MAX_NAME || !NAME_RE.test(name)) {
    throw new SkillLoadError(
      `frontmatter name must be 1-${MAX_NAME} lowercase letters, digits, and single hyphens (got ${JSON.stringify(name)})`,
      label,
    );
  }
  if (typeof description !== "string" || description.trim() === "") {
    throw new SkillLoadError("frontmatter description is required", label);
  }
  if (description.length > MAX_DESCRIPTION) {
    throw new SkillLoadError(
      `frontmatter description is ${description.length} chars; the limit is ${MAX_DESCRIPTION}`,
      label,
    );
  }

  if (files.length > MAX_FILES) {
    throw new SkillLoadError(`${files.length} files exceeds the ${MAX_FILES}-file limit`, label);
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > MAX_TOTAL_BYTES) {
    throw new SkillLoadError(`${total} bytes exceeds the ${MAX_TOTAL_BYTES}-byte limit`, label);
  }

  const sorted = [...files].sort((a, b) => {
    if (a.path === "SKILL.md") return -1;
    if (b.path === "SKILL.md") return 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return { name, description, frontmatter, files: sorted };
}

// Relative `/`-separated paths of the files a skill directory ships.
// Dotfiles (.DS_Store, .gitkeep) never ship; symlinks are skipped so
// a skill can't serve files from outside its own directory. Shared
// with the installer so `--check` sees the same file set.
export async function listSkillDirFiles(root: string): Promise<string[]> {
  return walk(path.resolve(root), "");
}

async function walk(root: string, rel: string): Promise<string[]> {
  const dirents = await fs.readdir(path.join(root, ...rel.split("/").filter(Boolean)), {
    withFileTypes: true,
  });
  const out: string[] = [];
  for (const d of dirents) {
    if (d.name.startsWith(".")) continue;
    const childRel = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...(await walk(root, childRel)));
    else if (d.isFile()) out.push(childRel);
  }
  return out;
}

function normalizeRelPath(p: string, label: string): string {
  const normalized = path.posix.normalize(p.replace(/\\/g, "/"));
  if (normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)) {
    throw new SkillLoadError(`file path escapes the skill root: ${p}`, label);
  }
  return normalized;
}
