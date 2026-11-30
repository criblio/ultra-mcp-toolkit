// Ask the user before running operations on a confirm list.
//
// Consolidated tools put reads and deletes behind one MCP tool, and hosts
// grant permissions per tool, so allowing a tool allows its deletes too.
// `disabled_actions` can only block outright; a confirm list sits between:
// allowed, once the user says yes.
//
// Two paths, because operations arrive two ways:
//   - Classic tools: the tool handler calls `confirmGate`, which returns
//     an `inputRequired` result the first time. The client shows the
//     prompt and retries the call with the answer (2026-07-28), or the
//     SDK pushes the prompt itself on 2025 sessions. The handler re-runs
//     from the top on every round, so call the gate before anything with
//     side effects.
//   - Code-api: the CLI's calls reach the bridge socket, not an MCP
//     request, so nothing there can ask the user. The bridge refuses a
//     listed operation without a confirm token; the agent gets one by
//     calling the code-api tool with `{ confirm: { operation, args } }`
//     (`confirmForCodeApi`), which asks the user and issues a single-use
//     token bound to that operation and those arguments.
//
// A client that can't show a prompt (no elicitation capability) follows
// `onUnsupported`: "allow" runs the operation as if confirmation weren't
// configured, "deny" refuses it.

import { createHash, randomBytes } from "node:crypto";

import {
  inputRequired,
  inputResponse,
  type ElicitRequestFormParams,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";

import type { Manifest, Operation } from "../core/manifest.js";

const INPUT_KEY = "confirm";

export interface ConfirmRequest {
  operation: string;
  message: string;
  // Set when the user must type `expected` back (the value of the
  // operation's `confirm.typeToConfirm` argument).
  typeToConfirm?: { param: string; expected: string };
}

export interface ConfirmPolicy {
  // Operation names that need confirming, e.g. the parsed
  // `confirmActions` from `parseToolFilterEnv`.
  actions: readonly string[];
  // When the client can't show a prompt. Default "allow".
  onUnsupported?: "allow" | "deny";
  // Where the user changes the list, for messages, e.g.
  // "JIRA_CONFIRM_ACTIONS".
  configHint?: string;
}

export type ConfirmGate =
  | { kind: "proceed" }
  // Return `result` from the tool handler; the client asks the user.
  | { kind: "ask"; result: InputRequiredResult }
  // Declined, or refused under onUnsupported: "deny". `message` is
  // phrased for the agent.
  | { kind: "stop"; message: string };

// Whether the client can show a form prompt. 2026-07-28 requests carry
// the client's capabilities in their envelope; 2025 sessions declared
// them in the handshake. A bare `elicitation: {}` predates modes and
// means form support.
export function clientCanConfirm(mcp: McpServer, ctx: ServerContext): boolean {
  const fromEnvelope = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
    "io.modelcontextprotocol/clientCapabilities"
  ] as { elicitation?: Record<string, unknown> } | undefined;
  const elicitation = (fromEnvelope ?? mcp.server.getClientCapabilities())?.elicitation;
  if (!elicitation) return false;
  return elicitation.form !== undefined || Object.keys(elicitation).length === 0;
}

export function confirmGate(
  mcp: McpServer,
  ctx: ServerContext,
  op: Operation,
  args: Record<string, unknown>,
  policy: ConfirmPolicy,
): ConfirmGate {
  if (!policy.actions.includes(op.name)) return { kind: "proceed" };
  if (!clientCanConfirm(mcp, ctx)) {
    if ((policy.onUnsupported ?? "allow") === "allow") return { kind: "proceed" };
    const hint = policy.configHint ? ` Remove it from ${policy.configHint} to run it without confirmation.` : "";
    return {
      kind: "stop",
      message: `${op.name} requires user confirmation, but this client can't show a confirmation prompt.${hint}`,
    };
  }

  const request = buildConfirmRequest(op, args);
  const answer = inputResponse(ctx.mcpReq.inputResponses, INPUT_KEY);
  if (answer.kind === "elicit") {
    if (answer.action !== "accept") return declined(op.name, answer.action === "cancel" ? "prompt dismissed" : undefined);
    const content = answer.content ?? {};
    if (request.typeToConfirm) {
      const typed = String(content.confirmation ?? "").trim();
      return typed === request.typeToConfirm.expected
        ? { kind: "proceed" }
        : declined(op.name, `typed "${typed}", expected "${request.typeToConfirm.expected}"`);
    }
    return content.confirm === true ? { kind: "proceed" } : declined(op.name, "box not checked");
  }

  const requestedSchema: ElicitRequestFormParams["requestedSchema"] = request.typeToConfirm
    ? {
        type: "object",
        properties: {
          confirmation: { type: "string", title: `Type ${request.typeToConfirm.expected} to confirm`, minLength: 1 },
        },
        required: ["confirmation"],
      }
    : {
        type: "object",
        properties: { confirm: { type: "boolean", title: `Run ${op.name}`, default: false } },
        required: ["confirm"],
      };
  return {
    kind: "ask",
    result: inputRequired({
      inputRequests: { [INPUT_KEY]: inputRequired.elicit({ message: request.message, requestedSchema }) },
    }),
  };
}

function declined(operation: string, detail: string | undefined): ConfirmGate {
  // Phrased for the agent: a decline is the user's answer, not a
  // transient failure to work around.
  const why = detail ? ` (${detail})` : "";
  return {
    kind: "stop",
    message: `${operation} was not run: the user did not confirm it${why}. Don't retry unless the user asks.`,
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
  return { operation: op.name, message, typeToConfirm };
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

// --- Code-api: single-use confirm tokens --------------------------------

export interface ConfirmTokens {
  issue(operation: string, args: Record<string, unknown>): { token: string; expiresInSeconds: number };
  // True once per token, and only for the operation and arguments it was
  // issued for, before it expires.
  consume(token: string, operation: string, args: Record<string, unknown>): boolean;
}

export function createConfirmTokens(opts: { ttlMs?: number; now?: () => number } = {}): ConfirmTokens {
  const ttlMs = opts.ttlMs ?? 5 * 60 * 1000;
  const now = opts.now ?? Date.now;
  const tokens = new Map<string, { key: string; expiresAt: number }>();

  const prune = () => {
    const t = now();
    for (const [token, entry] of tokens) if (entry.expiresAt <= t) tokens.delete(token);
  };

  return {
    issue(operation, args) {
      prune();
      const token = randomBytes(18).toString("base64url");
      tokens.set(token, { key: callKey(operation, args), expiresAt: now() + ttlMs });
      return { token, expiresInSeconds: Math.round(ttlMs / 1000) };
    },
    consume(token, operation, args) {
      prune();
      const entry = tokens.get(token);
      if (!entry || entry.key !== callKey(operation, args)) return false;
      tokens.delete(token);
      return true;
    },
  };
}

// Operation plus arguments, independent of key order.
function callKey(operation: string, args: Record<string, unknown>): string {
  return createHash("sha256").update(`${operation}\n${stableStringify(args)}`).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export interface CodeApiConfirmInput {
  operation: string;
  args?: Record<string, unknown>;
}

export interface CodeApiConfirmOpts {
  manifest: Manifest;
  tokens: ConfirmTokens;
  policy: ConfirmPolicy;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

// The code-api tool's `confirm` action: asks the user (through
// confirmGate) and, once confirmed, returns a token the CLI passes as
// --confirm-token. Return the result from the tool handler as-is.
export function confirmForCodeApi(
  mcp: McpServer,
  ctx: ServerContext,
  input: CodeApiConfirmInput,
  opts: CodeApiConfirmOpts,
): ToolResult | InputRequiredResult {
  const op = opts.manifest.find((o) => o.name === input.operation);
  if (!op) return errorResult(`Unknown operation: ${input.operation}`);
  const args = input.args ?? {};
  if (!opts.policy.actions.includes(op.name)) {
    return textResult({ operation: op.name, confirmed: true, note: "This operation doesn't need confirmation; run it directly." });
  }
  const gate = confirmGate(mcp, ctx, op, args, opts.policy);
  if (gate.kind === "ask") return gate.result;
  if (gate.kind === "stop") return errorResult(gate.message);
  const { token, expiresInSeconds } = opts.tokens.issue(op.name, args);
  return textResult({
    operation: op.name,
    confirmToken: token,
    expiresInSeconds,
    usage: `Rerun the command with --confirm-token=${token} and the same arguments. The token works once.`,
  });
}

function textResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
