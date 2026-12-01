// `--select` projection: keep only the named paths of a JSON value so
// the agent reads the fields it asked for, not the whole summary (or
// the whole ref file with `--select-from=ref`). It's the "filter data
// in code before it reaches the model" step, without depending on jq.
//
// Paths are dot-separated keys. An array along the way is mapped, so
// `issues.key` on `{issues: [{key, ...}, ...]}` keeps every issue's
// key. The result keeps the input's shape; paths that match nothing
// are dropped.

export function parseSelectPaths(raw: string | readonly string[]): string[][] {
  const list = typeof raw === "string" ? [raw] : raw;
  return list
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => s.split(".").filter((seg) => seg.length > 0));
}

// Returns undefined when no path matched.
export function selectPaths(value: unknown, paths: readonly string[][]): unknown {
  if (paths.some((p) => p.length === 0)) return value;
  if (Array.isArray(value)) {
    const items = value.map((v) => selectPaths(v, paths)).filter((v) => v !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (value === null || typeof value !== "object") return undefined;

  const byHead = new Map<string, string[][]>();
  for (const [head, ...rest] of paths) {
    const tails = byHead.get(head) ?? [];
    tails.push(rest);
    byHead.set(head, tails);
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [head, tails] of byHead) {
    if (!Object.prototype.hasOwnProperty.call(record, head)) continue;
    const picked = selectPaths(record[head], tails);
    if (picked !== undefined) out[head] = picked;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// For the "matched nothing" hint: the keys an agent could have used,
// looking through a top-level array to its first element.
export function topLevelKeys(value: unknown): string[] {
  const sample = Array.isArray(value) ? value[0] : value;
  return sample !== null && typeof sample === "object" && !Array.isArray(sample)
    ? Object.keys(sample)
    : [];
}
