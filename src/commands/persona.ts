import {
  getPersonaPermission,
  type Persona,
  type PlatformId,
  SUPPORTED_PLATFORMS,
  UpsertPersonaInput,
} from "@catenext/shared";
import type { Command } from "commander";
import { cliService, PlanningInputError, requireRoot } from "../cli/handlers/planning-context.js";
import {
  personaList,
  personaRemove,
  personaSet,
  regenPersonaSubagents,
} from "../cli/handlers/planning-persona.js";
import { configuredPlatforms, readConfig } from "../core/config.js";
import { friendly, PLATFORM_OPT, type PlatformOptions } from "./shared.js";

type MatrixRow = {
  persona: string;
  role: string;
  platform: PlatformId;
  model: string;
  displayName: string;
  permission: "read/verify" | "write";
};

function buildPersonaMatrixRows(
  personas: readonly Persona[],
  platforms: readonly PlatformId[],
): MatrixRow[] {
  const rows: MatrixRow[] = [];
  for (const p of personas) {
    const permission = getPersonaPermission(p);
    for (const platform of platforms) {
      rows.push({
        persona: p.alias,
        role: p.role,
        platform,
        model: p.platform_models?.[platform] ?? "inherit",
        displayName: p.platform_display_names?.[platform] ?? "-",
        permission,
      });
    }
  }
  return rows;
}

function printPersonaMatrix(rows: readonly MatrixRow[]): void {
  if (rows.length === 0) {
    console.log(
      'Belum ada persona. Buat dengan: catenext persona set <alias> --role <role> --rule "..."',
    );
    return;
  }
  const headers = ["PERSONA", "ROLE", "PLATFORM", "MODEL", "DISPLAY NAME", "PERMISSION"] as const;
  const widths = [
    Math.max(headers[0].length, ...rows.map((r) => r.persona.length)),
    Math.max(headers[1].length, ...rows.map((r) => r.role.length)),
    Math.max(headers[2].length, ...rows.map((r) => r.platform.length)),
    Math.max(headers[3].length, ...rows.map((r) => r.model.length)),
    Math.max(headers[4].length, ...rows.map((r) => r.displayName.length)),
    Math.max(headers[5].length, ...rows.map((r) => r.permission.length)),
  ] as const;
  const fmt = (cols: readonly string[]) =>
    cols
      .map((col, idx) => (idx === cols.length - 1 ? col : col.padEnd(widths[idx] ?? 0)))
      .join("  ");
  console.log(fmt(headers));
  console.log(fmt(widths.map((w) => "-".repeat(w))));
  for (const row of rows) {
    console.log(
      fmt([row.persona, row.role, row.platform, row.model, row.displayName, row.permission]),
    );
  }
  console.log(
    "\nAtur override: catenext persona set <alias> --platform <id> --model <model|inherit> --display-name <nama|inherit>",
  );
}

/** `--display-name ""` or `inherit` clears the stored nickname (stored as ""); else trimmed. */
export function normalizeDisplayNameFlag(raw: string): string {
  const v = raw.trim();
  return v.toLowerCase() === "inherit" ? "" : v;
}

/** Register `persona` subcommands. */
export function registerPersonaCommands(program: Command) {
  const persona = program.command("persona").description("Kelola persona agen untuk proyek ini");
  persona
    .command("list")
    .description("Daftar persona (alias, role, aturan) yang berlaku di proyek ini")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean }) =>
      friendly(async () => personaList(await cliService(), Boolean(opts.json))),
    );

  persona
    .command("matrix")
    .description("Tampilkan matriks Persona × Platform × Model × Permission")
    .option("--all", "Tampilkan semua platform yang didukung (tidak hanya yang terkonfigurasi)")
    .option(...PLATFORM_OPT)
    .option("--json", "Keluaran JSON")
    .action((opts: { all?: boolean; json?: boolean } & PlatformOptions) =>
      friendly(async () => {
        const root = await requireRoot();
        const config = await readConfig(root);
        const service = await cliService(root);
        const { personas } = await service.callTool("list_personas", {});
        const basePlatforms: PlatformId[] = opts.platform?.length
          ? opts.platform
          : opts.all
            ? [...SUPPORTED_PLATFORMS]
            : configuredPlatforms(config);
        const platformSet = new Set<PlatformId>(basePlatforms);
        if (!opts.platform?.length && !opts.all) {
          for (const p of personas) {
            for (const key of Object.keys(p.platform_models ?? {}) as PlatformId[]) {
              platformSet.add(key);
            }
          }
        }
        const platforms = [...platformSet];
        const rows = buildPersonaMatrixRows(personas, platforms);
        if (opts.json) {
          console.log(JSON.stringify({ platforms, rows }, null, 2));
          return;
        }
        printPersonaMatrix(rows);
      }),
    );

  persona
    .command("set")
    .description("Buat atau perbarui persona khusus proyek ini (aturan lama diganti)")
    .argument("<alias>", "Nama panggilan, mis. bambang")
    .option("--role <role>", "Role, mis. backend, ui, architect (wajib untuk persona baru)")
    .option(
      "--rule <text>",
      "Aturan kerja (boleh diulang)",
      (v: string, prev: string[]) => [...prev, v],
      [] as string[],
    )
    .option(
      "--repo <name>",
      "Repo yang dipegang persona di proyek ini, mis. be (boleh diulang)",
      (v: string, prev: string[] | undefined) => [...(prev ?? []), v],
    )
    .option(
      "--model <model>",
      'Override model untuk platform yang dipilih (atau "inherit" untuk menghapus override)',
    )
    .option(
      "--display-name <name>",
      'Nama panggilan persona untuk platform yang dipilih (1-40 karakter ASCII; "" atau "inherit" menghapus). Dirender di stub Claude Code',
    )
    .option("--json", "Keluaran JSON")
    .option("--no-sync", "Lewati regenerasi stub agen IDE setelah perubahan persona")
    .option(...PLATFORM_OPT)
    .action(
      (
        alias: string,
        opts: {
          role?: string;
          rule: string[];
          repo?: string[];
          model?: string;
          displayName?: string;
          json?: boolean;
          /** commander maps `--no-sync` to `sync: false` (default true). */
          sync?: boolean;
        } & PlatformOptions,
      ) =>
        friendly(async () => {
          const root = await requireRoot();
          const service = await cliService(root);
          let role = opts.role;
          if (!role) {
            const { personas } = await service.callTool("list_personas", {});
            const existing = personas.find((p) => p.alias === alias);
            if (!existing) {
              throw new PlanningInputError(
                `Persona "${alias}" belum ada; wajib sertakan --role <role>.`,
              );
            }
            role = existing.role;
          }
          if (opts.model !== undefined || opts.displayName !== undefined) {
            if (!opts.platform?.length) {
              throw new PlanningInputError(
                "--model/--display-name harus disertai --platform <id>.",
              );
            }
            const platformModels: Partial<Record<PlatformId, string>> = {};
            const platformDisplayNames: Partial<Record<PlatformId, string>> = {};
            for (const platform of opts.platform) {
              if (opts.model !== undefined) platformModels[platform] = opts.model.trim();
              if (opts.displayName !== undefined) {
                platformDisplayNames[platform] = normalizeDisplayNameFlag(opts.displayName);
              }
            }
            const parsed = UpsertPersonaInput.safeParse({
              alias,
              role,
              ...(opts.rule.length > 0 ? { rules: opts.rule } : {}),
              ...(opts.repo ? { repos: opts.repo } : {}),
              ...(opts.model !== undefined ? { platform_models: platformModels } : {}),
              ...(opts.displayName !== undefined
                ? { platform_display_names: platformDisplayNames }
                : {}),
            });
            if (!parsed.success) {
              throw new PlanningInputError(
                parsed.error.issues[0]?.message ?? "Input persona tidak valid.",
              );
            }
            const res = await service.callTool("upsert_persona", parsed.data);
            if (opts.json) {
              console.log(JSON.stringify(res, null, 2));
            } else {
              const parts: string[] = [];
              if (opts.model !== undefined) {
                parts.push(
                  ...opts.platform.map(
                    (p) => `${p} model=${res.persona.platform_models?.[p] ?? "inherit"}`,
                  ),
                );
              }
              if (opts.displayName !== undefined) {
                parts.push(
                  ...opts.platform.map(
                    (p) => `${p} nama=${res.persona.platform_display_names?.[p] ?? "inherit"}`,
                  ),
                );
              }
              const modelSummary = parts.join(", ");
              console.log(
                `✓ Persona "${res.persona.alias}" (${res.persona.role}) ${res.created ? "dibuat" : "diperbarui"} untuk proyek ini (${modelSummary}).`,
              );
            }
          } else {
            await personaSet(service, alias, role, opts.rule, Boolean(opts.json), opts.repo);
          }
          if (opts.sync !== false) {
            await regenPersonaSubagents(root, service, {
              platforms: opts.platform,
              quiet: Boolean(opts.json),
            });
          }
        }),
    );

  persona
    .command("remove")
    .description("Hapus persona dari proyek ini (gagal bila lease aktif atau punya workspace root)")
    .argument("<alias>", "Alias persona yang dihapus")
    .option("--json", "Keluaran JSON")
    .option("--no-sync", "Lewati regenerasi stub agen IDE setelah perubahan persona")
    .option(...PLATFORM_OPT)
    .action((alias: string, opts: { json?: boolean; sync?: boolean } & PlatformOptions) =>
      friendly(async () => {
        const root = await requireRoot();
        const service = await cliService(root);
        await personaRemove(service, alias, Boolean(opts.json));
        if (opts.sync !== false) {
          await regenPersonaSubagents(root, service, {
            platforms: opts.platform,
            quiet: Boolean(opts.json),
          });
        }
      }),
    );
}
