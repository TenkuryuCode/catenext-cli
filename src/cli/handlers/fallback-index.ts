/** CLI handlers shared by command registrations. */
export { type GitState, readGitState } from "./fallback-git.js";
export { type TaskLogOptions, taskLog } from "./fallback-log.js";
export {
  permissionGrant,
  permissionList,
  permissionRevoke,
  permissionSet,
} from "./fallback-permissions.js";
export {
  buildRecordHandoff,
  type RecordOptions,
  taskBlock,
  taskManage,
  taskRecord,
  taskReset,
  taskReview,
  taskStart,
} from "./orchestrator-lifecycle.js";
