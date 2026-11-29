import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServiceContext, handoff, plan } from "../service/test-helpers.js";
import { slow } from "../test-helpers/slow.js";
import { createWatchIdle, runApprovalQueue } from "./approve.js";
import { type ApprovalTty, injectApprovalTty } from "./shared.js";

const ctx = createServiceContext();
let out: string[];
let prompts: string[];

beforeEach(async () => {
  await ctx.setup();
  out = [];
  prompts = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  injectApprovalTty(undefined);
  await ctx.teardown();
});

/** Scripted human: each ask() (key or line) consumes the next answer; `onAsk` can mutate state. */
function script(
  answers: string[],
  onAsk?: (n: number) => Promise<void>,
  extra: Partial<ApprovalTty> = {},
): ApprovalTty {
  let n = 0;
  return {
    isTTY: true,
    async ask(question) {
      prompts.push(question);
      await onAsk?.(n);
      const answer = answers[n++];
      if (answer === undefined) throw new Error(`script exhausted at ${question}`);
      return answer;
    },
    ...extra,
  };
}

const run = (tty: ApprovalTty) => {
  injectApprovalTty(tty);
  return runApprovalQueue({
    service: ctx.service,
    tty,
    out: (line) => out.push(line),
    load: () => ctx.service.pendingApprovals(),
  });
};

const status = async (taskId: string) =>
  (await ctx.service.callTool("get_project_board", { task_id: taskId })).tasks[0]?.status;

async function toReview(id: string) {
  await ctx.manage("approve_plan", id);
  const { lease_id } = await ctx.service.callTool("claim_task", { task_id: id });
  await ctx.service.callTool("complete_handoff", {
    lease_id,
    task_id: id,
    handoff_summary: handoff({ notes_for_next_agent: "NOTES-VISIBLE" }),
  });
}

describe("catenext approve (interactive queue)", () => {
  it(
    "lists all pending cards of both kinds, uncapped (>10), and approves each with `a`",
    async () => {
      const refs = Array.from({ length: 12 }, (_, i) => `d${i}`);
      const { id } = await ctx.draft([...refs.map((r) => plan(r)), plan("rv")]);
      await toReview(id("rv"));
      const cards = await ctx.service.pendingApprovals();
      expect(cards).toHaveLength(13);
      expect(cards.map((c) => c.action).filter((a) => a === "approve")).toHaveLength(1);

      const res = await run(script(Array.from({ length: 13 }, () => "a")));
      expect(res).toEqual({ approved: 13, revised: 0, skipped: 0 });
      // keypress is the confirmation: no [y/N] prompt, only the key prompt
      expect(prompts.every((p) => p.includes("[a]pprove"))).toBe(true);
      expect(await status(id("rv"))).toBe("DONE");
      expect(await status(id("d11"))).toBe("TODO");
      expect(await ctx.service.pendingApprovals()).toEqual([]);
    },
    slow(30_000),
  );

  it("skip leaves the card, view shows details, quit stops without writing", async () => {
    const { id } = await ctx.draft([plan("a1"), plan("b1")]);
    await toReview(id("b1"));
    const res = await run(script(["s", "v", "q"]));
    expect(res).toEqual({ approved: 0, revised: 0, skipped: 1 });
    expect(out.join("\n")).toContain("NOTES-VISIBLE");
    expect(out.join("\n")).toContain("feat/local");
    expect(await status(id("a1"))).toBe("DRAFT");
    expect(await status(id("b1"))).toBe("NEEDS_REVIEW");
  });

  it("revise needs feedback of at least 5 chars, then sends the task to revision", async () => {
    const { id } = await ctx.draft([plan("rev")]);
    await toReview(id("rev"));
    const res = await run(script(["r", "abc", "r", "Perbaiki tes edge", "q"]));
    expect(res.revised).toBe(1);
    expect(out).toContain("Umpan balik minimal 5 karakter.");
    expect(await status(id("rev"))).toBe("REVISION_REQUESTED");
  });

  it("re-shows the card when its snapshot changed before the approval write", async () => {
    const { id } = await ctx.draft([plan("moving")]);
    let changed = false;
    const tty = script(["a", "a"], async (n) => {
      if (n === 0 && !changed) {
        changed = true;
        await ctx.service.callTool("update_task", {
          task_id: id("moving"),
          prompt_instruction: "Changed under the human",
        });
      }
    });
    const res = await run(tty);
    expect(out.join("\n")).toContain("Kartu berubah");
    expect(out.join("\n")).toContain("Changed under the human");
    expect(res.approved).toBe(1);
    expect(await status(id("moving"))).toBe("TODO");
  });

  it("refuses under an agent host and writes nothing", async () => {
    const { id } = await ctx.draft([plan("agent")]);
    const tty = script(["a"], undefined, { agentHost: () => "env:CLAUDECODE" });
    await expect(run(tty)).rejects.toMatchObject({ code: "approval_requires_human" });
    expect(prompts).toEqual([]);
    expect(await status(id("agent"))).toBe("DRAFT");
  });

  it("refuses without an interactive stdin", async () => {
    const { id } = await ctx.draft([plan("notty")]);
    const tty = { ...script(["a"]), isTTY: false };
    await expect(run(tty)).rejects.toMatchObject({ code: "approval_requires_human" });
    expect(await status(id("notty"))).toBe("DRAFT");
  });

  it("stops if the host turns agent-driven mid-queue (gate re-checked per approval)", async () => {
    const { id } = await ctx.draft([plan("late")]);
    let agent: string | undefined;
    const tty = script(["a"], async () => {
      agent = "env:CLAUDECODE";
    });
    tty.agentHost = () => agent;
    await expect(run(tty)).rejects.toMatchObject({ code: "approval_requires_human" });
    expect(await status(id("late"))).toBe("DRAFT");
  });

  it("sanitizes terminal control characters in titles", async () => {
    await ctx.draft([plan("evil", { title: "Hi\u001b[31m red‮" })]);
    await run(script(["q"]));
    const text = out.join("\n");
    expect(text.includes(String.fromCharCode(0x1b))).toBe(false);
    expect(text.includes(String.fromCharCode(0x202e))).toBe(false);
  });
});

describe("catenext approve --watch", () => {
  /** Fake keyboard + clock: each fake sleep tick runs the next scripted step. */
  function watchHarness(
    answers: string[],
    steps: Array<(press: (k: string) => void) => Promise<void>>,
  ) {
    let press: (k: string) => void = () => undefined;
    let disposed = 0;
    let listening = 0;
    const sleeps: number[] = [];
    const tty = script(answers, undefined, {
      onKey(cb) {
        listening++;
        press = cb;
        return () => {
          disposed++;
        };
      },
    });
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      const step = steps.shift();
      if (!step) throw new Error("watch kept polling after script ended");
      await step((k) => press(k));
    };
    const runWatch = () => {
      injectApprovalTty(tty);
      const load = () => ctx.service.pendingApprovals();
      const o = (line: string) => out.push(line);
      return runApprovalQueue({
        service: ctx.service,
        tty,
        out: o,
        load,
        onIdle: createWatchIdle({ load, tty, out: o, sleep }),
      });
    };
    return { runWatch, sleeps, state: () => ({ disposed, listening }) };
  }

  it("shows a card added while idle on the next poll and approves it with one key", async () => {
    let newId = "";
    const h = watchHarness(
      ["a"],
      [
        async () => undefined, // tick 1: still empty
        async () => {
          const { id } = await ctx.draft([plan("fresh", { title: "Fresh card" })]);
          newId = id("fresh");
        },
        async (press) => press("q"), // after the approval, idle again: human quits
      ],
    );
    const res = await h.runWatch();
    expect(res.approved).toBe(1);
    expect(out.join("\n")).toContain("Fresh card");
    expect(out.join("\n")).toContain("1 kartu menunggu");
    expect(await status(newId)).toBe("TODO");
    expect(prompts).toHaveLength(1);
    expect(h.sleeps.every((ms) => ms >= 1000 && ms <= 2000)).toBe(true);
    // keyboard listener released every idle period
    expect(h.state().disposed).toBe(h.state().listening);
  });

  it("q or Ctrl-C while idle exits cleanly with nothing written", async () => {
    const { id } = await ctx.draft([plan("held")]);
    const h = watchHarness(["s"], [async (press) => press("q")]);
    const res = await h.runWatch();
    expect(res).toEqual({ approved: 0, revised: 0, skipped: 1 });
    expect(await status(id("held"))).toBe("DRAFT");
    expect(h.state()).toEqual({ disposed: 1, listening: 1 });
  });

  it("does not wake for skipped cards, only for new ones; clamps the interval to >= 1s", async () => {
    await ctx.draft([plan("skipme")]);
    const pending = await ctx.service.pendingApprovals();
    const skippedKeys = new Set(pending.map((c) => `${c.task_id}:${c.snapshot}`));
    const tty = script([], undefined, { onKey: () => () => undefined });
    let ticks = 0;
    const idle = createWatchIdle({
      load: () => ctx.service.pendingApprovals(),
      tty,
      out: (line) => out.push(line),
      intervalMs: 10,
      sleep: async (ms) => {
        expect(ms).toBe(1000);
        if (++ticks === 3) await ctx.draft([plan("late-new")]);
      },
    });
    expect(await idle(skippedKeys)).toBe(true);
    expect(ticks).toBe(3);
  });

  it("keeps the human gate in watch mode: agent host and non-TTY refused, nothing written", async () => {
    const { id } = await ctx.draft([plan("gate")]);
    const agent = script(["a"], undefined, {
      agentHost: () => "env:CLAUDECODE",
      onKey: () => () => undefined,
    });
    injectApprovalTty(agent);
    const load = () => ctx.service.pendingApprovals();
    const o = (line: string) => out.push(line);
    await expect(
      runApprovalQueue({
        service: ctx.service,
        tty: agent,
        out: o,
        load,
        onIdle: createWatchIdle({ load, tty: agent, out: o, sleep: async () => undefined }),
      }),
    ).rejects.toMatchObject({ code: "approval_requires_human" });
    expect(await status(id("gate"))).toBe("DRAFT");
  });

  it("re-checks the gate for a card that arrives mid-watch", async () => {
    let agent: string | undefined;
    const tty = script(["a"], undefined, { agentHost: () => agent, onKey: () => () => undefined });
    injectApprovalTty(tty);
    const load = () => ctx.service.pendingApprovals();
    const o = (line: string) => out.push(line);
    const run2 = runApprovalQueue({
      service: ctx.service,
      tty,
      out: o,
      load,
      onIdle: createWatchIdle({
        load,
        tty,
        out: o,
        sleep: async () => {
          const { id } = await ctx.draft([plan("sneaky")]);
          sneaky = id("sneaky");
          agent = "env:CLAUDECODE";
        },
      }),
    });
    let sneaky = "";
    await expect(run2).rejects.toMatchObject({ code: "approval_requires_human" });
    expect(await status(sneaky)).toBe("DRAFT");
  });
});
