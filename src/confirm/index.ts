// Ask the user before running operations they've marked as needing
// confirmation.
//
// Consolidated tools put reads and deletes behind one MCP tool, and
// hosts grant permissions per tool, so allowing `jira_issue` also
// allows its delete action. In code-api mode one allow rule for the CLI
// covers every operation. `disabled_actions` can only block outright;
// this adds "allowed, once the user says yes".
//
// `withConfirmation` wraps an `ExecuteFn`, the one choke point both
// classic tools and the code-api bridge go through. How the user is
// asked is a separate `ConfirmFn`; `elicitConfirmation` asks through
// MCP elicitation.

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/sdk/types.js";

import { OperationError, type ExecuteFn, type Operation } from "../core/manifest.js";

export interface ConfirmRequest {
  op: Operation;
  args: Record<string, unknown>;
  message: string;
  // Set when the user must type `expected` back (the value of the
  // operation's `confirm.typeToConfirm` argument).
  typeToConfirm?: { param: string; expected: string };
}

export interface ConfirmResult {
  // "unsupported": the client has no way to ask the user.
  outcome: "confirmed" | "declined" | "unsupported";
  detail?: string;
}

export type ConfirmFn = (request: ConfirmRequest) => Promise<ConfirmResult>;

export class ConfirmationError extends OperationError {
  constructor(message: string, operation: string) {
    super(message, operation);
    this.name = "ConfirmationError";
  }
}

export interface WithConfirmationOpts {
  // Operation names that need confirming, e.g. the parsed
  // `confirmActions` from `parseToolFilterEnv`.
  actions: readonly string[];
  confirm: ConfirmFn;
  // When the client can't ask the user: "allow" runs the operation as
  // before confirmation existed; "deny" refuses. Default "allow", so
  // turning confirmation on never breaks a client that predates
  // elicitation. Use `disabled_actions` for a hard block.
  onUnsupported?: "allow" | "deny";
  // Where the user changes the list, for error messages, e.g.
  // "JIRA_CONFIRM_ACTIONS".
  configHint?: string;
}

export function withConfirmation(execute: ExecuteFn, opts: WithConfirmationOpts): ExecuteFn {
  const actions = new Set(opts.actions);
  if (actions.size === 0) return execute;
  const onUnsupported = opts.onUnsupported ?? "allow";

  return async (ctx) => {
    if (!actions.has(ctx.op.name)) return execute(ctx);

    const result = await opts.confirm(buildConfirmRequest(ctx.op, ctx.args ?? {}));
    if (result.outcome === "confirmed") return execute(ctx);
    if (result.outcome === "unsupported" && onUnsupported === "allow") return execute(ctx);

    const name = ctx.op.name;
    if (result.outcome === "unsupported") {
      const hint = opts.configHint ? ` Remove it from ${opts.configHint} to run it without confirmation.` : "";
      throw new ConfirmationError(
        `${name} requires user confirmation, but this client can't ask the user (no elicitation support).${hint}`,
        name,
      );
    }
    // Phrased for the agent: a decline is the user's answer, not a
    // transient failure to work around.
    const detail = result.detail ? ` (${result.detail})` : "";
    throw new ConfirmationError(
      `${name} was not run: the user did not confirm it${detail}. Don't retry unless the user asks.`,
      name,
    );
  };
}

export function buildConfirmRequest(op: Operation, args: Record<string, unknown>): ConfirmRequest {
  const spec = op.confirm;
  const message = spec?.message ? interpolate(spec.message, args) : defaultMessage(op, args);
  const param = spec?.typeToConfirm;
  const value = param === undefined ? undefined : args[param];
  const typeToConfirm =
    param !== undefined && (typeof value === "string" || typeof value === "number") && String(value) !== ""
      ? { param, expected: String(value) }
      : undefined;
  return { op, args, message, typeToConfirm };
}

export interface ElicitConfirmationOpts {
  // How long to wait for the user. The SDK's default request timeout
  // (60s) is short for a human decision. Default: 5 minutes.
  timeoutMs?: number;
}

// A ConfirmFn that asks through MCP form elicitation on `server`.
// Reports "unsupported" when the client didn't declare form
// elicitation, so `withConfirmation`'s policy decides.
export function elicitConfirmation(server: Server, opts: ElicitConfirmationOpts = {}): ConfirmFn {
  const timeout = opts.timeoutMs ?? 5 * 60 * 1000;

  return async (req) => {
    if (server.getClientCapabilities()?.elicitation?.form === undefined) {
      return { outcome: "unsupported" };
    }

    const requestedSchema: ElicitRequestFormParams["requestedSchema"] = req.typeToConfirm
      ? {
          type: "object",
          properties: {
            confirmation: {
              type: "string",
              title: `Type ${req.typeToConfirm.expected} to confirm`,
              minLength: 1,
            },
          },
          required: ["confirmation"],
        }
      : {
          type: "object",
          properties: {
            confirm: { type: "boolean", title: `Run ${req.op.name}`, default: false },
          },
          required: ["confirm"],
        };

    let result;
    try {
      result = await server.elicitInput({ mode: "form", message: req.message, requestedSchema }, { timeout });
    } catch (err) {
      // A failed prompt is not a yes.
      return { outcome: "declined", detail: `confirmation prompt failed: ${(err as Error).message}` };
    }

    if (result.action !== "accept") {
      return { outcome: "declined", detail: result.action === "cancel" ? "prompt dismissed" : undefined };
    }
    const content = result.content ?? {};
    if (req.typeToConfirm) {
      const typed = String(content.confirmation ?? "").trim();
      return typed === req.typeToConfirm.expected
        ? { outcome: "confirmed" }
        : { outcome: "declined", detail: `typed "${typed}", expected "${req.typeToConfirm.expected}"` };
    }
    return content.confirm === true ? { outcome: "confirmed" } : { outcome: "declined", detail: "box not checked" };
  };
}

function interpolate(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (whole, key: string) => {
    const v = args[key];
    return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : whole;
  });
}

const MAX_ARG_CHARS = 80;

function defaultMessage(op: Operation, args: Record<string, unknown>): string {
  const lines = [`Allow ${op.name}?`];
  if (op.description) lines.push(op.description);
  const known = new Set(op.params.map((p) => p.name));
  for (const [key, v] of Object.entries(args)) {
    if (!known.has(key)) continue;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    const text = String(v);
    lines.push(`${key}: ${text.length > MAX_ARG_CHARS ? `${text.slice(0, MAX_ARG_CHARS - 1)}…` : text}`);
  }
  return lines.join("\n");
}
