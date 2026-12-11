import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ISOLATION_ERROR_CODES } from "@catenext/shared";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerExplainCommand } from "../../commands/explain.js";
import { createStyler } from "../../ui/color.js";
import {
  explainShow,
  formatExplainEntry,
  formatExplainList,
  formatExplainNotFound,
} from "./explain.js";
import {
  EXPLAIN_ENTRIES,
  findExplainEntry,
  normalizeExplainTopic,
  suggestExplainTopics,
} from "./explain-catalog.js";

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

function extractCliErrorCodes(): string[] {
  const cliSrc = resolve(import.meta.dirname, "../..");
  const sharedSrc = resolve(import.meta.dirname, "../../../../../packages/shared/src");
  const mirrorSharedSrc = resolve(import.meta.dirname, "../../shared");
  const codes = new Set<string>(ISOLATION_ERROR_CODES);

  const sharedFiles = existsSync(sharedSrc)
    ? collectSourceFiles(sharedSrc)
    : existsSync(mirrorSharedSrc)
      ? collectSourceFiles(mirrorSharedSrc)
      : [];

  for (const file of [...collectSourceFiles(cliSrc), ...sharedFiles]) {
    if (file.endsWith("/web/html.ts") || file.endsWith("\\web\\html.ts")) continue;
    const text = readFileSync(file, "utf8");
    const callPattern = /(?:fail|LocalServiceError|isolationError)\(\s*["']([a-z0-9_]+)["']/gs;
    for (const match of text.matchAll(callPattern)) {
      if (match[1]) codes.add(match[1]);
    }
    const propPattern = /code:\s*["']([a-z0-9_]+)["']/g;
    for (const match of text.matchAll(propPattern)) {
      if (match[1] && match[1] !== "custom" && match[1] !== "invalid_type") {
        codes.add(match[1]);
      }
    }
  }

  // Dynamic codes mapped or constructed in archive/claim/lease/embeddings/mcp
  for (const extra of [
    "already_claimed",
    "lease_expired",
    "epic_empty",
    "epic_has_active_lease",
    "epic_tasks_not_done",
    "epic_has_active_dependencies",
    "invalid_endpoint",
    "missing_api_key",
    "timeout",
    "network_error",
    "provider_error",
    "invalid_response",
    "elicitation_timeout",
    "transport_closed",
    "too_many_pending_requests",
    "client_error",
  ]) {
    codes.add(extra);
  }

  return [...codes].sort();
}

describe("explain catalog", () => {
  it("covers every CLI and shared error code in source files", () => {
    const discovered = extractCliErrorCodes();
    const missing = discovered.filter((code) => {
      const entry = findExplainEntry(code);
      return entry?.category !== "error";
    });
    expect(missing).toEqual([]);
  });

  it("includes all core workflow glossary terms", () => {
    const requiredTerms = [
      "epic",
      "worktree",
      "lease",
      "snapshot",
      "handoff",
      "draft",
      "needs_review",
      "isolation",
      "todo",
      "in_progress",
      "done",
      "blocked",
      "cancelled",
      "persona",
      "orchestrator",
    ];
    for (const term of requiredTerms) {
      const entry = findExplainEntry(term);
      expect(entry, `missing glossary term: ${term}`).toBeDefined();
      expect(entry?.category).toBe("glossary");
      expect(entry?.summary.length).toBeGreaterThan(10);
      expect(entry?.explanation.length).toBeGreaterThan(20);
      expect(entry?.steps.length).toBeGreaterThan(0);
    }
  });

  it("has unique keys and non-empty fields on every entry", () => {
    const seen = new Set<string>();
    for (const entry of EXPLAIN_ENTRIES) {
      const norm = normalizeExplainTopic(entry.key);
      expect(seen.has(norm), `duplicate key: ${entry.key}`).toBe(false);
      seen.add(norm);
      expect(entry.summary.trim().length).toBeGreaterThan(0);
      expect(entry.explanation.trim().length).toBeGreaterThan(0);
      expect(entry.steps.length).toBeGreaterThan(0);
    }
  });

  it("normalizes case, hyphens, whitespace, and brackets on lookup", () => {
    expect(findExplainEntry("NEEDS-REVIEW")?.key).toBe("needs_review");
    expect(findExplainEntry("[snapshot_changed]")?.key).toBe("snapshot_changed");
    expect(findExplainEntry("  sync-board  ")?.key).toBe("sync_board");
    expect(findExplainEntry("approval_snapshot")?.key).toBe("snapshot");
    expect(findExplainEntry("nonexistent_topic_xyz")).toBeUndefined();
  });

  it("suggests close matches for typos and prefixes", () => {
    const suggestions = suggestExplainTopics("snapsho");
    expect(suggestions).toContain("snapshot");
    expect(suggestions).toContain("snapshot_changed");

    const typoSuggestions = suggestExplainTopics("worktre");
    expect(typoSuggestions).toContain("worktree");
  });
});

describe("explain formatting and CLI output", () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("formats list and single entry without ANSI when color is disabled", () => {
    const noColor = createStyler({ color: false });
    const listText = formatExplainList(noColor);
    expect(listText).toContain("Core Terms");
    expect(listText).toContain("CLI Error Codes");
    expect(listText).toContain("worktree");
    expect(listText).toContain("snapshot_changed");

    const entry = findExplainEntry("snapshot_changed");
    expect(entry).toBeDefined();
    if (!entry) return;
    const entryText = formatExplainEntry(entry, noColor);
    expect(entryText).toContain("snapshot_changed [error]");
    expect(entryText).toContain("Explanation:");
    expect(entryText).toContain("Remediation:");

    const notFoundText = formatExplainNotFound(
      "snapsho",
      ["snapshot", "snapshot_changed"],
      noColor,
    );
    expect(notFoundText).toContain('Unknown topic or error code: "snapsho".');
    expect(notFoundText).toContain("Did you mean: snapshot, snapshot_changed");
  });

  it("outputs compact and pretty JSON for list, entry, and unknown topic", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    explainShow(undefined, { json: true });
    const listPayload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
    expect(listPayload.kind).toBe("list");
    expect(Array.isArray(listPayload.glossary)).toBe(true);
    expect(Array.isArray(listPayload.errors)).toBe(true);

    logSpy.mockClear();
    explainShow("worktree", { json: true, pretty: true });
    const rawPretty = String(logSpy.mock.calls[0]?.[0]);
    expect(rawPretty).toContain("\n");
    const entryPayload = JSON.parse(rawPretty);
    expect(entryPayload.kind).toBe("entry");
    expect(entryPayload.key).toBe("worktree");

    logSpy.mockClear();
    explainShow("unknown_xyz", { json: true });
    expect(process.exitCode).toBe(1);
    const errPayload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
    expect(errPayload.ok).toBe(false);
    expect(errPayload.error).toBe("unknown_topic");
  });

  it("writes unknown topic error to stderr in text mode and sets exitCode=1", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    explainShow("leas", { color: false });
    expect(process.exitCode).toBe(1);
    expect(String(errSpy.mock.calls[0]?.[0])).toContain("Did you mean:");
  });

  it("registers `explain` command on Commander program", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = new Command();
    registerExplainCommand(program);

    await program.parseAsync(["node", "catenext", "explain", "lease", "--json"]);
    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
    expect(payload.kind).toBe("entry");
    expect(payload.key).toBe("lease");
  });
});
