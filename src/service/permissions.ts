import { existsSync } from "node:fs";
import { type LocalPermission, PERMISSION_ACTIONS, type PermissionAction } from "../core/state.js";
import { ensurePrivateStateFile, fail, type ServiceContext } from "./types.js";

/** Agent callers remain agents even when their local server launch grants CRUD. */
export function requireCrudPermission(ctx: ServiceContext): void {
  if (ctx.caller === "agent" && ctx.capabilities.allowCrud !== true) {
    fail(
      "permission_denied",
      "Perubahan CRUD memerlukan CLI manusia atau peluncuran MCP dengan --allow-crud (bukan worker).",
    );
  }
}

export async function listPermissions(ctx: ServiceContext): Promise<LocalPermission[]> {
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(ctx.config.project_id, ctx.config.repo_name, (project) =>
    [...(project.permissions ?? [])].sort(
      (a, b) => a.action.localeCompare(b.action) || a.principal.localeCompare(b.principal),
    ),
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function setPermissions(
  ctx: ServiceContext,
  action: string,
  principals: string[],
): Promise<LocalPermission[]> {
  if (ctx.caller === "agent") {
    fail("permission_denied", "Pengaturan permission hanya lewat CLI manusia.");
  }
  if (!PERMISSION_ACTIONS.includes(action as PermissionAction)) {
    fail(
      "invalid_input",
      `Aksi permission tidak valid: ${action}. Pilih: ${PERMISSION_ACTIONS.join(", ")}.`,
    );
  }
  const validAction = action as PermissionAction;
  const normalized = [...new Set(principals.map((p) => p.trim()).filter(Boolean))];
  if (normalized.length === 0) {
    fail("invalid_input", "Minimal satu principal wajib diberikan (mis. human, orchestrator).");
  }
  if (validAction === "approve_plan" && normalized.some((p) => p !== "human")) {
    fail("invalid_input", "Aksi approve_plan hanya boleh untuk principal human.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty) => {
      const rest = (project.permissions ?? []).filter((row) => row.action !== validAction);
      const updated = normalized.map((principal) => ({ action: validAction, principal }));
      project.permissions = [...rest, ...updated];
      dirty();
      return [...project.permissions].sort(
        (a, b) => a.action.localeCompare(b.action) || a.principal.localeCompare(b.principal),
      );
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function grantPermission(
  ctx: ServiceContext,
  action: string,
  principal: string,
): Promise<LocalPermission[]> {
  if (ctx.caller === "agent") {
    fail("permission_denied", "Pengaturan permission hanya lewat CLI manusia.");
  }
  if (!PERMISSION_ACTIONS.includes(action as PermissionAction)) {
    fail(
      "invalid_input",
      `Aksi permission tidak valid: ${action}. Pilih: ${PERMISSION_ACTIONS.join(", ")}.`,
    );
  }
  const validAction = action as PermissionAction;
  const clean = principal.trim();
  if (!clean) fail("invalid_input", "Principal wajib diisi.");
  if (validAction === "approve_plan" && clean !== "human") {
    fail("invalid_input", "Aksi approve_plan hanya boleh untuk principal human.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty) => {
      project.permissions ??= [];
      if (
        !project.permissions.some((row) => row.action === validAction && row.principal === clean)
      ) {
        project.permissions.push({ action: validAction, principal: clean });
        dirty();
      }
      return [...project.permissions].sort(
        (a, b) => a.action.localeCompare(b.action) || a.principal.localeCompare(b.principal),
      );
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function revokePermission(
  ctx: ServiceContext,
  action: string,
  principal: string,
): Promise<LocalPermission[]> {
  if (ctx.caller === "agent") {
    fail("permission_denied", "Pengaturan permission hanya lewat CLI manusia.");
  }
  if (!PERMISSION_ACTIONS.includes(action as PermissionAction)) {
    fail(
      "invalid_input",
      `Aksi permission tidak valid: ${action}. Pilih: ${PERMISSION_ACTIONS.join(", ")}.`,
    );
  }
  const validAction = action as PermissionAction;
  const clean = principal.trim();
  if (!clean) fail("invalid_input", "Principal wajib diisi.");
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty) => {
      const before = project.permissions?.length ?? 0;
      project.permissions = (project.permissions ?? []).filter(
        (row) => !(row.action === validAction && row.principal === clean),
      );
      if (project.permissions.length !== before) dirty();
      return [...project.permissions].sort(
        (a, b) => a.action.localeCompare(b.action) || a.principal.localeCompare(b.principal),
      );
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}
