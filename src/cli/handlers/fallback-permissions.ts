import { type LocalPermission, PERMISSION_ACTIONS } from "../../core/state.js";
import type { LocalService } from "../../service/index.js";
import { checkBadge, createStyler, renderTable } from "../../ui/index.js";

function renderPermissions(permissions: LocalPermission[]): void {
  const styler = createStyler();
  if (permissions.length === 0) {
    console.log(styler.dim("Belum ada aturan permission."));
    return;
  }
  const byAction = new Map<string, string[]>();
  for (const row of permissions) {
    const list = byAction.get(row.action) ?? [];
    list.push(row.principal);
    byAction.set(row.action, list);
  }
  const rows = PERMISSION_ACTIONS.map((action) => {
    const principals = byAction.get(action) ?? [];
    return {
      action: styler.cyan(action),
      principals: principals.length ? principals.join(", ") : styler.dim("(none)"),
    };
  });
  console.log(
    renderTable(
      [
        { key: "action", label: "ACTION" },
        { key: "principals", label: "PRINCIPALS" },
      ],
      rows,
      { styler },
    ),
  );
}

export async function permissionList(service: LocalService, asJson: boolean): Promise<void> {
  const permissions = await service.listPermissions();
  if (asJson) return console.log(JSON.stringify({ permissions }, null, 2));
  renderPermissions(permissions);
}

export async function permissionSet(
  service: LocalService,
  action: string,
  principals: string[],
  asJson: boolean,
): Promise<void> {
  const permissions = await service.setPermissions(action, principals);
  if (asJson) return console.log(JSON.stringify({ permissions }, null, 2));
  const current = permissions.filter((row) => row.action === action).map((row) => row.principal);
  console.log(
    `${checkBadge(true, createStyler())} Permission ${action}: ${current.join(", ") || "(none)"}`,
  );
}

export async function permissionGrant(
  service: LocalService,
  action: string,
  principal: string,
  asJson: boolean,
): Promise<void> {
  const permissions = await service.grantPermission(action, principal);
  if (asJson) return console.log(JSON.stringify({ permissions }, null, 2));
  const current = permissions.filter((row) => row.action === action).map((row) => row.principal);
  console.log(
    `${checkBadge(true, createStyler())} Permission ${action}: ${current.join(", ") || "(none)"}`,
  );
}

export async function permissionRevoke(
  service: LocalService,
  action: string,
  principal: string,
  asJson: boolean,
): Promise<void> {
  const permissions = await service.revokePermission(action, principal);
  if (asJson) return console.log(JSON.stringify({ permissions }, null, 2));
  const current = permissions.filter((row) => row.action === action).map((row) => row.principal);
  console.log(
    `${checkBadge(true, createStyler())} Permission ${action}: ${current.join(", ") || "(none)"}`,
  );
}
