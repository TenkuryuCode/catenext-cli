/** Every non-readOnly tool in `MCP_TOOL_NAMES` order (ADR claude-permissions-adr v2 §3). */
export const MCP_DENY_EXACT = [
  "release_task",
  "save_document",
  "archive_document",
  "restore_document",
  "manage_task",
  "review_pull_request",
  "claim_task",
  "complete_handoff",
  "report_blocker",
  "create_tasks",
  "create_epic",
  "update_task",
  "update_epic",
  "set_dependencies",
  "cancel_task",
  "upsert_persona",
  "remove_persona",
  "save_repo_skill",
  "manage_roots",
  "epic_run",
  "request_approval",
].map((tool) => `mcp__catenext__${tool}`);

export const IMPLEMENTER_DENY = MCP_DENY_EXACT.join(", ");
export const READ_ONLY_DENY = ["Edit", "Write", "NotebookEdit", ...MCP_DENY_EXACT].join(", ");
export const ORCHESTRATOR_DENY = [
  "claim_task",
  "release_task",
  "report_blocker",
  "complete_handoff",
]
  .map((tool) => `mcp__catenext-worker__${tool}`)
  .join(", ");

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
