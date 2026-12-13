/** Claude Code persona `tools:` allowlists (built-ins only; subagents get no MCP). */
export const IMPLEMENTER_TOOLS = "Read, Edit, Write, Grep, Glob, Bash";
export const READ_ONLY_TOOLS = "Read, Grep, Glob, Bash";

/** Text after the YAML frontmatter. */
export const bodyOf = (md: string) => md.slice(md.indexOf("\n---\n", 4) + 5);

/** YAML frontmatter block, delimiters included. */
export const frontmatterOf = (md: string) => md.slice(0, md.indexOf("\n---\n", 4) + 5);

export const adel = {
  alias: "adel",
  role: "backend",
  rules: ["Hanya apps/api"],
  repos: ["be"],
  scope: "project" as const,
};
