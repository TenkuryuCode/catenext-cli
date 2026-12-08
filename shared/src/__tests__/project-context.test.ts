import { describe, expect, it } from "vitest";
import {
  CatenextConfigSchema,
  CONFIG_SCHEMA_VERSION,
  type ProjectContext,
  ProjectContextSchema,
  renderRepoContext,
  resolveIsolationMode,
  sliceForPersona,
} from "../index.js";

const project = {
  schema_version: 1,
  detected_at: "2026-11-30T00:00:00Z",
  fingerprint: "a".repeat(64),
  work_style: "lean",
  platforms: ["codex"],
  persona_seed: "matched",
  stack: ["Python"],
  commands: { test_scoped: ["pytest", "tests/unit"] },
  folder_map: [
    { glob: "app/**", persona: "be" },
    { glob: "docs/**", persona: "scribe" },
  ],
  conventions: { commit: "free", branch_prefix: "work/" },
  docs_index: [{ path: "docs/README.md", title: "Guide" }],
  confirmed: true,
} satisfies ProjectContext;

const config = {
  schema_version: CONFIG_SCHEMA_VERSION,
  project_id: "11111111-2222-4333-8444-555555555555",
  repo_name: "backend",
  stack: ["legacy"],
};

describe("ProjectContextSchema", () => {
  it("round-trips under the repo config without a schema bump or replacing live isolation", () => {
    const parsed = CatenextConfigSchema.parse({
      ...config,
      project_context: { ...project, isolation: { mode: "epic" } },
    });
    expect(parsed.project_context).toEqual({
      ...project,
      isolation: { mode: "epic", max_worktrees: 2, max_parallel: 2, epic_branch: true },
    });
    expect(resolveIsolationMode(parsed)).toBe("task");
    expect(CatenextConfigSchema.parse(config).project_context).toBeUndefined();
  });

  it.each([
    { locale: "en" },
    { fingerprint: "short" },
    { detected_at: "yesterday" },
    { live_task: "no" },
  ])("rejects invalid context: %j", (fields) =>
    expect(ProjectContextSchema.safeParse({ ...project, ...fields }).success).toBe(false),
  );

  it("renders confirmed facts, not metadata or workflow state", () => {
    const text = renderRepoContext(project, ["legacy"]);
    expect(text).toContain(".catenext/config.yaml");
    expect(text).toContain("Python");
    expect(text).toContain("docs/README.md");
    expect(text).toContain('Command test_scoped (argv): ["pytest","tests/unit"]');
    expect(text).not.toContain("legacy");
    expect(text).not.toContain(project.detected_at);
    expect(text).not.toContain(project.fingerprint);
    expect(text).toContain("without batching approval decisions");
  });

  it("falls back to legacy stack for absent, invalid or unconfirmed context", () => {
    for (const ctx of [
      undefined,
      { ...project, confirmed: false },
      { ...project, fingerprint: "bad" },
    ]) {
      const text = renderRepoContext(ctx, ["legacy"]);
      expect(text).toContain("legacy");
      expect(text).not.toContain("Python");
      expect(text).not.toContain("pytest");
      expect(sliceForPersona(ctx, "be")).toBe("");
    }
  });

  it("filters the worker slice to that persona plus conventions", () => {
    const slice = sliceForPersona(project, "be");
    expect(slice).toContain("app/**");
    expect(slice).toContain("pytest");
    expect(slice).toContain("Commit convention: free");
    expect(slice).not.toContain("docs/**");
    expect(slice).not.toContain("Python");
    expect(sliceForPersona(project, "unknown")).not.toContain("pytest");
  });
});
