import { Client } from "@modelcontextprotocol/client";
import { fromJsonSchema, InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { buildInputSchema, type ConsolidatedToolDef } from "./dispatcher.js";

// `fields` is a string for `get` and an object for `create`, like
// ultra-jira-mcp's jira_issue.
const tool: ConsolidatedToolDef = {
  name: "thing",
  description: "things",
  actions: {
    get: {
      description: "fetch",
      operation: "thing.get",
      schema: z.object({ id: z.string(), fields: z.string().optional() }),
    },
    create: {
      description: "create",
      operation: "thing.create",
      schema: z.object({ fields: z.record(z.string(), z.unknown()) }),
    },
  },
};

describe("buildInputSchema with fields whose type differs by action", () => {
  it("emits anyOf with each action's shape and keeps one description", () => {
    const fields = buildInputSchema(tool).properties.fields as Record<string, unknown>;
    expect(fields.anyOf).toEqual([{ type: "string" }, expect.objectContaining({ type: "object" })]);
    expect(fields.type).toBeUndefined();
    expect(fields.description).toBe("(used by: get, create)");
  });

  it("keeps a single schema when actions agree", () => {
    expect(buildInputSchema(tool).properties.id).toEqual({ type: "string", description: "(used by: get)" });
  });

  it("passes SDK v2 McpServer argument validation for every action", async () => {
    // McpServer validates arguments against the listed schema before the
    // handler runs; with a first-action-wins merge, `create` was rejected.
    const mcp = new McpServer({ name: "t", version: "0" });
    mcp.registerTool(tool.name, { inputSchema: fromJsonSchema(buildInputSchema(tool)) }, async (args) => ({
      content: [{ type: "text", text: JSON.stringify(args) }],
    }));
    const client = new Client({ name: "c", version: "0" });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(serverT), client.connect(clientT)]);

    const create = await client.callTool({ name: "thing", arguments: { action: "create", fields: { summary: "S" } } });
    expect(create.isError).toBeFalsy();
    const get = await client.callTool({ name: "thing", arguments: { action: "get", id: "T-1", fields: "summary" } });
    expect(get.isError).toBeFalsy();

    // Still a real schema: a wrong type is refused.
    const bad = await client
      .callTool({ name: "thing", arguments: { action: "get", id: "T-1", fields: 42 } })
      .catch((err: unknown) => ({ isError: true, err }));
    expect(bad.isError).toBe(true);
    await client.close();
  });
});
