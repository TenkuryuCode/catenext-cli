import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  type CatenextConfig,
  ClaimTaskInput,
  GetReadyTasksInput,
  type IsolationMode,
  type McpToolOutput,
  resolveIsolationMode,
} from "@catenext/shared";
import type { LocalService } from "../../service/index.js";
import { createClaimWorktree, readManagedWorktree, WorktreeError } from "../../worktrees/index.js";
import { detectBaseBranch, git, readOrCreateCliSessionId } from "./fallback-git.js";
import { PlanningInputError, prepare } from "./planning-context.js";

export async function taskNext(
  service: LocalService,
  opts: { as?: string; limit?: number; json?: boolean; lease?: string },
) {
  const body = prepare(
    GetReadyTasksInput,
    { limit: opts.limit, lease_id: opts.lease, agent_alias: opts.as },
    ["limit", "lease_id", "agent_alias"],
  );
  const res = await service.callTool("get_ready_tasks", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  if (res.tasks.length === 0) {
    return console.log(
      "Tidak ada task siap untuk repo ini. Cek `catenext board` untuk task DRAFT/BLOCKED.",
    );
  }
  for (const t of res.tasks) {
    const tags = [t.persona ? `@${t.persona}` : null, t.role, t.revision ? "revisi" : null]
      .filter(Boolean)
      .join(", ");
    console.log(`${t.id}  ${t.title}${tags ? `  [${tags}]` : ""}`);
  }
  const mode = resolveIsolationMode(
    typeof service.getConfig === "function" ? service.getConfig() : {},
  );
  if (mode === "inplace") {
    console.log(
      `\nAmbil satu: catenext claim ${res.tasks[0]?.id}${opts.as ? ` --as ${opts.as}` : ""}`,
    );
    console.log(
      "  (Mode inplace: kerjakan langsung di checkout root pada branch saat ini; tanpa worktree.)",
    );
  } else if (mode === "epic") {
    console.log(
      `\nAmbil satu: catenext claim ${res.tasks[0]?.id}${opts.as ? ` --as ${opts.as}` : ""}`,
    );
    console.log("  (Mode epic: checkout dikelola otomatis; jangan pakai --worktree.)");
  } else {
    console.log(
      `\nAmbil satu: catenext claim ${res.tasks[0]?.id}${opts.as ? ` --as ${opts.as}` : ""} [--worktree]`,
    );
    console.log("  (Monorepo: --worktree wajib. Polyrepo: opsional.)");
  }
}

/** Cetak peringatan claim base ke stderr (sekali), terpisah dari keluaran teks claim. */
export function printClaimWarnings(res: McpToolOutput<"claim_task">): void {
  for (const d of res.warning_details ?? []) console.error(`! ${d.message}`);
}

export function renderClaim(res: McpToolOutput<"claim_task">): string {
  const out: string[] = [];
  out.push(`# Task: ${res.task.title}`, "");
  out.push(`- ID: ${res.task.id}`);
  out.push(
    `- Lease sampai: ${res.lease_expires_at} (perpanjang lewat catenext next --lease bila ada ID lease)`,
  );
  if (res.lease_id)
    out.push(`- Gunakan --lease ${res.lease_id} saat memperbarui atau menyerahkan task.`);
  if (res.task.role) out.push(`- Role: ${res.task.role}`);
  if (res.task.revision_count > 0) out.push(`- Revisi ke-${res.task.revision_count}`);
  if (res.task.scope_files?.length) out.push(`- Scope: ${res.task.scope_files.join(", ")}`);
  if (res.task.verify_command) out.push(`- Verifikasi: \`${res.task.verify_command}\``);
  if (res.task.doc_refs?.length) out.push(`- Dokumen: ${res.task.doc_refs.join(", ")}`);
  out.push("", "## Instruksi", "", res.task.prompt_instruction.trim(), "");
  if (res.persona) {
    out.push(`## Persona: ${res.persona.alias} (${res.persona.role})`, "");
    if (res.persona.rules.length > 0) {
      out.push("Patuhi aturan dan batas wilayah berikut:", "");
      for (const r of res.persona.rules) out.push(`- ${r}`);
      out.push("");
    }
  }
  if (res.context_pack) {
    const cp = res.context_pack;
    const cpLines: string[] = [];
    if (cp.repo_slice) cpLines.push(`- Repo slice: ${cp.repo_slice.replace(/\s*\n+\s*/g, "; ")}`);
    if (cp.epic_summary) cpLines.push(`- Epic: ${cp.epic_summary}`);
    if (cp.sync_board_excerpt) cpLines.push(`- Sync board: ${cp.sync_board_excerpt}`);
    if (cp.skills_hint?.length) cpLines.push(`- Skills hint: ${cp.skills_hint.join(", ")}`);
    if (cp.doc_hints?.length) {
      const docs = cp.doc_hints.map((d) => {
        const meta = [d.section ? `#${d.section}` : null, d.title ?? null]
          .filter(Boolean)
          .join(" — ");
        const base = meta ? `${d.slug} (${meta})` : d.slug;
        const excerpt = d.excerpt?.replace(/\s+/g, " ").trim();
        return excerpt ? `${base}: ${excerpt}` : base;
      });
      cpLines.push(`- Doc hints: ${docs.join("; ")}`);
    }
    if (cp.test_files?.length) cpLines.push(`- Test files: ${cp.test_files.join(", ")}`);
    const graphStale =
      (cp as { stale?: boolean }).stale === true || res.warnings.some((w) => /\bstale\b/i.test(w));
    if (cp.graph_slice?.length) {
      const files = cp.graph_slice.map((f) => {
        const syms =
          f.symbol_locations?.map((s) => `${s.name}:${s.line}`) ?? f.symbols?.slice(0, 3);
        return syms?.length ? `${f.path} (${syms.join(", ")})` : f.path;
      });
      cpLines.push(`- Graph slice: ${files.join("; ")}`);
      if (graphStale) {
        cpLines.push(
          '- Graph stale: indeks code graph stale — jalankan `catenext index` atau `catenext search "<term>" --source code`.',
        );
      }
    } else {
      cpLines.push(
        '- Graph slice: kosong atau stale — jalankan `catenext index` atau `catenext search "<term>" --source code`.',
      );
    }
    if (cpLines.length > 0) {
      out.push("## Konteks ringkas", "", ...cpLines, "");
    }
  }
  if (res.revision) {
    out.push("## Feedback revisi dari reviewer", "", res.revision.review_feedback.trim(), "");
  }
  if (res.dependencies.length > 0) {
    out.push("## Handoff dari task dependensi", "");
    for (const d of res.dependencies) {
      out.push(`### ${d.title}`, "");
      if (d.handoff_summary) {
        const h = d.handoff_summary;
        out.push(`- Branch/commit: ${h.git_branch} @ ${h.last_commit_hash}`);
        if (d.integrated_commit) {
          out.push(`- Terintegrasi: ${d.integrated_commit.branch} @ ${d.integrated_commit.sha}`);
        }
        if (h.files_modified.length) out.push(`- File: ${h.files_modified.join(", ")}`);
        for (const k of h.key_decisions) out.push(`- Keputusan: ${k}`);
        if (h.verification_command) out.push(`- Verifikasi: \`${h.verification_command}\``);
        out.push(`- Catatan: ${h.notes_for_next_agent}`, "");
      } else if (d.compact_handoff) {
        const h = d.compact_handoff;
        if (d.integrated_commit) {
          out.push(`- Terintegrasi: ${d.integrated_commit.branch} @ ${d.integrated_commit.sha}`);
        }
        if (h.files_modified.length) out.push(`- File: ${h.files_modified.join(", ")}`);
        for (const k of h.key_decisions) out.push(`- Keputusan: ${k}`);
        out.push(`- Catatan: ${h.notes_for_next_agent}`, "");
      }
    }
  }
  // Peringatan claim base (warning_details) dicetak ke stderr oleh printClaimWarnings.
  const detailed = new Set((res.warning_details ?? []).map((d) => d.message));
  for (const w of res.warnings) if (!detailed.has(w)) out.push(`! ${w}`);
  const lease = res.lease_id ? ` --lease ${res.lease_id}` : "";
  out.push(
    "## Setelah selesai",
    "",
    "Commit pekerjaan Anda di branch kerja. Jangan merge ke default branch tanpa izin pengguna.",
    ...(res.next_step_hint
      ? [
          `catenext run ${res.task.id}${lease}`,
          "FAIL: perbaiki lalu ulangi dengan --resume. PASS: serahkan tanpa --verify (hasil run jadi bukti).",
          `catenext done ${res.task.id} --notes "<ringkasan>"${lease}`,
        ]
      : [`catenext done ${res.task.id} --notes "<ringkasan>" --verify "<perintah tes>"${lease}`]),
    "Jika ada PR, tambahkan --pr <url> --base <branch>. Handoff lokal tidak memerlukan PR.",
    `Bila buntu: catenext block ${res.task.id} --category <kategori> --reason "<alasan spesifik>"${lease}`,
  );
  return out.join("\n");
}

export interface ClaimOptions {
  as?: string;
  json?: boolean;
  worktree?: boolean;
  createWorktree?: boolean;
  isolation?: IsolationMode;
  branch?: string;
  base?: string;
  path?: string;
  cwd?: string;
  project?: {
    root: string;
    config: Pick<CatenextConfig, "project_id" | "repo_name" | "isolation">;
  };
}

async function claimNewWorktree(
  service: LocalService,
  taskId: string,
  cwd: string,
  opts: ClaimOptions,
) {
  if (!opts.project)
    throw new PlanningInputError("Config proyek diperlukan untuk --create-worktree.");
  const { root, config } = opts.project;
  // Validate task/persona syntax before touching Git. Only LocalService authorizes actual claims.
  const claim = prepare(
    ClaimTaskInput,
    {
      task_id: taskId,
      agent_alias: opts.as,
      isolation: opts.isolation,
      compact: true,
      include_context: true,
    },
    ["task_id", "agent_alias"],
  );
  const checkout = await createClaimWorktree(root, cwd, config, claim.task_id, randomUUID(), opts);
  const { branch, base_branch, worktree_path, session_id } = checkout.marker;
  const worktree = { branch, base_branch, worktree_path, session_id };
  const mark = async () => {
    try {
      await checkout.mark();
      return true;
    } catch {
      console.error(
        "! Metadata lokal worktree gagal disimpan. CLI tidak dapat mewarisi config utama dari checkout ini.",
      );
      return false;
    }
  };
  const res = await service
    .callTool("claim_task", { ...claim, worktree }, { beforeClaim: checkout.validate })
    .catch(async (error: unknown) => {
      // Failed checkout identity validation must not turn a changed checkout into a prune target.
      if (error instanceof WorktreeError) throw error;
      // Keep the branch and checkout; it might already have changes or a claim may have committed.
      if (await mark()) {
        console.error(
          `! Checkout tetap tersedia: ${JSON.stringify(worktree_path)} (${branch}). Claim ulang dengan --worktree setelah masalah diperbaiki.`,
        );
      }
      throw error;
    });
  await mark();
  if (opts.json) return console.log(JSON.stringify({ ...res, worktree }, null, 2));
  console.log(renderClaim(res));
  printClaimWarnings(res);
  console.log(
    `\nCheckout tersedia: ${JSON.stringify(worktree_path)} (${branch}, base=${base_branch}). Pindah ke folder ini sebelum bekerja.`,
  );
}

export async function taskClaim(service: LocalService, taskId: string, opts: ClaimOptions) {
  const cwd = opts.cwd ?? process.cwd();
  const config =
    opts.project?.config ?? (typeof service.getConfig === "function" ? service.getConfig() : {});
  const mode = opts.isolation ?? resolveIsolationMode(config);
  const isEpicMode = mode === "epic";
  if (mode === "inplace") {
    if (
      opts.createWorktree ||
      opts.worktree ||
      opts.branch !== undefined ||
      opts.path !== undefined ||
      opts.base !== undefined
    ) {
      throw new PlanningInputError(
        "Mode inplace bekerja langsung di checkout root tanpa worktree (.catenext/config.yaml: isolation.mode: inplace). Hapus --create-worktree, --worktree, --branch, --path, dan --base (atau gunakan --isolation task).",
      );
    }
  } else if (isEpicMode) {
    if (
      opts.worktree ||
      opts.branch !== undefined ||
      opts.path !== undefined ||
      opts.base !== undefined
    ) {
      throw new PlanningInputError(
        "Mode epic mengelola checkout secara otomatis. Gunakan --isolation task untuk --worktree, --branch, --path, atau --base.",
      );
    }
  } else if (opts.createWorktree) {
    return claimNewWorktree(service, taskId, cwd, opts);
  }
  if (opts.branch !== undefined || opts.path !== undefined) {
    throw new PlanningInputError("--branch dan --path hanya berlaku bersama --create-worktree.");
  }
  if (opts.base && !opts.worktree) {
    throw new PlanningInputError("--base hanya berlaku bersama --worktree.");
  }
  const branch = opts.worktree ? await git(["symbolic-ref", "--short", "HEAD"], cwd) : null;
  if (opts.worktree && !branch)
    throw new PlanningInputError("Checkout branch kerja sebelum memakai --worktree.");
  const rawTop = opts.worktree ? await git(["rev-parse", "--show-toplevel"], cwd) : null;
  const worktreeRoot = opts.worktree ? (rawTop ? resolve(rawTop) : cwd) : undefined;
  const managed = worktreeRoot ? (await readManagedWorktree(worktreeRoot))?.marker : undefined;
  const sessionId =
    managed?.session_id ??
    (worktreeRoot ? await readOrCreateCliSessionId(worktreeRoot) : undefined);
  const baseBranch =
    opts.worktree && branch
      ? (opts.base ?? managed?.base_branch ?? (await detectBaseBranch(cwd, branch)))
      : undefined;
  const payload = prepare(
    ClaimTaskInput,
    {
      task_id: taskId,
      isolation: opts.isolation,
      compact: true,
      include_context: true,
      ...(opts.as ? { agent_alias: opts.as } : {}),
      ...(branch && sessionId
        ? {
            worktree: {
              branch,
              session_id: sessionId,
              ...(worktreeRoot ? { worktree_path: worktreeRoot } : {}),
              ...(baseBranch ? { base_branch: baseBranch } : {}),
            },
          }
        : {}),
    },
    ["task_id", "session_id", "agent_alias", "branch", "worktree_path", "base_branch"],
  );
  const validate =
    managed && worktreeRoot
      ? async () => {
          const current = (await readManagedWorktree(worktreeRoot))?.marker;
          if (current?.session_id !== managed.session_id || current.branch !== branch) {
            throw new WorktreeError(
              "Checkout Catenext telah berubah atau hilang; task tidak diklaim.",
            );
          }
        }
      : undefined;
  const res = await service.callTool("claim_task", payload, { beforeClaim: validate });
  if (isEpicMode && opts.createWorktree) {
    console.error(
      "! Mode epic mengelola checkout secara otomatis; --create-worktree diabaikan (gunakan --isolation task untuk checkout manual).",
    );
  }
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(renderClaim(res));
  printClaimWarnings(res);
  if (res.worktree?.kind === "epic") {
    console.log(
      `\nCheckout epic tersedia: ${JSON.stringify(res.worktree.path)} (${res.worktree.branch}). Pindah ke folder ini sebelum bekerja.`,
    );
  } else if (mode === "inplace") {
    console.log(
      "\nMode inplace: kerjakan langsung di checkout root pada branch saat ini tanpa membuat worktree.",
    );
  }
}
