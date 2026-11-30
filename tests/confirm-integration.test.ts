// Confirmation for operations on a confirm list, end to end: the gate in
// a tool handler (both protocol eras, with and without client prompt
// support), single-use tokens, the bridge refusing unconfirmed calls,
// the CLI's --confirm-token, and the code-api confirm round trip.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { callBridge, startBridge, type BridgeServer } from "../src/bridge/index.js";
import { startHttpServer, type HttpServerHandle } from "../src/boot/http.js";
import { createCli } from "../src/cli/index.js";
import type { Client as HttpClient } from "../src/client/index.js";
import { createCodeApiTool } from "../src/code-api/tool.js";
import {
  buildConfirmRequest,
  confirmForCodeApi,
  confirmGate,
  createConfirmTokens,
  type ConfirmPolicy,
  type ConfirmTokens,
} from "../src/confirm/index.js";
import type { Manifest, Operation } from "../src/core/manifest.js";
import { createSandbox } from "../src/core/sandbox.js";
import { createTrimRegistry } from "../src/core/trim-registry.js";

const deleteOp: Operation = {
  name: "thing.delete",
  description: "Delete a thing.",
  verb: "DELETE",
  pathTemplate: "/things/{id}",
  params: [{ name: "id", role: "path", required: true }],
};
const typedDeleteOp: Operation = { ...deleteOp, name: "thing.purge", confirm: { typeToConfirm: "id" } };
const getOp: Operation = {
  name: "thing.get",
  description: "Fetch a thing.",
  verb: "GET",
  pathTemplate: "/things/{id}",
  params: [{ name: "id", role: "path", required: true }],
};
const manifest: Manifest = [deleteOp, typedDeleteOp, getOp];
const policy: ConfirmPolicy = { actions: ["thing.delete", "thing.purge"], configHint: "DEMO_CONFIRM_ACTIONS" };

type Answer = { action: "accept"; content: Record<string, unknown> } | { action: "decline" } | { action: "cancel" };

async function connectClient(
  url: string,
  mode: "legacy" | { pin: string },
  answer?: Answer,
): Promise<{ client: Client; prompts: () => number }> {
  let prompts = 0;
  const client = new Client(
    { name: "c", version: "0" },
    { versionNegotiation: { mode }, capabilities: answer ? { elicitation: { form: {} } } : {} },
  );
  if (answer) {
    client.setRequestHandler("elicitation/create", async () => {
      prompts++;
      return answer;
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return { client, prompts: () => prompts };
}

function text(result: unknown): string {
  return ((result as { content: Array<{ text: string }> }).content[0] ?? { text: "" }).text;
}

describe("confirmGate in a tool handler", () => {
  let handle: HttpServerHandle;
  const ran: string[] = [];
  let currentPolicy: ConfirmPolicy = policy;

  beforeAll(async () => {
    handle = await startHttpServer({
      port: 0,
      createServer: () => {
        const mcp = new McpServer({ name: "s", version: "0" });
        mcp.registerTool(
          "thing",
          {
            inputSchema: fromJsonSchema({
              type: "object",
              properties: { op: { type: "string" }, id: { type: "string" } },
              required: ["op", "id"],
            }),
          },
          async (args, ctx) => {
            const { op: name, id } = args as { op: string; id: string };
            const op = manifest.find((o) => o.name === name)!;
            const gate = confirmGate(mcp, ctx, op, { id }, currentPolicy);
            if (gate.kind === "ask") return gate.result;
            if (gate.kind === "stop") return { content: [{ type: "text", text: gate.message }], isError: true };
            ran.push(`${name}:${id}`);
            return { content: [{ type: "text", text: "ran" }] };
          },
        );
        return mcp;
      },
    });
  });
  afterAll(async () => {
    await handle.close();
  });
  afterEach(() => {
    ran.length = 0;
    currentPolicy = policy;
  });

  const eras: Array<[string, "legacy" | { pin: string }]> = [
    ["2025-11-25", "legacy"],
    ["2026-07-28", { pin: "2026-07-28" }],
  ];

  it.each(eras)("asks once and runs on accept (%s)", async (_label, mode) => {
    const { client, prompts } = await connectClient(handle.url, mode, {
      action: "accept",
      content: { confirm: true },
    });
    const r = await client.callTool({ name: "thing", arguments: { op: "thing.delete", id: "T-1" } });
    expect(text(r)).toBe("ran");
    expect(prompts()).toBe(1);
    expect(ran).toEqual(["thing.delete:T-1"]);
    await client.close();
  });

  it.each(eras)("does not run when the user declines (%s)", async (_label, mode) => {
    const { client } = await connectClient(handle.url, mode, { action: "decline" });
    const r = await client.callTool({ name: "thing", arguments: { op: "thing.delete", id: "T-1" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("thing.delete was not run: the user did not confirm it. Don't retry unless the user asks.");
    expect(ran).toEqual([]);
    await client.close();
  });

  it.each(eras)("runs as today when the client can't show a prompt (%s)", async (_label, mode) => {
    const { client } = await connectClient(handle.url, mode);
    const r = await client.callTool({ name: "thing", arguments: { op: "thing.delete", id: "T-1" } });
    expect(text(r)).toBe("ran");
    await client.close();
  });

  it("refuses under onUnsupported: deny when the client can't show a prompt", async () => {
    currentPolicy = { ...policy, onUnsupported: "deny" };
    const { client } = await connectClient(handle.url, { pin: "2026-07-28" });
    const r = await client.callTool({ name: "thing", arguments: { op: "thing.delete", id: "T-1" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/can't show a confirmation prompt\. Remove it from DEMO_CONFIRM_ACTIONS/);
    expect(ran).toEqual([]);
    await client.close();
  });

  it("requires the typed value to match", async () => {
    const good = await connectClient(handle.url, "legacy", { action: "accept", content: { confirmation: " T-9 " } });
    expect(text(await good.client.callTool({ name: "thing", arguments: { op: "thing.purge", id: "T-9" } }))).toBe("ran");
    await good.client.close();
    const bad = await connectClient(handle.url, "legacy", { action: "accept", content: { confirmation: "T-8" } });
    const r = await bad.client.callTool({ name: "thing", arguments: { op: "thing.purge", id: "T-9" } });
    expect(text(r)).toContain('typed "T-8", expected "T-9"');
    await bad.client.close();
  });

  it("never asks for operations not on the list", async () => {
    const { client, prompts } = await connectClient(handle.url, "legacy", { action: "decline" });
    expect(text(await client.callTool({ name: "thing", arguments: { op: "thing.get", id: "T-1" } }))).toBe("ran");
    expect(prompts()).toBe(0);
    await client.close();
  });
});

describe("buildConfirmRequest", () => {
  it("fills {param} placeholders and builds a default message from scalar params", () => {
    expect(buildConfirmRequest({ ...deleteOp, confirm: { message: "Delete {id}?" } }, { id: "T-2" }).message).toBe(
      "Delete T-2?",
    );
    expect(buildConfirmRequest(deleteOp, { id: "T-2", extra: "x" }).message).toBe(
      "Allow thing.delete?\nDelete a thing.\nid: T-2",
    );
    expect(buildConfirmRequest(typedDeleteOp, { id: 7 }).typeToConfirm).toEqual({ param: "id", expected: "7" });
  });
});

describe("createConfirmTokens", () => {
  it("is single-use and bound to the operation and arguments, in any key order", () => {
    const tokens = createConfirmTokens();
    const { token } = tokens.issue("thing.delete", { id: "T-1", cascade: true });
    expect(tokens.consume(token, "thing.delete", { id: "T-2", cascade: true })).toBe(false);
    expect(tokens.consume(token, "thing.purge", { cascade: true, id: "T-1" })).toBe(false);
    expect(tokens.consume(token, "thing.delete", { cascade: true, id: "T-1" })).toBe(true);
    expect(tokens.consume(token, "thing.delete", { cascade: true, id: "T-1" })).toBe(false);
  });

  it("expires", () => {
    let t = 1_000;
    const tokens = createConfirmTokens({ ttlMs: 50, now: () => t });
    const { token, expiresInSeconds } = tokens.issue("thing.delete", { id: "T-1" });
    expect(expiresInSeconds).toBe(0);
    t += 51;
    expect(tokens.consume(token, "thing.delete", { id: "T-1" })).toBe(false);
  });
});

describe("bridge confirm list and the code-api round trip", () => {
  let tmp: string;
  let bridge: BridgeServer;
  let tokens: ConfirmTokens;
  const calls: string[] = [];
  const http: HttpClient = {
    get: async (p) => ({ path: p }),
    post: async () => ({}),
    put: async () => ({}),
    delete: async (p) => {
      calls.push(p);
      return { deleted: p };
    },
  };

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "confirm-bridge-"));
    tokens = createConfirmTokens();
    bridge = await startBridge({
      manifest,
      client: http,
      sandbox: createSandbox({ rootName: "confirm-test", sessionId: "c1", tmpDir: tmp }),
      trimRegistry: createTrimRegistry({}),
      confirm: { actions: policy.actions, tokens, toolName: "demo_code_api" },
    });
  });
  afterAll(async () => {
    await bridge.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  afterEach(() => {
    calls.length = 0;
  });

  it("refuses a listed operation without a token, saying how to get one", async () => {
    const err = await callBridge(bridge.address, "thing.delete", { id: "T-1" }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("ConfirmationRequired");
    expect((err as Error).message).toBe(
      'thing.delete needs the user\'s confirmation first. Call the demo_code_api tool with {"confirm":{"operation":"thing.delete","args":{"id":"T-1"}}}: it asks the user and returns a confirmToken. Then rerun this command unchanged plus --confirm-token=<confirmToken>.',
    );
    expect(calls).toEqual([]);
  });

  it("runs with a valid token once, and refuses the token's reuse", async () => {
    const { token } = tokens.issue("thing.delete", { id: "T-1" });
    const ok = await callBridge(bridge.address, "thing.delete", { id: "T-1" }, { confirmToken: token });
    expect(ok.summary).toEqual({ deleted: "/things/T-1" });
    const again = await callBridge(bridge.address, "thing.delete", { id: "T-1" }, { confirmToken: token }).catch(
      (e: Error) => e,
    );
    expect((again as Error).message).toMatch(/^The confirm token is expired, already used, or for different arguments\./);
    expect(calls).toEqual(["/things/T-1"]);
  });

  it("leaves operations off the list alone", async () => {
    expect((await callBridge(bridge.address, "thing.get", { id: "T-1" })).summary).toEqual({ path: "/things/T-1" });
  });

  it("passes --confirm-token from the CLI to the bridge, not to the operation", async () => {
    const run = async (argv: string[]) => {
      let out = "";
      let err = "";
      const cli = createCli({
        cliName: "demo-cli",
        socketEnvVar: "CONFIRM_TEST_SOCKET",
        manifest,
        discovery: false,
        stdout: { write: (s) => void (out += s) },
        stderr: { write: (s) => void (err += s) },
      });
      process.env.CONFIRM_TEST_SOCKET = bridge.address;
      try {
        return { code: await cli.run(argv), out, err };
      } finally {
        delete process.env.CONFIRM_TEST_SOCKET;
      }
    };
    const refused = await run(["thing.delete", "--id=T-3"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("ConfirmationRequired: thing.delete needs the user's confirmation first.");
    const { token } = tokens.issue("thing.delete", { id: "T-3" });
    const ok = await run(["thing.delete", "--id=T-3", `--confirm-token=${token}`]);
    expect(ok).toMatchObject({ code: 0, err: "" });
    expect(calls).toEqual(["/things/T-3"]);
  });

  it("issues a token through the code-api tool's confirm action, after the user agrees", async () => {
    const { definition } = createCodeApiTool({
      toolName: "demo_code_api",
      cliBinaryName: "demo-cli",
      socketEnvVar: "X",
      confirm: true,
    });
    expect(definition.inputSchema.properties).toHaveProperty("confirm");
    const handle = await startHttpServer({
      port: 0,
      createServer: () => {
        const mcp = new McpServer({ name: "s", version: "0" });
        mcp.registerTool(
          definition.name,
          { inputSchema: fromJsonSchema(definition.inputSchema) },
          async (args, ctx) => {
            const input = (args as { confirm?: { operation: string; args?: Record<string, unknown> } }).confirm;
            return input
              ? confirmForCodeApi(mcp, ctx, input, { manifest, tokens, policy })
              : { content: [{ type: "text", text: "usage" }] };
          },
        );
        return mcp;
      },
    });
    try {
      const { client, prompts } = await connectClient(handle.url, { pin: "2026-07-28" }, {
        action: "accept",
        content: { confirm: true },
      });
      const r = await client.callTool({
        name: "demo_code_api",
        arguments: { confirm: { operation: "thing.delete", args: { id: "T-4" } } },
      });
      expect(prompts()).toBe(1);
      const { confirmToken } = JSON.parse(text(r)) as { confirmToken: string };
      const ok = await callBridge(bridge.address, "thing.delete", { id: "T-4" }, { confirmToken });
      expect(ok.summary).toEqual({ deleted: "/things/T-4" });
      await client.close();
    } finally {
      await handle.close();
    }
  });

  it("leaves the tool's input schema empty without confirm", () => {
    const { definition } = createCodeApiTool({ toolName: "t", cliBinaryName: "c", socketEnvVar: "X" });
    expect(definition.inputSchema.properties).toEqual({});
  });
});
