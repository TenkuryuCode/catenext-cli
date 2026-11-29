import { rm } from "node:fs/promises";

/**
 * Remove temp dirs/files created by tests. Retries on EBUSY/EPERM/ENOTEMPTY, which Windows raises
 * while AV/indexers or just-exited child processes still hold handles. Never use a bare `rm` for temp cleanup.
 */
export async function rmTemp(...paths: Array<string | null | undefined>): Promise<void> {
  for (const path of paths) {
    if (!path) continue;
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
