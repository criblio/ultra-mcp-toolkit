// Server side of the MCP skills extension (SEP-2640,
// `io.modelcontextprotocol/skills`).
//
// Why serve skills from the MCP server at all: a skill costs its
// name + description in context until the agent needs it, then loads
// on demand. That's the progressive-disclosure layer between tool
// schemas (always loaded) and `<cli> --help` (costs a call). Served
// from the server, the skill is versioned with the code it describes
// instead of rotting in ~/.claude/skills.
//
// Content is static for the life of the process. Keep it that way:
// hosts cache by digest and bind approvals to it, so per-session
// values (socket paths, tokens) belong in tool responses, not skills.

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ErrorCode,
  McpError,
  ReadResourceRequestSchema,
  type ReadResourceRequest,
  type ReadResourceResult,
  type ServerNotification,
  type ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { FrontmatterValue } from "./frontmatter.js";
import type { Skill, SkillFile } from "./load.js";

export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

const SCHEME = "skill://";
const DIRECTORY_MIME = "inode/directory";

export type SkillResourceEntry = {
  uri: string;
  digest: string;
  size: number;
};

export type SkillDescriptor = {
  uri: string;
  frontmatter: Record<string, FrontmatterValue>;
  resources: SkillResourceEntry[];
};

// Type aliases rather than interfaces: the SDK's handler result type
// is an index-signature object, which interfaces don't satisfy.
type CacheFields = {
  resultType: "complete";
  ttlMs: number;
  cacheScope: string;
};

export type ListSkillsResult = CacheFields & {
  skills: SkillDescriptor[];
};

export type GetSkillResult = CacheFields & {
  skill: SkillDescriptor;
};

export type ReadResourceDirectoryResult = CacheFields & {
  resources: Array<{ uri: string; name: string; mimeType: string }>;
};

export type SkillReadResult = ReadResourceResult & CacheFields;

export interface SkillsHandlerOpts {
  // How long hosts may cache listings and file reads. Content can't
  // change while the process runs, but a host's cache has to expire
  // eventually to notice a server upgrade. Default: one hour.
  ttlMs?: number;
  // Default "public": skill content is identical for every user, so
  // hosts may share cached copies across users.
  cacheScope?: string;
}

export interface SkillsHandlers {
  list(): ListSkillsResult;
  get(uri: string): GetSkillResult;
  // Undefined when `uri` isn't a `skill://` URI, so a server's own
  // resources/read handler can take over. Throws InvalidParams for a
  // `skill://` URI that names no served file.
  read(uri: string): SkillReadResult | undefined;
  readDirectory(uri: string): ReadResourceDirectoryResult;
}

export function skillFileUri(skillName: string, filePath: string): string {
  return `${SCHEME}${skillName}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

export function createSkillsHandlers(
  skills: readonly Skill[],
  opts: SkillsHandlerOpts = {},
): SkillsHandlers {
  const cache: CacheFields = {
    resultType: "complete",
    ttlMs: opts.ttlMs ?? 60 * 60 * 1000,
    cacheScope: opts.cacheScope ?? "public",
  };

  const byName = new Map<string, Skill>();
  for (const skill of skills) {
    // Identity is server + URI, and the URI derives from the name, so
    // two skills with one name would shadow each other.
    if (byName.has(skill.name)) {
      throw new Error(`duplicate skill name "${skill.name}"`);
    }
    byName.set(skill.name, skill);
  }

  const descriptors = new Map<string, SkillDescriptor>();
  for (const skill of skills) {
    descriptors.set(skill.name, {
      uri: skillFileUri(skill.name, "SKILL.md"),
      frontmatter: skill.frontmatter,
      resources: skill.files.map((f) => ({
        uri: skillFileUri(skill.name, f.path),
        digest: f.digest,
        size: f.size,
      })),
    });
  }

  // Splits `skill://<name>/<path>` into the skill and the decoded
  // relative path ("" for the skill root). Undefined for non-skill URIs.
  function locate(uri: string): { skill: Skill; relPath: string } | undefined {
    if (!uri.startsWith(SCHEME)) return undefined;
    const rest = uri.slice(SCHEME.length);
    const slash = rest.indexOf("/");
    const name = slash === -1 ? rest : rest.slice(0, slash);
    const skill = byName.get(name);
    if (!skill) throw invalid(`No skill is served at ${uri}`);
    let relPath = "";
    if (slash !== -1) {
      try {
        relPath = rest.slice(slash + 1).split("/").map(decodeURIComponent).join("/");
      } catch {
        throw invalid(`Malformed skill URI: ${uri}`);
      }
    }
    return { skill, relPath };
  }

  return {
    list() {
      return { ...cache, skills: [...descriptors.values()] };
    },

    get(uri) {
      const loc = locate(uri);
      if (!loc || loc.relPath !== "SKILL.md") {
        throw invalid(`No skill is served at ${uri}`);
      }
      return { ...cache, skill: descriptors.get(loc.skill.name)! };
    },

    read(uri) {
      const loc = locate(uri);
      if (!loc) return undefined;
      const file = loc.skill.files.find((f) => f.path === loc.relPath);
      if (!file) throw invalid(`No skill file is served at ${uri}`);
      return { ...cache, contents: [fileContents(uri, file)] };
    },

    readDirectory(uri) {
      const loc = locate(uri);
      if (!loc) throw invalid(`Not a skill directory: ${uri}`);
      // Directory URIs carry no trailing slash; tolerate one anyway.
      const dir = loc.relPath.replace(/\/+$/, "");
      const prefix = dir === "" ? "" : `${dir}/`;
      const children = new Map<string, { isDir: boolean; file?: SkillFile }>();
      for (const f of loc.skill.files) {
        if (!f.path.startsWith(prefix)) continue;
        const remainder = f.path.slice(prefix.length);
        const slash = remainder.indexOf("/");
        if (slash === -1) children.set(remainder, { isDir: false, file: f });
        else children.set(remainder.slice(0, slash), { isDir: true });
      }
      // Skills hold only files, so "no children" means the URI is a
      // file or doesn't exist — both InvalidParams per the spec.
      if (children.size === 0) throw invalid(`Not a skill directory: ${uri}`);
      const resources = [...children.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, child]) => ({
          uri: skillFileUri(loc.skill.name, prefix + name),
          name,
          mimeType: child.isDir ? DIRECTORY_MIME : child.file!.mimeType,
        }));
      return { ...cache, resources };
    },
  };
}

export interface RegisterSkillsOpts extends SkillsHandlerOpts {
  // The server's own resources/read handler, for non-`skill://` URIs.
  // The SDK keeps one handler per method and registering replaces the
  // previous one, so a server with its own resources passes its reader
  // here instead of registering resources/read itself.
  readResource?: (
    request: ReadResourceRequest,
    extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  ) => ReadResourceResult | Promise<ReadResourceResult>;
  // Advertise and serve resources/directory/read. Default true: hosts
  // that expose directory browsing to the model let it discover a
  // skill's references without the SKILL.md having to list them all.
  directoryRead?: boolean;
}

const ListSkillsRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).optional(),
});

const GetSkillRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string() }),
});

const ReadResourceDirectoryRequestSchema = z.object({
  method: z.literal("resources/directory/read"),
  params: z.object({ uri: z.string(), cursor: z.string().optional() }),
});

// Declares the extension and installs its handlers. Call before
// `server.connect()` — capabilities are fixed once a transport is
// attached. With `startHttpServer`, call it inside `createServer` so
// every session's Server gets it; load the skills once, outside.
export function registerSkills(
  server: Server,
  skills: readonly Skill[],
  opts: RegisterSkillsOpts = {},
): SkillsHandlers {
  const handlers = createSkillsHandlers(skills, opts);
  const directoryRead = opts.directoryRead ?? true;

  server.registerCapabilities({
    resources: {},
    extensions: { [SKILLS_EXTENSION_ID]: directoryRead ? { directoryRead: true } : {} },
  });

  server.setRequestHandler(ListSkillsRequestSchema, () => handlers.list());
  server.setRequestHandler(GetSkillRequestSchema, (req) => handlers.get(req.params.uri));
  if (directoryRead) {
    server.setRequestHandler(ReadResourceDirectoryRequestSchema, (req) =>
      handlers.readDirectory(req.params.uri),
    );
  }
  server.setRequestHandler(ReadResourceRequestSchema, async (req, extra) => {
    const result = handlers.read(req.params.uri);
    if (result) return result;
    if (opts.readResource) return opts.readResource(req, extra);
    throw invalid(`Unknown resource: ${req.params.uri}`);
  });

  return handlers;
}

function fileContents(uri: string, file: SkillFile): ReadResourceResult["contents"][number] {
  return file.isText
    ? { uri, mimeType: file.mimeType, text: new TextDecoder().decode(file.bytes) }
    : { uri, mimeType: file.mimeType, blob: Buffer.from(file.bytes).toString("base64") };
}

function invalid(message: string): McpError {
  return new McpError(ErrorCode.InvalidParams, message);
}
