/**
 * Worker step between implementation and handoff, shared by every generated implementer file.
 * Read/verify personas never get it: their platforms deny edits and, in part, the shell.
 */
export const RUN_STEP =
  "Before handoff run `catenext run <id> --lease <lease_id>` (no `verify_command`: project commands). FAIL: fix, add `--resume`. PASS: `catenext done` without `--verify`, or `complete_handoff` with `run <run_id>: N passed`.";
