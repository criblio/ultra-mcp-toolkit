# Shipping a skill with your server

Keep one skill directory in your repo. That one directory is:
- served to hosts over the MCP skills extension, by the SDK;
- installed by `<server>-cli install-skill` for hosts that can't load skills over MCP;
- checked against your manifest in CI.

## Why skills, and what to put in them

| Where | Context cost | Holds |
|---|---|---|
| Tool schemas | Every conversation | The call surface |
| Skill `name` + `description` | Every conversation, ~50-100 tokens | When to reach for the skill |
| Skill body and `references/` | Only when used | How to do the task well |

Put knowledge that saves calls or output tokens in skills:

- Recipes for multi-step tasks, such as looking up an id and then mutating.
- Input formats the agent would otherwise get wrong, for example "markdown is accepted; don't hand-write the rich-text AST".
- Query-language cookbooks that spare a metadata dump or a guessing loop.
- How to read `ref` files: `jq` a path (or `--select`) instead of `cat`ing the whole payload.

Leave the operation list out. `<cli> --help` is generated from the manifest, so it can't drift.

## Layout

```
skills/
  my-server/            # directory name == frontmatter name
    SKILL.md            # short hub: when to use, first call, output contract
    references/
      writing.md        # loaded only when the agent needs it
```

Ship it in the package (`"files": ["build", "skills"]`), and resolve it relative to your compiled code: `fileURLToPath(new URL("../skills", import.meta.url))`.

## Serving (the SDK)

```ts
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

// Once, at startup. Validates frontmatter and builds the digested manifest.
const skills = await loadSkills(SKILLS_DIR, { cacheHint: { ttlMs: 3_600_000, cacheScope: "public" } });

await startStdioServer({
  createServer: () => {
    const mcp = new McpServer({ name: "my-server", version });
    // ...registerTool / registerResource...
    skills.attach(mcp);   // every instance, before it connects
    return mcp;
  },
});
```

The same works inside `startHttpServer`'s `createServer`.

What `attach` does:
- Declares the extension (`io.modelcontextprotocol/skills`).
- Serves `skills/list`, `skills/get`, `skill://` reads, and directory reads.
- Registers its files as `McpServer` resources. Your own `registerResource` calls keep working beside them.

Cache hints reach 2026-07-28 clients only. Hosts cache files by digest, so keep skill content static for a server version: socket paths and other per-session values belong in tool responses, not skills.

## The install-skill fallback

Some hosts don't load skills over MCP: `claude -p`, the Agent SDK, Desktop-config servers, and non-Claude agents. Point `createCli` at the skill directory:

```ts
createCli({ cliName: "my-server-cli", socketEnvVar, manifest, skillDir: path.join(SKILLS_DIR, "my-server") });
```

- `install-skill` writes every file to `~/.claude/skills/<name>/`.
- `install-skill --check` exits 1 when a bundled file is missing from the installed copy or differs. It also lists installed files that aren't in the bundle; those don't count as stale, and it never deletes them.
- Paths that would escape the install directory are refused. Writes do follow symlinks that already exist inside it, which suits skills kept in a dotfiles repo.
- `install-skill --print` dumps the files.
- The older `skillContent` + `skillSlug` single-string form still works.

## Drift test

Agents copy skill examples verbatim. A renamed operation or parameter costs a failed call plus a retry, so check the examples in CI:

```ts
import { checkSkillAgainstManifest, readSkillDir } from "ultra-mcp-toolkit/skills";

it("skill examples match the manifest", async () => {
  const skill = await readSkillDir(path.join(SKILLS_DIR, "my-server"));
  expect(checkSkillAgainstManifest(skill, operations, { cliName: "my-server-cli", metaCommands: ["install-skill", "status"] })).toEqual([]);
});
```

How it checks:
- It scans fenced code blocks (joining `\` continuation lines) and inline code spans in every `.md` file.
- It checks both `<cli> <op> --flag` examples and bare `<op> --flag` examples.
- It ignores prose, placeholders (`<op>`), `--help`, meta commands, and anything after a shell operator.
