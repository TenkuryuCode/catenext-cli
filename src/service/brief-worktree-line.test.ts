import { BRIEF_LIMITS } from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { formatWorktreeLine } from "./brief.js";

describe("formatWorktreeLine", () => {
  it("keeps session, expires and STALE intact when the path is very long", () => {
    const suffix = " · expires=2026-11-29T21:46:53.550Z · STALE(expired)";
    const expiresAt = "2026-11-29T21:46:53.550Z";
    const line = formatWorktreeLine({
      head: "be · feature/x (base=main)",
      path: `/private/var/folders/${"ab".repeat(120)}/worktree`,
      session: "5516002e",
      expiresAt,
      stale: "expired",
    });
    expect(line.length).toBeLessThanOrEqual(BRIEF_LIMITS.line);
    expect(line).toContain(" · session=5516002e");
    expect(line).toContain("expires=2026-11-29T21:46:53.550Z");
    expect(line).toContain("STALE(expired)");
    expect(line.endsWith(suffix)).toBe(true);
    expect(line).toContain("path=");
  });

  it("drops expires (not the path) on a long active line; field carries it", () => {
    const line = formatWorktreeLine({
      head: "? · feat/work (base=main)",
      path: `/${"p".repeat(83)}`,
      session: "d878a823-aaaa",
      expiresAt: "2026-11-29T21:48:32.817Z",
    });
    expect(line).toContain(`path=/${"p".repeat(83)}`);
    expect(line).toContain("session=d878a823");
    expect(line.length).toBeLessThanOrEqual(BRIEF_LIMITS.line);
  });

  it("leaves short lines untouched", () => {
    expect(formatWorktreeLine({ head: "be · b", path: "/w", session: "s1" })).toBe(
      "be · b · path=/w · session=s1",
    );
  });
});

describe("formatWorktreeLine scrubbing", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

  it("redacts secret-looking tokens in head and path, keeping session/expires/STALE", () => {
    const line = formatWorktreeLine({
      head: `be · feat/${token} (base=main)`,
      path: `/work/${token}/wt`,
      session: "5516002e",
      expiresAt: "2026-11-29T21:46:53.550Z",
      stale: "expired",
    });
    expect(line).not.toContain(token);
    expect(line).toContain("[REDACTED");
    expect(line).toContain(" · session=5516002e");
    expect(line).toContain("expires=2026-11-29T21:46:53.550Z");
    expect(line).toContain("STALE(expired)");
    expect(line.length).toBeLessThanOrEqual(BRIEF_LIMITS.line);
  });

  it("redacts tokens on the long (truncated) path too", () => {
    const line = formatWorktreeLine({
      head: "be · b",
      path: `/${token}/${"x".repeat(300)}`,
      session: "s1",
    });
    expect(line).not.toContain(token);
    expect(line.length).toBeLessThanOrEqual(BRIEF_LIMITS.line);
  });
});
