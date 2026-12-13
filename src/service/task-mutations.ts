import { MCP_TOOLS, type McpCrudToolName, type McpToolOutput } from "@catenext/shared";
import { updateEpic } from "./epic.js";
import { cancelTask, setTaskDependencies, updateTask } from "./task-crud.js";
import { projectPersonaId, type ServiceContext } from "./types.js";

export async function callCrudTool(
  ctx: ServiceContext,
  name: McpCrudToolName,
  input: unknown,
): Promise<unknown> {
  switch (name) {
    case "update_task": {
      const { task_id, ...patch } = MCP_TOOLS.update_task.input.parse(input);
      const task = await updateTask(ctx, task_id, patch);
      return {
        task_id: task.id,
        title: task.title,
        status: task.status,
        target_repo: task.target,
        role: task.role,
        persona: task.persona,
        persona_id:
          task.persona === null ? null : projectPersonaId(ctx.config.project_id, task.persona),
        position: task.position,
        requires_approval: task.requiresApproval,
        is_stale: task.stale,
      } satisfies McpToolOutput<"update_task">;
    }
    case "update_epic": {
      const { epic_id, ...patch } = MCP_TOOLS.update_epic.input.parse(input);
      return {
        epic: await updateEpic(ctx, epic_id, patch),
      } satisfies McpToolOutput<"update_epic">;
    }
    case "set_dependencies": {
      const { task_id, ...patch } = MCP_TOOLS.set_dependencies.input.parse(input);
      return setTaskDependencies(ctx, task_id, patch);
    }
    case "cancel_task": {
      const { task_id } = MCP_TOOLS.cancel_task.input.parse(input);
      return cancelTask(ctx, task_id);
    }
  }
}
