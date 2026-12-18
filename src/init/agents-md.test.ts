import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderMasterPrompt } from "../agents/entry-pointers.js";
import {
  BLOCK_START,
  LAYER_RULES_END,
  LAYER_RULES_START,
  removeAgentsBlock,
  removeAgentsLayerRules,
  upsertAgentsBlock,
  upsertAgentsLayerRules,
} from "./agents-md.js";
import { resolveStackLayerSpec } from "./clean-code-baseline.js";

const CLI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function findAgentsMdFiles(dir: string): string[] {
  const skip = new Set(["node_modules", "dist", ".turbo", ".git"]);
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findAgentsMdFiles(full));
    } else if (entry.name === "AGENTS.md") {
      found.push(full);
    }
  }
  return found;
}

describe("blok AGENTS.md", () => {
  it("membuat file baru dan idempoten", () => {
    const once = upsertAgentsBlock(null);
    expect(once).toContain(BLOCK_START);
    expect(upsertAgentsBlock(once)).toBe(once);
  });

  it("memuat aturan orchestrator: revisi lewat manage_task, bukan task baru", () => {
    const block = upsertAgentsBlock(null);
    expect(block).toContain("**orchestrator**");
    expect(block).toContain("CATENEXT.md");
    expect(block).toContain(
      "then this file in full (if not already auto-loaded), before any reply or tool call",
    );
    expect(block).toContain("search_context");
    expect(block).toContain("catenext search");
    expect(block).toContain("get_document('sync-board')");
    expect(block).toContain("pending_approvals");
    expect(block).toContain("session_brief");
    expect(block).toContain("catenext revise");
    expect(block).not.toContain("catenext approve");
    expect(block).toContain("ACCESS NEEDED");
  });

  it("describes the push-context loop and host-managed isolation", () => {
    const block = upsertAgentsBlock(null);
    expect(block).toContain("Catenext manages no worktrees");
    expect(block).toContain("catenext task start <id>");
    expect(block).toContain("catenext task brief <id>");
    expect(block).toContain("catenext task record <id>");
    expect(block).toContain("subagents never do");
    for (const gone of [
      "catenext run",
      "catenext claim",
      "catenext done",
      "--lease",
      "epic integration branch",
    ]) {
      expect(block).not.toContain(gone);
    }
  });

  it("orchestrator builds --if-snapshot command for terminal or orchestrator CLI", () => {
    const block = upsertAgentsBlock(null);
    expect(block).toContain("1) approve");
    expect(block).toContain("2) revise");
    expect(block).toContain("3) next");
    expect(block).toContain(
      "`catenext task approve <id> --if-snapshot <approval_snapshot> --json` (draft) or `catenext review approve <id> --if-snapshot <approval_snapshot> --json` (handoff)",
    );
    expect(block).toContain(
      "using validated UUID and original 64-character lowercase hex snapshot",
    );
    expect(block).not.toContain("human-terminal queue");
    expect(block).not.toContain("approve --watch");
    expect(block).not.toContain("--bell");
    expect(block).not.toContain("catenext approve");
    expect(block).toContain("One explicit human reply covers only the card shown.");
    expect(block).toContain("Subagents never run approve.");
    expect(block).toContain("`snapshot_changed`");
    expect(block).not.toContain("click Allow");
    expect(block).not.toContain("Execute that command via Bash");
    expect(block).toContain("if changed, stop and present a fresh decision.");
    expect(block).toContain("catenext board --task <id> --json");
    expect(block).toContain("MCP never approves");
    expect(block).toContain("PR review is advisory");
    expect(block).toContain("Merge, push, tag, and publish need a separate explicit human request");
    expect(block).toContain("task approval never authorizes them.");
    expect(block).not.toContain("human_tty_required");
  });

  it("tidak menduplikasi template panjang di CATENEXT.md", () => {
    const master = renderMasterPrompt();
    const agents = upsertAgentsBlock(null);
    expect(master.length).toBeLessThan(agents.length * 0.45);
    expect(agents).toContain("One explicit human reply covers only the card shown.");
    expect(master).not.toContain("One explicit human reply covers only the card shown.");
    expect(master).not.toContain("Then read **`AGENTS.md`**");
  });

  it("mengganti blok lama di tempatnya tanpa menyentuh teks lain", () => {
    const src = `# Tim\n\nA\n\n${BLOCK_START}\nISI-BLOK-USANG-XYZ\n<!-- catenext:end -->\n\n## Lain\nB\n`;
    const out = upsertAgentsBlock(src);
    expect(out).not.toContain("ISI-BLOK-USANG-XYZ");
    expect(out.startsWith("# Tim\n\nA\n\n")).toBe(true);
    expect(out.endsWith("## Lain\nB\n")).toBe(true);
  });

  it("remove mengembalikan isi semula atau null bila hanya berisi blok", () => {
    expect(removeAgentsBlock(upsertAgentsBlock(null))).toBeNull();
    expect(removeAgentsBlock(upsertAgentsBlock("# Tim\n\nA\n"))).toBe("# Tim\n\nA\n");
  });

  it("menyisipkan dan menghapus aturan layer clean-code secara idempoten tanpa mengganggu blok utama", () => {
    const specs = [
      resolveStackLayerSpec({ target: "api", stack: "NestJS", optionId: "nestjs" }),
      resolveStackLayerSpec({ target: "web", stack: "Vite + React", optionId: "vite-react" }),
    ];
    const base = upsertAgentsBlock(null);
    const withLayers = upsertAgentsLayerRules(base, specs);
    expect(withLayers).toContain(BLOCK_START);
    expect(withLayers).toContain(LAYER_RULES_START);
    expect(withLayers).toContain(LAYER_RULES_END);
    expect(withLayers).toContain("Controller -> Service -> Repository -> Domain/DTO");
    expect(upsertAgentsLayerRules(withLayers, specs)).toBe(withLayers);
    expect(removeAgentsLayerRules(withLayers)).toBe(base);
    expect(removeAgentsLayerRules(upsertAgentsLayerRules(null, specs))).toBeNull();
  });
});

describe("apps/cli hygiene", () => {
  it("tidak menyisakan AGENTS.md usang yang merujuk Cloud/dashboard di dalam apps/cli", () => {
    expect(existsSync(join(CLI_DIR, "AGENTS.md"))).toBe(false);
    const lingering = findAgentsMdFiles(CLI_DIR);
    expect(lingering).toEqual([]);
    for (const file of lingering) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(
        /indeks dokumen Cloud|menyetujuinya di Web|project_repos|bambang/i,
      );
    }
  });
});
