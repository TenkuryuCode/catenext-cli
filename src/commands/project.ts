import {
  CODE_MAP_MAX_BYTES,
  DOCUMENT_KINDS,
  GRAPH_DIRECTIONS,
  renderRepoContext,
  SYMBOL_MATCH_MODES,
} from "@catenext/shared";
import { type Command, Option } from "commander";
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
import {
  graphFilesCommand,
  graphImpactCommand,
  graphMapCommand,
  graphNeighborsCommand,
  graphSearchCommand,
  graphSummaryCommand,
  type IndexCommandOpts,
  runIndexCommand,
} from "../cli/handlers/project-index.js";
import { PERMISSION_ACTIONS } from "../core/state.js";
import { friendly, parseIntRange } from "./shared.js";

interface IndexHookOpts {
  installHooks?: boolean;
  uninstallHooks?: boolean;
  hook?: string;
  json?: boolean;
}

async function runIndexHooksCommand(opts: IndexHookOpts): Promise<void> {
  const root = await requireRoot();
  const { installGitHooks, uninstallGitHooks } = await import("../graph/git-hooks.js");
  const result = opts.uninstallHooks
    ? await uninstallGitHooks({ root })
    : await installGitHooks({ root });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Git hooks (${result.hooks_dir}):`);
  for (const { hook, action } of result.hooks) console.log(`  ${hook}: ${action}`);
  if (result.hooks.some((h) => h.action === "conflict")) {
    console.log(
      "! Hook bertanda conflict sudah punya cadangan .pre-catenext; rapikan manual lalu ulangi.",
    );
  }
  if (!opts.uninstallHooks) {
    console.log(
      "✓ Indeks graf akan diperbarui otomatis setelah commit/checkout/merge (nonaktifkan dengan CATENEXT_NO_AUTO_REINDEX=1).",
    );
  }
}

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
    .option(
      "--install-hooks",
      "Pasang git hook post-commit/post-checkout/post-merge untuk re-index otomatis (hook lama dirantai, tidak ditimpa)",
    )
    .option("--uninstall-hooks", "Lepas git hook re-index otomatis (hook lama dipulihkan)")
    .addOption(
      new Option("--hook <event>", "Internal: dijalankan oleh git hook Catenext").hideHelp(),
    )
    .option("--json", "Keluaran JSON")
    .action((opts: IndexCommandOpts & IndexHookOpts) =>
      friendly(async () => {
        if (opts.hook !== undefined) {
          // Called from a Git hook: never fail or print, whatever happens.
          const { runHookReindex } = await import("../graph/git-hooks.js");
          await runHookReindex();
          return;
        }
        if (opts.installHooks || opts.uninstallHooks) {
          await runIndexHooksCommand(opts);
          return;
        }
        await runIndexCommand(opts);
      }),
    );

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
    .option("--path <prefix>", "Filter hasil berdasarkan prefix path")
    .option("--compact", "Keluaran ringkas 1 baris per hasil")
    .option("-n, --limit <n>", "Jumlah hasil", (v) => Number.parseInt(v, 10), 8)
    .option("--json", "Keluaran JSON")
    .action(
      (
        query: string,
        opts: { source: string[]; limit: number; path?: string; compact?: boolean; json?: boolean },
      ) =>
        friendly(async () =>
          searchShow(query, {
            source: opts.source.length ? opts.source : undefined,
            limit: opts.limit,
            path: opts.path,
            compact: opts.compact,
            json: opts.json,
          }),
        ),
    );

  const graph = program
    .command("graph")
    .description("Kueri graf kode lokal (symbol, tetangga, dampak, ringkasan, code map, file)");

  graph
    .command("search")
    .description("Cari definisi symbol pada graf kode lokal (setara symbol_search)")
    .argument("<query>", "Nama atau potongan nama symbol")
    .option("--kind <kind>", "Filter jenis symbol (function, class, type, ...)")
    .option("--path <prefix>", "Filter symbol berdasarkan prefix path")
    .addOption(
      new Option("--match <mode>", "Mode pencocokan symbol")
        .choices([...SYMBOL_MATCH_MODES])
        .default("contains"),
    )
    .option("-n, --limit <n>", "Jumlah maksimal hasil (1-40)", parseIntRange("--limit", 1, 40), 20)
    .option("--json", "Keluaran JSON")
    .option("--compact", "Keluaran ringkas 1 baris per item")
    .action(
      (
        query: string,
        opts: {
          kind?: string;
          path?: string;
          match?: (typeof SYMBOL_MATCH_MODES)[number];
          limit: number;
          json?: boolean;
          compact?: boolean;
        },
      ) => friendly(async () => graphSearchCommand(await cliService(), query, opts)),
    );

  graph
    .command("neighbors")
    .description("Lihat edge import/export langsung atau 2-hop untuk file (setara graph_neighbors)")
    .argument("<paths...>", "Daftar path file target (1-5)")
    .option("--hops <n>", "Jumlah hop tetangga (1-2)", parseIntRange("--hops", 1, 2), 1)
    .addOption(
      new Option("--direction <dir>", "Arah edge graf")
        .choices([...GRAPH_DIRECTIONS])
        .default("both"),
    )
    .option("-n, --limit <n>", "Jumlah maksimal edge (1-40)", parseIntRange("--limit", 1, 40), 20)
    .option("--json", "Keluaran JSON")
    .option("--compact", "Keluaran ringkas 1 baris per item")
    .action(
      (
        paths: string[],
        opts: {
          hops: number;
          direction: (typeof GRAPH_DIRECTIONS)[number];
          limit: number;
          json?: boolean;
          compact?: boolean;
        },
      ) => friendly(async () => graphNeighborsCommand(await cliService(), paths, opts)),
    );

  graph
    .command("impact")
    .description("Analisis dampak transitif untuk file target (setara graph_impact)")
    .argument("<paths...>", "Daftar path file target (1-5)")
    .option("--hops <n>", "Kedalaman hop dampak (1-3)", parseIntRange("--hops", 1, 3), 2)
    .option(
      "-n, --limit <n>",
      "Jumlah maksimal file terdampak (1-40)",
      parseIntRange("--limit", 1, 40),
      20,
    )
    .option("--include-tests", "Sertakan file test pada analisis dampak")
    .option("--json", "Keluaran JSON")
    .option("--compact", "Keluaran ringkas 1 baris per item")
    .action(
      (
        paths: string[],
        opts: {
          hops: number;
          limit: number;
          includeTests?: boolean;
          json?: boolean;
          compact?: boolean;
        },
      ) => friendly(async () => graphImpactCommand(await cliService(), paths, opts)),
    );

  graph
    .command("summary")
    .description("Ringkasan arsitektur graf kode (setara graph_summary)")
    .option("--depth <n>", "Kedalaman kelompok direktori (1-5)", parseIntRange("--depth", 1, 5), 2)
    .option("--prefix <prefix>", "Batasi ringkasan ke prefix path tertentu")
    .option("--include-tests", "Sertakan file test")
    .option("--json", "Keluaran JSON")
    .option("--compact", "Keluaran ringkas 1 baris per item")
    .action(
      (opts: {
        depth: number;
        prefix?: string;
        includeTests?: boolean;
        json?: boolean;
        compact?: boolean;
      }) => friendly(async () => graphSummaryCommand(await cliService(), opts)),
    );

  graph
    .command("map")
    .description("Peta symbol, edge, dan test terkait dalam budget byte (setara code_map)")
    .argument("[paths...]", "Path file seed (1-5)")
    .option("--prefix <prefix>", "Pilih file seed atau filter di bawah prefix path")
    .option(
      "--max-bytes <n>",
      `Batas ukuran JSON output (1-${CODE_MAP_MAX_BYTES})`,
      parseIntRange("--max-bytes", 1, CODE_MAP_MAX_BYTES),
    )
    .option("--hops <n>", "Kedalaman graf (1-2)", parseIntRange("--hops", 1, 2), 1)
    .addOption(
      new Option("--direction <dir>", "Arah edge graf")
        .choices([...GRAPH_DIRECTIONS])
        .default("both"),
    )
    .option("--json", "Keluaran JSON")
    .option("--compact", "Keluaran ringkas 1 baris per item")
    .action(
      (
        paths: string[],
        opts: {
          prefix?: string;
          maxBytes?: number;
          hops: number;
          direction: (typeof GRAPH_DIRECTIONS)[number];
          json?: boolean;
          compact?: boolean;
        },
      ) => friendly(async () => graphMapCommand(await cliService(), paths, opts)),
    );

  graph
    .command("files")
    .description("Cari daftar file terindeks berdasarkan prefix/glob (setara find_files)")
    .argument("[prefix]", "Prefix direktori/path")
    .option("--glob <pattern>", "Filter path file dengan pola glob")
    .option("-n, --limit <n>", "Jumlah maksimal file (1-100)", parseIntRange("--limit", 1, 100), 50)
    .option("--json", "Keluaran JSON")
    .option("--compact", "Keluaran ringkas 1 baris per item")
    .action(
      (
        prefix: string | undefined,
        opts: { glob?: string; limit: number; json?: boolean; compact?: boolean },
      ) => friendly(async () => graphFilesCommand(await cliService(), prefix, opts)),
    );
}
