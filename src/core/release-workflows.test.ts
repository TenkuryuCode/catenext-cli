import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Guard rails for release workflow hardening. Release workflow only exists in the monorepo
// (not in the public mirror), so those checks are skipped when the file is absent.
const here = dirname(fileURLToPath(import.meta.url));
const releasePath = join(here, "../../../../.github/workflows/release-cli.yml");
const publishPath = join(here, "../../mirror/.github/workflows/publish.yml");
const ciPath = join(here, "../../../../.github/workflows/ci.yml");
const hasRelease = existsSync(releasePath);
const hasCi = existsSync(ciPath);
const hasPublish = existsSync(publishPath);

/** Split a workflow file into `- name:`/`- run:`/`- uses:` step chunks (good enough for guards). */
function steps(text: string): string[] {
  return text.split(/\n(?=\s+- (?:name|run|uses):)/);
}

const GIT_CONFIG_PATH_VARS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"];
type Env = Record<string, unknown> | undefined;
type Step = { name?: string; uses?: string; env?: Env; run?: string };
type Workflow = {
  env?: Env;
  jobs?: Record<string, { env?: Env; steps?: Step[] }>;
};

/**
 * Pointing git config/hooks at a device path is unsafe on persistent runners: actions/checkout's
 * `git config --global` writes a lockfile and renames it over the target, turning /dev/null into
 * a regular file for every later job. GIT_CONFIG_GLOBAL must also never be set above step level,
 * or it applies to checkout itself.
 */
function gitIsolationViolations(text: string): string[] {
  const problems: string[] = [];
  const wf = parse(text) as Workflow;
  const devPath = (value: unknown) => typeof value === "string" && /^\s*["']?\/dev\//.test(value);
  const checkEnv = (env: Env, where: string, allowGlobal: boolean) => {
    for (const [key, value] of Object.entries(env ?? {})) {
      if (GIT_CONFIG_PATH_VARS.includes(key) && devPath(value)) {
        problems.push(`${where}: ${key} points at a device path`);
      }
      if (!allowGlobal && (key === "GIT_CONFIG_GLOBAL" || key === "GIT_CONFIG_SYSTEM")) {
        problems.push(`${where}: ${key} must only be set on individual steps`);
      }
    }
  };
  checkEnv(wf.env, "workflow env", false);
  for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
    checkEnv(job.env, `job ${jobName} env`, false);
    for (const [i, step] of (job.steps ?? []).entries()) {
      checkEnv(step.env, `job ${jobName} step ${step.name ?? i}`, true);
    }
  }
  // Raw-text scan also catches `-c core.hooksPath=/dev/null`, `git config core.hooksPath /dev/x`,
  // and env assignments inside run scripts.
  for (const match of text.matchAll(/core\.hookspath["']?\s*(?:=|\s)\s*["']?(\/dev\/\S*)/gi)) {
    problems.push(`core.hooksPath set to device path ${match[1]}`);
  }
  for (const match of text.matchAll(/GIT_CONFIG_(?:GLOBAL|SYSTEM)\s*[:=]\s*["']?(\/dev\/\S*)/g)) {
    problems.push(`git config path set to device path ${match[1]}`);
  }
  return problems;
}

describe("gitIsolationViolations", () => {
  it("flags device paths and job/workflow-level GIT_CONFIG_GLOBAL", () => {
    const bad = [
      "env:",
      "  GIT_CONFIG_SYSTEM: /dev/null",
      "jobs:",
      "  push:",
      "    env:",
      "      GIT_CONFIG_GLOBAL: /dev/null",
      "    steps:",
      "      - run: git -c core.hooksPath=/dev/null push",
      "      - run: GIT_CONFIG_GLOBAL=/dev/zero git fetch",
      "",
    ].join("\n");
    const problems = gitIsolationViolations(bad);
    expect(problems.some((p) => p.startsWith("workflow env"))).toBe(true);
    expect(problems.some((p) => p.startsWith("job push env"))).toBe(true);
    expect(problems.some((p) => p.includes("core.hooksPath"))).toBe(true);
    expect(problems.some((p) => p.includes("/dev/zero"))).toBe(true);
  });

  it("accepts step-level GIT_CONFIG_GLOBAL pointing at an empty file in RUNNER_TEMP", () => {
    const good = [
      "jobs:",
      "  push:",
      "    steps:",
      "      - name: push",
      "        env:",
      "          GIT_CONFIG_GLOBAL: ${{ runner.temp }}/empty.gitconfig",
      '        run: git -c core.hooksPath="$RUNNER_TEMP/no-hooks" push 2>/dev/null',
      "",
    ].join("\n");
    expect(gitIsolationViolations(good)).toEqual([]);
  });
});

describe.skipIf(!hasRelease)("release-cli.yml", () => {
  const text = hasRelease ? readFileSync(releasePath, "utf8") : "";

  it("pins every action to a full commit SHA", () => {
    for (const match of text.matchAll(/uses:\s*(\S+)/g)) {
      expect(match[1]).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it("references CLI_MIRROR_TOKEN in exactly one step, which installs nothing", () => {
    const withSecret = steps(text).filter((step) => step.includes("secrets.CLI_MIRROR_TOKEN"));
    expect(withSecret).toHaveLength(1);
    const step = withSecret[0] ?? "";
    expect(step).not.toMatch(/pnpm install|npm (?:install|ci)|pnpm (?:test|build)/);
    expect(step).toContain('core.hooksPath="$RUNNER_TEMP/no-hooks"');
    expect(step).toContain("GIT_CONFIG_GLOBAL: ${{ runner.temp }}/empty.gitconfig");
    expect(step).toContain('GIT_CONFIG_NOSYSTEM: "1"');
    expect(step).toMatch(/push --no-verify/);
  });

  it("keeps the secret-bearing job separate from the job that runs dependency installs", () => {
    const [, pushJob = ""] = text.split(/\n {2}push:\n {4}needs:/);
    expect(pushJob).toContain("secrets.CLI_MIRROR_TOKEN");
    expect(pushJob).not.toMatch(/pnpm install --(?:frozen|no-frozen)-lockfile\s*$/m);
    expect(pushJob).toContain("--lockfile-only --ignore-scripts");
    expect(pushJob).toContain("EXPECTED_LOCK_SHA256");
    expect(pushJob).toContain(': > "$RUNNER_TEMP/empty.gitconfig"');
    expect(pushJob).toContain('mkdir "$RUNNER_TEMP/no-hooks"');
  });

  it("never points git config/hooks at a device path nor sets GIT_CONFIG_GLOBAL above step level", () => {
    expect(gitIsolationViolations(text)).toEqual([]);
  });

  it("creates the empty git config before any step that uses it, after checkout", () => {
    const wf = parse(text) as Workflow;
    for (const job of Object.values(wf.jobs ?? {})) {
      const all = job.steps ?? [];
      const prepIdx = all.findIndex((s) =>
        (s.run ?? "").includes(': > "$RUNNER_TEMP/empty.gitconfig"'),
      );
      const usesIdx = all.map((s, i) => (s.env?.GIT_CONFIG_GLOBAL ? i : -1)).filter((i) => i >= 0);
      if (usesIdx.length === 0) continue;
      expect(prepIdx).toBeGreaterThanOrEqual(0);
      expect(Math.min(...usesIdx)).toBeGreaterThan(prepIdx);
      const checkoutIdx = all.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"));
      expect(prepIdx).toBeGreaterThan(checkoutIdx);
    }
  });
});

describe.skipIf(!hasCi)("ci.yml", () => {
  const text = hasCi ? readFileSync(ciPath, "utf8") : "";
  type CiJob = { if?: string; steps?: Array<Step & { if?: string }> };
  const jobs = hasCi ? ((parse(text) as { jobs: Record<string, CiJob> }).jobs ?? {}) : {};
  const FORK_GUARD =
    "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";

  it("keeps fork PRs off every job and uses no secrets or pull_request_target", () => {
    expect(Object.keys(jobs).length).toBeGreaterThan(0);
    for (const job of Object.values(jobs)) expect(job.if).toBe(FORK_GUARD);
    expect(text).not.toContain("pull_request_target");
    expect(text).not.toContain("secrets.");
  });

  it("runs the task-runner suites on Windows with a timeout for slow runners", () => {
    const step = jobs.matrix?.steps?.find(
      (s) => s.if === "matrix.os == 'windows-latest'" && /vitest run/.test(s.run ?? ""),
    );
    expect(step?.run).toMatch(/--testTimeout=\d{5,}/);
    for (const suite of ["src/task-run", "src/commands/run.test.ts", "src/db", "src/retention"]) {
      expect(step?.run).toContain(` ${suite}`);
    }
  });
});

describe.skipIf(!hasPublish)("mirror publish.yml", () => {
  const text = hasPublish ? readFileSync(publishPath, "utf8") : "";

  it("pins actions, avoids restoring caches, and publishes without lifecycle scripts", () => {
    for (const match of text.matchAll(/uses:\s*(\S+)/g)) {
      expect(match[1]).toMatch(/@[0-9a-f]{40}$/);
    }
    expect(text).not.toMatch(/cache:\s*true/);
    expect(text).toMatch(/npm publish --provenance --access public --ignore-scripts/);
    expect(text).not.toContain("secrets.NPM_TOKEN");
    expect(text).not.toContain("NODE_AUTH_TOKEN");
  });

  it("never points git config/hooks at a device path nor sets GIT_CONFIG_GLOBAL above step level", () => {
    expect(gitIsolationViolations(text)).toEqual([]);
  });

  it("installs an exact npm >= 11.5.1 before npm publish (Trusted Publishing / OIDC)", () => {
    expect(text).toMatch(/id-token:\s*write/);
    const all = steps(text);
    const installIdx = all.findIndex((step) =>
      /npm install --global --ignore-scripts npm@\d+\.\d+\.\d+\b/.test(step),
    );
    const publishIdx = all.findIndex((step) => /- run: npm publish\b/.test(step));
    expect(installIdx).toBeGreaterThanOrEqual(0);
    expect(publishIdx).toBeGreaterThan(installIdx);
    const pinned = /npm@(\d+)\.(\d+)\.(\d+)/.exec(all[installIdx] ?? "");
    const [major, minor, patch] = (pinned ?? []).slice(1).map(Number);
    expect(major).toBe(11);
    expect((minor ?? 0) * 1000 + (patch ?? 0)).toBeGreaterThanOrEqual(5 * 1000 + 1);
    // Pure OIDC Trusted Publishing: no legacy NODE_AUTH_TOKEN fallback.
    expect(all[publishIdx]).not.toContain("NODE_AUTH_TOKEN");
  });
});
