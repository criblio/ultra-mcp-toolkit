// MCP skills: load a skill directory once, serve it over the skills
// extension, install it for hosts without extension support, and
// check its CLI examples against the manifest.

export {
  parseFrontmatter,
  FrontmatterError,
  type FrontmatterValue,
  type ParsedFrontmatter,
} from "./frontmatter.js";
export {
  loadSkill,
  loadSkills,
  skillFromFiles,
  skillFileText,
  SkillLoadError,
  type Skill,
  type SkillFile,
} from "./load.js";
export {
  registerSkills,
  createSkillsHandlers,
  skillFileUri,
  SKILLS_EXTENSION_ID,
  type RegisterSkillsOpts,
  type SkillsHandlerOpts,
  type SkillsHandlers,
  type SkillDescriptor,
  type SkillResourceEntry,
  type ListSkillsResult,
  type GetSkillResult,
  type ReadResourceDirectoryResult,
  type SkillReadResult,
} from "./server.js";
export {
  checkSkillAgainstManifest,
  type CheckSkillOpts,
  type SkillDriftIssue,
} from "./drift.js";
