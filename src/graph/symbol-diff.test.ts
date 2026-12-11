import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAIM_CONTEXT_PACK_MAX_BYTES,
  type ClaimContextPack,
  HANDOFF_LIMITS,
  HandoffSummarySchema,
} from "@catenext/shared";
import { afterEach, describe, expect, it } from "vitest";
import { boundClaimContextPack } from "../service/claim-context.js";
import { enrichHandoffWithSymbolDiff } from "../service/tasks.js";
import {
  boundSymbolDiffEntries,
  computeCommitSymbolDiff,
  computeStructuralSymbolDiff,
  SYMBOL_DIFF_MAX_BYTES,
} from "./symbol-diff.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("computeStructuralSymbolDiff", () => {
  it("detects Added, Modified (with +added/-removed delta), and Removed TS symbols", () => {
    const before = [
      "export function unchanged(x: number) {",
      "  return x + 1;",
      "}",
      "",
      "export function createRootContextCache(root: string) {",
      "  const map = new Map<string, string>();",
      "  return map;",
      "}",
      "",
      "export function legacyHelper() {",
      "  return false;",
      "}",
    ].join("\n");

    const after = [
      "export function unchanged(x: number) {",
      "  return x + 1;",
      "}",
      "",
      "export function createRootContextCache(root: string) {",
      "  const map = new Map<string, string>();",
      "  map.set('root', root);",
      "  map.set('ready', 'true');",
      "  return map;",
      "}",
      "",
      "export function clearRootContextCache() {",
      "  return true;",
      "}",
    ].join("\n");

    const diff = computeStructuralSymbolDiff(before, after, "apps/cli/src/mcp/run.ts");
    expect(diff).toEqual([
      "Modified: run.ts#createRootContextCache (+2/-0)",
      "Added: run.ts#clearRootContextCache",
      "Removed: run.ts#legacyHelper",
    ]);
  });

  it("computes both added and removed lines on modified function body", () => {
    const before = [
      "export function greet(name: string) {",
      "  const prefix = 'Hello';",
      "  const suffix = '!';",
      "  return prefix + name + suffix;",
      "}",
    ].join("\n");

    const after = [
      "export function greet(name: string) {",
      "  const trimmed = name.trim();",
      "  return 'Hi, ' + trimmed + '!';",
      "}",
    ].join("\n");

    const diff = computeStructuralSymbolDiff(before, after, "src/greet.ts");
    expect(diff).toEqual(["Modified: greet.ts#greet (+2/-3)"]);
  });

  it("handles Python indentation-scoped symbols", () => {
    const before = [
      "def keep():",
      "    return 1",
      "",
      "def compute(x):",
      "    return x * 2",
      "",
      "def old_fn():",
      "    pass",
    ].join("\n");

    const after = [
      "def keep():",
      "    return 1",
      "",
      "def compute(x):",
      "    y = x + 1",
      "    return y * 2",
      "",
      "class Runner:",
      "    def run(self):",
      "        return True",
    ].join("\n");

    const diff = computeStructuralSymbolDiff(before, after, "scripts/worker.py");
    expect(diff).toContain("Modified: worker.py#compute (+2/-1)");
    expect(diff).toContain("Added: worker.py#Runner");
    expect(diff).toContain("Removed: worker.py#old_fn");
  });

  it("handles newly added and deleted files", () => {
    const source = "export function hello() {\n  return 'hi';\n}\n";
    expect(computeStructuralSymbolDiff(null, source, "src/new.ts")).toEqual([
      "Added: new.ts#hello",
    ]);
    expect(computeStructuralSymbolDiff(source, null, "src/old.ts")).toEqual([
      "Removed: old.ts#hello",
    ]);
  });

  it("fails gracefully to [] for non-code, binary, or empty files", () => {
    expect(computeStructuralSymbolDiff("# Title", "# New Title", "README.md")).toEqual([]);
    expect(computeStructuralSymbolDiff('{"a":1}', '{"a":2}', "package.json")).toEqual([]);
    expect(
      computeStructuralSymbolDiff("export const a = 1;\0binary", "export const a = 2;", "src/a.ts"),
    ).toEqual([]);
    expect(computeStructuralSymbolDiff("", "", "src/empty.ts")).toEqual([]);
  });

  it("bounds entries to <= 1200 B with overflow marker", () => {
    const beforeLines: string[] = [];
    const afterLines: string[] = [];
    for (let i = 0; i < 60; i++) {
      afterLines.push(
        `export function veryLongDescriptiveSymbolNameForTestingBudgetNumber${i}() { return ${i}; }`,
      );
    }
    const diff = computeStructuralSymbolDiff(
      beforeLines.join("\n"),
      afterLines.join("\n"),
      "src/big.ts",
    );
    expect(diff.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(diff), "utf8")).toBeLessThanOrEqual(
      SYMBOL_DIFF_MAX_BYTES,
    );
    expect(diff.at(-1)).toMatch(/^\.\.\. \(\+\d+ more\)$/);
  });

  it("scrubs secrets via scrubText", () => {
    const token = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const bounded = boundSymbolDiffEntries([`Added: auth.ts#${token}`]);
    expect(bounded).toHaveLength(1);
    expect(bounded[0]).not.toContain(token);
    expect(bounded[0]).toContain("[REDACTED");
  });
});

describe("computeCommitSymbolDiff", () => {
  it("computes structural symbol diffs from a real git commit and disambiguates basenames", async () => {
    const repo = createTempDir("catenext-symdiff-");
    git(repo, ["init", "-q"]);
    mkdirSync(join(repo, "src/a"), { recursive: true });
    mkdirSync(join(repo, "src/b"), { recursive: true });

    writeFileSync(
      join(repo, "src/a/index.ts"),
      "export function alpha() {\n  return 1;\n}\nexport function dropMe() {\n  return 0;\n}\n",
    );
    writeFileSync(join(repo, "src/b/index.ts"), "export function beta() {\n  return 2;\n}\n");
    writeFileSync(join(repo, "README.md"), "# Hello\n");

    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "chore: init"]);
    const firstSha = git(repo, ["rev-parse", "HEAD"]);

    // Root commit (no parent) -> all symbols are Added
    const rootDiff = await computeCommitSymbolDiff(repo, firstSha, ["src/a/index.ts", "README.md"]);
    expect(rootDiff).toEqual(["Added: index.ts#alpha", "Added: index.ts#dropMe"]);

    // Second commit modifies alpha, removes dropMe, adds gamma, modifies beta
    writeFileSync(
      join(repo, "src/a/index.ts"),
      "export function alpha() {\n  const x = 1;\n  return x + 1;\n}\nexport function gamma() {\n  return 3;\n}\n",
    );
    writeFileSync(join(repo, "src/b/index.ts"), "export function beta() {\n  return 42;\n}\n");
    writeFileSync(join(repo, "README.md"), "# Updated\n");

    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "feat: update symbols"]);
    const secondSha = git(repo, ["rev-parse", "HEAD"]);

    const diff = await computeCommitSymbolDiff(repo, secondSha, [
      "src/a/index.ts",
      "src/b/index.ts",
      "README.md",
    ]);
    expect(diff).toEqual([
      "Modified: a/index.ts#alpha (+2/-1)",
      "Added: a/index.ts#gamma",
      "Removed: a/index.ts#dropMe",
      "Modified: b/index.ts#beta (+1/-1)",
    ]);
    expect(Buffer.byteLength(JSON.stringify(diff), "utf8")).toBeLessThanOrEqual(
      SYMBOL_DIFF_MAX_BYTES,
    );
  });

  it("fails gracefully to [] on invalid SHA, missing repo, or path traversal", async () => {
    const repo = createTempDir("catenext-symdiff-invalid-");
    expect(await computeCommitSymbolDiff(repo, "not-a-sha", ["src/a.ts"])).toEqual([]);
    expect(await computeCommitSymbolDiff(repo, "abcdef1", ["../outside.ts"])).toEqual([]);
    expect(await computeCommitSymbolDiff(repo, "abcdef1", ["-flag.ts"])).toEqual([]);
  });
});

describe("handoff schema & context pack integration", () => {
  const baseHandoff = {
    files_modified: ["src/a/index.ts"],
    key_decisions: ["Use parser-based structural symbol diff"],
    verification_command: "pnpm test: 10 passed, 0 failed",
    notes_for_next_agent: "Ready for downstream consumer.",
    git_branch: "feat/symbol-diff",
    last_commit_hash: "a1b2c3d",
  };

  it("keeps HandoffSummarySchema backward-compatible and bounds symbol_diff to <= 1200 B", () => {
    expect(HandoffSummarySchema.parse(baseHandoff)).toEqual(baseHandoff);

    const withDiff = {
      ...baseHandoff,
      symbol_diff: ["Modified: run.ts#createRootContextCache (+12/-4)"],
    };
    expect(HandoffSummarySchema.parse(withDiff)).toEqual(withDiff);

    const oversized = {
      ...baseHandoff,
      symbol_diff: Array.from({ length: 15 }, (_, i) => `Modified: file${i}.ts#${"x".repeat(90)}`),
    };
    expect(Buffer.byteLength(JSON.stringify(oversized.symbol_diff), "utf8")).toBeGreaterThan(
      HANDOFF_LIMITS.maxSymbolDiffBytes,
    );
    expect(HandoffSummarySchema.safeParse(oversized).success).toBe(false);
  });

  it("enrichHandoffWithSymbolDiff populates symbol_diff automatically and preserves explicit ones", async () => {
    const repo = createTempDir("catenext-symdiff-enrich-");
    git(repo, ["init", "-q"]);
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/run.ts"), "export function start() {\n  return 1;\n}\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "chore: init"]);
    const sha = git(repo, ["rev-parse", "HEAD"]);

    const enriched = await enrichHandoffWithSymbolDiff(repo, {
      ...baseHandoff,
      files_modified: ["src/run.ts"],
      last_commit_hash: sha,
    });
    expect(enriched.symbol_diff).toEqual(["Added: run.ts#start"]);

    const preserved = await enrichHandoffWithSymbolDiff(repo, {
      ...baseHandoff,
      files_modified: ["src/run.ts"],
      last_commit_hash: sha,
      symbol_diff: ["Modified: run.ts#custom (+1/-0)"],
    });
    expect(preserved.symbol_diff).toEqual(["Modified: run.ts#custom (+1/-0)"]);
  });

  it("boundClaimContextPack trims symbol_diff when total pack exceeds CLAIM_CONTEXT_PACK_MAX_BYTES", () => {
    const hugePack: ClaimContextPack = {
      repo_slice: "r".repeat(600),
      epic_summary: "e".repeat(200),
      sync_board_excerpt: "s".repeat(500),
      graph_slice: Array.from({ length: 12 }, (_, i) => ({
        path: `apps/cli/src/file-${i}.ts`,
        edges: Array.from({ length: 6 }, (_, j) => ({
          kind: "imports" as const,
          from: `apps/cli/src/file-${i}.ts`,
          to: `apps/cli/src/dep-${j}.ts`,
          label: `apps/cli/src/dep-${j}.ts`,
        })),
        symbols: Array.from({ length: 12 }, (_, k) => `symbolNameLongEnough_${i}_${k}`),
        impact_count: 3,
      })),
      symbol_diff: Array.from({ length: 10 }, (_, i) => `Modified: file-${i}.ts#fn${i} (+3/-1)`),
    };

    const bounded = boundClaimContextPack(hugePack);
    expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(
      CLAIM_CONTEXT_PACK_MAX_BYTES,
    );
    expect(bounded.truncated).toBe(true);
  });
});
