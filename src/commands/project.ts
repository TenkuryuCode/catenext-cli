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
      .option("--json", "JSON output")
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
    .description("Persona-owned workspace roots inside or outside the checkout");
  rootCmd
    .command("list")
    .option("--json", "JSON output")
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
    .argument("<path>", "Absolute or relative path")
    .option("--persona <alias>", "Owner persona")
    .option("--label <text>", "Short label")
    .option("--json", "JSON output")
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
    .argument("<pathOrId>", "Path or root ID")
    .option("--json", "JSON output")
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
    .description("Inspect and configure project permission matrix");
  permCmd
    .command("list", { isDefault: true })
    .description("List current permissions per action")
    .option("--json", "JSON output")
    .action((opts: { json?: boolean }) =>
      friendly(async () => permissionList(await cliService(), Boolean(opts.json))),
    );
  permCmd
    .command("set")
    .description(`Set principals for action (${PERMISSION_ACTIONS.join(", ")})`)
    .argument("<action>", `One of: ${PERMISSION_ACTIONS.join(", ")}`)
    .argument("<principals...>", "Allowed principals (e.g. human orchestrator)")
    .option("--json", "JSON output")
    .action((action: string, principals: string[], opts: { json?: boolean }) =>
      friendly(async () =>
        permissionSet(await cliService(), action, principals, Boolean(opts.json)),
      ),
    );
  permCmd
    .command("grant")
    .description("Grant principal to permission action")
    .argument("<action>", `One of: ${PERMISSION_ACTIONS.join(", ")}`)
    .argument("<principal>", "Principal to add (e.g. human, orchestrator)")
    .option("--json", "JSON output")
    .action((action: string, principal: string, opts: { json?: boolean }) =>
      friendly(async () =>
        permissionGrant(await cliService(), action, principal, Boolean(opts.json)),
      ),
    );
  permCmd
    .command("revoke")
    .description("Revoke principal from permission action")
    .argument("<action>", `One of: ${PERMISSION_ACTIONS.join(", ")}`)
    .argument("<principal>", "Principal to remove (e.g. orchestrator)")
    .option("--json", "JSON output")
    .action((action: string, principal: string, opts: { json?: boolean }) =>
      friendly(async () =>
        permissionRevoke(await cliService(), action, principal, Boolean(opts.json)),
      ),
    );

  program
    .command("index")
    .description("Rebuild local code graph index (files/symbols/imports) in SQLite")
    .option("--summary", "Print code graph architecture summary")
    .option(
      "--write-doc [slug]",
      "Save architecture summary to project doc (default: architecture)",
    )
    .option("--impact <path>", "Analyze transitively impacted files for <path>")
    .option(
      "--depth <n>",
      "Directory grouping depth (1-5) or impact hops (1-3)",
      parseIntRange("--depth", 1, 5),
      2,
    )
    .option(
      "--limit <n>",
      "Max impacted files for --impact (1-40)",
      parseIntRange("--limit", 1, 40),
      20,
    )
    .option(
      "--max-hubs <n>",
      "Max architecture hubs (1-30)",
      parseIntRange("--max-hubs", 1, 30),
      12,
    )
    .option("--include-tests", "Include test files in summary and impact analysis")
    .option("--embeddings", "Build incremental embedding vector index (requires config.embeddings)")
    .option("--force", "Force full re-index even if index is fresh")
    .option(
      "--install-hooks",
      "Install post-commit/post-checkout/post-merge git hooks for auto re-index (chains existing hooks)",
    )
    .option("--uninstall-hooks", "Remove auto re-index git hooks (restores previous hooks)")
    .addOption(new Option("--hook <event>", "Internal: invoked by Catenext git hook").hideHelp())
    .option("--json", "JSON output")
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
    .description("Local project documents (blueprint, ERD, architecture, decisions)");
  doc
    .command("list")
    .option("--include-archived", "Include archived documents")
    .option("--json", "JSON output")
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
    .option("--outline", "Markdown headings only (omit body)")
    .option("--section <title>", "Only the section matching heading title")
    .option("--json", "JSON output")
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
    .option("--json", "JSON output")
    .action((slug: string, opts: { json?: boolean }) =>
      friendly(async () => docArchive(await cliService(), slug, Boolean(opts.json))),
    );
  doc
    .command("restore")
    .argument("<slug>")
    .option("--json", "JSON output")
    .action((slug: string, opts: { json?: boolean }) =>
      friendly(async () => docRestore(await cliService(), slug, Boolean(opts.json))),
    );
  doc
    .command("save")
    .argument("<slug>", "Document slug, e.g. blueprint or erd")
    .requiredOption("--file <path>", "Markdown file containing document")
    .option("--title <text>", "Document title (default: slug)")
    .option("--kind <kind>", `One of: ${DOCUMENT_KINDS.join(", ")}`, "other")
    .option(
      "--expected-version <n>",
      "Version you read (0 = new doc) to prevent overwrites; do not use --version",
    )
    .option("--json", "JSON output")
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
    .description("Search local documents, skills, tasks, or code")
    .argument("<query>", "Search query")
    .option(
      "--source <src>",
      "Source: document|skill|task|code|epic_summary (repeatable; default: all including code)",
      (v, prev: string[]) => [...prev, v],
      [] as string[],
    )
    .option("--path <prefix>", "Filter results by path prefix")
    .option("--compact", "Compact 1-line output per result")
    .option("-n, --limit <n>", "Max results", (v) => Number.parseInt(v, 10), 8)
    .option("--json", "JSON output")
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
    .description("Query local code graph (symbols, neighbors, impact, summary, code map, files)");

  graph
    .command("search")
    .description("Search symbol definitions in local code graph (symbol_search)")
    .argument("<query>", "Symbol name or substring")
    .option("--kind <kind>", "Filter symbol kind (function, class, type, ...)")
    .option("--path <prefix>", "Filter symbols by path prefix")
    .addOption(
      new Option("--match <mode>", "Symbol match mode")
        .choices([...SYMBOL_MATCH_MODES])
        .default("contains"),
    )
    .option("-n, --limit <n>", "Max results (1-40)", parseIntRange("--limit", 1, 40), 20)
    .option("--json", "JSON output")
    .option("--compact", "Compact 1-line output per item")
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
    .description("Show 1- or 2-hop import/export edges for files (graph_neighbors)")
    .argument("<paths...>", "Target file paths (1-5)")
    .option("--hops <n>", "Neighbor hops (1-2)", parseIntRange("--hops", 1, 2), 1)
    .addOption(
      new Option("--direction <dir>", "Graph edge direction")
        .choices([...GRAPH_DIRECTIONS])
        .default("both"),
    )
    .option("-n, --limit <n>", "Max edges (1-40)", parseIntRange("--limit", 1, 40), 20)
    .option("--json", "JSON output")
    .option("--compact", "Compact 1-line output per item")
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
    .description("Analyze transitive impact for target files (graph_impact)")
    .argument("<paths...>", "Target file paths (1-5)")
    .option("--hops <n>", "Impact hop depth (1-3)", parseIntRange("--hops", 1, 3), 2)
    .option("-n, --limit <n>", "Max impacted files (1-40)", parseIntRange("--limit", 1, 40), 20)
    .option("--include-tests", "Include test files in impact analysis")
    .option("--json", "JSON output")
    .option("--compact", "Compact 1-line output per item")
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
    .description("Code graph architecture summary (graph_summary)")
    .option("--depth <n>", "Directory grouping depth (1-5)", parseIntRange("--depth", 1, 5), 2)
    .option("--prefix <prefix>", "Restrict summary to path prefix")
    .option("--include-tests", "Include test files")
    .option("--json", "JSON output")
    .option("--compact", "Compact 1-line output per item")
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
    .description("Byte-bounded map of symbols, edges, and related tests (code_map)")
    .argument("[paths...]", "Seed file paths (1-5)")
    .option("--prefix <prefix>", "Select seed files or filter under path prefix")
    .option(
      "--max-bytes <n>",
      `JSON output byte budget (1-${CODE_MAP_MAX_BYTES})`,
      parseIntRange("--max-bytes", 1, CODE_MAP_MAX_BYTES),
    )
    .option("--hops <n>", "Graph depth (1-2)", parseIntRange("--hops", 1, 2), 1)
    .addOption(
      new Option("--direction <dir>", "Graph edge direction")
        .choices([...GRAPH_DIRECTIONS])
        .default("both"),
    )
    .option("--json", "JSON output")
    .option("--compact", "Compact 1-line output per item")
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
    .description("List indexed files by prefix/glob (find_files)")
    .argument("[prefix]", "Directory/path prefix")
    .option("--glob <pattern>", "Filter file paths with glob pattern")
    .option("-n, --limit <n>", "Max files (1-100)", parseIntRange("--limit", 1, 100), 50)
    .option("--json", "JSON output")
    .option("--compact", "Compact 1-line output per item")
    .action(
      (
        prefix: string | undefined,
        opts: { glob?: string; limit: number; json?: boolean; compact?: boolean },
      ) => friendly(async () => graphFilesCommand(await cliService(), prefix, opts)),
    );
}
