import { resolveIsolationMode } from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../core/config.js";
import { ensureOptionalConfigComments, renderNewConfig, updateConfig } from "./config-file.js";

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
    expect(parsed.isolation).toEqual({ mode: "epic", max_worktrees: 2 });
    expect(parsed.embeddings).toBeUndefined();
    expect(fresh).toContain("# layout: polyrepo");
    expect(fresh).toContain("# state_file:");
    expect(fresh).toContain("# embeddings:");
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
    expect(parsed.layout).toBe("monorepo");
    expect(parsed.isolation).toBeUndefined();
    expect(resolveIsolationMode(parsed)).toBe("task");
    expect(parsed.embeddings?.provider).toBe("ollama");
    expect(updated).not.toContain("# layout:");
    expect(updated).not.toContain("# embeddings:");
    expect(updated).toContain("# state_file:");
    expect(updated).toContain("# overrides:");
  });
});
