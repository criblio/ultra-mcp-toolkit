import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ElicitRequestSchema, type ElicitRequest, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";

import type { Client } from "../client/index.js";
import { defaultExecute, invokeOperationRaw, type ExecuteFn, type Manifest, type Operation } from "../core/manifest.js";
import {
  buildConfirmRequest,
  ConfirmationError,
  elicitConfirmation,
  withConfirmation,
  type ConfirmFn,
} from "./index.js";

const deleteOp: Operation = {
  name: "thing.delete",
  description: "Delete a thing.",
  verb: "DELETE",
  pathTemplate: "/things/{id}",
  params: [
    { name: "id", role: "path", required: true },
    { name: "cascade", role: "query" },
  ],
  confirm: { typeToConfirm: "id" },
};
const getOp: Operation = {
  name: "thing.get",
  description: "Fetch a thing.",
  verb: "GET",
  pathTemplate: "/things/{id}",
  params: [{ name: "id", role: "path", required: true }],
};

function ctx(op: Operation, args: Record<string, unknown> = { id: "T-1" }) {
  return { op, client: {} as Client, path: "/x", queryParams: {}, body: undefined, args };
}

describe("withConfirmation", () => {
  const ok: ExecuteFn = async () => "ran";

  it("returns the execute function unchanged when nothing needs confirming", () => {
    expect(withConfirmation(ok, { actions: [], confirm: vi.fn() })).toBe(ok);
  });

  it("runs unlisted operations without asking", async () => {
    const confirm = vi.fn<ConfirmFn>();
    const exec = withConfirmation(ok, { actions: ["thing.delete"], confirm });
    expect(await exec(ctx(getOp))).toBe("ran");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("runs a listed operation once confirmed, passing the request through", async () => {
    const confirm = vi.fn<ConfirmFn>(async () => ({ outcome: "confirmed" }));
    const exec = withConfirmation(ok, { actions: ["thing.delete"], confirm });
    expect(await exec(ctx(deleteOp))).toBe("ran");
    expect(confirm.mock.calls[0][0]).toMatchObject({
      op: deleteOp,
      typeToConfirm: { param: "id", expected: "T-1" },
    });
  });

  it("refuses a declined operation without executing it", async () => {
    const execute = vi.fn(ok);
    const exec = withConfirmation(execute, {
      actions: ["thing.delete"],
      confirm: async () => ({ outcome: "declined", detail: "prompt dismissed" }),
    });
    const err = await exec(ctx(deleteOp)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfirmationError);
    expect((err as ConfirmationError).operationName).toBe("thing.delete");
    expect((err as Error).message).toBe(
      "thing.delete was not run: the user did not confirm it (prompt dismissed). Don't retry unless the user asks.",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("allows by default when the client can't ask", async () => {
    const exec = withConfirmation(ok, {
      actions: ["thing.delete"],
      confirm: async () => ({ outcome: "unsupported" }),
    });
    expect(await exec(ctx(deleteOp))).toBe("ran");
  });

  it("denies when the client can't ask and the policy is deny", async () => {
    const exec = withConfirmation(ok, {
      actions: ["thing.delete"],
      confirm: async () => ({ outcome: "unsupported" }),
      onUnsupported: "deny",
      configHint: "DEMO_CONFIRM_ACTIONS",
    });
    await expect(exec(ctx(deleteOp))).rejects.toThrow(
      /requires user confirmation, but this client can't ask the user.*Remove it from DEMO_CONFIRM_ACTIONS/,
    );
  });
});

describe("buildConfirmRequest", () => {
  it("fills {param} placeholders in a custom message, leaving unknown ones", () => {
    const op = { ...getOp, confirm: { message: "Delete {id} ({missing})?" } };
    expect(buildConfirmRequest(op, { id: "T-9" }).message).toBe("Delete T-9 ({missing})?");
  });

  it("builds a default message from the description and scalar params only", () => {
    const req = buildConfirmRequest(deleteOp, {
      id: "T-1",
      cascade: true,
      body: { nested: 1 },
      notAParam: "x",
    });
    expect(req.message).toBe("Allow thing.delete?\nDelete a thing.\nid: T-1\ncascade: true");
  });

  it("truncates long argument values", () => {
    const req = buildConfirmRequest(getOp, { id: "x".repeat(200) });
    expect(req.message.split("\n")[2]).toHaveLength("id: ".length + 80);
  });

  it("only asks for typed confirmation when the argument has a value", () => {
    expect(buildConfirmRequest(deleteOp, { id: 42 }).typeToConfirm).toEqual({ param: "id", expected: "42" });
    expect(buildConfirmRequest(deleteOp, {}).typeToConfirm).toBeUndefined();
    expect(buildConfirmRequest(deleteOp, { id: "" }).typeToConfirm).toBeUndefined();
  });
});

describe("elicitConfirmation over a real client/server pair", () => {
  type Respond = (req: ElicitRequest) => ElicitResult | Promise<ElicitResult>;

  async function connect(respond?: Respond, elicitation: Record<string, unknown> | null = { form: {} }) {
    const server = new Server({ name: "s", version: "0" }, { capabilities: {} });
    const client = new McpClient(
      { name: "c", version: "0" },
      { capabilities: elicitation ? { elicitation } : {} },
    );
    const seen: ElicitRequest[] = [];
    if (elicitation && respond) {
      client.setRequestHandler(ElicitRequestSchema, async (req) => {
        seen.push(req);
        return respond(req);
      });
    }
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    return { server, seen };
  }

  const plain = buildConfirmRequest(getOp, { id: "T-1" });
  const typed = buildConfirmRequest(deleteOp, { id: "T-1" });

  it("reports unsupported when the client didn't declare elicitation", async () => {
    const { server } = await connect(undefined, null);
    expect(await elicitConfirmation(server)(plain)).toEqual({ outcome: "unsupported" });
  });

  it("treats a legacy empty elicitation capability as form support", async () => {
    const { server, seen } = await connect(() => ({ action: "accept", content: { confirm: true } }), {});
    expect(await elicitConfirmation(server)(plain)).toEqual({ outcome: "confirmed" });
    expect(seen).toHaveLength(1);
  });

  it("asks with a checkbox and confirms only when it is checked", async () => {
    const yes = await connect(() => ({ action: "accept", content: { confirm: true } }));
    expect(await elicitConfirmation(yes.server)(plain)).toEqual({ outcome: "confirmed" });
    expect(yes.seen[0].params).toMatchObject({
      mode: "form",
      message: plain.message,
      requestedSchema: { properties: { confirm: { type: "boolean", title: "Run thing.get" } }, required: ["confirm"] },
    });

    const unchecked = await connect(() => ({ action: "accept", content: { confirm: false } }));
    expect(await elicitConfirmation(unchecked.server)(plain)).toMatchObject({ outcome: "declined" });
  });

  it("maps decline and cancel to declined", async () => {
    const declined = await connect(() => ({ action: "decline" }));
    expect(await elicitConfirmation(declined.server)(plain)).toEqual({ outcome: "declined", detail: undefined });
    const cancelled = await connect(() => ({ action: "cancel" }));
    expect(await elicitConfirmation(cancelled.server)(plain)).toEqual({
      outcome: "declined",
      detail: "prompt dismissed",
    });
  });

  it("requires the typed value to match", async () => {
    const match = await connect(() => ({ action: "accept", content: { confirmation: " T-1 " } }));
    expect(await elicitConfirmation(match.server)(typed)).toEqual({ outcome: "confirmed" });
    expect(match.seen[0].params).toMatchObject({
      requestedSchema: { properties: { confirmation: { type: "string", title: "Type T-1 to confirm" } } },
    });

    const wrong = await connect(() => ({ action: "accept", content: { confirmation: "T-2" } }));
    expect(await elicitConfirmation(wrong.server)(typed)).toEqual({
      outcome: "declined",
      detail: 'typed "T-2", expected "T-1"',
    });
  });

  it("treats a failed prompt as declined", async () => {
    const { server } = await connect(() => {
      throw new Error("ui crashed");
    });
    expect(await elicitConfirmation(server)(plain)).toMatchObject({
      outcome: "declined",
      detail: expect.stringContaining("ui crashed"),
    });
  });

  it("gates a manifest call end to end through invokeOperationRaw", async () => {
    const manifest: Manifest = [deleteOp];
    const calls: string[] = [];
    const http = {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(async (path: string) => {
        calls.push(path);
        return {};
      }),
    } as unknown as Client;

    let answer = "T-7";
    const { server, seen } = await connect(() => ({ action: "accept", content: { confirmation: answer } }));
    const execute = withConfirmation(defaultExecute, {
      actions: ["thing.delete"],
      confirm: elicitConfirmation(server),
    });

    await invokeOperationRaw(manifest, http, "thing.delete", { id: "T-7" }, { execute });
    expect(calls).toEqual(["/things/T-7"]);
    expect(seen[0].params.message).toBe("Allow thing.delete?\nDelete a thing.\nid: T-7");

    answer = "nope";
    await expect(
      invokeOperationRaw(manifest, http, "thing.delete", { id: "T-7" }, { execute }),
    ).rejects.toBeInstanceOf(ConfirmationError);
    expect(calls).toHaveLength(1);
  });

  it("lets disabled_actions win before anyone is asked", async () => {
    const confirm = vi.fn<ConfirmFn>();
    const execute = withConfirmation(defaultExecute, { actions: ["thing.delete"], confirm });
    await expect(
      invokeOperationRaw([deleteOp], {} as Client, "thing.delete", { id: "T-1" }, {
        execute,
        disabledActions: ["thing.delete"],
      }),
    ).rejects.toThrow(/disabled/i);
    expect(confirm).not.toHaveBeenCalled();
  });
});
