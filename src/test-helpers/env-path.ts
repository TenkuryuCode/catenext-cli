/**
 * PATH access that respects the real env key. Windows names are case-insensitive and the key is
 * usually `Path`; a worker may hold a plain (case-sensitive) copy of the environment, so
 * `process.env.PATH` can be undefined, or can create a second key that the resolver ignores.
 */
function pathKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((key) => key.toUpperCase() === "PATH");
}

/** Current PATH value regardless of key casing ("" when unset). */
export function getPath(env: NodeJS.ProcessEnv = process.env): string {
  const key = pathKeys(env)[0];
  return key === undefined ? "" : (env[key] ?? "");
}

/** Set PATH under the existing key (one key only; `undefined` removes it). */
export function setPath(value: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  const [key = "PATH", ...extra] = pathKeys(env);
  for (const other of extra) delete env[other];
  if (value === undefined) delete env[key];
  else env[key] = value;
}

/** Capture PATH now; the returned function restores it (including "was unset"). */
export function savePath(env: NodeJS.ProcessEnv = process.env): () => void {
  const key = pathKeys(env)[0];
  const prev = key === undefined ? undefined : env[key];
  return () => setPath(prev, env);
}
