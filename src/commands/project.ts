import { DOCUMENT_KINDS, renderRepoContext } from "@catenext/shared";
import type { Command } from "commander";
import {
  permissionGrant,
  permissionList,
  permissionRevoke,
  permissionSet,
} from "../cli/handlers/fallback-index.js";
import { cliService, requireRoot } from "../cli/handlers/planning-context.js";
import {
  docArchive,
  docGet,
  docList,
  docRestore,
  docSave,
  searchShow,
} from "../cli/handlers/planning-doc-search.js";
import { type IndexCommandOpts, runIndexCommand } from "../cli/handlers/project-index.js";
import { PERMISSION_ACTIONS } from "../core/state.js";
import { friendly, parseIntRange } from "./shared.js";

/** Register `root`, `permission`, `index`, `doc`, and `search` commands. */
export function registerProjectCommands(program: Command) {
  const context = program.command("context").description("Show or verify confirmed repo context");
  for (const name of ["show", "verify"] as const) {
    context
      .command(name)
      .option("--json", "Keluaran JSON")
      .action((opts: { json?: boolean }) =>
        friendly(async () => {
          const root = await requireRoot(true);
          const { readConfig } = await import("../core/config.js");
          // Do not echo YAML or validation diagnostics that may quote input values.
          const config = await readConfig(root).catch(() => null);
          if (!config) {
            process.exitCode = 1;
            const error = { ok: false, error: "Invalid or unreadable project configuration." };
            console.log(opts.json ? JSON.stringify(error) : error.error);
            return;
          }
          if (name === "show") {
            const content = renderRepoContext(config.project_context, config.stack);
            console.log(
              opts.json
                ? JSON.stringify({
                    configured: config.project_context?.confirmed === true,
                    content,
                  })
                : content,
            );
          } else {
            const { verifyRepoContext } = await import("../init/drift.js");
            const report = await verifyRepoContext(
              root,
              config.project_context,
              program.version() || "0.0.0-dev",
            );
            const ok = report.issues.length === 0 && !report.incomplete;
            if (!ok) process.exitCode = 1;
            console.log(
              opts.json
                ? JSON.stringify({ ok, ...report })
                : !report.configured
                  ? "No confirmed repo context; using stack-only fallback."
                  : ok
                    ? "Repo context is current."
                    : `Repo context requires review: ${[...report.issues, ...(report.incomplete ? ["incomplete bounded scan"] : [])].join(", ")}.`,
            );
          }
        }),
      );
  }
  const rootCmd = program
    .command("root")
    .description("Workspace roots di luar (atau di dalam) checkout; dimiliki persona");
  rootCmd
    .command("list")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean }) =>
      friendly(async () => {
        const res = await (await cliService()).callTool("manage_roots", { action: "list" });
        if (opts.json) return console.log(JSON.stringify(res, null, 2));
        if (!res.roots.length) return console.log("Belum ada workspace root.");
        for (const row of res.roots) {
          console.log(
            `${row.id}  ${row.path}  owner=${row.owner_persona ?? "-"}  ${row.label ?? ""}`.trim(),
          );
        }
      }),
    );
  rootCmd
    .command("add")
    .argument("<path>", "Path absolut atau relatif")
    .option("--persona <alias>", "Persona pemilik root")
    .option("--label <text>", "Label singkat")
    .option("--json", "Keluaran JSON")
    .action((path: string, opts: { persona?: string; label?: string; json?: boolean }) =>
      friendly(async () => {
        const res = await (await cliService()).callTool("manage_roots", {
          action: "add",
          path,
          persona: opts.persona,
          label: opts.label,
        });
        if (opts.json) return console.log(JSON.stringify(res, null, 2));
        console.log(`✓ ${res.roots.length} root terdaftar`);
      }),
    );
  rootCmd
    .command("remove")
    .argument("<pathOrId>", "Path atau root id")
    .option("--json", "Keluaran JSON")
    .action((pathOrId: string, opts: { json?: boolean }) =>
      friendly(async () => {
        const asId = /^[0-9a-f-]{36}$/i.test(pathOrId);
        const res = await (await cliService()).callTool("manage_roots", {
          action: "remove",
          ...(asId ? { root_id: pathOrId } : { path: pathOrId }),
        });
        if (opts.json) return console.log(JSON.stringify(res, null, 2));
        console.log(`✓ ${res.roots.length} root tersisa`);
      }),
    );

  const permCmd = program
    .command("permission")
    .description("Lihat dan atur matriks izin proyek ini");
  permCmd
    .command("list", { isDefault: true })
    .description("Daftar izin saat ini per aksi")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean }) =>
      friendly(async () => permissionList(await cliService(), Boolean(opts.json))),
    );
  permCmd
    .command("set")
    .description(`Atur principal untuk aksi (${PERMISSION_ACTIONS.join(", ")})`)
    .argument("<action>", `Salah satu: ${PERMISSION_ACTIONS.join(", ")}`)
    .argument("<principals...>", "Principal yang diizinkan (mis. human orchestrator)")
    .option("--json", "Keluaran JSON")
    .action((action: string, principals: string[], opts: { json?: boolean }) =>
      friendly(async () =>
        permissionSet(await cliService(), action, principals, Boolean(opts.json)),
      ),
    );
  permCmd
    .command("grant")
    .description("Tambahkan principal ke aksi permission")
    .argument("<action>", `Salah satu: ${PERMISSION_ACTIONS.join(", ")}`)
    .argument("<principal>", "Principal yang ditambahkan (mis. human, orchestrator)")
    .option("--json", "Keluaran JSON")
    .action((action: string, principal: string, opts: { json?: boolean }) =>
      friendly(async () =>
        permissionGrant(await cliService(), action, principal, Boolean(opts.json)),
      ),
    );
  permCmd
    .command("revoke")
    .description("Cabut principal dari aksi permission")
    .argument("<action>", `Salah satu: ${PERMISSION_ACTIONS.join(", ")}`)
    .argument("<principal>", "Principal yang dicabut (mis. orchestrator)")
    .option("--json", "Keluaran JSON")
    .action((action: string, principal: string, opts: { json?: boolean }) =>
      friendly(async () =>
        permissionRevoke(await cliService(), action, principal, Boolean(opts.json)),
      ),
    );

  program
    .command("index")
    .description("Bangun ulang indeks graf kode lokal (file/symbol/import) di SQLite")
    .option("--summary", "Cetak ringkasan arsitektur graf kode")
    .option(
      "--write-doc [slug]",
      "Simpan ringkasan arsitektur ke dokumen proyek (default: architecture)",
    )
    .option("--impact <path>", "Analisis file terdampak secara transitif untuk <path>")
    .option(
      "--depth <n>",
      "Kedalaman kelompok direktori (1-5) atau hop dampak (1-3)",
      parseIntRange("--depth", 1, 5),
      2,
    )
    .option(
      "--limit <n>",
      "Jumlah maksimal file terdampak untuk --impact (1-40)",
      parseIntRange("--limit", 1, 40),
      20,
    )
    .option(
      "--max-hubs <n>",
      "Jumlah maksimal hub arsitektur (1-30)",
      parseIntRange("--max-hubs", 1, 30),
      12,
    )
    .option("--include-tests", "Sertakan file test pada ringkasan dan analisis dampak")
    .option(
      "--embeddings",
      "Bangun indeks vektor embedding inkremental (memerlukan config.embeddings)",
    )
    .option("--force", "Paksa re-index penuh meskipun indeks masih fresh")
    .option("--json", "Keluaran JSON")
    .action((opts: IndexCommandOpts) => friendly(() => runIndexCommand(opts)));

  const doc = program
    .command("doc")
    .description("Dokumen proyek lokal (blueprint, ERD, arsitektur, keputusan)");
  doc
    .command("list")
    .option("--include-archived", "Sertakan dokumen yang sudah diarsipkan")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean; includeArchived?: boolean }) =>
      friendly(async () =>
        docList(await cliService(), {
          json: opts.json,
          includeArchived: opts.includeArchived,
        }),
      ),
    );
  doc
    .command("get")
    .argument("<slug>")
    .option("--outline", "Hanya daftar heading Markdown (tanpa isi lengkap)")
    .option("--section <title>", "Hanya satu bagian yang cocok dengan judul heading")
    .option("--json", "Keluaran JSON")
    .action((slug: string, opts: { json?: boolean; outline?: boolean; section?: string }) =>
      friendly(async () =>
        docGet(await cliService(), slug, {
          json: opts.json,
          outline: opts.outline,
          section: opts.section,
        }),
      ),
    );
  doc
    .command("archive")
    .argument("<slug>")
    .option("--json", "Keluaran JSON")
    .action((slug: string, opts: { json?: boolean }) =>
      friendly(async () => docArchive(await cliService(), slug, Boolean(opts.json))),
    );
  doc
    .command("restore")
    .argument("<slug>")
    .option("--json", "Keluaran JSON")
    .action((slug: string, opts: { json?: boolean }) =>
      friendly(async () => docRestore(await cliService(), slug, Boolean(opts.json))),
    );
  doc
    .command("save")
    .argument("<slug>", "Slug dokumen, mis. blueprint atau erd")
    .requiredOption("--file <path>", "File Markdown berisi dokumen")
    .option("--title <text>", "Judul dokumen (default: slug)")
    .option("--kind <kind>", `Salah satu: ${DOCUMENT_KINDS.join(", ")}`, "other")
    .option(
      "--expected-version <n>",
      "Versi yang Anda baca (0 = dokumen baru); mencegah menimpa sesi lain. Jangan pakai --version (bentrok flag versi CLI).",
    )
    .option("--json", "Keluaran JSON")
    .action(
      (
        slug: string,
        opts: {
          file: string;
          title?: string;
          kind: string;
          expectedVersion?: string;
          json?: boolean;
        },
      ) =>
        friendly(async () =>
          docSave(await cliService(), slug, {
            file: opts.file,
            title: opts.title,
            kind: opts.kind,
            version: opts.expectedVersion,
            json: opts.json,
          }),
        ),
    );

  program
    .command("search")
    .description("Cari dokumen, skill, task, atau kode lokal")
    .argument("<query>", "Query pencarian")
    .option(
      "--source <src>",
      "Sumber: document|skill|task|code|epic_summary (bisa diulang; tanpa --source = semua sumber, termasuk code)",
      (v, prev: string[]) => [...prev, v],
      [] as string[],
    )
    .option("-n, --limit <n>", "Jumlah hasil", (v) => Number.parseInt(v, 10), 8)
    .option("--json", "Keluaran JSON")
    .action((query: string, opts: { source: string[]; limit: number; json?: boolean }) =>
      friendly(async () =>
        searchShow(query, {
          source: opts.source.length ? opts.source : undefined,
          limit: opts.limit,
          json: opts.json,
        }),
      ),
    );
}
