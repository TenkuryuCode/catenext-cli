import type { WinAclProbe } from "../db/open.js";

/**
 * Deterministic Windows ACL probe for tests whose subject is NOT ACL behavior (SQLite creation,
 * verify, doctor, backup). Without it, the win32 runner shells out to the real icacls.exe and the
 * outcome depends on the runner account's temp-dir ACLs. Reports an owner-only ACL for every
 * target (synthetic principals) and accepts hardening calls. It is ignored on non-win32 platforms.
 * Tests that assert ACL behavior must inject their own probe instead of using this one.
 */
export const ownerOnlyAclProbe: WinAclProbe = {
  icacls(args) {
    const target = args[0] ?? "";
    return `${target} EXAMPLE-PC\\dev:(F)\r\n${" ".repeat(target.length + 1)}NT AUTHORITY\\SYSTEM:(F)\r\n\r\n`;
  },
  currentUser: () => ({ name: "dev", domain: "EXAMPLE-PC" }),
  warn: () => undefined,
};

/** Spread into `openDatabaseAt` / `verifySetup` / `runDoctor` / `checkSqlite` options. */
export const testAcl = { aclProbe: ownerOnlyAclProbe } as const;
