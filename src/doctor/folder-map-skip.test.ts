import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type CatenextConfig, CatenextConfigSchema } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { MASTER_MARKER, MASTER_PROMPT_FILE } from "../agents/entry-pointers.js";
import { CONFIG_PATH, stateFilePath } from "../core/config.js";
import { openDatabaseAt } from "../db/open.js";
import { BLOCK_END, BLOCK_START } from "../init/agents-md.js";
import { testAcl } from "../test-helpers/acl-probe.js";
import { doctorProbes } from "../test-helpers/doctor-probe.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { checkFolderMapPersonas } from "./checks.js";
import { formatDoctorReport, runDoctor } from "./index.js";

/**
 * Pins the current behaviour of the doctor `config.folder_map` check when it cannot read the
 * registered personas: it is SKIPPED (never an error), so `doctor` stays green. The skip must at
 * least be visible, with a message that points at `catenext validate`.
 */
const SKIP_MESSAGE =
  "Cannot read registered personas (state busy or not seeded). Run `catenext validate`.";

const FLEET = [
  { alias: "backend-dev", role: "backend" },
  { alias: "qa", role: "qa" },
];
/** `be` is not a registered persona in FLEET: a real doctor must flag it once it can read state. */
const UNKNOWN_OWNER = [{ glob: "api/**", persona: "be" }];

let root: string;
const open: DatabaseSync[] = [];

function configWith(folderMap: { glob: string; persona: string }[]): CatenextConfig {
  return CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "FolderMapSkip",
    repo_name: "fixture",
    platforms: ["cursor"],
    project_context: {
      schema_version: 1,
      work_style: "balanced",
      platforms: ["cursor"],
      persona_seed: "matched",
      stack: ["node"],
      commands: {},
      folder_map: folderMap,
      conventions: { commit: "conventional" },
      docs_index: [],
      confirmed: true,
      detected_at: "2026-12-02T00:00:00.000Z",
      fingerprint: "0".repeat(64),
    },
  });
}

/** Create the state file with the project row and `personas`; the handle is left open. */
async function openState(config: CatenextConfig, personas: typeof FLEET): Promise<DatabaseSync> {
  const state = stateFilePath(root, config);
  await mkdir(join(state, ".."), { recursive: true });
  const db = openDatabaseAt(state, testAcl);
  open.push(db);
  db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
    config.project_id,
    "2026-01-02T00:00:00.000Z",
  );
  for (const { alias, role } of personas)
    db.prepare(
      "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
    ).run(config.project_id, alias, role, "[]");
  return db;
}

function close(db: DatabaseSync): void {
  db.close();
  open.splice(open.indexOf(db), 1);
}

async function writeProject(config: CatenextConfig): Promise<void> {
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, CONFIG_PATH), stringify(config));
  await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
  await writeFile(join(root, "AGENTS.md"), `# Fixture\n\n${BLOCK_START}\nfixture\n${BLOCK_END}\n`);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "catenext-folder-map-skip-")));
});

afterEach(async () => {
  for (const db of open.splice(0)) db.close();
  await rmTemp(root);
});

describe("doctor config.folder_map when personas cannot be read", () => {
  it("skips (not fails) when the project has no state file yet", async () => {
    const config = configWith(UNKNOWN_OWNER);
    expect(existsSync(stateFilePath(root, config))).toBe(false);
    expect(await checkFolderMapPersonas(root, config)).toMatchObject({
      id: "config.folder_map",
      status: "skipped",
      message: SKIP_MESSAGE,
      path: CONFIG_PATH,
    });
  });

  it("skips (not fails) when the state exists but no personas are registered", async () => {
    const config = configWith(UNKNOWN_OWNER);
    close(await openState(config, []));
    expect(await checkFolderMapPersonas(root, config)).toMatchObject({
      status: "skipped",
      message: SKIP_MESSAGE,
    });
  });

  it("skips while the SQLite state is busy (WAL open), then errors once the state is idle", async () => {
    const config = configWith(UNKNOWN_OWNER);
    const db = await openState(config, FLEET);
    const state = stateFilePath(root, config);
    // A live writer keeps journal sidecars next to the state file.
    expect(existsSync(`${state}-wal`) || existsSync(`${state}-journal`)).toBe(true);

    // Unknown owner `be`, yet doctor cannot see it: the check is skipped, not failed.
    expect(await checkFolderMapPersonas(root, config)).toMatchObject({
      status: "skipped",
      message: SKIP_MESSAGE,
    });

    close(db);
    expect(await checkFolderMapPersonas(root, config)).toMatchObject({
      status: "error",
      message: expect.stringContaining("be (api/**)"),
    });
  });

  it("shows the skip in the doctor report instead of hiding it, and does not count it as an error", async () => {
    const config = configWith(UNKNOWN_OWNER);
    await writeProject(config);
    const db = await openState(config, FLEET);

    const report = await runDoctor({ cwd: root, version: "0.10.0", ...testAcl, ...doctorProbes });
    const check = report.checks.find(({ id }) => id === "config.folder_map");
    expect(check).toMatchObject({ status: "skipped", message: SKIP_MESSAGE });
    // Current behaviour: a skipped check never makes the report fail on its own.
    expect(
      report.checks.filter(({ status }) => status === "error").map(({ id }) => id),
    ).not.toContain("config.folder_map");
    const text = formatDoctorReport(report);
    expect(text).toContain("Cannot read registered personas");
    expect(text).toContain("catenext validate");

    close(db);
    const idle = await runDoctor({ cwd: root, version: "0.10.0", ...testAcl, ...doctorProbes });
    expect(idle.ok).toBe(false);
    expect(idle.checks.find(({ id }) => id === "config.folder_map")).toMatchObject({
      status: "error",
    });
  });
});
