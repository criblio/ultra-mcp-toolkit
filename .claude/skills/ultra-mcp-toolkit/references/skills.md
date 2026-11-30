# Serving skills from your MCP server

The `ultra-mcp-toolkit/skills` subpath implements the server side of the MCP skills extension (SEP-2640, `io.modelcontextprotocol/skills`). One skill directory in your repo is served to hosts over MCP, installed by `<server>-cli install-skill` for hosts that lack extension support, and checked against your manifest in CI.

## Why skills, and what to put in them

Context costs come in three tiers:

| Tier | Cost | Holds |
|---|---|---|
| Tool schemas | Every conversation, always | The call surface |
| Skill `name` + `description` | Every conversation, ~50-100 tokens | When to reach for the skill |
| Skill body and `references/` | Only when used | How to do the task well |

Use skills for knowledge that saves calls or output tokens:

- Recipes for multi-step tasks (look up an id, then mutate).
- Input formats the agent would otherwise get wrong (markdown accepted, so don't hand-write the rich-text AST).
- Query-language cookbooks that save a metadata dump or a guessing loop.
- How to read `ref` files: `jq` a path rather than `cat` the whole payload.

Don't put the operation list in a skill. `<cli> --help` is generated from the manifest, so it can't drift. Name a few common operations and point to `--help` for the rest.

## Layout

```
skills/
  my-server/                # directory name == frontmatter name
    SKILL.md                # short hub: when to use, first call, output contract
    references/
      writing.md            # loaded only when the agent needs it
      query-language.md
```

Ship it in the package (`"files": ["build", "skills"]`). Resolve it relative to your compiled code:

```ts
import { fileURLToPath } from "node:url";
const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
```

Frontmatter requirements:

- `name`: 1-64 lowercase letters, digits, and single hyphens. Must equal the directory name.
- `description`: required, at most 1024 characters.

The parser accepts a strict YAML subset: plain and quoted scalars, `>` and `|` blocks, nested mappings, and scalar sequences. It throws at load time on anything else (anchors, flow mappings, or `key: value` inside a plain scalar, which you must quote).

## Wiring the server

```ts
import { loadSkills, registerSkills } from "ultra-mcp-toolkit/skills";

const skills = await loadSkills(SKILLS_DIR);          // once, at boot

const server = new Server(info, { capabilities: { tools: {} } });
registerSkills(server, skills, {
  // Only if you also serve your own resources. The SDK keeps one
  // handler per method, so hand yours in instead of registering
  // resources/read yourself.
  readResource: (req) => handleMyResource(req.params.uri),
});
// ...then startStdioServer({ server }).
```

`registerSkills` does the following:

- Declares `resources` and `extensions["io.modelcontextprotocol/skills"]`.
- Serves `skills/list`, `skills/get`, `resources/read` for `skill://` URIs, and `resources/directory/read`. Turn off directory reads with `directoryRead: false`.
- Reports unknown skills and files as `-32602 InvalidParams`.

Call it before `connect()`. With `startHttpServer`, call it inside `createServer` and reuse the `skills` array you loaded once.

URIs are `skill://<name>/<path>`. Hosts namespace skills per server, so Claude Code shows `<server>:<name>`.

## Keep content static

Hosts cache skill files by SHA-256 digest and bind approvals to it. Content must not change between sessions of the same server version:

- **No per-session values in skills.** Socket paths, tokens, and the CLI's absolute path belong in a tool response (for example the code-api tool's `usage`).
- **No generated timestamps.**

## The install-skill fallback

Some hosts don't support MCP skills: `claude -p`, the Agent SDK, Desktop-config servers, and non-Claude agents. Point `createCli` at the same directory:

```ts
createCli({ cliName: "my-server-cli", socketEnvVar, manifest, skillDir: SKILLS_DIR + "/my-server" });
```

- `install-skill` writes every file to `~/.claude/skills/<name>/`.
- `install-skill --check` exits 1 when the installed copy differs from this version. It lists changed files, and lists files that are no longer in the bundle without deleting them.
- `install-skill --print` dumps the files.

The older `skillContent` + `skillSlug` single-string form still works.

## Drift test

Agents copy skill examples verbatim. A renamed op or param in an example costs a failed call plus a retry, so check every example in CI:

```ts
import { checkSkillAgainstManifest, loadSkill } from "ultra-mcp-toolkit/skills";

it("skill examples match the manifest", async () => {
  const skill = await loadSkill(SKILLS_DIR + "/my-server");
  expect(
    checkSkillAgainstManifest(skill, operations, {
      cliName: "my-server-cli",
      metaCommands: ["install-skill"],
    }),
  ).toEqual([]);
});
```

What the check covers:

- It scans fenced code blocks (joining `\` continuation lines) and inline code spans in every `.md` file.
- It skips prose, placeholders (`<op>`), `--help`, meta commands, and anything after a shell operator.
- Each issue names the file, line, command, and the unknown operation or flag.

## Host support

Claude Code gates MCP skills by plan and surface. Some surfaces never see them: `claude -p`, the Agent SDK, cloud sessions, and Desktop-config servers. Two consequences:

- Keep the install-skill fallback.
- Don't strip guidance from tool descriptions on the assumption that every client loads skills. Tool-only clients are the least likely to support skills.
