import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  CLAUDE_ALLOW_RULES,
  CLAUDE_ASK_RULES,
  CLAUDE_DENY_RULES,
  CLAUDE_ENABLED_SERVERS,
  CLAUDE_SHARED_ASK_RULES,
} from "./claude-rules.js";
import {
  CLAUDE_LOCAL_SETTINGS,
  CLAUDE_SHARED_SETTINGS,
  ClaudeSettingsError,
  claudeTrustReminder,
  denyBlocks,
  editClaudeSettings,
  inspectClaudeSettings,
  planClaudeSettings,
  planClaudeSettingsRemoval,
  removeClaudeSettings,
} from "./claude-settings.js";
import { applyRepoEdits } from "./repo-files.js";

const FRESH_LOCAL = `${JSON.stringify(
  {
    enabledMcpjsonServers: CLAUDE_ENABLED_SERVERS,
    permissions: { allow: CLAUDE_ALLOW_RULES, ask: CLAUDE_ASK_RULES },
  },
  null,
  2,
)}\n`;
const FRESH_SHARED = `${JSON.stringify({ permissions: { deny: CLAUDE_DENY_RULES, ask: CLAUDE_SHARED_ASK_RULES } }, null, 2)}\n`;
const NEVER_WRITTEN = [
  "defaultMode",
  "enableAllProjectMcpServers",
  "disabledMcpjsonServers",
  "additionalDirectories",
];

const local = (source: string | null, prune = false) =>
  editClaudeSettings(source, "local", { prune });
const shared = (source: string | null, prune = false) =>
  editClaudeSettings(source, "shared", { prune });
const value = (text: string | null) => parse(text ?? "");

describe("editClaudeSettings (pure)", () => {
  it("creates fresh files as 2-space JSON + newline with only managed keys", () => {
    const fresh = local(null);
    expect(fresh.after).toBe(FRESH_LOCAL);
    expect(fresh.added).toHaveLength(
      CLAUDE_ENABLED_SERVERS.length + CLAUDE_ALLOW_RULES.length + CLAUDE_ASK_RULES.length,
    );
    expect(shared(null).after).toBe(FRESH_SHARED);
    expect(local("").after).toBe(FRESH_LOCAL);
    for (const key of NEVER_WRITTEN) {
      expect(FRESH_LOCAL).not.toContain(key);
      expect(FRESH_SHARED).not.toContain(key);
    }
    expect(value(FRESH_SHARED).permissions).toEqual({
      ask: CLAUDE_SHARED_ASK_RULES,
      deny: CLAUDE_DENY_RULES,
    });
    expect(CLAUDE_SHARED_ASK_RULES).toHaveLength(2);
  });

  it("is a no-op on re-run and compares managed lists as sets", () => {
    for (const prune of [false, true]) {
      expect(local(FRESH_LOCAL, prune)).toEqual({
        after: FRESH_LOCAL,
        added: [],
        pruned: [],
        stale: [],
      });
      expect(shared(FRESH_SHARED, prune).after).toBe(FRESH_SHARED);
    }
    const reordered = JSON.stringify({
      permissions: {
        ask: [...CLAUDE_ASK_RULES].reverse(),
        allow: ["Bash(ls)", ...[...CLAUDE_ALLOW_RULES].reverse()],
      },
      enabledMcpjsonServers: ["other", ...[...CLAUDE_ENABLED_SERVERS].reverse()],
    });
    expect(local(reordered, true).after).toBe(reordered);
  });

  it("preserves user keys, comments, positions, indentation and CRLF", () => {
    const source = [
      "{",
      "    // personal settings",
      '    "model": "opus", // trailing note',
      '    "defaultMode": "acceptEdits",',
      '    "additionalDirectories": ["../sibling"],',
      '    "permissions": {',
      '        "allow": [',
      '            "Bash(ls)", // keep me',
      '            "mcp__catenext__session_brief",',
      '            "WebFetch"',
      "        ],",
      '        "deny": ["Bash(rm *)"]',
      "    }",
      "}",
      "",
    ].join("\r\n");
    const { after } = local(source);
    expect(after).not.toBeNull();
    const text = after as string;
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    for (const kept of [
      "    // personal settings\r\n",
      '    "model": "opus", // trailing note\r\n',
      '    "defaultMode": "acceptEdits",\r\n',
      '    "additionalDirectories": ["../sibling"],\r\n',
      '            "Bash(ls)", // keep me\r\n',
      '        "deny": ["Bash(rm *)"]',
      '            "mcp__catenext__get_project_board",\r\n',
    ]) {
      expect(text).toContain(kept);
    }
    const parsed = value(text);
    expect(parsed.model).toBe("opus");
    expect(parsed.permissions.deny).toEqual(["Bash(rm *)"]);
    // User entries keep position; managed entries are re-appended in canonical order.
    expect(parsed.permissions.allow).toEqual(["Bash(ls)", "WebFetch", ...CLAUDE_ALLOW_RULES]);
    expect(parsed.permissions.ask).toEqual(CLAUDE_ASK_RULES);
    expect(parsed.enabledMcpjsonServers).toEqual(CLAUDE_ENABLED_SERVERS);
    expect(Object.keys(parsed)).toEqual([
      "model",
      "defaultMode",
      "additionalDirectories",
      "permissions",
      "enabledMcpjsonServers",
    ]);
    expect(local(text).after).toBe(text);
  });

  it("edits minified and inline JSON in place and dedupes managed values", () => {
    const minified = `{"permissions":{"allow":["mcp__catenext__session_brief","mcp__catenext__session_brief"]},"enabledMcpjsonServers":["x"]}`;
    const { after } = local(minified);
    const parsed = value(after);
    expect(parsed.permissions.allow).toEqual(CLAUDE_ALLOW_RULES);
    expect(parsed.enabledMcpjsonServers).toEqual(["x", ...CLAUDE_ENABLED_SERVERS]);
    expect(local(after).after).toBe(after);
    const commented = local('{"permissions":{"allow":["Bash(ls)" /* own */]}}').after;
    expect(commented).toContain('"Bash(ls)", /* own */');
    expect(value(commented).permissions.allow).toEqual(["Bash(ls)", ...CLAUDE_ALLOW_RULES]);
    expect(local(commented).after).toBe(commented);
  });

  it("keeps stale namespace values unless prune is set", () => {
    const source = JSON.stringify(
      {
        enabledMcpjsonServers: ["catenext-legacy", ...CLAUDE_ENABLED_SERVERS, "github"],
        permissions: {
          allow: ["mcp__catenext__*", ...CLAUDE_ALLOW_RULES, "mcp__github__x"],
          ask: [...CLAUDE_ASK_RULES, "mcp__catenext__session_brief"],
        },
      },
      null,
      2,
    );
    const kept = local(source);
    expect(kept.after).toBe(source);
    expect(kept.stale).toEqual([
      "enabledMcpjsonServers catenext-legacy",
      "permissions.allow mcp__catenext__*",
      "permissions.ask mcp__catenext__session_brief",
    ]);
    const pruned = local(source, true);
    expect(pruned.pruned).toEqual(kept.stale);
    expect(pruned.stale).toEqual([]);
    const parsed = value(pruned.after);
    expect(parsed.enabledMcpjsonServers).toEqual(["github", ...CLAUDE_ENABLED_SERVERS]);
    expect(parsed.permissions.allow).toEqual(["mcp__github__x", ...CLAUDE_ALLOW_RULES]);
    expect(parsed.permissions.ask).toEqual(CLAUDE_ASK_RULES);
    expect(local(pruned.after, true).after).toBe(pruned.after);
  });

  it("adds missing managed values without pruning when prune is off", () => {
    const source = '{\n  "enabledMcpjsonServers": ["catenext-old", "catenext"]\n}\n';
    const result = local(source);
    expect(value(result.after).enabledMcpjsonServers).toEqual([
      "catenext-old",
      ...CLAUDE_ENABLED_SERVERS,
    ]);
    expect(result.stale).toEqual(["enabledMcpjsonServers catenext-old"]);
    expect(result.added).not.toContain("enabledMcpjsonServers catenext-worker");
  });

  it("manages only exact deny and Bash approve ask strings in shared settings", () => {
    const source = JSON.stringify(
      {
        enabledMcpjsonServers: ["anything"],
        permissions: {
          allow: ["Bash(npm test)"],
          ask: ["mcp__catenext__create_tasks"],
          deny: ["Read(**/secrets/**)", CLAUDE_DENY_RULES[0]],
        },
      },
      null,
      2,
    );
    const parsed = value(shared(source).after);
    expect(parsed.enabledMcpjsonServers).toEqual(["anything"]);
    expect(parsed.permissions.allow).toEqual(["Bash(npm test)"]);
    expect(parsed.permissions.ask).toEqual([
      "mcp__catenext__create_tasks",
      ...CLAUDE_SHARED_ASK_RULES,
    ]);
    expect(parsed.permissions.deny).toEqual(["Read(**/secrets/**)", ...CLAUDE_DENY_RULES]);
  });

  it("prunes retired approve deny rules and keeps user Bash ask rules untouched", () => {
    const sharedSrc = JSON.stringify(
      {
        permissions: {
          deny: [
            "Bash(catenext task approve *)",
            "Bash(catenext review approve *)",
            "Read(**/.env.*)",
            "Read(**/.env.dev*)",
            "Read(**/.env.prod*)",
            "Read(**/secrets/**)",
            ...CLAUDE_DENY_RULES,
          ],
        },
      },
      null,
      2,
    );
    const kept = shared(sharedSrc);
    expect(kept.stale).toEqual([
      "permissions.deny Bash(catenext task approve *)",
      "permissions.deny Bash(catenext review approve *)",
      "permissions.deny Read(**/.env.*)",
      "permissions.deny Read(**/.env.dev*)",
      "permissions.deny Read(**/.env.prod*)",
    ]);
    const pruned = shared(sharedSrc, true);
    expect(pruned.pruned).toEqual(kept.stale);
    const prunedDeny = value(pruned.after).permissions.deny as string[];
    expect(prunedDeny).toEqual(["Read(**/secrets/**)", ...CLAUDE_DENY_RULES]);
    expect(prunedDeny).not.toContain("Read(**/.env.*)");
    expect(prunedDeny).not.toContain("Read(**/.env.dev*)");
    expect(prunedDeny).not.toContain("Read(**/.env.prod*)");
    expect(prunedDeny).toContain("Read(**/.env)");
    expect(prunedDeny).toContain("Read(**/.env.local)");
    expect(prunedDeny).toContain("Read(**/.env.production)");
    expect(prunedDeny).toContain("Grep(**/.env)");
    expect(prunedDeny).toContain("Grep(**/.env.production)");

    const localSrc = JSON.stringify(
      {
        enabledMcpjsonServers: CLAUDE_ENABLED_SERVERS,
        permissions: {
          allow: CLAUDE_ALLOW_RULES,
          ask: ["Bash(git push *)", ...CLAUDE_ASK_RULES.slice(0, 11)],
        },
      },
      null,
      2,
    );
    const localUpdated = local(localSrc, true);
    expect(localUpdated.pruned).toEqual([]);
    expect(value(localUpdated.after).permissions.ask).toEqual([
      "Bash(git push *)",
      ...CLAUDE_ASK_RULES,
    ]);
  });

  it.each([
    ["parse error", '{ "permissions": '],
    ["non-object root", "[]"],
    ["scalar root", '"x"'],
    ["duplicate permissions", '{"permissions":{},"permissions":{}}'],
    ["duplicate enabledMcpjsonServers", '{"enabledMcpjsonServers":[],"enabledMcpjsonServers":[]}'],
    ["duplicate allow", '{"permissions":{"allow":[],"allow":[]}}'],
    ["non-object permissions", '{"permissions":[]}'],
    ["non-array allow", '{"permissions":{"allow":"mcp__catenext__x"}}'],
    ["non-string allow item", '{"permissions":{"allow":[1]}}'],
    ["non-array enabledMcpjsonServers", '{"enabledMcpjsonServers":{"catenext":true}}'],
    ["non-string disabledMcpjsonServers", '{"disabledMcpjsonServers":[null]}'],
  ])("aborts on %s", (_name, source) => {
    expect(() => local(source)).toThrow(ClaudeSettingsError);
    expect(() => shared(source)).toThrow(ClaudeSettingsError);
    expect(() => removeClaudeSettings(source, "local")).toThrow(ClaudeSettingsError);
  });
});

describe("removeClaudeSettings (pure)", () => {
  it("deletes a file that only held managed values", () => {
    expect(removeClaudeSettings(FRESH_LOCAL, "local")).toBeNull();
    expect(removeClaudeSettings(FRESH_SHARED, "shared")).toBeNull();
    expect(removeClaudeSettings(null, "local")).toBeNull();
  });

  it("keeps user keys and comments, drops only containers it emptied", () => {
    const user =
      '{\n  // mine\n  "model": "opus",\n  "permissions": {\n    "allow": [\n      "Bash(ls)" // own\n    ],\n    "deny": []\n  }\n}\n';
    expect(removeClaudeSettings(local(user).after, "local")).toBe(user);
    const emptied = removeClaudeSettings(local('{\n  "model": "opus"\n}\n').after, "local");
    expect(emptied).toBe('{\n  "model": "opus"\n}\n');
    expect(removeClaudeSettings("{}\n", "local")).toBe("{}\n");
    // A plain inline list is expanded one value per line on write and stays expanded.
    const inline = '{\n  "permissions": {\n    "deny": ["Bash(rm *)"]\n  }\n}\n';
    const written = shared(inline).after;
    expect(written).toContain('"deny": [\n      "Bash(rm *)",\n      "Edit(/.mcp.json)",');
    expect(removeClaudeSettings(written, "shared")).toBe(
      '{\n  "permissions": {\n    "deny": [\n      "Bash(rm *)"\n    ]\n  }\n}\n',
    );
  });

  it("removes user wildcards in the Catenext namespace too", () => {
    const source = '{"permissions":{"allow":["mcp__catenext__*","Read"]}}';
    expect(value(removeClaudeSettings(source, "local"))).toEqual({
      permissions: { allow: ["Read"] },
    });
  });
});

describe("denyBlocks", () => {
  it("matches exact, prefix wildcard and server-wide deny rules", () => {
    expect(denyBlocks("mcp__catenext__session_brief", "mcp__catenext__session_brief")).toBe(true);
    expect(denyBlocks("mcp__catenext", "mcp__catenext__session_brief")).toBe(true);
    expect(denyBlocks("mcp__catenext", "mcp__catenext-worker__claim_task")).toBe(false);
    expect(denyBlocks("mcp__catenext__*", "mcp__catenext__session_brief")).toBe(true);
    expect(denyBlocks("mcp__catenext*", "mcp__catenext-worker__claim_task")).toBe(true);
    expect(denyBlocks("Bash(rm *)", "mcp__catenext__session_brief")).toBe(false);
  });
});

describe("repo planning", () => {
  let root: string;
  const write = async (path: string, contents: string) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), contents);
  };
  const read = (path: string) => readFile(join(root, path), "utf8");

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "catenext-claude-settings-"));
  });
  afterEach(() => rmTemp(root));

  it("plans both files fresh, applies, then re-plans as a no-op", async () => {
    const plan = await planClaudeSettings(root, { prune: true });
    expect(plan.warnings).toEqual([]);
    expect(plan.edits).toEqual([
      { path: CLAUDE_LOCAL_SETTINGS, before: null, after: FRESH_LOCAL },
      { path: CLAUDE_SHARED_SETTINGS, before: null, after: FRESH_SHARED },
    ]);
    await applyRepoEdits(root, plan.edits);
    expect(await read(CLAUDE_LOCAL_SETTINGS)).toBe(FRESH_LOCAL);
    expect((await planClaudeSettings(root, { prune: true })).edits).toEqual([]);
    expect((await planClaudeSettings(root, { prune: false })).edits).toEqual([]);
    const inspection = await inspectClaudeSettings(root);
    expect(inspection.conflicts).toEqual([]);
    expect(inspection.files).toEqual([
      { path: CLAUDE_LOCAL_SETTINGS, exists: true, missing: [], stale: [] },
      { path: CLAUDE_SHARED_SETTINGS, exists: true, missing: [], stale: [] },
    ]);
    const removal = await planClaudeSettingsRemoval(root);
    expect(removal.edits.map(({ after }) => after)).toEqual([null, null]);
  });

  it("reports stale values as pending without prune and prunes them with prune", async () => {
    await write(
      CLAUDE_LOCAL_SETTINGS,
      FRESH_LOCAL.replace(
        '"enabledMcpjsonServers": [\n',
        '"enabledMcpjsonServers": [\n    "catenext-old",\n',
      ),
    );
    await write(CLAUDE_SHARED_SETTINGS, FRESH_SHARED);
    const pending = await planClaudeSettings(root, { prune: false });
    expect(pending.edits).toEqual([]);
    expect(pending.stale).toEqual([`${CLAUDE_LOCAL_SETTINGS}: enabledMcpjsonServers catenext-old`]);
    expect((await inspectClaudeSettings(root)).files[0]?.stale).toEqual([
      "enabledMcpjsonServers catenext-old",
    ]);
    const fix = await planClaudeSettings(root, { prune: true });
    expect(fix.pruned).toEqual(pending.stale);
    expect(fix.edits.map(({ path }) => path)).toEqual([CLAUDE_LOCAL_SETTINGS]);
    expect(fix.edits[0]?.after).toBe(FRESH_LOCAL);
  });

  it("leaves an unusable file untouched with a warning and still plans the other", async () => {
    await write(CLAUDE_LOCAL_SETTINGS, '{ "permissions": ');
    const plan = await planClaudeSettings(root, { prune: true });
    expect(plan.warnings).toEqual([
      expect.stringContaining(`${CLAUDE_LOCAL_SETTINGS} bukan objek`),
    ]);
    expect(plan.edits.map(({ path }) => path)).toEqual([CLAUDE_SHARED_SETTINGS]);
    expect((await planClaudeSettingsRemoval(root)).warnings).toHaveLength(1);
    const inspection = await inspectClaudeSettings(root);
    expect(inspection.files[0]?.error).toContain("tidak disentuh");
    expect(await read(CLAUDE_LOCAL_SETTINGS)).toBe('{ "permissions": ');
  });

  it.skipIf(process.platform === "win32")("never follows symlinks", async () => {
    await write("elsewhere/settings.json", "{}\n");
    await mkdir(join(root, ".claude"));
    await symlink(join(root, "elsewhere/settings.json"), join(root, CLAUDE_LOCAL_SETTINGS));
    const plan = await planClaudeSettings(root, { prune: true });
    expect(plan.warnings).toEqual([expect.stringContaining("symlink")]);
    expect(plan.edits.map(({ path }) => path)).toEqual([CLAUDE_SHARED_SETTINGS]);
    expect((await planClaudeSettingsRemoval(root)).warnings).toEqual([
      expect.stringContaining("symlink"),
    ]);
    expect(await read("elsewhere/settings.json")).toBe("{}\n");

    await rm(join(root, ".claude"), { recursive: true });
    await symlink(join(root, "elsewhere"), join(root, ".claude"), "dir");
    const dir = await planClaudeSettings(root, { prune: true });
    expect(dir.edits).toEqual([]);
    expect(dir.warnings).toHaveLength(2);
  });

  it("warns on conflicts without rewriting user values", async () => {
    await write(
      CLAUDE_LOCAL_SETTINGS,
      JSON.stringify({
        disabledMcpjsonServers: ["catenext-worker"],
        permissions: { deny: ["mcp__catenext", "mcp__catenext-worker__claim_task", "Bash(rm *)"] },
      }),
    );
    await write(
      CLAUDE_SHARED_SETTINGS,
      JSON.stringify({ permissions: { allow: ["mcp__catenext__session_brief", "Read"] } }),
    );
    const plan = await planClaudeSettings(root, { prune: true });
    // The retired catenext-worker server no longer conflicts with anything Catenext writes.
    expect(plan.warnings).toEqual([
      expect.stringContaining('"mcp__catenext" memblokir 18 izin allow'),
      expect.stringContaining(`${CLAUDE_SHARED_SETTINGS}: permissions.allow berisi 1 aturan`),
    ]);
    expect((await inspectClaudeSettings(root)).conflicts).toEqual(plan.warnings);
    await applyRepoEdits(root, plan.edits);
    const localValue = value(await read(CLAUDE_LOCAL_SETTINGS));
    expect(localValue.disabledMcpjsonServers).toEqual(["catenext-worker"]);
    expect(localValue.permissions.deny).toEqual([
      "mcp__catenext",
      "mcp__catenext-worker__claim_task",
      "Bash(rm *)",
    ]);
    const sharedValue = value(await read(CLAUDE_SHARED_SETTINGS));
    expect(sharedValue.permissions.allow).toEqual(["mcp__catenext__session_brief", "Read"]);
    expect(sharedValue.permissions.deny).toEqual(CLAUDE_DENY_RULES);
  });

  it("formats the workspace-trust reminder with the absolute root", () => {
    const text = claudeTrustReminder(root);
    expect(text).toContain(`\`claude\` sekali di ${root}`);
    expect(text).toContain("Desktop: buka folder ini");
  });
});
