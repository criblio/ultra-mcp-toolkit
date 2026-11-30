// Serving skills is the SDK's job (loadSkills + attach). This guards the
// toolkit side: a catalog loaded once and attached in startHttpServer's
// per-session / per-request factory serves both protocol eras, next to
// the server's own resources.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { startHttpServer, type HttpServerHandle } from "../boot/http.js";

let root: string;
let handle: HttpServerHandle;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-serve-"));
  await fs.mkdir(path.join(root, "demo", "references"), { recursive: true });
  await fs.writeFile(path.join(root, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill.\n---\n# Demo\n");
  await fs.writeFile(path.join(root, "demo", "references", "a.md"), "# A\n");
  const catalog = await loadSkills(root, { cacheHint: { ttlMs: 3_600_000, cacheScope: "public" } });
  handle = await startHttpServer({
    port: 0,
    createServer: () => {
      const mcp = new McpServer({ name: "s", version: "1" });
      mcp.registerResource("Things", "demo://things", { mimeType: "application/json" }, async (uri) => ({
        contents: [{ uri: uri.href, text: "[]" }],
      }));
      catalog.attach(mcp);
      return mcp;
    },
  });
});

afterAll(async () => {
  await handle.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe("SDK skills through the toolkit's HTTP factory", () => {
  it.each([
    ["2025-11-25", "legacy" as const],
    ["2026-07-28", { pin: "2026-07-28" }],
  ])("serves skills/list, skill files, and the server's own resources (%s)", async (_label, mode) => {
    const client = new Client({ name: "c", version: "1" }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
    expect(client.getServerCapabilities()?.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
    const list = (await client.request({ method: "skills/list", params: {} }, z.object({}).passthrough())) as {
      skills: Array<{ uri: string; resources: unknown[] }>;
    };
    expect(list.skills.map((s) => s.uri)).toEqual(["skill://demo/SKILL.md"]);
    expect(list.skills[0].resources).toHaveLength(2);
    expect((await client.readResource({ uri: "skill://demo/references/a.md" })).contents[0]).toMatchObject({
      text: "# A\n",
    });
    expect((await client.readResource({ uri: "demo://things" })).contents[0]).toMatchObject({ text: "[]" });
    await client.close();
  });
});
