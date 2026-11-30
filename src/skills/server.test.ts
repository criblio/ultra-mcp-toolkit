import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { skillFromFiles } from "./load.js";
import { createSkillsHandlers, registerSkills, SKILLS_EXTENSION_ID, skillFileUri } from "./server.js";

const jira = skillFromFiles({
  "SKILL.md": "---\nname: jira\ndescription: Query Jira.\nmetadata:\n  version: 1.0.0\n---\n# Jira\n",
  "references/jql.md": "# JQL\n",
  "references/deep/x.md": "x",
  "assets/logo.png": new Uint8Array([137, 80, 78, 71]),
});
const other = skillFromFiles({ "SKILL.md": "---\nname: other\ndescription: Other.\n---\n" });

function expectInvalidParams(fn: () => unknown) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(ErrorCode.InvalidParams);
  }
}

describe("createSkillsHandlers", () => {
  const h = createSkillsHandlers([jira, other]);

  it("lists every skill with frontmatter and a full resource manifest", () => {
    const res = h.list();
    expect(res).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "public" });
    expect(res.skills.map((s) => s.uri)).toEqual(["skill://jira/SKILL.md", "skill://other/SKILL.md"]);
    const j = res.skills[0];
    expect(j.frontmatter).toEqual({ name: "jira", description: "Query Jira.", metadata: { version: "1.0.0" } });
    expect(j.resources.map((r) => r.uri)).toEqual([
      "skill://jira/SKILL.md",
      "skill://jira/assets/logo.png",
      "skill://jira/references/deep/x.md",
      "skill://jira/references/jql.md",
    ]);
    for (const r of j.resources) {
      expect(r.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(r.size).toBeGreaterThan(0);
    }
  });

  it("honors ttl and cache scope overrides", () => {
    expect(createSkillsHandlers([jira], { ttlMs: 5, cacheScope: "private" }).list()).toMatchObject({
      ttlMs: 5,
      cacheScope: "private",
    });
  });

  it("gets a skill by its SKILL.md URI", () => {
    expect(h.get("skill://jira/SKILL.md").skill).toEqual(h.list().skills[0]);
  });

  it("rejects get on unknown skills and non-SKILL.md URIs", () => {
    expectInvalidParams(() => h.get("skill://nope/SKILL.md"));
    expectInvalidParams(() => h.get("skill://jira/references/jql.md"));
    expectInvalidParams(() => h.get("skill://jira"));
    expectInvalidParams(() => h.get("jira://issue/X-1"));
  });

  it("reads text as text and binary as base64 blob", () => {
    expect(h.read("skill://jira/references/jql.md")?.contents).toEqual([
      { uri: "skill://jira/references/jql.md", mimeType: "text/markdown", text: "# JQL\n" },
    ]);
    expect(h.read("skill://jira/assets/logo.png")?.contents).toEqual([
      { uri: "skill://jira/assets/logo.png", mimeType: "image/png", blob: "iVBORw==" },
    ]);
  });

  it("returns undefined for non-skill URIs and throws for unknown skill files", () => {
    expect(h.read("jira://issue/X-1")).toBeUndefined();
    expectInvalidParams(() => h.read("skill://jira/references/missing.md"));
    expectInvalidParams(() => h.read("skill://nope/SKILL.md"));
  });

  it("lists direct children of a directory, directories first-class", () => {
    expect(h.readDirectory("skill://jira").resources).toEqual([
      { uri: "skill://jira/SKILL.md", name: "SKILL.md", mimeType: "text/markdown" },
      { uri: "skill://jira/assets", name: "assets", mimeType: "inode/directory" },
      { uri: "skill://jira/references", name: "references", mimeType: "inode/directory" },
    ]);
    expect(h.readDirectory("skill://jira/references").resources).toEqual([
      { uri: "skill://jira/references/deep", name: "deep", mimeType: "inode/directory" },
      { uri: "skill://jira/references/jql.md", name: "jql.md", mimeType: "text/markdown" },
    ]);
  });

  it("rejects directory reads of files and missing paths", () => {
    expectInvalidParams(() => h.readDirectory("skill://jira/SKILL.md"));
    expectInvalidParams(() => h.readDirectory("skill://jira/nope"));
    expectInvalidParams(() => h.readDirectory("jira://projects"));
  });

  it("rejects duplicate skill names", () => {
    expect(() => createSkillsHandlers([jira, jira])).toThrow(/duplicate skill name/);
  });

  it("percent-encodes path segments in URIs and decodes them on read", () => {
    const spaced = skillFromFiles({ "SKILL.md": "---\nname: s\ndescription: d\n---\n", "my notes.md": "n" });
    const hs = createSkillsHandlers([spaced]);
    const uri = skillFileUri("s", "my notes.md");
    expect(uri).toBe("skill://s/my%20notes.md");
    expect(hs.list().skills[0].resources.map((r) => r.uri)).toContain(uri);
    expect(hs.read(uri)?.contents[0]).toMatchObject({ text: "n" });
  });
});

describe("registerSkills over a real client/server pair", () => {
  const Loose = z.object({}).passthrough();

  async function connect(build: (server: Server) => void) {
    const server = new Server({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    build(server);
    const client = new Client({ name: "c", version: "0.0.0" });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    return client;
  }

  it("declares the extension and resources capability alongside existing ones", async () => {
    const client = await connect((s) => registerSkills(s, [jira]));
    const caps = client.getServerCapabilities();
    expect(caps?.tools).toEqual({});
    expect(caps?.resources).toEqual({});
    expect(caps?.extensions).toEqual({ [SKILLS_EXTENSION_ID]: { directoryRead: true } });
  });

  it("omits directoryRead when disabled and leaves the method unhandled", async () => {
    const client = await connect((s) => registerSkills(s, [jira], { directoryRead: false }));
    expect(client.getServerCapabilities()?.extensions).toEqual({ [SKILLS_EXTENSION_ID]: {} });
    await expect(
      client.request({ method: "resources/directory/read", params: { uri: "skill://jira" } }, Loose),
    ).rejects.toMatchObject({ code: ErrorCode.MethodNotFound });
  });

  it("serves skills/list, skills/get, and resources/read", async () => {
    const client = await connect((s) => registerSkills(s, [jira]));
    const list = (await client.request({ method: "skills/list", params: {} }, Loose)) as {
      skills: Array<{ uri: string }>;
    };
    expect(list.skills.map((s) => s.uri)).toEqual(["skill://jira/SKILL.md"]);

    const got = (await client.request({ method: "skills/get", params: { uri: "skill://jira/SKILL.md" } }, Loose)) as {
      skill: { frontmatter: { name: string } };
    };
    expect(got.skill.frontmatter.name).toBe("jira");

    const read = await client.readResource({ uri: "skill://jira/references/jql.md" });
    expect(read.contents[0]).toMatchObject({ text: "# JQL\n", mimeType: "text/markdown" });
  });

  it("maps unknown skills to InvalidParams on the wire", async () => {
    const client = await connect((s) => registerSkills(s, [jira]));
    await expect(
      client.request({ method: "skills/get", params: { uri: "skill://nope/SKILL.md" } }, Loose),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  it("delegates non-skill URIs to the server's own resource reader", async () => {
    const client = await connect((s) =>
      registerSkills(s, [jira], {
        readResource: (req) => ({ contents: [{ uri: req.params.uri, text: "from server" }] }),
      }),
    );
    const own = await client.readResource({ uri: "jira://projects" });
    expect(own.contents[0]).toMatchObject({ text: "from server" });
    const skill = await client.readResource({ uri: "skill://jira/SKILL.md" });
    expect(skill.contents[0]).toMatchObject({ mimeType: "text/markdown" });
  });

  it("rejects non-skill URIs when no fallback reader is given", async () => {
    const client = await connect((s) => registerSkills(s, [jira]));
    await expect(client.readResource({ uri: "jira://projects" })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
    });
  });

  it("throws if called after connect", async () => {
    const server = new Server({ name: "t", version: "0" }, { capabilities: {} });
    const [, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    expect(() => registerSkills(server, [jira])).toThrow(/after connecting/);
  });
});
