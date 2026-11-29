import { setTimeout as delay } from "node:timers/promises";
import type { CatenextConfig } from "@catenext/shared";
import { formatWatchSnapshot } from "./format.js";
import { collectWatchSnapshot, type WatchOptions, type WatchSnapshot } from "./snapshot.js";

export type WatchRunOptions = {
  root: string;
  config: CatenextConfig;
  intervalMs?: number;
  once?: boolean;
  epic?: string;
  eventLimit?: number;
  json?: boolean;
  signal?: AbortSignal;
  write?: (text: string) => void;
  clear?: () => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  collect?: typeof collectWatchSnapshot;
};

const DEFAULT_INTERVAL_MS = 2000;

function defaultClear(): void {
  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[H\x1b[2J");
  }
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

/** Poll read-only snapshots until --once, AbortSignal, or SIGINT. */
export async function runWatch(options: WatchRunOptions): Promise<WatchSnapshot> {
  const intervalMs = Math.max(250, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const clear = options.clear ?? defaultClear;
  const sleep = options.sleep ?? defaultSleep;
  const collect = options.collect ?? collectWatchSnapshot;
  const watchOpts: WatchOptions = {
    epic: options.epic,
    eventLimit: options.eventLimit,
  };

  let stop = false;
  const onSigInt = () => {
    stop = true;
  };
  if (!options.signal) {
    process.once("SIGINT", onSigInt);
  }

  let latest: WatchSnapshot | undefined;
  try {
    for (;;) {
      if (options.signal?.aborted || stop) break;
      latest = await collect(options.root, options.config, {
        ...watchOpts,
        now: Date.now(),
      });
      if (!options.once && !options.json) clear();
      write(options.json ? `${JSON.stringify(latest, null, 2)}\n` : formatWatchSnapshot(latest));
      if (options.once || options.signal?.aborted || stop) break;
      try {
        await sleep(intervalMs, options.signal);
      } catch (error) {
        if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          break;
        }
        throw error;
      }
      if (stop || options.signal?.aborted) break;
    }
  } finally {
    if (!options.signal) {
      process.off("SIGINT", onSigInt);
    }
  }

  if (!latest) {
    latest = await collect(options.root, options.config, {
      ...watchOpts,
      now: Date.now(),
    });
  }
  return latest;
}
