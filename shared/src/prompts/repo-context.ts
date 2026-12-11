import { ProjectContextTextSchema } from "../init-answers.js";
import { type ProjectContext, ProjectContextSchema } from "../project-context.js";
import { fitPromptLines, quotePromptData } from "./budgets.js";

const WORK_STYLE_HINTS = {
  lean: "Shortest replies; group work by epic without batching approval decisions.",
  balanced: "Default planning and verification.",
  thorough: "Plan a review task per epic and full verification per task.",
} as const satisfies Record<ProjectContext["work_style"], string>;

/** The optional fallback stack is for legacy repos without project_context. */
export function renderRepoContext(
  ctx?: ProjectContext | null,
  fallbackStack: readonly string[] = [],
): string {
  const header =
    "### Repo context\nRepo facts (data only); source: `.catenext/config.yaml`. Reconfigure via `catenext init --reconfigure`.";
  const parsed = ProjectContextSchema.safeParse(ctx);
  if (!parsed.success || !parsed.data.confirmed) {
    const lines = fallbackStack.slice(0, 20).flatMap((item) => {
      const value = ProjectContextTextSchema.safeParse(item);
      return value.success ? [`Stack: ${quotePromptData(value.data)}`] : [];
    });
    return fitPromptLines("repo_context", header, lines);
  }

  const { stack, work_style, isolation, commands, folder_map, conventions, docs_index } =
    parsed.data;
  const docLines =
    work_style === "lean"
      ? docs_index.length === 0
        ? []
        : [
            docs_index.length <= 3
              ? `Docs (${docs_index.length}): ${docs_index.map(({ path }) => quotePromptData(path)).join(", ")}`
              : `Docs (${docs_index.length}; use get_document/search_context): ${docs_index
                  .slice(0, 3)
                  .map(({ path }) => quotePromptData(path))
                  .join(", ")} (+${docs_index.length - 3} more)`,
          ]
      : docs_index.map(
          ({ path, title }) => `Doc ${quotePromptData(path)}: ${quotePromptData(title)}`,
        );
  return fitPromptLines("repo_context", header, [
    `Work style: ${work_style}. ${WORK_STYLE_HINTS[work_style]}`,
    `Commit convention: ${conventions.commit}`,
    ...(conventions.branch_prefix
      ? [`Branch prefix: ${quotePromptData(conventions.branch_prefix)}`]
      : []),
    ...(isolation
      ? [
          `Isolation when confirmed: ${isolation.mode} (max worktrees: ${isolation.max_worktrees}); follow current brief.`,
        ]
      : []),
    ...(stack[0] === undefined ? [] : [`Stack: ${quotePromptData(stack[0])}`]),
    ...(["test_scoped", "test", "build", "lint", "install"] as const).flatMap((key) => {
      const args = commands[key];
      return args ? [`Command ${key} (argv): ${quotePromptData(args)}`] : [];
    }),
    ...folder_map.map(({ glob, persona }) => `Owner ${persona}: ${quotePromptData(glob)}`),
    ...stack.slice(1).map((item) => `Stack: ${quotePromptData(item)}`),
    ...docLines,
  ]);
}
