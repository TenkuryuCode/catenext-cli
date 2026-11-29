/** Multiplier for per-test/hook timeouts on slow filesystems and process spawns (Windows). */
export const SLOW_FACTOR = process.platform === "win32" ? 3 : 1;

/** Apply the win32-only multiplier to an explicit timeout in ms: `it(name, fn, slow(30_000))`. */
export function slow(ms: number): number {
  return ms * SLOW_FACTOR;
}
