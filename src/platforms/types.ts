import type { McpToolOutput, PlatformId, ProjectContext } from "@catenext/shared";

export type PersonaItem = Omit<McpToolOutput<"list_personas">["personas"][number], "id">;

export type AgentRenderContext = {
  stack: string[];
  personas: PersonaItem[];
  repoName?: string;
  projectContext?: ProjectContext;
  layout?: "monorepo" | "polyrepo";
};

export interface ClientAdapter {
  ids: PlatformId[];
  label: string;
  path: string;
  kind: "json" | "toml" | "opencode";
  workspaceToken?: string;
  vscode?: boolean;
}

export interface PlatformEntryMeta {
  title: string;
  agentsNote: string;
  syncHint: string;
}

export interface PlatformAdapter {
  readonly id: PlatformId;
  readonly label: string;
  readonly entryFile?: string;
  readonly entryMeta?: (agentsHref: string | null) => PlatformEntryMeta;
  readonly subagentDir?: string;
  readonly legacySubagentDirs?: readonly string[];
  readonly subagentExtension?: "md" | "toml";
  readonly subagentFrontmatter?: (
    name: string,
    description: string,
    persona?: PersonaItem,
  ) => string[];
  readonly renderSubagent?: (p: PersonaItem, ctx: AgentRenderContext, body: string) => string;
  readonly renderOrchestrator?: (ctx: AgentRenderContext, stackLine: string) => string;
  readonly mcp?: {
    readonly resolveAdapters: (root: string) => Promise<ClientAdapter[]>;
  };
  readonly unsupportedMcpMessage?: string;
  readonly gitignorePatterns?: readonly string[];
}
