import { describe, expect, it } from "vitest";
import {
  CLI_FALLBACK_RULES,
  ORCHESTRATOR_RULES,
  renderTaskDelegatePrompt,
} from "../orchestrator.js";
import { CORE_RULES, renderCore } from "../prompts/core.js";

describe("renderTaskDelegatePrompt", () => {
  it("menyusun prompt delegasi dengan persona, repo, dan worktree monorepo", () => {
    const md = renderTaskDelegatePrompt({
      taskId: "11111111-2222-4333-8444-555555555555",
      title: "Endpoint login",
      promptInstruction: "Buat POST /login.",
      status: "TODO",
      personaAlias: "bambang",
      role: "backend",
      targetRepo: "api",
      layout: "monorepo",
      folderHint: "apps/api",
    });
    expect(md).toContain("bambang");
    expect(md).toContain("11111111-2222-4333-8444-555555555555");
    expect(md).toContain("Buat POST /login.");
    expect(md).toContain("apps/api");
    expect(md).toContain("worktree isolation");
    expect(md).toContain("catenext task brief 11111111-2222-4333-8444-555555555555");
    expect(md).toContain("catenext task record");
    expect(md).not.toContain("complete_handoff");
    expect(md).not.toContain("--worktree");
  });

  it("menyertakan feedback revisi bila ada", () => {
    const md = renderTaskDelegatePrompt({
      taskId: "11111111-2222-4333-8444-555555555555",
      title: "Form",
      promptInstruction: "Buat form.",
      status: "REVISION_REQUESTED",
      reviewFeedback: "Tambah validasi email.",
      layout: "polyrepo",
    });
    expect(md).toContain("revision feedback:");
    expect(md).toContain("Tambah validasi email.");
    expect(md).not.toContain("Claim wajib mode worktree");
  });

  it("includes scope_files, doc_refs, verify_command, and graph_hints when provided", () => {
    const md = renderTaskDelegatePrompt({
      taskId: "11111111-2222-4333-8444-555555555555",
      title: "Contracts",
      promptInstruction: "Extend Zod schemas.",
      status: "TODO",
      personaAlias: "be",
      role: "backend",
      scope_files: ["packages/shared/src/brief.ts", "packages/shared/src/index.ts"],
      doc_refs: ["architecture", "sync-board"],
      verify_command: "pnpm --filter @catenext/shared build && pnpm --filter @catenext/shared test",
      graph_hints: "brief.ts -> registry.ts (3 dependents)",
    });
    expect(md).toContain("FILES: packages/shared/src/brief.ts, packages/shared/src/index.ts");
    expect(md).toContain("docs=architecture, sync-board");
    expect(md).toContain("GRAPH_HINTS: brief.ts -> registry.ts (3 dependents)");
    expect(md).toContain(
      "DONE WHEN: `pnpm --filter @catenext/shared build && pnpm --filter @catenext/shared test` passes; focused commit; REPORT sent",
    );
  });
});

describe("orchestrator approval rules (1/2/3 only)", () => {
  const text = [...ORCHESTRATOR_RULES, ...CLI_FALLBACK_RULES].join("\n");

  it("describes only the 1/2/3 card flow and the direct approve command", () => {
    expect(text).toContain("APPROVAL NEEDED");
    expect(text).toContain("1) approve");
    expect(text).toContain("2) revise");
    expect(text).toContain("3) next");
    expect(text).toContain("catenext task approve <id> --if-snapshot <approval_snapshot> --json");
    expect(text).toContain("catenext review approve <id> --if-snapshot <approval_snapshot> --json");
    expect(text).toContain("One explicit human reply covers only the card shown.");
    expect(text).toContain("Subagents never run approve.");
    expect(text).toContain("`snapshot_changed`");
    expect(text).toContain("Merge, push, tag, and publish need a separate explicit human request");
    expect(text).toContain("An auto-declined dialog is not a human decision.");
  });

  it("session start makes reading CATENEXT.md then AGENTS.md in full mandatory before any reply", () => {
    const rules = ORCHESTRATOR_RULES.join("\n");
    expect(rules).toContain(
      "Mandatory: read `CATENEXT.md`, then this file in full (if not already auto-loaded), before any reply or tool call.",
    );
  });

  it("ties running approve to the 1/approve reply in both rule sets", () => {
    const rules = ORCHESTRATOR_RULES.join("\n");
    const fallback = CLI_FALLBACK_RULES.join("\n");
    expect(rules).toContain("in a direct human reply to that specific request (`1` or `approve`)");
    expect(rules).toContain("`2` means revise and `3` means next, and neither runs approve.");
    expect(rules).toContain("original 64-character lowercase hex snapshot");
    expect(fallback).toContain(
      "only on an explicit human `1`/`approve` reply (`2` and `3` never approve;",
    );
  });

  it("keeps legacy exports tied to the same canonical source", () => {
    expect(ORCHESTRATOR_RULES).toBe(CORE_RULES);
    expect(renderCore()).toContain("Catenext manages no worktrees");
    expect(renderCore()).toContain("Do not hand-edit `.catenext/config.yaml` or IDE MCP configs");
    expect(renderCore()).toContain("Never publish credentials");
    expect(renderCore()).toContain(
      "Before `create_tasks`, discover via `search_context`/`catenext search` and `get_document('sync-board')`, locate targets via `code_map`/`symbol_search`/`graph_impact`",
    );
    expect(renderCore()).toContain("`scope_files`, `doc_refs`, `verify_command`");
    expect(renderCore()).toContain("output of `catenext task brief <id>` verbatim");
    expect(renderCore()).toContain("send `catenext task brief <id> --delta` to the same subagent");
    expect(renderCore()).toContain("subagents never do");
  });

  it("includes direct-edit, critical partner, session rotation, env template, and skill pointers", () => {
    const core = renderCore();
    expect(core).toContain("**Direct-edit**");
    expect(core).toContain("<= 2 files, <= ~50 lines");
    expect(core).toContain("**critical partner**");
    expect(core).toContain("2–3 options, trade-offs, and 1 recommendation");
    expect(core).toContain("**Session rotation**");
    expect(core).toContain("version-upgrade `sync`");
    expect(core).toContain("`.env.example`/`.env.sample`");
    expect(core).toContain("`load_skill`");
    expect(core).toContain("`orchestrator-playbook`");
    expect(core).toContain("`config-reference`");
  });

  it("never mentions the removed catenext approve queue, --watch or --bell", () => {
    expect(text).not.toContain("catenext approve");
    expect(text).not.toContain("--watch");
    expect(text).not.toContain("--bell");
    expect(text).not.toMatch(/human-terminal queue|human's terminal|own terminal/);
  });
});
