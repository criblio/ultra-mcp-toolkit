// A skill directory read from disk: SKILL.md plus references/, scripts/,
// and so on.
//
// Serving the skill over MCP is the SDK's job: `loadSkills(dir)` from
// `@modelcontextprotocol/server/ext/skills/node`, attached to each
// McpServer in the server factory, validates the frontmatter and builds
// the digested manifest. This module only reads the same directory for
// the two things the SDK doesn't do: installing it into
// ~/.claude/skills for hosts that can't load skills over MCP, and
// checking its CLI examples against the manifest (drift.ts).

import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface SkillDirFile {
  // Relative to the skill root, `/`-separated.
  path: string;
  bytes: Uint8Array;
}

export interface SkillDir {
  // The directory name, which the Agent Skills spec requires to equal
  // the frontmatter `name`.
  name: string;
  // Sorted by path, SKILL.md first.
  files: SkillDirFile[];
}

const TEXT_EXTENSIONS = new Set([
  ".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".csv", ".html", ".xml",
  ".js", ".mjs", ".cjs", ".ts", ".py", ".sh", ".bash", ".sql", ".toml",
]);

export function isTextPath(filePath: string): boolean {
  return TEXT_EXTENSIONS.has(path.posix.extname(filePath).toLowerCase());
}

export async function readSkillDir(dir: string): Promise<SkillDir> {
  const root = path.resolve(dir);
  const rels = await listSkillDirFiles(root);
  if (!rels.includes("SKILL.md")) throw new Error(`${root}: missing SKILL.md`);
  const files = await Promise.all(
    rels.map(async (rel) => ({ path: rel, bytes: await fs.readFile(path.join(root, ...rel.split("/"))) })),
  );
  return { name: path.basename(root), files: sortFiles(files) };
}

// For tests and generated skills. Paths are normalized; one that would
// leave the skill root is refused.
export function skillDirFromFiles(name: string, files: Record<string, string | Uint8Array>): SkillDir {
  return {
    name,
    files: sortFiles(
      Object.entries(files).map(([p, content]) => ({
        path: containedPath(p),
        bytes: typeof content === "string" ? new TextEncoder().encode(content) : content,
      })),
    ),
  };
}

export function skillText(skill: SkillDir, filePath: string): string | undefined {
  const file = skill.files.find((f) => f.path === filePath);
  return file && isTextPath(file.path) ? new TextDecoder().decode(file.bytes) : undefined;
}

// Relative paths of the files a skill directory ships. Dotfiles
// (.DS_Store, .gitkeep) never ship; symlinks are skipped so a skill
// can't pull in files from outside its directory. The installer's
// --check uses the same list.
export async function listSkillDirFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    const dirents = await fs.readdir(path.join(root, ...rel.split("/").filter(Boolean)), { withFileTypes: true });
    for (const d of dirents) {
      if (d.name.startsWith(".")) continue;
      const child = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await walk(child);
      else if (d.isFile()) out.push(child);
    }
  }
  await walk("");
  return out;
}

function containedPath(p: string): string {
  const normalized = path.posix.normalize(p.replace(/\\/g, "/"));
  if (normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new Error(`skill file path escapes the skill root: ${p}`);
  }
  return normalized;
}

function sortFiles(files: SkillDirFile[]): SkillDirFile[] {
  return [...files].sort((a, b) => {
    if (a.path === "SKILL.md") return -1;
    if (b.path === "SKILL.md") return 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}
