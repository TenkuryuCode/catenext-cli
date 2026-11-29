import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_PATH, readConfig } from "../core/config.js";
import { detectAgentHost } from "./approval-host.js";
import { runApprovalMode } from "./approval-mode.js";
import type { ApprovalTty } from "./shared.js";

const cleanTty: ApprovalTty = {
  isTTY: true,
  ask: async () => "y",
  agentHost: () => undefined,
};

const tempDirs: string[] = [];

function createTempRepo(extraYaml = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "catenext-approval-mode-"));
  tempDirs.push(dir);
  const cfgDir = join(dir, ".catenext");
  const { mkdirSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(dir, CONFIG_PATH),
    `${[
      "# Repo config comment",
      "schema_version: 1",
      "project_id: 11111111-1111-4111-8111-111111111111",
      "repo_name: demo",
      extraYaml,
    ]
      .filter(Boolean)
      .join("\n")}\n`,
    "utf8",
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("approval.mode config & CLI", () => {
  it("defaults omitted approval to undefined (effective terminal) and rejects invalid mode or keys", () => {
    const base = {
      schema_version: 1,
      project_id: "11111111-1111-4111-8111-111111111111",
      repo_name: "demo",
    };
    const parsed = CatenextConfigSchema.parse(base);
    expect(parsed.approval?.mode ?? "terminal").toBe("terminal");

    expect(CatenextConfigSchema.safeParse({ ...base, approval: { mode: "chat" } }).success).toBe(
      true,
    );
    expect(CatenextConfigSchema.safeParse({ ...base, approval: { mode: "auto" } }).success).toBe(
      false,
    );
    expect(
      CatenextConfigSchema.safeParse({ ...base, approval: { mode: "chat", extra: true } }).success,
    ).toBe(false);
  });

  it("reads effective mode without requiring TTY", async () => {
    const root = createTempRepo();
    const res = await runApprovalMode({ root });
    expect(res).toEqual({ mode: "terminal", changed: false });
  });

  it("refuses mode switch under CLAUDECODE=1, non-TTY, and TMUX with approval_requires_human", async () => {
    const root = createTempRepo();
    const before = readFileSync(join(root, CONFIG_PATH), "utf8");

    await expect(
      runApprovalMode({
        root,
        mode: "chat",
        tty: {
          isTTY: true,
          ask: async () => "y",
          agentHost: () => detectAgentHost({ CLAUDECODE: "1" }, () => []),
        },
      }),
    ).rejects.toMatchObject({ code: "approval_requires_human" });

    await expect(
      runApprovalMode({
        root,
        mode: "chat",
        tty: {
          isTTY: false,
          ask: async () => "y",
          agentHost: () => undefined,
        },
      }),
    ).rejects.toMatchObject({ code: "approval_requires_human" });

    await expect(
      runApprovalMode({
        root,
        mode: "chat",
        tty: {
          isTTY: true,
          ask: async () => "y",
          agentHost: () => detectAgentHost({ TMUX: "/tmp/tmux-1000/default,123,0" }, () => []),
        },
      }),
    ).rejects.toMatchObject({ code: "approval_requires_human" });

    expect(readFileSync(join(root, CONFIG_PATH), "utf8")).toBe(before);
  });

  it("switches between terminal and chat in a clean human TTY while preserving YAML comments", async () => {
    const root = createTempRepo();

    const toChat = await runApprovalMode({ root, mode: "chat", tty: cleanTty });
    expect(toChat).toEqual({ mode: "chat", changed: true });
    expect((await readConfig(root)).approval?.mode).toBe("chat");
    expect(readFileSync(join(root, CONFIG_PATH), "utf8")).toContain("# Repo config comment");

    const idempotent = await runApprovalMode({ root, mode: "chat", tty: cleanTty });
    expect(idempotent).toEqual({ mode: "chat", changed: false });

    const toTerminal = await runApprovalMode({ root, mode: "terminal", tty: cleanTty });
    expect(toTerminal).toEqual({ mode: "terminal", changed: true });
    expect((await readConfig(root)).approval?.mode).toBe("terminal");
  });
});
