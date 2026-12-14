import { type PlatformId, RemovePersonaInput, UpsertPersonaInput } from "@catenext/shared";
import { planSubagents } from "../../agents/subagents.js";
import { configuredPlatforms, readConfig } from "../../core/config.js";
import { applyFileEdits, summarize } from "../../init/maintenance.js";
import type { LocalService } from "../../service/index.js";
import { prepare } from "./planning-context.js";

export async function personaList(service: LocalService, asJson: boolean) {
  const res = await service.callTool("list_personas", {});
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  if (res.personas.length === 0) {
    return console.log(
      'Belum ada persona. Buat dengan: catenext persona set <alias> --role <role> --rule "..."',
    );
  }
  for (const p of res.personas) {
    const repos = p.repos.length > 0 ? `, repo ${p.repos.join("/")}` : "";
    console.log(
      `${p.alias} (${p.role}${repos}, ${p.scope === "project" ? "proyek" : "workspace"})`,
    );
    const names = Object.entries(p.platform_display_names ?? {});
    if (names.length > 0) {
      console.log(`  nama: ${names.map(([plat, n]) => `${plat}=${n}`).join(", ")}`);
    }
    for (const r of p.rules) console.log(`  - ${r}`);
  }
}

export async function personaSet(
  service: LocalService,
  alias: string,
  role: string,
  rules: string[],
  asJson: boolean,
  repos?: string[],
) {
  const body = prepare(
    UpsertPersonaInput,
    {
      alias,
      role,
      // Tanpa --rule: aturan lama dipertahankan (persona baru mewarisi persona master).
      ...(rules.length > 0 ? { rules } : {}),
      ...(repos ? { repos } : {}),
    },
    ["alias", "role", "repos"],
  );
  const res = await service.callTool("upsert_persona", body);
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  console.log(
    `✓ Persona "${res.persona.alias}" (${res.persona.role}) ${res.created ? "dibuat" : "diperbarui"} untuk proyek ini, ${res.persona.rules.length} aturan${res.persona.repos.length > 0 ? `, memegang repo ${res.persona.repos.join(", ")}` : ""}.`,
  );
}

export async function personaRemove(service: LocalService, alias: string, asJson: boolean) {
  const body = prepare(RemovePersonaInput, { alias }, ["alias"]);
  const res = await service.callTool("remove_persona", body);
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  console.log(`✓ Persona "${res.alias}" dihapus dari proyek ini.`);
}

const RESTART_IDE_TIP =
  "Mulai ulang klien MCP/IDE agar stub persona terbaca (sama seperti setelah `catenext sync`).";

/** Regenerate IDE agent stubs after persona set/remove (same path as `catenext sync`). */
export async function regenPersonaSubagents(
  root: string,
  service: LocalService,
  opts: { platforms?: readonly PlatformId[]; force?: boolean; quiet?: boolean } = {},
): Promise<void> {
  const config = await readConfig(root);
  const platforms = opts.platforms?.length ? opts.platforms : configuredPlatforms(config);
  const { personas } = await service.callTool("list_personas", {});
  const sub = await planSubagents(
    root,
    personas,
    platforms,
    {
      stack: config.stack ?? [],
      repoName: config.repo_name,
      layout: config.layout,
    },
    { force: Boolean(opts.force), detectOpenCodeVersion: true },
  );
  await applyFileEdits(root, sub.edits);
  if (opts.quiet) return;
  for (const l of summarize(sub.edits)) console.log(l);
  for (const path of sub.skipped) {
    console.log(`! ${path} already exists and is not Catenext-managed; skipped.`);
  }
  if (sub.edits.length === 0 && sub.skipped.length === 0) {
    console.log(
      `✓ Stub agen sudah selaras (${personas.length} persona, ${platforms.join(", ") || "none"}).`,
    );
  } else {
    console.log(
      `✓ Stub agen diperbarui untuk ${personas.length} persona: ${platforms.join(", ") || "none"}.`,
    );
  }
  console.log(RESTART_IDE_TIP);
}
