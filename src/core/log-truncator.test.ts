import { HANDOFF_LIMITS } from "@catenext/shared";
import { describe, expect, it, vi } from "vitest";
import { buildHandoff } from "../cli/handlers/fallback-done.js";
import { normalizeVerificationEvidence } from "../service/workflow.js";
import {
  DEFAULT_VERIFY_MAX_BYTES,
  DEFAULT_VERIFY_MAX_STACK_LINES,
  hasAnsi,
  stripAnsi,
  truncateVerifyOutput,
} from "./log-truncator.js";

const ESC = String.fromCharCode(0x1b);

describe("log-truncator", () => {
  it("strips ANSI escape codes (CSI colors and OSC sequences)", () => {
    const raw = `${ESC}[31mFAIL${ESC}[39m ${ESC}]8;;https://example.com${ESC}\\src/a.test.ts${ESC}]8;;${ESC}\\`;
    expect(hasAnsi(raw)).toBe(true);
    const cleaned = stripAnsi(raw);
    expect(cleaned).toBe("FAIL src/a.test.ts");
    expect(hasAnsi(cleaned)).toBe(false);
  });

  it("compacts vitest failures: drops passing lines & internal frames, keeps errors, workspace frames, and footer", () => {
    const raw = [
      `${ESC}[32m✓${ESC}[39m apps/cli/src/a.test.ts (10 tests) 12ms`,
      `${ESC}[32m✓${ESC}[39m apps/cli/src/b.test.ts (8 tests) 9ms`,
      `PASS apps/cli/src/c.test.ts`,
      `ok 1 - legacy tap pass`,
      `${ESC}[31mFAIL${ESC}[39m apps/cli/src/core/log-truncator.test.ts > truncates logs`,
      `${ESC}[31mAssertionError${ESC}[39m: expected 1 to be 2`,
      `  - Expected: 2`,
      `  + Received: 1`,
      `    at apps/cli/src/core/log-truncator.test.ts:42:15`,
      `    at node_modules/@vitest/runner/dist/index.js:146:11`,
      `    at file:///repo/node_modules/tinypool/dist/worker.js:88:3`,
      `    at node:internal/process/task_queues:95:5`,
      `    at apps/cli/src/core/log-truncator.ts:18:7`,
      ``,
      ` Test Files  1 failed | 3 passed (4)`,
      `      Tests  1 failed | 18 passed (19)`,
      `   Duration  1.12s`,
    ].join("\n");

    const out = truncateVerifyOutput(raw);
    expect(hasAnsi(out)).toBe(false);
    expect(out).not.toContain("apps/cli/src/a.test.ts");
    expect(out).not.toContain("PASS apps/cli/src/c.test.ts");
    expect(out).not.toContain("ok 1 - legacy tap pass");
    expect(out).not.toContain("node_modules/");
    expect(out).not.toContain("node:internal/");
    expect(out).toContain("FAIL apps/cli/src/core/log-truncator.test.ts > truncates logs");
    expect(out).toContain("AssertionError: expected 1 to be 2");
    expect(out).toContain("at apps/cli/src/core/log-truncator.test.ts:42:15");
    expect(out).toContain("at apps/cli/src/core/log-truncator.ts:18:7");
    expect(out).toContain("Test Files  1 failed | 3 passed (4)");
    expect(out).toContain("Tests  1 failed | 18 passed (19)");
  });

  it("preserves TypeScript diagnostics (error TS...) and summary footer", () => {
    const raw = [
      `apps/cli/src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.`,
      `apps/cli/src/bar.ts:45:10 - error TS2345: Argument of type 'null' is not assignable to parameter of type 'string'.`,
      ``,
      `Found 2 errors in 2 files.`,
    ].join("\n");

    const out = truncateVerifyOutput(raw);
    expect(out).toContain("error TS2322:");
    expect(out).toContain("error TS2345:");
    expect(out).toContain("Found 2 errors in 2 files.");
  });

  it("caps workspace stack frames to maxStackLines (default 15 and custom)", () => {
    const frames = Array.from({ length: 25 }, (_, i) => `    at apps/cli/src/fn${i}.ts:${i + 1}:1`);
    const raw = [
      "FAIL apps/cli/src/deep.test.ts",
      "Error: deep stack failure",
      ...frames,
      "    at node_modules/vitest/dist/runner.js:1:1",
      "    at node:internal/modules/esm/loader:100:5",
      "Tests  1 failed (1)",
    ].join("\n");

    const defaultOut = truncateVerifyOutput(raw);
    expect(defaultOut).toContain(`apps/cli/src/fn${DEFAULT_VERIFY_MAX_STACK_LINES - 1}.ts`);
    expect(defaultOut).not.toContain(`apps/cli/src/fn${DEFAULT_VERIFY_MAX_STACK_LINES}.ts`);
    expect(defaultOut).toContain("10 stack frames omitted");
    expect(defaultOut).not.toContain("node_modules/");
    expect(defaultOut).not.toContain("node:internal/");
    expect(defaultOut).toContain("Tests  1 failed (1)");

    const customOut = truncateVerifyOutput(raw, { maxStackLines: 3 });
    expect(customOut).toContain("apps/cli/src/fn0.ts");
    expect(customOut).toContain("apps/cli/src/fn2.ts");
    expect(customOut).not.toContain("apps/cli/src/fn3.ts");
    expect(customOut).toContain("22 stack frames omitted");
  });

  it("enforces maxBytes (default 2048 B and custom) with omitted-lines marker while preserving header and footer", () => {
    const noisyLogs = Array.from(
      { length: 80 },
      (_, i) => `stdout | debug iteration ${i} ${"x".repeat(40)}`,
    );
    const errors = Array.from(
      { length: 30 },
      (_, i) => `apps/cli/src/mod${i}.ts(${i + 1},1): error TS2304: Cannot find name 'Sym${i}'.`,
    );
    const raw = [...noisyLogs, ...errors, "Found 30 errors in 30 files."].join("\n");

    const defaultOut = truncateVerifyOutput(raw);
    expect(Buffer.byteLength(defaultOut, "utf8")).toBeLessThanOrEqual(DEFAULT_VERIFY_MAX_BYTES);
    expect(defaultOut).toContain("error TS2304:");
    expect(defaultOut).toContain("Found 30 errors in 30 files.");
    expect(defaultOut).toMatch(/omitted/);

    const smallOut = truncateVerifyOutput(raw, { maxBytes: 300 });
    expect(Buffer.byteLength(smallOut, "utf8")).toBeLessThanOrEqual(300);
    expect(smallOut).toContain("error TS2304:");
    expect(smallOut).toContain("Found 30 errors in 30 files.");
    expect(smallOut).toMatch(/omitted/);
  });

  it("safely bounds a single huge UTF-8 line to maxBytes", () => {
    const raw = `Error: ${"🔥".repeat(200)}`;
    const out = truncateVerifyOutput(raw, { maxBytes: 120 });
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(120);
    expect(out.startsWith("Error: ")).toBe(true);
  });

  it("scrubs secrets via scrubText before returning output", () => {
    const raw = [
      "FAIL apps/cli/src/auth.test.ts",
      "Error: request failed with token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "Authorization: Bearer supersecretbearertoken1234567890",
      "    at apps/cli/src/auth.ts:24:9",
      "Tests  1 failed (1)",
    ].join("\n");

    const out = truncateVerifyOutput(raw);
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(out).not.toContain("supersecretbearertoken1234567890");
    expect(out).toContain("[REDACTED:github_token]");
    expect(out).toContain("[REDACTED:bearer_token]");
  });

  it("handles empty input and all-passing output safely", () => {
    expect(truncateVerifyOutput("")).toBe("");
    expect(truncateVerifyOutput("   \n\t  ")).toBe("");

    const allPass = ["✓ src/a.test.ts (2 tests)", "✓ src/b.test.ts (3 tests)"].join("\n");
    const out = truncateVerifyOutput(allPass);
    expect(out).toBe("✓ src/b.test.ts (3 tests)");
  });

  it("wires truncateVerifyOutput into buildHandoff for oversized --verify evidence", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const git = { branch: "feat/x", commit: "abcdef1234567", changedFiles: ["a.ts"] };

    const short = buildHandoff(
      { notes: "ok", decision: [], file: [], verify: "pnpm test: 12 passed, 0 failed" },
      git,
    );
    expect(short.verification_command).toBe("pnpm test: 12 passed, 0 failed");
    expect(errSpy).not.toHaveBeenCalled();

    const hugeVerify = [
      ...Array.from({ length: 10 }, (_, i) => `${ESC}[32m✓${ESC}[39m src/ok${i}.test.ts (5 tests)`),
      `${ESC}[31mFAIL${ESC}[39m src/fail.test.ts`,
      `AssertionError: expected true to be false with ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
      ...Array.from({ length: 10 }, (_, i) => `    at src/deep${i}.ts:${i + 1}:1`),
      `Tests  1 failed | 50 passed (51)`,
    ].join("\n");

    const compacted = buildHandoff(
      { notes: "ok", decision: [], file: [], verify: hugeVerify },
      git,
    );
    expect(compacted.verification_command).not.toBeNull();
    expect(Buffer.byteLength(compacted.verification_command ?? "", "utf8")).toBeLessThanOrEqual(
      HANDOFF_LIMITS.maxVerificationCommandLength,
    );
    expect(compacted.verification_command).not.toContain(
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    );
    expect(compacted.verification_command).toContain("Tests  1 failed | 50 passed (51)");
    expect(errSpy).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it("wires truncateVerifyOutput into workflow.ts normalizeVerificationEvidence", () => {
    expect(normalizeVerificationEvidence(null)).toBeNull();
    expect(normalizeVerificationEvidence(undefined)).toBeNull();

    const shortWithSecret = "pnpm test: token ghp_abcdefghijklmnopqrstuvwxyz0123456789 5 passed";
    const scrubbed = normalizeVerificationEvidence(shortWithSecret, 300);
    expect(scrubbed).toContain("[REDACTED:github_token]");
    expect(scrubbed).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");

    const huge = [
      ...Array.from({ length: 40 }, (_, i) => `✓ src/t${i}.test.ts`),
      "apps/cli/src/x.ts(1,1): error TS2322: bad type",
      "Found 1 error.",
    ].join("\n");
    const normalized = normalizeVerificationEvidence(huge, 200);
    expect(normalized).not.toBeNull();
    expect(Buffer.byteLength(normalized ?? "", "utf8")).toBeLessThanOrEqual(200);
    expect(normalized).toContain("error TS2322:");
    expect(normalized).toContain("Found 1 error.");
  });
});
