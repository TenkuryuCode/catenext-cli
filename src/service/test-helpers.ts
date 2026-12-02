import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  type CatenextConfig,
  CatenextConfigSchema,
  type HandoffSummary,
  type McpToolInput,
} from "@catenext/shared";
import { vi } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { LocalService } from "./index.js";

export const exec = promisify(execFile);
export const start = Date.parse("2026-01-01T09:00:00.000Z");
export const heads = { current: "a".repeat(40), next: "b".repeat(40) };
export const testSecret = `ghp_${"x".repeat(24)}`;

export const plan = (
  ref: string,
  options: Partial<McpToolInput<"create_tasks">["tasks"][number]> = {},
) => ({
  ref,
  title: `Task ${ref}`,
  prompt_instruction: `Instructions for ${ref}.`,
  ...options,
});

export const handoff = (options: Partial<HandoffSummary> = {}): HandoffSummary => ({
  files_modified: ["src/main.ts"],
  key_decisions: ["Reuse existing data model"],
  verification_command: "pnpm test: 5 passed, 0 failed",
  notes_for_next_agent: "Reviewed locally",
  git_branch: "feat/local",
  last_commit_hash: heads.current,
  ...options,
});

export function readTaskJsonField(
  stateFile: string,
  projectId: string,
  taskId: string,
  column: "lease_json" | "branch_json" | "review_json" | "integrated_commit_json",
): Record<string, unknown> | undefined {
  const db = new DatabaseSync(stateFile, { readOnly: true });
  try {
    const row = db
      .prepare(`SELECT ${column} AS raw FROM tasks WHERE project_id = ? AND id = ?`)
      .get(projectId, taskId) as { raw: string | null } | undefined;
    if (!row?.raw) return undefined;
    return JSON.parse(row.raw) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

export interface ServiceTestEnv {
  root: string;
  config: CatenextConfig;
  service: LocalService;
}

export function createServiceContext() {
  let root = "";
  let config!: CatenextConfig;
  let service!: LocalService;

  return {
    get root() {
      return root;
    },
    get config() {
      return config;
    },
    get service() {
      return service;
    },
    async setup() {
      root = await mkdtemp(join(tmpdir(), "catenext-local-"));
      config = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: randomUUID(),
        project_name: "Offline",
        repo_name: "be",
      });
      service = new LocalService(root, config);
    },
    async teardown() {
      vi.restoreAllMocks();
      await rmTemp(root);
    },
    async draft(tasks: McpToolInput<"create_tasks">["tasks"], local = service) {
      const { epic } = await local.callTool("create_epic", { title: "Delivery" });
      const { created } = await local.callTool("create_tasks", { epic_id: epic.id, tasks });
      return {
        epic,
        created,
        id(ref: string) {
          const task = created.find((item) => item.ref === ref);
          if (!task) throw new Error(`Test task ${ref} not created`);
          return task.task_id;
        },
      };
    },
    manage(action: string, task_id: string, extra = {}, local = service) {
      return local.callTool("manage_task", { action, task_id, ...extra });
    },
    async repo(name: string, projectId = config.project_id) {
      const newRoot = join(root, `${name}-${projectId}`);
      await mkdir(newRoot);
      return new LocalService(newRoot, {
        ...config,
        repo_name: name,
        project_id: projectId,
        state_file: relative(newRoot, service.stateFile),
      });
    },
  };
}
