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

```ts
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { startStdioServer } from "ultra-mcp-toolkit/stdio";
import { buildInputSchema, dispatch } from "ultra-mcp-toolkit/tool";

const server = new Server({ name: "my-server-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(t => ({
    name: t.name, description: t.description,
    inputSchema: buildInputSchema(t),
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = tools.find(t => t.name === req.params.name);
  if (!tool) throw new Error(`unknown tool: ${req.params.name}`);
  const { result } = await dispatch(tool, req.params.arguments,
    { manifest, client, trimRegistry });
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
});

await startStdioServer({
  server,
  banner: "my-server-mcp ready",
  onShutdown: async () => { /* cleanup */ },
});
// Do NOT call process.exit() — stdio keeps the event loop alive.
```

`startStdioServer` handles the two footguns: don't exit after `connect`, install SIGINT/SIGTERM.

## Shared HTTP mode

Stdio gives every MCP client its own server process. When many clients
(for example many agent sessions on one machine) should share one
process, boot over streamable HTTP instead. An SDK `Server` connects to a
single transport, so the helper asks a factory for a new `Server` per
session:

```ts
import { HttpSessionRejected, startHttpServer } from "ultra-mcp-toolkit/http";

await startHttpServer({
  host: "127.0.0.1",
  port: 18001,
  // Called on each session's initialize request.
  createServer: ({ headers }) => {
    const token = headers["my-server-token"];
    if (typeof token !== "string") throw new HttpSessionRejected("my-server-token header required");
    return buildServer(createHttpClient({ baseUrl, auth: { type: "bearer", token } }));
  },
  // Every later request in the session must repeat these headers.
  bindHeaders: ["my-server-token"],
  banner: "my-server-mcp ready",
});
```

- Credentials come per session from request headers, so the shared
  process holds none of its own.
- Throw `HttpSessionRejected` from the factory to answer 401.
- The Host header must match `allowedHosts` (default: loopback names at
  the bound port) and any Origin header must be in `allowedOrigins`
  (default: none). Both stop DNS-rebinding requests from web pages.
- Sessions are kept until the client deletes them or `idleTimeoutMs`
  passes (default 0: never). A session whose client never sends
  `notifications/initialized` is closed after `initTimeoutMs` (default
  30 s).
- Every POST body is capped at `maxBodyBytes` (default 4 MiB).
- Responses are SSE. The SDK's JSON response mode is not used: in SDK
  1.29.0 it keeps one internal entry per request for the life of the
  session.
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

// Register the single code-api tool on the server and boot as normal stdio.
```

How it works:
1. `bootCodeApi` opens a Unix-socket bridge (loopback TCP on Windows) and exports `MY_SERVER_MCP_SOCKET` into the bundled CLI's env.
2. The MCP host sees one tool (`my_server_code_api`).
3. The model writes shell snippets that invoke `my-server-cli issue.get --issueIdOrKey PROJ-1`.
4. The CLI sees the socket env, dispatches over the bridge into the running server, returns `{ summary, ref }`.

## The bundled CLI

```ts
// dist/cli/index.js
#!/usr/bin/env node
import { createCli } from "ultra-mcp-toolkit/cli";
import { manifest } from "../core/manifest.js";
import { callDirect } from "./direct.js";        // optional direct-mode hook

const cli = createCli({
  cliName: "my-server-cli",
  socketEnvVar: "MY_SERVER_MCP_SOCKET",
  manifest,
  callDirect,                                     // when no socket: build client in-process
  // Enables `my-server-cli install-skill`. Same directory the server
  // serves with registerSkills (see skills.md).
  skillDir: fileURLToPath(new URL("../../skills/my-server", import.meta.url)),
  directModeEnvVars: ["MY_SERVER_HOST", "MY_SERVER_TOKEN"],
});

process.exit(await cli.run(process.argv.slice(2)));
```

`createCli` gives you two modes for free:
- **Bridge mode** — `MY_SERVER_MCP_SOCKET` is set (because the MCP server set it) → forward to the running server.
- **Direct mode** — no socket → call `callDirect` which builds a client in-process. Lets the CLI work standalone for debugging or scripting.

## The `install-skill` subcommand

`createCli` adds an `install-skill` subcommand when `skillDir` is set, or when the older `skillContent` + `skillSlug` pair is set. It writes the skill to `~/.claude/skills/<name>/`, for hosts that don't load skills over MCP.

- `my-server-cli install-skill`: write the files.
- `--force`: overwrite an existing install.
- `--check`: compare the installed copy to this version, exiting 1 if it is stale.
- `--print`: dump the files to stdout instead.

The skill should describe *this server's* tools and patterns, not toolkit internals (those are in this skill). See [skills.md](skills.md) for serving the same directory over the MCP skills extension.

## Confirming destructive operations

Hosts grant permissions per MCP tool, so allowing a consolidated tool allows every action in it, deletes included. In code-api mode, an allow rule for the CLI covers every operation. `disabled_actions` blocks an operation outright. A confirm list sits in between: the operation is allowed, but only after the user agrees.

```ts
import { parseToolFilterEnv } from "ultra-mcp-toolkit/config";
import { withConfirmation, elicitConfirmation } from "ultra-mcp-toolkit/confirm";

const filter = parseToolFilterEnv({
  enabledCategoriesEnv: process.env.MY_ENABLED_CATEGORIES,
  disabledActionsEnv: process.env.MY_DISABLED_ACTIONS,
  confirmActionsEnv: process.env.MY_CONFIRM_ACTIONS,
  validCategories,
});

const execute = withConfirmation(myExecute, {
  actions: filter.confirmActions ?? [],
  confirm: elicitConfirmation(server),   // asks via MCP form elicitation
  onUnsupported: "allow",                // client can't ask: run as before ("deny" refuses)
  configHint: "MY_CONFIRM_ACTIONS",
});
// Pass `execute` to bootCodeApi and to your classic-tool dispatch.
// Both modes go through it, so one wrapper covers both.
```

On a manifest entry, `confirm: { typeToConfirm: "issueIdOrKey" }` makes the user type the key back, and `confirm.message` customizes the prompt with `{param}` placeholders. A declined call throws `ConfirmationError`, whose message tells the agent not to retry.

## Common pitfalls

- **`process.exit(0)` after `server.connect()`** kills the server before it handles any request. Use `startStdioServer` and don't exit.
- **Stdout writes in stdio mode** are interpreted as MCP JSON-RPC frames. Use stderr for logs/banners.
- **The manifest must be JSON-serializable.** No functions, no closures — the CLI bridge passes it across processes.
- **`cliPath` for `bootCodeApi` must be absolute.** Relative paths break under different CWDs.
- **The bridge socket lives in the OS temp dir** with a hash of the working dir. Killing the parent unlinks it; orphaned sockets are cleaned on next boot.
