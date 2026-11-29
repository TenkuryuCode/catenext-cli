import { afterEach, describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS } from "../server.js";
import { createMcpTestHarness, TASK } from "./test-helpers.js";

const h = createMcpTestHarness();
const setup = h.setup.bind(h);
afterEach(() => h.teardown());

describe("MCP server — workflow prompts & instructions", () => {
  it("lists and renders parameterized workflow prompts and rejects invalid requests", async () => {
    const { client } = await setup(() => ({ ok: 1 }));
    const listed = await client.listPrompts();
    expect(listed.prompts.map((p) => p.name)).toEqual([
      "kickoff-brainstorm",
      "rc-review",
      "docs-hygiene",
      "quick-start",
      "status",
      "plan-epic",
      "impact-check",
      "board-tidy",
    ]);

    const epicId = "11111111-1111-4111-8111-111111111111";
    const kickoff = await client.getPrompt({
      name: "kickoff-brainstorm",
      arguments: { goal: "Ship MCP v2", personas: "be,reviewer", epic_id: epicId },
    });
    expect(kickoff.messages).toHaveLength(1);
    expect(kickoff.messages[0]?.role).toBe("user");
    expect(kickoff.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("Ship MCP v2"),
    });
    expect(kickoff.messages[0]?.content).toMatchObject({
      text: expect.stringContaining("be,reviewer"),
    });
    expect(kickoff.messages[0]?.content).toMatchObject({
      text: expect.stringContaining(epicId),
    });

    const review = await client.getPrompt({
      name: "rc-review",
      arguments: { task_id: TASK, focus: "security" },
    });
    expect(review.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining(`catenext://handoffs/${TASK}`),
    });
    expect(review.messages[0]?.content).toMatchObject({
      text: expect.stringContaining("Focus: security"),
    });

    const hygiene = await client.getPrompt({ name: "docs-hygiene" });
    expect(hygiene.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("blueprint, orchestrator, permissions, sync-board"),
    });

    const kickoffOmitted = await client.getPrompt({ name: "kickoff-brainstorm" });
    expect(kickoffOmitted.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("No `goal` argument was provided"),
    });
    expect(kickoffOmitted.messages[0]?.content).toMatchObject({
      text: expect.stringContaining("Ask the user what feature or epic goal"),
    });

    const kickoffEmpty = await client.getPrompt({
      name: "kickoff-brainstorm",
      arguments: { personas: "be,fe" },
    });
    expect(kickoffEmpty.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("Personas: be,fe"),
    });

    const reviewOmitted = await client.getPrompt({ name: "rc-review" });
    expect(reviewOmitted.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("No `task_id` argument was provided"),
    });
    expect(reviewOmitted.messages[0]?.content).toMatchObject({
      text: expect.stringContaining("catenext://handoffs/{task_id}"),
    });

    const reviewBlank = await client.getPrompt({
      name: "rc-review",
      arguments: { task_id: "   ", focus: "contracts" },
    });
    expect(reviewBlank.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("Focus: contracts"),
    });
    expect(reviewBlank.messages[0]?.content).toMatchObject({
      text: expect.stringContaining("Ask the user which task UUID"),
    });

    await expect(client.getPrompt({ name: "unknown-prompt" })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      client.getPrompt({
        name: "kickoff-brainstorm",
        arguments: { goal: 123 as unknown as string },
      }),
    ).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      client.getPrompt({
        name: "rc-review",
        arguments: { task_id: null as unknown as string },
      }),
    ).rejects.toMatchObject({
      code: -32602,
    });
  });

  it("references --role reviewer and worktree_status in SERVER_INSTRUCTIONS and workflow prompts", async () => {
    expect(SERVER_INSTRUCTIONS).toContain("--role reviewer");
    expect(SERVER_INSTRUCTIONS).toContain("worktree_status");

    const { client } = await setup();
    const { prompts } = await client.listPrompts();
    const rcPrompt = prompts.find((p) => p.name === "rc-review");
    expect(rcPrompt?.description).toContain("--role reviewer");

    const rcRendered = await client.getPrompt({
      name: "rc-review",
      arguments: { task_id: TASK },
    });
    const rcText = (rcRendered.messages[0]?.content as { text?: string } | undefined)?.text;
    expect(rcText).toContain("worktree_status");

    const kickoffRendered = await client.getPrompt({
      name: "kickoff-brainstorm",
      arguments: { goal: "Ship MCP v0.19" },
    });
    const kickoffText = (kickoffRendered.messages[0]?.content as { text?: string } | undefined)
      ?.text;
    expect(kickoffText).toContain("worktree_status");
  });

  it("renders beginner and daily prompts (quick-start, status, plan-epic, impact-check)", async () => {
    const { client } = await setup();
    const textOf = (res: Awaited<ReturnType<typeof client.getPrompt>>) =>
      (res.messages[0]?.content as { text?: string } | undefined)?.text ?? "";

    const quickDefault = textOf(await client.getPrompt({ name: "quick-start" }));
    expect(quickDefault).toContain("session_brief");
    expect(quickDefault).toContain("get_project_context");

    const quickGoal = textOf(
      await client.getPrompt({ name: "quick-start", arguments: { goal: "Add health endpoint" } }),
    );
    expect(quickGoal).toContain("Add health endpoint");

    const epicId = "22222222-2222-4222-8222-222222222222";
    const statusDefault = textOf(await client.getPrompt({ name: "status" }));
    expect(statusDefault).toContain("pending_approvals");
    expect(statusDefault).toContain("get_project_board");
    expect(statusDefault).toContain("worktree_status");

    const statusEpic = textOf(
      await client.getPrompt({ name: "status", arguments: { epic_id: epicId } }),
    );
    expect(statusEpic).toContain(epicId);

    const planText = textOf(
      await client.getPrompt({
        name: "plan-epic",
        arguments: { goal: "OAuth login", personas: "be,security" },
      }),
    );
    expect(planText).toContain("OAuth login");
    expect(planText).toContain("be,security");
    expect(planText).toContain("graph_summary");
    expect(planText).toContain("create_epic");
    expect(planText).toContain("create_tasks");
    expect(planText).toContain("DRAFT");

    const impactDefault = textOf(await client.getPrompt({ name: "impact-check" }));
    expect(impactDefault).toContain("symbol_search");
    expect(impactDefault).toContain("graph_neighbors");
    expect(impactDefault).toContain("graph_impact");
    expect(impactDefault).toContain("stale");

    const impactTarget = textOf(
      await client.getPrompt({
        name: "impact-check",
        arguments: { target: "renderPrompt" },
      }),
    );
    expect(impactTarget).toContain("renderPrompt");

    const tidyDefault = textOf(await client.getPrompt({ name: "board-tidy" }));
    expect(tidyDefault).toContain("get_project_board");
    expect(tidyDefault).toContain("include_done_epics: true");
    expect(tidyDefault).toContain("catenext epic archive --done --dry-run --json");
    expect(tidyDefault).toContain("catenext gc --dry-run --json");
    expect(tidyDefault).toContain("epics.summary_json");
    expect(tidyDefault).toContain("epic_summary_fts");
    expect(tidyDefault).toContain("search_context");
    expect(tidyDefault).toContain("documents");
    expect(tidyDefault).toContain("integrated_commit_json");
    expect(tidyDefault).toContain("explicit human approval");

    const tidyKeep = textOf(
      await client.getPrompt({
        name: "board-tidy",
        arguments: { keep_recent: "3" },
      }),
    );
    expect(tidyKeep).toContain("keeping 3 most recent DONE epics");
    expect(tidyKeep).toContain("catenext epic archive --done --keep 3 --dry-run --json");
    expect(tidyKeep).toContain("catenext epic archive --done --keep 3");
  });
});
