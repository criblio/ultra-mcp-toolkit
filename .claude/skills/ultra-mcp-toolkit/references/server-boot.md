# Server boot — wiring it all up

Every consumer server (jira-mcp, confluence-mcp, bitbucket-mcp) follows the same shape: build a `Client`, build a `sandbox`, build a `trimRegistry`, then boot in one of three modes.

## The three modes

| Mode | What runs | When to use |
|---|---|---|
| **Classic stdio** | N consolidated MCP tools (`jira_issue`, `jira_project`, …) over stdio | Default. Best when the tool list fits comfortably. |
| **Code-api** | Single MCP tool (`<server>_code_api`) that dispatches to a bundled CLI over a Unix-socket bridge | Use when the consolidated tool list is still too noisy for the host. ~76× tool-list reduction. |
| **Shared HTTP** | The classic tools over streamable HTTP; one process serves many clients | Use when many clients on one machine should share one server process instead of one each. |

The same manifest, trims, and operations power all three. Only the *surface* and *transport* differ.

## Building the `Client`

`Client` is an interface:

```ts
import type { Client } from "ultra-mcp-toolkit/client";

// Most servers use the bundled HTTP client:
import { createHttpClient } from "ultra-mcp-toolkit/http-client";

const client: Client = createHttpClient({
  baseUrl: "https://your.atlassian.net",
  auth: { type: "basic", username, password: apiToken },
  // or: { type: "bearer", token }
  // or: { type: "custom", header: "X-API-Key", value: key }
  retry: true,  // opt into the pooled retry-aware transport
});
```

`createHttpClient` handles redirects, auth, 204→`{}`, and (opt-in) retries via the pooled `undici.Agent`. Multi-base servers (jira-mcp routes between cloud + agile) instantiate two clients and pick inside `ExecuteFn`.

## Building the sandbox + registry

```ts
import { createSandbox } from "ultra-mcp-toolkit/sandbox";
import { createTrimRegistry } from "ultra-mcp-toolkit/trim-registry";

const sandbox = createSandbox({ rootName: "my-server-mcp" });
const trimRegistry = createTrimRegistry({
  issue: issueSummary,
  /* one entry per `op.trim` key in your manifest */
});
```

`rootName` becomes a directory under the OS temp area (e.g. `/tmp/my-server-mcp/<session>/`). Refs the model sees (`refs:abc...`) resolve back to files inside that root.

## Classic stdio mode

The toolkit is built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`).

```ts
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { startStdioServer } from "ultra-mcp-toolkit/stdio";
import { buildInputSchema, dispatch } from "ultra-mcp-toolkit/tool";

function buildServer(): McpServer {
  const mcp = new McpServer({ name: "my-server-mcp", version: "1.0.0" });
  for (const tool of tools) {
    mcp.registerTool(
      tool.name,
      { description: tool.description, inputSchema: fromJsonSchema(buildInputSchema(tool)) },
      async (args) => {
        const { result } = await dispatch(tool, args, { manifest, client, trimRegistry });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );
  }
  return mcp;
}

await startStdioServer({
  createServer: () => buildServer(),
  banner: "my-server-mcp ready",
  onShutdown: async () => { /* cleanup */ },
});
// Do NOT call process.exit() — stdio keeps the event loop alive.
```

- **`createServer` is a factory.** The SDK builds one server per connection, plus one for a `server/discover` probe that it discards, so build a new server per call and keep shared state (clients, caches) outside the factory.
- **Both protocol revisions are served:** 2025-11-25 (`initialize`) and the stateless 2026-07-28. The factory's `ctx.era` says which one an instance serves.
- **Arguments are validated against the schema.** `McpServer` checks them against `inputSchema` before your handler runs, and answers unknown tools with `-32602`. `buildInputSchema` emits `anyOf` for a field whose type differs between actions, so every action passes.
- **Footguns handled:** `startStdioServer` doesn't exit after startup, and installs SIGINT/SIGTERM handlers.

## Shared HTTP mode

Stdio gives every MCP client its own server process. When many clients
(for example many agent sessions on one machine) should share one
process, boot over streamable HTTP instead. The helper asks a factory for
a server. A 2025-11-25 client gets one per session (on its `initialize`);
a 2026-07-28 client, which has no session, gets one per request:

```ts
import { HttpSessionRejected, startHttpServer } from "ultra-mcp-toolkit/http";

await startHttpServer({
  host: "127.0.0.1",
  port: 18001,
  // Per 2025 session (on initialize) and per 2026-07-28 request.
  createServer: ({ headers }) => {
    const token = headers["my-server-token"];
    if (typeof token !== "string") throw new HttpSessionRejected("my-server-token header required");
    return buildServer(createHttpClient({ baseUrl, auth: { type: "bearer", token } }));
  },
  // Every later request in a 2025 session must repeat these headers.
  bindHeaders: ["my-server-token"],
  banner: "my-server-mcp ready",
});
```

- Credentials come from request headers (per session for 2025 clients,
  per request for 2026-07-28 clients), so the shared process holds none
  of its own.
- Throw `HttpSessionRejected` from the factory to answer 401.
- The Host header must match `allowedHosts` (default: loopback names at
  the bound port) and any Origin header must be in `allowedOrigins`
  (default: none). Both stop DNS-rebinding requests from web pages.
- Sessions are kept until the client deletes them or `idleTimeoutMs`
  passes (default 0: never). A session whose client never sends
  `notifications/initialized` is closed after `initTimeoutMs` (default
  30 s).
- Every POST body is capped at `maxBodyBytes` (default 4 MiB), in both
  revisions.
- 2025 sessions stay stateful (not the SDK's stateless 2025 default), so
  a server can still send server-to-client requests to those clients.
  Their responses are SSE.
- `bindHeaders`, `initTimeoutMs`, `idleTimeoutMs`, and `sessionCount()`
  apply to 2025 sessions only; 2026-07-28 requests hold no session.
- Inside a container, listen on `0.0.0.0` and publish the port on the
  host's loopback only (`-p 127.0.0.1:18001:18001`). Use the same port
  on both sides so the default Host allowlist matches.
- Code-api mode is per process (one bridge socket), so it does not fit a
  shared server; use the classic tool surface.

## Code-api mode

```ts
import { bootCodeApi, createCodeApiTool } from "ultra-mcp-toolkit/code-api";

const { bridge, ctx } = await bootCodeApi({
  manifest, client, sandbox, trimRegistry,
  cliPath: path.resolve("dist/cli/index.js"),    // bundled CLI binary
  socketEnvVar: "MY_SERVER_MCP_SOCKET",
});

const codeApiTool = createCodeApiTool({
  toolName: "my_server_code_api",
  cliBinaryName: "my-server-cli",
  socketEnvVar: "MY_SERVER_MCP_SOCKET",
});

// In the server factory: register the single code-api tool.
mcp.registerTool(
  codeApiTool.definition.name,
  { description: codeApiTool.definition.description, inputSchema: fromJsonSchema(codeApiTool.definition.inputSchema) },
  async () => ({ content: [{ type: "text", text: JSON.stringify(codeApiTool.buildResponse(ctx)) }] }),
);
// Boot the bridge once, outside the factory: it is per process.
```

How it works:
1. `bootCodeApi` opens a Unix-socket bridge (loopback TCP on Windows), sets `MY_SERVER_MCP_SOCKET` in the server's own env, and publishes the address for discovery.
2. The MCP host sees one tool (`my_server_code_api`).
3. The model writes shell snippets that invoke `my-server-cli issue.get --issueIdOrKey PROJ-1`.
4. The CLI finds the bridge, dispatches over it into the running server, and returns `{ summary, ref }`.

### How the CLI finds the bridge

Host shells are siblings of the MCP server, not children. Claude Code's Bash tool, for example, starts its own shells. So they don't inherit `MY_SERVER_MCP_SOCKET`. The CLI resolves the address in this order:

1. **`MY_SERVER_MCP_SOCKET`, while its socket exists.**
2. **Discovery.**
   - `bootCodeApi` writes a record for its bridge into a private per-user directory under tmpdir. It's keyed by the host session id (`CLAUDE_CODE_SESSION_ID` by default; configurable with `discovery.sessionEnvVars`) and by the server's working directory.
   - The CLI looks up its own session first, then walks up from its cwd. It uses only records whose server process is alive.
   - A stale env var (the server restarted) falls through to discovery, and the CLI prints a one-line note.
3. **Direct mode** (`callDirect`), if the server provides it.

Agents therefore don't need the env var prefix. Pass `codeApiToolName: "my_server_code_api"` to `createCli` so its errors tell the agent what to call when nothing is reachable. `my-server-cli status` shows which path it would take, without calling the API.

Set `ULTRA_MCP_DISCOVERY=0` in your CLI test suite. Otherwise a CLI under test, run inside a developer's Claude Code session, can find and call their real running server. `discovery: false` on `bootCodeApi` or `createCli` turns it off in code.

## The bundled CLI

```ts
// dist/cli/index.js
#!/usr/bin/env node
import { createCli } from "ultra-mcp-toolkit/cli";
import { manifest } from "../core/manifest.js";
import { callDirect } from "./direct.js";        // optional direct-mode hook
import { SKILL_CONTENT } from "./skill.js";       // optional install-skill body

const cli = createCli({
  cliName: "my-server-cli",
  socketEnvVar: "MY_SERVER_MCP_SOCKET",
  manifest,
  callDirect,                                     // when no socket: build client in-process
  skillContent: SKILL_CONTENT,                    // enables `my-server-cli install-skill`
  skillSlug: "my-server",
  directModeEnvVars: ["MY_SERVER_HOST", "MY_SERVER_TOKEN"],
});

process.exit(await cli.run(process.argv.slice(2)));
```

`createCli` gives you two modes for free:
- **Bridge mode** — `MY_SERVER_MCP_SOCKET` is set (because the MCP server set it) → forward to the running server.
- **Direct mode** — no socket → call `callDirect` which builds a client in-process. Lets the CLI work standalone for debugging or scripting.

## The `install-skill` subcommand

`createCli` adds an `install-skill` subcommand when `skillContent` + `skillSlug` are set. Writes `~/.claude/skills/<slug>/SKILL.md` so the agent picks up the server-specific skill on demand.

- `my-server-cli install-skill` — write the file.
- `--force` — overwrite an existing one.
- `--print` — dump the rendered SKILL.md to stdout instead.

The `skillContent` body should describe *this server's* tools and patterns — not toolkit internals (those are in this skill).

## Confirming destructive operations

Hosts grant permissions per MCP tool, so allowing a consolidated tool allows every action in it, deletes included. `disabled_actions` blocks outright. A confirm list allows an operation once the user says yes.

```ts
import { confirmGate, confirmForCodeApi, createConfirmTokens } from "ultra-mcp-toolkit/confirm";

const filter = parseToolFilterEnv({ /* ... */ confirmActionsEnv: process.env.MY_CONFIRM_ACTIONS });
const policy = { actions: filter.confirmActions ?? [], configHint: "MY_CONFIRM_ACTIONS" };

// Classic tools: gate first. The handler re-runs when the answer comes back.
mcp.registerTool(tool.name, { inputSchema }, async (args, ctx) => {
  const gate = confirmGate(mcp, ctx, op, args, policy);
  if (gate.kind === "ask") return gate.result;                // client shows the prompt
  if (gate.kind === "stop") return { content: [{ type: "text", text: gate.message }], isError: true };
  // ...dispatch...
});

// Code-api: the bridge can't ask, so it refuses listed operations without a token.
const tokens = createConfirmTokens();
await bootCodeApi({ /* ... */ confirm: { actions: policy.actions, tokens, toolName: "my_code_api" } });
const codeApiTool = createCodeApiTool({ /* ... */ confirm: true });
// In its handler: if (args.confirm) return confirmForCodeApi(mcp, ctx, args.confirm, { manifest, tokens, policy });
```

How it behaves:

- **Clients with prompt support** get one prompt (a checkbox, or "type `<value>` to confirm" when the manifest entry sets `confirm.typeToConfirm`). On 2026-07-28 the client asks and retries; on 2025 sessions the SDK pushes the prompt itself.
- **Clients without prompt support** follow `onUnsupported`: `"allow"` (the default) runs the operation as before; `"deny"` refuses it.
- **In code-api mode** the agent gets `ConfirmationRequired` from the CLI and calls the code-api tool with `{ confirm: { operation, args } }`. That asks the user and returns a token bound to the operation and arguments. The token works once and expires after 5 minutes. The agent reruns with `--confirm-token=<token>`.
- **Declines** come back as a message telling the agent not to retry unless the user asks.

## Common pitfalls

- **`process.exit(0)` after `server.connect()`** kills the server before it handles any request. Use `startStdioServer` and don't exit.
- **Stdout writes in stdio mode** are interpreted as MCP JSON-RPC frames. Use stderr for logs/banners.
- **The manifest must be JSON-serializable.** No functions, no closures — the CLI bridge passes it across processes.
- **`cliPath` for `bootCodeApi` must be absolute.** Relative paths break under different CWDs.
- **The bridge socket lives in the session cache dir under the OS temp dir**, keyed by the server's session id (its pid by default), so a restarted server gets a new address. The CLI's discovery finds the new one; an old `<SOCKET_ENV>=...` prefix gets a note and is replaced.
