import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { CatenextConfig, ReviewDiffMeta } from "@catenext/shared";
import { requireBin, resolveBin } from "../core/bin-resolve.js";
import { LocalServiceError } from "../core/errors.js";
import { isWithin } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";
import { stripAnsi } from "../ui/index.js";
import { runSetup, setupEnv } from "../worktrees/setup.js";
import { collectScopedDiffMeta } from "./diff-collector.js";
import { isSafeGitRef, isValidHeadSha, resolveGitMergeBase } from "./git-diff.js";

/**
 * test_scoped orkestrator: jalankan test terarah di SHA handoff pada worktree detached yang bersih
 * (bukan worktree worker), lalu ringkas hasil + diff untuk kartu approval NEEDS_REVIEW -> DONE.
 * Tidak pernah approve; execFile shell:false, binary absolut dari PATH di luar checkout.
 */

export const TEST_SCOPED_DEFAULT_TIMEOUT_S = 600;
const OUTPUT_TAIL_LINES = 12;
const MAX_SCOPED_FILES = 40;
const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.*|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/;
const SOURCE_EXT_RE = /\.([cm]?[jt]sx?)$/;
const FILE_RUNNERS = new Set(["vitest", "jest", "pytest", "mocha"]);

export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
}

export interface TestScopedRun {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

export type TestScopedRunner = (
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<TestScopedRun>;

export interface TestScopedOptions {
  repoRoot: string;
  sha: string;
  baseBranch: string;
  argv: readonly string[];
  handoffFiles?: readonly string[];
  scopeFiles?: readonly string[];
  taskId?: string;
  config?: Pick<CatenextConfig, "setup" | "cache" | "verify">;
  /** false = jangan install dependensi di worktree bersih. */
  setup?: boolean;
  timeoutS?: number;
  keep?: boolean;
  runner?: TestScopedRunner;
}

export interface TestScopedResult {
  sha: string;
  base_branch: string;
  merge_base: string | null;
  diff: ReviewDiffMeta;
  test: {
    argv: string[];
    scoped_files: string[];
    exit_code: number | null;
    timed_out: boolean;
    ok: boolean;
    counts: TestCounts | null;
    summary: string;
    output_tail: string[];
    duration_ms: number;
  };
  worktree: { path: string; kept: boolean };
}

/** Ringkasan jumlah test dari output vitest/jest/pytest/mocha/go; null bila tidak ada angka. */
export function parseTestCounts(output: string): TestCounts | null {
  const lines = stripAnsi(output).split(/\r?\n/);
  const pick = (re: RegExp) => [...lines].reverse().find((line) => re.test(line));
  const countIn = (line: string) => {
    const counts: TestCounts = { passed: 0, failed: 0, skipped: 0 };
    let hit = false;
    for (const m of line.matchAll(
      /(\d+)\s+(passed|passing|failed|failing|skipped|pending|todo)\b/gi,
    )) {
      const n = Number(m[1]);
      const word = (m[2] ?? "").toLowerCase();
      if (word === "passed" || word === "passing") counts.passed += n;
      else if (word === "failed" || word === "failing") counts.failed += n;
      else counts.skipped += n;
      hit = true;
    }
    return hit ? counts : null;
  };
  // vitest "Tests  1 failed | 3 passed (4)", jest "Tests: 1 failed, 3 passed, 4 total".
  const testsLine = pick(/^\s*Tests:?\s+\d+/);
  if (testsLine) return countIn(testsLine);
  // pytest "=== 3 passed, 1 skipped in 0.1s ===", mocha "3 passing" / "1 failing".
  const pytest = pick(/=+.*\d+\s+(?:passed|failed).*=+/);
  if (pytest) return countIn(pytest);
  const mocha = lines.map(countIn).filter((c): c is TestCounts => c !== null);
  if (mocha.length) {
    return mocha.reduce((a, c) => ({
      passed: Math.max(a.passed, c.passed),
      failed: Math.max(a.failed, c.failed),
      skipped: Math.max(a.skipped, c.skipped),
    }));
  }
  // go test: hitung baris "ok" / "FAIL" per paket.
  const ok = lines.filter((line) => /^ok\s+\S+/.test(line)).length;
  const fail = lines.filter((line) => /^(?:FAIL|---\s*FAIL)\s+\S+/.test(line)).length;
  return ok || fail ? { passed: ok, failed: fail, skipped: 0 } : null;
}

/** File test yang terdampak: test yang berubah + test pendamping file sumber yang ada di SHA. */
export function scopedTestFiles(
  changedFiles: readonly string[],
  existsAtSha: ReadonlySet<string>,
): string[] {
  const out = new Set<string>();
  for (const file of changedFiles) {
    if (TEST_FILE_RE.test(file)) {
      if (existsAtSha.has(file)) out.add(file);
      continue;
    }
    const ext = SOURCE_EXT_RE.exec(file)?.[1];
    if (ext) {
      const stem = file.slice(0, -ext.length - 1);
      const slash = stem.lastIndexOf("/");
      const dir = slash >= 0 ? stem.slice(0, slash + 1) : "";
      const name = stem.slice(slash + 1);
      for (const candidate of [
        `${stem}.test.${ext}`,
        `${stem}.spec.${ext}`,
        `${dir}__tests__/${name}.test.${ext}`,
      ]) {
        if (existsAtSha.has(candidate)) out.add(candidate);
      }
    } else if (file.endsWith(".py")) {
      const slash = file.lastIndexOf("/");
      const candidate = `${file.slice(0, slash + 1)}test_${file.slice(slash + 1)}`;
      if (existsAtSha.has(candidate)) out.add(candidate);
    }
  }
  return [...out].sort().slice(0, MAX_SCOPED_FILES);
}

/** Urutan: --cmd eksplisit > commands.test_scoped > verify.task > commands.test. */
export function resolveTestScopedArgv(
  config: Pick<CatenextConfig, "project_context" | "verify">,
  override?: readonly string[],
): string[] | null {
  if (override?.length) return [...override];
  const commands = config.project_context?.commands;
  const argv = commands?.test_scoped ?? config.verify?.task ?? commands?.test;
  return argv?.length ? [...argv] : null;
}

/**
 * Sesuaikan argv untuk worktree bersih: `--changed` tanpa nilai diberi merge-base (worktree bersih
 * tidak punya perubahan lokal); runner berbasis file (vitest/jest/pytest/mocha) diberi file terarah.
 */
export function scopeArgv(
  argv: readonly string[],
  scopedFiles: readonly string[],
  mergeBase: string | null,
): string[] {
  const out = [...argv];
  const changed = out.indexOf("--changed");
  if (changed >= 0) {
    const next = out[changed + 1];
    if (mergeBase && (next === undefined || next.startsWith("-"))) {
      out.splice(changed + 1, 0, mergeBase);
    }
    return out;
  }
  const fileRunner = out.some((arg) => FILE_RUNNERS.has(basename(arg)));
  return fileRunner && scopedFiles.length ? [...out, ...scopedFiles] : out;
}

function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

function execGit(cwd: string, args: readonly string[], timeout = 60_000): Promise<string> {
  const env = gitEnv();
  const bin = resolveBin("git", { cwd, env, exclude: [cwd] });
  if (!bin) throw new LocalServiceError("git_missing", "git tidak ditemukan di PATH.");
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      bin,
      ["--no-replace-objects", "-c", `core.hooksPath=${devNull}`, ...args],
      { cwd, env, encoding: "utf8", shell: false, timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolvePromise(stdout)),
    );
    child.stdin?.end();
  });
}

/** Runner default: binary absolut dari PATH atau path absolut di luar checkout, shell:false, env allowlist. */
export const defaultTestScopedRunner: TestScopedRunner = (argv, cwd, env, timeoutMs) => {
  const [program, ...args] = argv;
  if (!program) throw new LocalServiceError("invalid_input", "Perintah test kosong.");
  let binary: string;
  if (isAbsolute(program)) {
    if (isWithin(program, cwd) || isWithin(dirname(program), cwd)) {
      throw new LocalServiceError(
        "invalid_input",
        "Perintah test tidak boleh memakai binary dari dalam checkout.",
      );
    }
    binary = program;
  } else {
    binary = requireBin(program, { cwd, env, exclude: [cwd] });
  }
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = execFile(
      binary,
      args,
      {
        cwd,
        env,
        encoding: "utf8",
        shell: false,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const failed = error as (Error & { code?: unknown; killed?: boolean }) | null;
        resolvePromise({
          exitCode: failed ? (typeof failed.code === "number" ? failed.code : null) : 0,
          output: `${stdout ?? ""}\n${stderr ?? ""}`,
          timedOut: Boolean(failed?.killed) && Date.now() - started >= timeoutMs,
        });
      },
    );
    child.stdin?.end();
  });
};

function summarize(
  counts: TestCounts | null,
  exitCode: number | null,
  timedOut: boolean,
  timeoutS: number,
) {
  if (timedOut) return `timeout setelah ${timeoutS}s`;
  const status = exitCode === 0 ? "lulus" : `gagal (exit ${exitCode ?? "?"})`;
  return counts
    ? `${status}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`
    : `${status}: ringkasan jumlah test tidak terbaca`;
}

/** Jalankan test_scoped di SHA handoff pada worktree detached sementara, lalu bersihkan. */
export async function runTestScoped(options: TestScopedOptions): Promise<TestScopedResult> {
  const { repoRoot, baseBranch } = options;
  if (!isValidHeadSha(options.sha))
    throw new LocalServiceError("invalid_input", "SHA handoff tidak valid.");
  if (!isSafeGitRef(baseBranch))
    throw new LocalServiceError("invalid_input", "Nama base branch tidak valid.");
  if (!options.argv.length)
    throw new LocalServiceError(
      "invalid_input",
      "Perintah test_scoped tidak ditemukan: isi project_context.commands.test_scoped atau pakai --cmd.",
    );
  let sha: string;
  try {
    sha = (
      await execGit(repoRoot, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.sha}^{commit}`,
      ])
    ).trim();
  } catch {
    throw new LocalServiceError(
      "not_found",
      `Commit handoff ${options.sha} tidak ada di repo ini.`,
    );
  }
  const mergeBase = resolveGitMergeBase(repoRoot, baseBranch, sha);
  const diff = collectScopedDiffMeta({
    repoRoot,
    baseBranch,
    headSha: sha,
    handoffFiles: options.handoffFiles ?? [],
    ...(options.scopeFiles ? { scopeFiles: options.scopeFiles } : {}),
    ...(options.taskId ? { taskId: options.taskId } : {}),
  });
  const changed = mergeBase
    ? (await execGit(repoRoot, ["diff", "--name-only", "-z", mergeBase, sha]))
        .split("\0")
        .filter(Boolean)
    : [...(options.handoffFiles ?? [])];
  const tree = new Set(
    (await execGit(repoRoot, ["ls-tree", "-r", "--name-only", "-z", sha]))
      .split("\0")
      .filter(Boolean),
  );
  const scopedFiles = scopedTestFiles(changed, tree);
  const argv = scopeArgv(options.argv, scopedFiles, mergeBase);

  const path = await mkdtemp(join(tmpdir(), "catenext-test-scoped-"));
  let added = false;
  try {
    await execGit(repoRoot, ["worktree", "add", "--detach", "--quiet", path, sha], 120_000);
    added = true;
    if (options.setup !== false) {
      await runSetup(path, {
        ...(options.config?.setup ? { setup: options.config.setup } : {}),
        ...(options.config?.cache ? { cache: options.config.cache } : {}),
        ...(options.config?.verify ? { verify: options.config.verify } : {}),
      });
    }
    const timeoutS = options.timeoutS ?? TEST_SCOPED_DEFAULT_TIMEOUT_S;
    const env = setupEnv(options.config?.cache, options.config?.verify);
    const started = Date.now();
    const run = await (options.runner ?? defaultTestScopedRunner)(argv, path, env, timeoutS * 1000);
    const duration = Date.now() - started;
    const counts = parseTestCounts(run.output);
    const ok = run.exitCode === 0 && !run.timedOut && (counts?.failed ?? 0) === 0;
    const tail = stripAnsi(run.output)
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim())
      .slice(-OUTPUT_TAIL_LINES)
      .map((line) => scrubText(line.slice(0, 300)));
    return {
      sha,
      base_branch: baseBranch,
      merge_base: mergeBase,
      diff,
      test: {
        argv: argv.map((arg) => scrubText(arg)),
        scoped_files: scopedFiles,
        exit_code: run.exitCode,
        timed_out: run.timedOut,
        ok,
        counts,
        summary: summarize(counts, run.exitCode, run.timedOut, timeoutS),
        output_tail: tail,
        duration_ms: duration,
      },
      worktree: { path, kept: Boolean(options.keep) },
    };
  } finally {
    if (!options.keep) {
      if (added) {
        await execGit(repoRoot, ["worktree", "remove", "--force", path]).catch(() => undefined);
      }
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
      if (added) await execGit(repoRoot, ["worktree", "prune"]).catch(() => undefined);
    }
  }
}

export interface ApprovalCardHeader {
  task_id: string;
  title: string;
  status: string;
  snapshot?: string;
  branch?: string;
  verification_command?: string | null;
}

/** Kartu APPROVAL NEEDED (NEEDS_REVIEW -> DONE) dengan SHA, ringkasan diff, dan hasil test. */
export function formatTestScopedCard(card: ApprovalCardHeader, result: TestScopedResult): string[] {
  const { diff, test } = result;
  const files = diff.changed_files.slice(0, 8).map((file) => {
    const scope = file.in_scope === false ? " (di luar scope)" : "";
    return `    ${file.status} ${file.path} +${file.additions}/-${file.deletions}${scope}`;
  });
  const more = diff.total_files - files.length;
  const drift = diff.scope_drift?.drift_detected ? " · scope_drift=yes" : "";
  return [
    "APPROVAL NEEDED",
    `  Task:       ${card.task_id}`,
    `  Judul:      ${scrubText(card.title)}`,
    `  Transisi:   ${card.status} -> DONE`,
    ...(card.branch ? [`  Branch:     ${scrubText(card.branch)}`] : []),
    `  SHA:        ${result.sha}`,
    `  Base:       ${result.base_branch}${result.merge_base ? ` (merge-base ${result.merge_base.slice(0, 12)})` : ""}`,
    `  Diff:       ${diff.total_files} file (+${diff.additions}/-${diff.deletions})${drift}`,
    ...files,
    ...(more > 0 ? [`    … +${more} file lainnya`] : []),
    ...(card.verification_command
      ? [`  Verify worker: ${scrubText(card.verification_command)}`]
      : []),
    `  test_scoped: ${test.ok ? "OK" : "GAGAL"} · ${test.summary} · ${Math.round(test.duration_ms / 1000)}s`,
    `    argv: ${test.argv.join(" ")}`,
    ...(test.scoped_files.length ? [`    scoped: ${test.scoped_files.length} file test`] : []),
    ...(test.ok ? [] : test.output_tail.map((line) => `    | ${line}`)),
    ...(card.snapshot ? [`  approval_snapshot: ${card.snapshot}`] : []),
    "  1) approve / 2) revise / 3) next",
  ];
}
