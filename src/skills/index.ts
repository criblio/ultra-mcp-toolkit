// Skills helpers that sit next to the SDK's skills support. Serving is
// the SDK's: `loadSkills(dir)` from `@modelcontextprotocol/server/ext/
// skills/node`, attached to each McpServer in the server factory. These
// read the same directory to install it for hosts without MCP skills
// support and to check its CLI examples against the manifest.

export {
  readSkillDir,
  skillDirFromFiles,
  skillText,
  listSkillDirFiles,
  isTextPath,
  type SkillDir,
  type SkillDirFile,
} from "./files.js";
export { CLI_GLOBAL_FLAGS, checkSkillAgainstManifest, type CheckSkillOpts, type SkillDriftIssue } from "./drift.js";
