import * as path from "path";
import * as fs from "fs/promises";

/**
 * Single source of truth for "is this path safe for an agent to touch."
 *
 * Used by tools, validators, and any safety checker so every layer agrees on
 * the path policy. If you find yourself adding a new write surface and
 * bypassing this module, stop and route through it instead.
 */

/**
 * Default path patterns an agent must never read, write, stage, or commit.
 *
 * Match semantics: each entry is tested against (1) the basename and
 * (2) any path segment of the relative POSIX path. So ".env.local" matches
 * the .env.* pattern, and ".github/workflows/foo.yml" matches /^\.github$/i
 * via its second segment.
 *
 * Callers can extend or replace this list via `SafePathOptions`.
 */
export const DEFAULT_PROTECTED_PATH_PATTERNS: readonly RegExp[] = [
  // Secrets / credentials
  /^\.env$/i,
  /^\.env\..*/i,
  /credentials/i,
  /secrets?/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /^\.ssh$/i,
  /^\.aws$/i,
  /^\.npmrc$/i,
  /^\.gitconfig$/i,

  // CI/CD — the agent must not be able to grant itself more permissions or
  // disable safety checks by editing the workflows that govern it.
  /^\.github$/i,

  // Dependency manifests / lockfiles — package upgrades go through Dependabot,
  // not an autonomous agent.
  /^package-lock\.json$/i,
  /^npm-shrinkwrap\.json$/i,
  /^yarn\.lock$/i,
  /^pnpm-lock\.yaml$/i,
  /^bun\.lockb$/i,

  // The agent's own code. Letting the agent rewrite its safety layer or
  // tools would defeat every other control here.
  /^scripts$/i,

  // VCS internals
  /^\.git$/i,
];

export interface SafePathOptions {
  /** Additional patterns to treat as protected, on top of the defaults. */
  extraProtected?: readonly RegExp[];
  /**
   * Replace the default protected list entirely. When set, `extraProtected`
   * is appended to this list instead of to the defaults.
   */
  replaceProtected?: readonly RegExp[];
  /**
   * Glob-style overrides — relative POSIX paths matching any of these regexes
   * are allowed through even if they also match a protected pattern.
   */
  allowlist?: readonly RegExp[];
}

export interface PathDecision {
  safe: boolean;
  /** The absolute resolved path, only set when safe. */
  resolved?: string;
  /** Human-readable reason; populated on rejection. */
  reason?: string;
}

function protectedListFor(options?: SafePathOptions): readonly RegExp[] {
  const base = options?.replaceProtected ?? DEFAULT_PROTECTED_PATH_PATTERNS;
  if (options?.extraProtected && options.extraProtected.length > 0) {
    return [...base, ...options.extraProtected];
  }
  return base;
}

/**
 * Resolve a user-supplied path inside `workingDir` and validate it. Rejects:
 *   - absolute paths
 *   - paths containing `..` segments
 *   - paths that, after resolution, escape `workingDir`
 *   - paths matching the active protected pattern list (unless allowlisted)
 *
 * Symlinks are checked separately via `verifyResolvedRealpath` once the file
 * exists — call that from `readFile`/`writeFile` after this returns.
 */
export function resolveSafePath(
  workingDir: string,
  requested: string,
  options?: SafePathOptions,
): PathDecision {
  if (typeof requested !== "string" || requested.length === 0) {
    return { safe: false, reason: "Path must be a non-empty string" };
  }

  if (path.isAbsolute(requested)) {
    return { safe: false, reason: `Absolute paths are not permitted: ${requested}` };
  }

  const normalized = path.normalize(requested);
  const segments = normalized.split(path.sep);
  if (segments.some((s) => s === "..")) {
    return { safe: false, reason: `Path escapes working directory: ${requested}` };
  }

  const resolved = path.resolve(workingDir, normalized);
  const resolvedRel = path.relative(workingDir, resolved);
  if (resolvedRel === "" || resolvedRel.startsWith("..") || path.isAbsolute(resolvedRel)) {
    if (resolvedRel === "") {
      return { safe: false, reason: "Path resolves to the working directory itself" };
    }
    return {
      safe: false,
      reason: `Path escapes working directory: ${requested}`,
    };
  }

  if (isProtectedPath(resolvedRel, options)) {
    return {
      safe: false,
      reason: `Path is protected from agent modification: ${resolvedRel}`,
    };
  }

  return { safe: true, resolved };
}

/**
 * After a file is resolved, verify its realpath stays inside `workingDir`.
 * Catches symlinks the agent or attacker might have planted that point at
 * `/etc/passwd`, `~/.ssh/id_rsa`, etc.
 *
 * Call AFTER `resolveSafePath`, only on paths that exist on disk. Missing
 * files (e.g. on first-write) are considered safe — there's nothing to
 * symlink-attack yet.
 */
export async function verifyResolvedRealpath(
  workingDir: string,
  resolvedAbs: string,
  options?: SafePathOptions,
): Promise<PathDecision> {
  let real: string;
  try {
    real = await fs.realpath(resolvedAbs);
  } catch {
    return { safe: true, resolved: resolvedAbs };
  }
  const realRoot = await fs.realpath(workingDir).catch(() => workingDir);
  const rel = path.relative(realRoot, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return {
      safe: false,
      reason: `Path resolves outside working directory via symlink: ${resolvedAbs} -> ${real}`,
    };
  }
  if (isProtectedPath(rel, options)) {
    return {
      safe: false,
      reason: `Symlink target is protected: ${resolvedAbs} -> ${real}`,
    };
  }
  return { safe: true, resolved: real };
}

/**
 * Where a path really leads once symlinks are followed, whether or not it
 * exists yet, and whether that is inside `workingDir` and unprotected.
 *
 * `verifyResolvedRealpath` passes a path that doesn't exist, but a write
 * creates it by following every symlink on the way: through a symlinked
 * file, through a symlinked directory into new subdirectories, or through
 * a dangling symlink to wherever it points. So this resolves the deepest
 * part of the path that exists and appends the rest, and refuses a
 * dangling symlink outright, since its target can't be checked.
 *
 * Call AFTER `resolveSafePath`, before writing, or before reporting on a
 * path that may not exist. On success `resolved` is the real target.
 */
export async function verifyRealTarget(
  workingDir: string,
  resolvedAbs: string,
  options?: SafePathOptions,
): Promise<PathDecision> {
  let existing = resolvedAbs;
  const created: string[] = [];
  while (!(await fs.lstat(existing).catch(() => null))) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    created.unshift(path.basename(existing));
    existing = parent;
  }
  let real: string;
  try {
    real = await fs.realpath(existing);
  } catch {
    return { safe: false, reason: `Path runs through a dangling symlink: ${existing}` };
  }
  const target = path.join(real, ...created);
  const realRoot = await fs.realpath(workingDir).catch(() => workingDir);
  const rel = path.relative(realRoot, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return {
      safe: false,
      reason: `Path resolves outside working directory via symlink: ${resolvedAbs} -> ${target}`,
    };
  }
  if (isProtectedPath(rel, options)) {
    return { safe: false, reason: `Symlink target is protected: ${resolvedAbs} -> ${target}` };
  }
  return { safe: true, resolved: target };
}

/**
 * Pure pattern check — does a relative POSIX-style path match any protected
 * pattern? Exposed so callers can validate paths from PR file lists or
 * similar without going through filesystem resolution.
 */
export function isProtectedPath(relPath: string, options?: SafePathOptions): boolean {
  const posix = relPath.split(path.sep).join("/");

  const allowlist = options?.allowlist;
  if (allowlist && allowlist.some((p) => p.test(posix))) {
    return false;
  }

  const segments = posix.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] ?? "";
  const patterns = protectedListFor(options);

  for (const pattern of patterns) {
    if (pattern.test(basename)) return true;
    for (const seg of segments) {
      if (pattern.test(seg)) return true;
    }
  }
  return false;
}
