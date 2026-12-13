import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handoffVerifyEvidenceIssue } from "../handoff.js";
import {
  CLI_FALLBACK_RULES,
  ORCHESTRATOR_RULES,
  renderTaskDelegatePrompt,
} from "../orchestrator.js";
import { CORE_RULES, renderCore } from "../prompts/core.js";
import { renderPersonaStub } from "../prompts/persona-slice.js";
import { RUN_STEP } from "../prompts/run-step.js";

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
    expect(md).toContain("worktree");
    expect(md).toContain("complete_handoff");
    expect(md).toContain("--worktree");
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
      "DONE WHEN: `pnpm --filter @catenext/shared build && pnpm --filter @catenext/shared test` passes from that worktree",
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
      "Mandatory: read `CATENEXT.md`, then this file in full, before any reply or tool call.",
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
    expect(renderCore()).toContain("Follow isolation mode (see brief)");
    expect(renderCore()).toContain("Do not hand-edit `.catenext/config.yaml` or IDE MCP configs");
    expect(renderCore()).toContain("Never publish credentials");
    expect(renderCore()).toContain(
      "Before `create_tasks`, locate targets via `code_map`/`symbol_search`/`graph_impact`",
    );
    expect(renderCore()).toContain("`scope_files`, `doc_refs`, `verify_command`");
    expect(renderCore()).toContain("`GRAPH_HINTS`");
    expect(renderCore()).toContain("`TASK_ID`, `WORKTREE`, `GOAL`, `FILES`");
    expect(renderCore()).toContain(
      "`CONTRACTS` (`doc_refs`/`sync-board`), `VERIFY`, `CONSTRAINTS`, `DONE WHEN`",
    );
  });

  it("never mentions the removed catenext approve queue, --watch or --bell", () => {
    expect(text).not.toContain("catenext approve");
    expect(text).not.toContain("--watch");
    expect(text).not.toContain("--bell");
    expect(text).not.toMatch(/human-terminal queue|human's terminal|own terminal/);
  });
});

describe("worker path with `catenext run`", () => {
  const runCommand = "catenext run <id> --lease <lease_id>";

  it("is in the core rules and the implementer stub once, not in read/verify stubs", () => {
    const core = renderCore();
    expect(core.split("catenext run")).toHaveLength(2);
    expect(core).toContain(`\`${runCommand}\``);
    expect(core).toContain("No claim or `verify_command`: project commands");
    expect(renderPersonaStub("be").split("catenext run")).toHaveLength(2);
    expect(renderPersonaStub("be")).toContain(runCommand);
    for (const mode of ["reviewer", "read-verify"] as const) {
      expect(renderPersonaStub("arch", { mode })).not.toContain("catenext run");
    }
  });

  it("lets the main session take a task only when the human asks, and still delegates by default", () => {
    expect(CORE_RULES[0]).toBe(
      "You are the **orchestrator**; delegate to personas, never use `agent_alias` yourself. Exception: for a task the human asks you to do yourself, follow the Worker path below.",
    );
  });

  it("names evidence for complete_handoff that the handoff check accepts", () => {
    const evidence = /`complete_handoff` with `([^`]+)`/.exec(RUN_STEP)?.[1] ?? "";
    expect(handoffVerifyEvidenceIssue(evidence.replace("N", "4"))).toBeNull();
  });

  it("keeps the human gate byte-identical to v0.26.6", () => {
    const core = renderCore();
    const gate = core.slice(core.indexOf("### Human gate"), core.indexOf("\nWorker: "));
    expect(createHash("sha256").update(gate).digest("hex")).toBe(
      "8ac8e0c0a064a4c5460563f2bd2a5c232ca321ecb30eb564f1d3dae2535534e2",
    );
  });

  it("is in the delegation prompt for write personas with a verify_command only", () => {
    const input = {
      taskId: "11111111-2222-4333-8444-555555555555",
      title: "T",
      promptInstruction: "Do it.",
      status: "TODO",
      personaAlias: "be",
      role: "backend",
      verify_command: "npm test",
    };
    const command = `catenext run ${input.taskId} --lease <lease_id>`;
    expect(renderTaskDelegatePrompt(input)).toContain(command);
    expect(renderTaskDelegatePrompt({ ...input, verify_command: null })).not.toContain(
      "catenext run",
    );
    const review = renderTaskDelegatePrompt({ ...input, personaAlias: "arch", role: "architect" });
    expect(review).not.toContain("catenext run");
    expect(review).toContain("4. `complete_handoff` / `catenext done` → NEEDS_REVIEW.");
  });
});
