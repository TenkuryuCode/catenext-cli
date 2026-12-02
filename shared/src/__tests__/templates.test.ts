import { describe, expect, it } from "vitest";
import { CreateTasksInput } from "../mcp-tools.js";
import {
  EPIC_TEMPLATES,
  findEpicTemplate,
  findTaskTemplate,
  resolveTaskTemplate,
  TASK_TEMPLATES,
} from "../templates.js";

const EPIC_ID = "11111111-2222-4333-8444-555555555555";

describe("template epic", () => {
  it("ada 5 template, masing-masing 3 task valid tanpa siklus", () => {
    expect(EPIC_TEMPLATES).toHaveLength(5);
    expect(EPIC_TEMPLATES.map((t) => t.id)).toEqual([
      "fitur-login",
      "crud-api",
      "rbac-permission",
      "halaman-fitur",
      "migrasi-skema",
    ]);
    for (const t of EPIC_TEMPLATES) {
      expect(t.tasks).toHaveLength(3);
      expect(findEpicTemplate(t.id)).toEqual(t);
      const parsed = CreateTasksInput.safeParse({
        epic_id: EPIC_ID,
        tasks: t.tasks,
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });
});

describe("template task rutin", () => {
  it("menyediakan 4 template task rutin dan mendukung alias", () => {
    expect(TASK_TEMPLATES.map((t) => t.id)).toEqual([
      "migration",
      "crud-endpoint",
      "permission",
      "page-component",
    ]);
    expect(findTaskTemplate("new-migration")?.id).toBe("migration");
    expect(findTaskTemplate("migrasi-baru")?.id).toBe("migration");
    expect(findTaskTemplate("crud")?.id).toBe("crud-endpoint");
    expect(findTaskTemplate("new-permission")?.id).toBe("permission");
    expect(findTaskTemplate("komponen-halaman")?.id).toBe("page-component");
    expect(findTaskTemplate("tidak-ada")).toBeUndefined();
  });

  it("mengisi prompt_instruction, scope_files, verify_command per stack dan valid di CreateTasksInput", () => {
    const cases: Array<{
      id: string;
      stack: string[];
      expectedStackKey: string;
      expectedVerify: string;
      expectedScopePrefix: string;
    }> = [
      {
        id: "migration",
        stack: ["node", "typescript", "prisma"],
        expectedStackKey: "prisma",
        expectedVerify: "npm test",
        expectedScopePrefix: "prisma/",
      },
      {
        id: "crud-endpoint",
        stack: ["go"],
        expectedStackKey: "go",
        expectedVerify: "go test ./...",
        expectedScopePrefix: "internal/",
      },
      {
        id: "permission",
        stack: ["php", "laravel"],
        expectedStackKey: "laravel",
        expectedVerify: "php artisan test",
        expectedScopePrefix: "app/Policies/",
      },
      {
        id: "page-component",
        stack: ["node", "typescript", "nextjs"],
        expectedStackKey: "nextjs",
        expectedVerify: "npm test",
        expectedScopePrefix: "app/",
      },
      {
        id: "migration",
        stack: [],
        expectedStackKey: "generic",
        expectedVerify: "npm test",
        expectedScopePrefix: "migrations/",
      },
    ];

    for (const c of cases) {
      const resolved = resolveTaskTemplate(c.id, { stack: c.stack });
      expect(resolved).toBeDefined();
      if (!resolved) throw new Error("expected resolved template");
      expect(resolved.stack_key).toBe(c.expectedStackKey);
      expect(resolved.verify_command).toBe(c.expectedVerify);
      expect(resolved.scope_files[0]).toContain(c.expectedScopePrefix);
      expect(resolved.prompt_instruction.length).toBeGreaterThan(20);

      const parsed = CreateTasksInput.safeParse({
        epic_id: EPIC_ID,
        tasks: [
          {
            ref: resolved.ref,
            title: resolved.title,
            prompt_instruction: resolved.prompt_instruction,
            scope_files: resolved.scope_files,
            verify_command: resolved.verify_command,
            role: resolved.role,
          },
        ],
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });

  it("memprioritaskan commands.test_scoped / commands.test jika dikonfigurasi", () => {
    const scoped = resolveTaskTemplate("crud-endpoint", {
      stack: ["node", "typescript"],
      commands: { test_scoped: ["pnpm", "--filter", "api", "test"], test: ["pnpm", "test"] },
      title: "CRUD endpoint invoices",
    });
    expect(scoped?.title).toBe("CRUD endpoint invoices");
    expect(scoped?.verify_command).toBe("pnpm --filter api test");

    const fullTest = resolveTaskTemplate("page-component", {
      stack: ["nextjs"],
      commands: { test: ["pnpm", "run", "test"] },
    });
    expect(fullTest?.verify_command).toBe("pnpm run test");
  });
});
