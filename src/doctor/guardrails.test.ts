import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  checkArchitectureBoundaries,
  checkCodeSize,
  checkFolderMapOwnership,
  checkFolderMapPersonas,
} from "./checks.js";
import { formatDoctorReport, runDoctor } from "./index.js";

let root: string;

function makeConfig(folderMap: { glob: string; persona: string }[] = []): CatenextConfig {
  return CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "GuardrailsFixture",
    repo_name: "fixture",
    platforms: [],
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

async function seedProject(
  config: CatenextConfig,
  personas: Array<{ alias: string; role: string }>,
): Promise<void> {
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, CONFIG_PATH), stringify(config));
  await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
  await writeFile(join(root, "AGENTS.md"), `# Fixture\n\n${BLOCK_START}\nfixture\n${BLOCK_END}\n`);
  const state = stateFilePath(root, config);
  const db = openDatabaseAt(state, testAcl);
  try {
    db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
      config.project_id,
      "2026-12-02T00:00:00.000Z",
    );
    for (const { alias, role } of personas) {
      db.prepare(
        "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
      ).run(config.project_id, alias, role, "[]");
    }
  } finally {
    db.close();
  }
  await chmod(state, 0o600);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "catenext-guardrails-")));
});

afterEach(async () => {
  await rmTemp(root);
});

describe("doctor maintenance guardrails", () => {
  describe("architecture layer boundaries (arch.boundaries)", () => {
    it("passes when controllers delegate to services and repositories hold DB queries", async () => {
      await mkdir(join(root, "src/controllers"), { recursive: true });
      await mkdir(join(root, "src/services"), { recursive: true });
      await mkdir(join(root, "src/repositories"), { recursive: true });

      await writeFile(
        join(root, "src/controllers/user.controller.ts"),
        [
          'import { getUserById } from "../services/user.service.js";',
          "// Note: never run SELECT * FROM users directly in controllers.",
          "export async function handleGetUser(id: string) {",
          "  return getUserById(id);",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(root, "src/services/user.service.ts"),
        'import { findUser } from "../repositories/user.repo.js";\nexport const getUserById = (id: string) => findUser(id);\n',
      );
      await writeFile(
        join(root, "src/repositories/user.repo.ts"),
        'export async function findUser(db: { query: (sql: string) => unknown }, id: string) {\n  return db.query("SELECT id FROM users WHERE id = $1");\n}\n',
      );

      const finding = await checkArchitectureBoundaries(root);
      expect(finding).toMatchObject({
        id: "arch.boundaries",
        status: "ok",
      });
    });

    it("detects direct DB/SQL/ORM calls in controller, route, and UI files with fix suggestions", async () => {
      await mkdir(join(root, "src/controllers"), { recursive: true });
      await mkdir(join(root, "src/routes"), { recursive: true });
      await mkdir(join(root, "src/components"), { recursive: true });

      await writeFile(
        join(root, "src/controllers/order.controller.ts"),
        [
          "export async function listOrders(db: { query: (s: string) => Promise<unknown> }) {",
          '  return db.query("SELECT * FROM orders");',
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(root, "src/routes/users.ts"),
        [
          "export async function getUsers(prisma: { user: { findMany: () => Promise<unknown> } }) {",
          "  return prisma.user.findMany();",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(root, "src/components/AdminPanel.tsx"),
        [
          'import { PrismaClient } from "@prisma/client";',
          "export function AdminPanel() { return null; }",
          "",
        ].join("\n"),
      );

      const finding = await checkArchitectureBoundaries(root);
      expect(finding.id).toBe("arch.boundaries");
      expect(finding.status).toBe("warning");
      expect(finding.message).toContain("src/controllers/order.controller.ts:2");
      expect(finding.message).toContain("src/routes/users.ts:2");
      expect(finding.message).toContain("src/components/AdminPanel.tsx:1");
      expect(finding.message).toContain("repository or service layer");
    });

    it("ignores test files even when they reside under controllers/", async () => {
      await mkdir(join(root, "src/controllers"), { recursive: true });
      await writeFile(
        join(root, "src/controllers/order.controller.test.ts"),
        'const sql = "SELECT * FROM orders";\n',
      );

      const finding = await checkArchitectureBoundaries(root);
      expect(finding.status).toBe("ok");
    });
  });

  describe("oversized file and class detection (arch.size)", () => {
    it("passes when source files and classes stay within limits", async () => {
      await mkdir(join(root, "src/services"), { recursive: true });
      await writeFile(
        join(root, "src/services/user.service.ts"),
        "export class UserService {\n  getUser(id: string) { return id; }\n}\n",
      );

      const finding = await checkCodeSize(root);
      expect(finding).toMatchObject({
        id: "arch.size",
        status: "ok",
      });
    });

    it("warns on oversized files and oversized classes with split suggestions", async () => {
      await mkdir(join(root, "src/services"), { recursive: true });
      const longFileBody = Array.from(
        { length: 420 },
        (_, i) => `export const line${i} = ${i};`,
      ).join("\n");
      await writeFile(join(root, "src/services/monolith.ts"), `${longFileBody}\n`);

      const classMethods = Array.from(
        { length: 210 },
        (_, i) => `  method${i}() { return ${i}; }`,
      ).join("\n");
      await writeFile(
        join(root, "src/services/GodService.ts"),
        `export class GodService {\n${classMethods}\n}\n`,
      );

      const finding = await checkCodeSize(root);
      expect(finding.id).toBe("arch.size");
      expect(finding.status).toBe("warning");
      expect(finding.message).toContain("src/services/monolith.ts (421 lines > 400)");
      expect(finding.message).toContain(
        "src/services/GodService.ts:1 (class GodService, 212 lines > 200)",
      );
      expect(finding.message).toContain("split large files into focused modules");
      expect(finding.message).toContain(
        "break large classes into smaller single-responsibility classes",
      );
    });

    it("ignores oversized test files", async () => {
      await mkdir(join(root, "src/services"), { recursive: true });
      const longTest = Array.from({ length: 450 }, (_, i) => `const x${i} = ${i};`).join("\n");
      await writeFile(join(root, "src/services/monolith.test.ts"), `${longTest}\n`);

      const finding = await checkCodeSize(root);
      expect(finding.status).toBe("ok");
    });
  });

  describe("periodic owner / persona / folder_map validation", () => {
    it("passes when folder_map owners are registered and globs match existing paths", async () => {
      await mkdir(join(root, "src/api"), { recursive: true });
      await writeFile(join(root, "src/api/health.ts"), "export const ok = true;\n");

      const config = makeConfig([{ glob: "src/api/**", persona: "be" }]);
      await seedProject(config, [{ alias: "be", role: "backend" }]);

      expect(await checkFolderMapPersonas(root, config)).toMatchObject({
        id: "config.folder_map",
        status: "ok",
      });
      expect(await checkFolderMapOwnership(root, config)).toMatchObject({
        id: "config.ownership",
        status: "ok",
      });
    });

    it("warns on stale and duplicate folder_map globs with fix suggestions", async () => {
      await mkdir(join(root, "src/api"), { recursive: true });
      const config = makeConfig([
        { glob: "src/api/**", persona: "be" },
        { glob: "src/api/**", persona: "be" },
        { glob: "src/legacy-removed/**", persona: "be" },
      ]);
      await seedProject(config, [{ alias: "be", role: "backend" }]);

      const finding = await checkFolderMapOwnership(root, config);
      expect(finding.id).toBe("config.ownership");
      expect(finding.status).toBe("warning");
      expect(finding.message).toContain("duplicate glob(s): src/api/**");
      expect(finding.message).toContain(
        "stale glob(s) matching no existing path: src/legacy-removed/**",
      );
      expect(finding.message).toContain("catenext sync");
    });
  });

  describe("runDoctor integration", () => {
    it("reports ok=true on a clean repo and ok=false with actionable fixes when guardrails fail", async () => {
      await mkdir(join(root, "src/api/controllers"), { recursive: true });
      await mkdir(join(root, "src/api/services"), { recursive: true });
      await writeFile(
        join(root, "src/api/services/health.service.ts"),
        "export function checkHealth() { return { ok: true }; }\n",
      );
      await writeFile(
        join(root, "src/api/controllers/health.controller.ts"),
        'import { checkHealth } from "../services/health.service.js";\nexport const getHealth = () => checkHealth();\n',
      );

      const cleanConfig = makeConfig([{ glob: "src/api/**", persona: "be" }]);
      await seedProject(cleanConfig, [{ alias: "be", role: "backend" }]);

      const cleanReport = await runDoctor({
        cwd: root,
        version: "0.10.0",
        ...testAcl,
        ...doctorProbes,
      });
      expect(cleanReport.ok).toBe(true);
      expect(cleanReport.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "arch.boundaries", status: "ok" }),
          expect.objectContaining({ id: "arch.size", status: "ok" }),
          expect.objectContaining({ id: "config.folder_map", status: "ok" }),
          expect.objectContaining({ id: "config.ownership", status: "ok" }),
        ]),
      );

      // Introduce sample violations: direct SQL in controller + stale/unknown owner
      await writeFile(
        join(root, "src/api/controllers/health.controller.ts"),
        'export const getHealth = (db: { query: (s: string) => unknown }) => db.query("SELECT 1 FROM health");\n',
      );
      const dirtyConfig = makeConfig([{ glob: "src/missing/**", persona: "ghost" }]);
      await seedProject(dirtyConfig, [{ alias: "be", role: "backend" }]);

      const dirtyReport = await runDoctor({
        cwd: root,
        version: "0.10.0",
        ...testAcl,
        ...doctorProbes,
      });
      expect(dirtyReport.ok).toBe(false);
      const formatted = formatDoctorReport(dirtyReport);
      expect(formatted).toContain("arch.boundaries");
      expect(formatted).toContain("src/api/controllers/health.controller.ts:1");
      expect(formatted).toContain("config.folder_map");
      expect(formatted).toContain("ghost (src/missing/**)");
      expect(formatted).toContain("config.ownership");
      expect(formatted).toContain("src/missing/**");
    });
  });
});
