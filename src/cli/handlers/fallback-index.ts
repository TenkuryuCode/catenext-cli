/**
 * Fallback CLI untuk agen tanpa MCP (blueprint §4.3): `catenext next/claim/done/block`.
 * State lokal, sensor secret, dan validasi Zod sama seperti tool MCP.
 */
export {
  type ClaimOptions,
  renderClaim,
  taskClaim,
  taskNext,
} from "./fallback-claim.js";
export {
  buildHandoff,
  type DoneOptions,
  taskBlock,
  taskDone,
  taskManage,
  taskReview,
} from "./fallback-done.js";
export {
  type GitState,
  readGitState,
  readOrCreateCliSessionId,
} from "./fallback-git.js";
export { type TaskLogOptions, taskLog } from "./fallback-log.js";
export {
  permissionGrant,
  permissionList,
  permissionRevoke,
  permissionSet,
} from "./fallback-permissions.js";
