import {
  resolveInplaceEpicBranch,
  resolveIsolationMode,
  resolveMaxParallel,
  resolveMcpCompactMode,
  resolveMcpProfile,
  resolveMcpRootStrategy,
} from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../core/config.js";
import {
  applyLayoutToConfig,
  ensureOptionalConfigComments,
  renderNewConfig,
  updateConfig,
} from "./config-file.js";

describe("config-file optional commented options", () => {
  it("includes all inactive optional settings as comments on fresh init and stays idempotent", () => {
    const fresh = renderNewConfig({
      project_id: "00000000-0000-4000-8000-000000000000",
      project_name: "demo",
      repo_name: "demo",
      stack: ["node", "typescript"],
      platforms: ["cursor"],
    });

    const parsed = parseConfig(fresh);
    expect(parsed.repo_name).toBe("demo");
    expect(parsed.isolation).toEqual({
      mode: "inplace",
      max_worktrees: 2,
      max_parallel: 2,
      epic_branch: true,
    });
    expect(fresh).toContain(
      "isolation:\n  mode: inplace\n  max_parallel: 2\n  epic_branch: true\n",
    );
    expect(parsed.embeddings).toBeUndefined();
    expect(fresh).toContain("# layout: polyrepo");
    expect(fresh).toContain("# state_file:");
    expect(fresh).toContain("# embeddings:");
    expect(fresh).toContain("# mcp:");
    expect(fresh).toContain("# overrides:");

    // Running sync/init again must be a no-op
    expect(ensureOptionalConfigComments(fresh)).toBe(fresh);
  });

  it("preserves active optional settings and only comments missing ones", () => {
    const existing = [
      "schema_version: 1",
      "project_id: 00000000-0000-4000-8000-000000000000",
      "repo_name: demo",
      "layout: monorepo",
      "embeddings:",
      "  provider: ollama",
      "",
    ].join("\n");

    const updated = ensureOptionalConfigComments(
      updateConfig(existing, { platforms: ["antigravity"] }),
    );
    const parsed = parseConfig(updated);
    expect(parsed.schema_version).toBe(2);
    expect(parsed.layout).toBe("monorepo");
    expect(parsed.isolation).toBeUndefined();
    expect(resolveIsolationMode(parsed)).toBe("task");
    expect(parsed.embeddings?.provider).toBe("ollama");
    expect(updated).not.toContain("# layout:");
    expect(updated).not.toContain("# embeddings:");
    expect(updated).toContain("# state_file:");
    expect(updated).toContain("# overrides:");
  });

  it("renders explicit layout and updates layout + folder_map via applyLayoutToConfig", () => {
    const freshMono = renderNewConfig({
      project_id: "00000000-0000-4000-8000-000000000000",
      project_name: "demo",
      repo_name: "demo",
      layout: "monorepo",
      stack: ["node", "typescript"],
      platforms: ["cursor"],
      project_context: {
        schema_version: 1,
        platforms: ["cursor"],
        work_style: "balanced",
        persona_seed: "matched",
        stack: ["node", "typescript"],
        commands: {},
        folder_map: [],
        conventions: { commit: "conventional" },
        docs_index: [],
        confirmed: true,
        detected_at: "2026-12-01T00:00:00.000Z",
        fingerprint: "a".repeat(64),
      },
    });
    expect(freshMono).not.toContain("# layout: polyrepo");
    expect(parseConfig(freshMono).layout).toBe("monorepo");

    const withFolders = applyLayoutToConfig(freshMono, "monorepo", [
      { glob: "apps/web/**", persona: "fe" },
      { glob: "apps/api/**", persona: "be" },
      { glob: "packages/shared/**", persona: "be" },
    ]);
    const parsedMono = parseConfig(withFolders);
    expect(parsedMono.layout).toBe("monorepo");
    expect(parsedMono.project_context?.folder_map).toEqual([
      { glob: "apps/web/**", persona: "fe" },
      { glob: "apps/api/**", persona: "be" },
      { glob: "packages/shared/**", persona: "be" },
    ]);

    const switchedPoly = applyLayoutToConfig(withFolders, "polyrepo", []);
    const parsedPoly = parseConfig(switchedPoly);
    expect(parsedPoly.layout).toBe("polyrepo");
    expect(parsedPoly.project_context?.folder_map).toEqual([]);
  });

  it("renders and parses inplace isolation mode cleanly", () => {
    const rendered = renderNewConfig(
      {
        project_id: "00000000-0000-4000-8000-000000000000",
        project_name: "demo",
        repo_name: "demo",
        stack: ["node", "typescript"],
        platforms: ["cursor"],
      },
      "inplace",
    );
    expect(rendered).toContain(
      "isolation:\n  mode: inplace\n  max_parallel: 2\n  epic_branch: true\n",
    );
    const parsed = parseConfig(rendered);
    expect(parsed.isolation).toEqual({
      mode: "inplace",
      max_worktrees: 2,
      max_parallel: 2,
      epic_branch: true,
    });
    expect(resolveIsolationMode(parsed)).toBe("inplace");
    expect(resolveMaxParallel(parsed)).toBe(2);
    expect(resolveInplaceEpicBranch(parsed)).toBe(true);
    expect(resolveMcpProfile(parsed)).toBe("standard");
    expect(resolveMcpRootStrategy(parsed)).toBe("auto");
    expect(resolveMcpCompactMode(parsed)).toBe("auto");
    expect(ensureOptionalConfigComments(rendered)).toBe(rendered);
  });

  it("renders, preserves, and parses explicit mcp config without duplicating comments", () => {
    const rendered = renderNewConfig({
      project_id: "00000000-0000-4000-8000-000000000000",
      project_name: "demo",
      repo_name: "demo",
      stack: ["node", "typescript"],
      platforms: ["cursor"],
      mcp: {
        profile: "code-intel",
        root_strategy: "client_roots",
        compact: "always",
        modules: {
          graph: true,
          review: false,
        },
        exclude_tools: ["find_files"],
      },
    });
    expect(rendered).not.toContain("# mcp:");
    const parsed = parseConfig(rendered);
    expect(parsed.mcp).toEqual({
      profile: "code-intel",
      root_strategy: "client_roots",
      compact: "always",
      modules: {
        graph: true,
        review: false,
      },
      exclude_tools: ["find_files"],
    });
    expect(resolveMcpProfile(parsed)).toBe("code-intel");
    expect(resolveMcpRootStrategy(parsed)).toBe("client_roots");
    expect(resolveMcpCompactMode(parsed)).toBe("always");
    expect(ensureOptionalConfigComments(rendered)).toBe(rendered);
  });
});
