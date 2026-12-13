import { closeSync, constants, openSync, writeSync } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { LocalServiceError } from "../core/errors.js";
import { renameWithRetry, rmWithRetry } from "../core/fs-retry.js";
import { stripAnsi } from "../core/log-truncator.js";
import { isWithin } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";

/** Logs of task runs: `<runs dir>/<task id>/<run id>/{<step>.log,meta.json}`, private to the user. */

export const RUNS_DIR_ENV = "CATENEXT_RUNS_DIR";
export const DEFAULT_RUNS_DIR = ".catenext/runs";
/** Maximum size of one step log. The start and the end of the output are kept. */
export const STEP_LOG_MAX_BYTES = 2 * 1024 * 1024;

const HEAD_BYTES = STEP_LOG_MAX_BYTES / 2;
const TAIL_BYTES = HEAD_BYTES - 256; // Leaves room for the omission marker.
/** Longest line kept. Anything a secret rule can match is far shorter than the part cut off. */
const MAX_LINE_CHARS = 256 * 1024;
const LINE_CUT_MARGIN = 4096;
const MAX_KEY_CHARS = 64 * 1024;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const STEP_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;

/** Step ids name log files, so they must be plain names on every platform. */
export function assertStepId(stepId: string): void {
  if (!STEP_ID.test(stepId) || WINDOWS_DEVICE.test(stepId)) {
    throw new LocalServiceError(
      "invalid_input",
      `Invalid step id ${JSON.stringify(stepId)}: use 1-64 lowercase letters, digits, "-" or "_".`,
    );
  }
}

/** Create the runs directory if needed and return its real path. */
export async function ensureRunsDir(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const dir = resolve(root, env[RUNS_DIR_ENV]?.trim() || DEFAULT_RUNS_DIR);
  // Run directories are excluded from the scope check and the fingerprint: never all the code.
  if (isWithin(root, dir)) {
    throw new LocalServiceError(
      "invalid_input",
      `${RUNS_DIR_ENV} must not be the checkout or a parent of it.`,
    );
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return await realpath(dir);
}

async function privateDir(path: string): Promise<string> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(path)).isDirectory()) {
    throw new LocalServiceError("invalid_input", `Run log path is not a directory: ${path}`);
  }
  return path;
}

/** Directory of one run. Ids must be UUIDs, so they cannot leave the runs directory. */
export async function ensureRunDir(
  runsDir: string,
  taskId: string,
  runId: string,
): Promise<string> {
  if (!UUID.test(taskId) || !UUID.test(runId)) {
    throw new LocalServiceError("invalid_input", "Task id and run id must be UUIDs.");
  }
  return await privateDir(join(await privateDir(join(runsDir, taskId)), runId));
}

const KEY_BEGIN = /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END [A-Z0-9 _-]*PRIVATE KEY(?: BLOCK)?-----/;
/** Line endings after which a secret may follow on the next line (`token:\n  value`). */
const SECRET_MAY_FOLLOW = /(?:[:=]["']?|\bbearer|\bnet\s+use\b[^\r\n]*)\s*$/i;

/**
 * Scrub a stream that arrives in arbitrary chunks. Only whole lines are released, so a secret
 * split across chunks is seen in one piece. Memory stays bounded by `MAX_LINE_CHARS`.
 */
export class StreamScrubber {
  private buffer = "";
  private skippingLine = false;
  /** Characters dropped so far inside an open private key block; null outside one. */
  private keyChars: number | null = null;

  push(text: string): string {
    this.buffer += text;
    if (this.skippingLine) {
      const end = this.buffer.search(/[\r\n]/);
      if (end < 0) {
        this.buffer = "";
        return "";
      }
      this.buffer = this.buffer.slice(end);
      this.skippingLine = false;
    }
    let cut = lastLineEnd(this.buffer, this.buffer.length);
    const newest = cut;
    while (cut > 0 && SECRET_MAY_FOLLOW.test(this.buffer.slice(Math.max(0, cut - 500), cut))) {
      cut = lastLineEnd(this.buffer, cut - 1);
    }
    if (cut === 0 && this.buffer.length > MAX_LINE_CHARS) {
      if (newest === 0) return this.cutLongLine();
      cut = newest;
    }
    const ready = this.buffer.slice(0, cut);
    this.buffer = this.buffer.slice(cut);
    return this.redact(ready);
  }

  end(): string {
    const rest = this.skippingLine ? "" : this.buffer;
    this.buffer = "";
    return this.redact(rest);
  }

  /** Drop the rest of the line, and its last kept part in case that is the start of a secret. */
  private cutLongLine(): string {
    const text = this.redact(this.buffer);
    this.buffer = "";
    this.skippingLine = true;
    this.keyChars = null;
    return `${text.slice(0, -LINE_CUT_MARGIN)} ... [long line cut] ...`;
  }

  private redact(raw: string): string {
    let rest = stripAnsi(raw);
    let out = "";
    while (rest) {
      if (this.keyChars !== null) {
        const end = KEY_END.exec(rest);
        const dropped = end ? end.index + end[0].length : rest.length;
        this.keyChars += dropped;
        rest = rest.slice(dropped);
        // A marker without an end (for example in a test title) must not swallow the whole log.
        if (end || this.keyChars > MAX_KEY_CHARS) this.keyChars = null;
        continue;
      }
      const begin = KEY_BEGIN.exec(rest);
      if (!begin) return out + scrubText(rest);
      out += `${scrubText(rest.slice(0, begin.index))}[REDACTED:private_key]`;
      rest = rest.slice(begin.index + begin[0].length);
      this.keyChars = 0;
    }
    return out;
  }
}

/** Offset just after the last line break before `end`, or 0. */
function lastLineEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  return Math.max(text.lastIndexOf("\n", end - 1), text.lastIndexOf("\r", end - 1)) + 1;
}

export interface StepLogResult {
  log_path: string;
  /** Bytes produced by the step, before scrubbing and capping. */
  raw_bytes: number;
  /** Scrubbed, capped text as stored in the file. */
  text: string;
  /** False when the file could not be written completely (for example a full disk). */
  complete: boolean;
}

/**
 * Scrubbed log of one step. The first half of the cap is written as it arrives; after that only
 * the newest output is kept in memory and appended on close.
 */
export class StepLog {
  private readonly fd: number;
  private readonly streams = {
    stdout: { decoder: new StringDecoder("utf8"), scrubber: new StreamScrubber() },
    stderr: { decoder: new StringDecoder("utf8"), scrubber: new StreamScrubber() },
  };
  private head = "";
  private headBytes = 0;
  private headFull = false;
  private tail: string[] = [];
  private tailBytes = 0;
  private omitted = false;
  private rawBytes = 0;
  private complete = true;

  private constructor(readonly path: string) {
    // O_EXCL never follows a link planted at this path.
    this.fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  }

  static async create(runDir: string, stepId: string): Promise<StepLog> {
    assertStepId(stepId);
    const path = join(runDir, `${stepId}.log`);
    await rmWithRetry(path, { force: true });
    return new StepLog(path);
  }

  write(stream: "stdout" | "stderr", chunk: Buffer): void {
    this.rawBytes += chunk.length;
    const { decoder, scrubber } = this.streams[stream];
    this.append(scrubber.push(decoder.write(chunk)));
  }

  /** Add a line written by the runner itself. */
  note(text: string): void {
    const chunk = Buffer.from(`${text}\n`);
    this.rawBytes += chunk.length;
    this.append(scrubText(chunk.toString()));
  }

  close(): StepLogResult {
    for (const { decoder, scrubber } of Object.values(this.streams)) {
      this.append(scrubber.push(decoder.end()) + scrubber.end());
    }
    let end = this.tail.join("");
    if (Buffer.byteLength(end) > TAIL_BYTES) {
      const bytes = Buffer.from(end);
      const start = bytes.length - TAIL_BYTES;
      const line = bytes.indexOf(0x0a, start);
      end = bytes.subarray(line < 0 ? start : line + 1).toString();
      this.omitted = true;
    }
    if (this.omitted) end = `\n... [output omitted: log limit reached] ...\n${end}`;
    this.store(end);
    closeSync(this.fd);
    return {
      log_path: this.path,
      raw_bytes: this.rawBytes,
      text: this.head + end,
      complete: this.complete,
    };
  }

  private append(text: string): void {
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    if (!this.headFull && this.headBytes + bytes <= HEAD_BYTES) {
      this.head += text;
      this.headBytes += bytes;
      this.store(text);
      return;
    }
    this.headFull = true;
    this.tail.push(text);
    this.tailBytes += bytes;
    for (;;) {
      const first = Buffer.byteLength(this.tail[0] ?? "");
      if (this.tail.length < 2 || this.tailBytes - first < TAIL_BYTES) break;
      this.tail.shift();
      this.tailBytes -= first;
      this.omitted = true;
    }
  }

  /** A failing disk must not change the outcome of the step, only mark the log as incomplete. */
  private store(text: string): void {
    const bytes = Buffer.from(text);
    try {
      for (let done = 0; done < bytes.length; ) done += writeSync(this.fd, bytes, done);
    } catch {
      this.complete = false;
    }
  }
}

/** Write `meta.json` atomically. */
export async function writeRunMeta(runDir: string, meta: unknown): Promise<void> {
  const temp = join(runDir, "meta.json.tmp");
  await rmWithRetry(temp, { force: true });
  const file = await open(temp, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(meta, null, 2)}\n`);
  } finally {
    await file.close();
  }
  await renameWithRetry(temp, join(runDir, "meta.json"));
}
