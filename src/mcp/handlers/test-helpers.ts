import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpToolName } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCatenextMcpServer, type ServerContext } from "../server.js";
import type { McpTransport } from "../stdio.js";

export const TASK = "11111111-2222-4333-8444-555555555555";

export interface Captured {
  name: McpToolName;
  body: unknown;
}

export const HANDOFF_SHA = "a".repeat(40);
export const HANDOFF = {
  files_modified: ["apps/api/src/app.ts"],
  key_decisions: ["Pakai Hono"],
  verification_command: "pnpm test: 4 passed, 0 failed",
  notes_for_next_agent: "Endpoint siap dipakai frontend.",
  git_branch: "feat/x",
  last_commit_hash: HANDOFF_SHA,
  pull_request: {
    url: "https://github.com/example/repo/pull/1",
    base_branch: "main",
    head_sha: HANDOFF_SHA,
  },
};

export const textOf = (r: unknown) =>
  ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

export const jsonOf = <T = Record<string, unknown>>(r: unknown): T => {
  const res = r as { structuredContent?: T; content?: { text?: string }[] };
  if (res.structuredContent !== undefined) return res.structuredContent;
  return JSON.parse(res.content?.[0]?.text ?? "{}") as T;
};

export function createMcpTestHarness() {
  let close: (() => Promise<void>) | undefined;
  let root: string | undefined;

  return {
    get root() {
      return root;
    },
    set root(v: string | undefined) {
      root = v;
    },
    get close() {
      return close;
    },
    set close(v: (() => Promise<void>) | undefined) {
      close = v;
    },
    async teardown() {
      await close?.();
      close = undefined;
      if (root) await rm(root, { recursive: true, force: true });
      root = undefined;
    },
    async setup(
      respond = (_call: Captured): unknown => ({ ok: 1 }),
      ctxOverride?: ServerContext,
      role?: "orchestrator" | "worker" | "reviewer",
      allowCrud?: boolean,
    ) {
      const calls: Captured[] = [];
      const service = {
        async callTool(name: McpToolName, body: unknown) {
          const call = { name, body };
          calls.push(call);
          return respond(call);
        },
      } as Extract<ServerContext, { ok: true }>["service"];
      const logs: string[] = [];
      root = await mkdtemp(join(tmpdir(), "catenext-mcp-"));
      const repoRoot = root;
      const server = createCatenextMcpServer({
        version: "test",
        context: async () => ctxOverride ?? { ok: true, service, root: repoRoot },
        log: (m) => logs.push(m),
        role,
        allowCrud,
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "claude-code", version: "1.0.0" });
      const transport: McpTransport = {
        async start() {
          a.onmessage = transport.onmessage;
          a.onclose = transport.onclose;
          await a.start();
        },
        close: () => a.close(),
        send: (msg) => a.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
      };
      await Promise.all([server.connect(transport), client.connect(b)]);
      close = async () => {
        await client.close();
        await server.close();
      };
      return { client, calls, logs, root: repoRoot };
    },
  };
}
