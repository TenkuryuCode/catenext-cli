import { describe, expect, it } from "vitest";
import { formatStatusCounts, statusColor } from "./badges.js";
import { getGlyphs, supportsUnicode } from "./color.js";
import {
  checkBadge,
  createStyler,
  formatRelativeTime,
  renderCatenextBanner,
  renderTable,
  shouldUseColor,
  statusBadge,
  stripAnsi,
  visibleWidth,
} from "./index.js";

const hasAnsi = (text: string): boolean => text.includes("\u001b[") || stripAnsi(text) !== text;

describe("color & styler", () => {
  it("disables color when NO_COLOR is non-empty", () => {
    expect(shouldUseColor({ isTTY: true, env: { NO_COLOR: "1" } })).toBe(false);
    expect(shouldUseColor({ color: true, isTTY: true, env: { NO_COLOR: "true" } })).toBe(false);
  });

  it("ignores empty NO_COLOR per no-color.org", () => {
    expect(shouldUseColor({ isTTY: true, env: { NO_COLOR: "" } })).toBe(true);
  });

  it("disables color for FORCE_COLOR=0, TERM=dumb, --json, and non-TTY", () => {
    expect(shouldUseColor({ isTTY: true, env: { FORCE_COLOR: "0" } })).toBe(false);
    expect(shouldUseColor({ isTTY: true, env: { TERM: "dumb" } })).toBe(false);
    expect(shouldUseColor({ json: true, color: true, isTTY: true, env: {} })).toBe(false);
    expect(shouldUseColor({ isTTY: false, env: {} })).toBe(false);
  });

  it("enables color for TTY, FORCE_COLOR=1, or explicit color: true", () => {
    expect(shouldUseColor({ isTTY: true, env: {} })).toBe(true);
    expect(shouldUseColor({ isTTY: false, env: { FORCE_COLOR: "1" } })).toBe(true);
    expect(shouldUseColor({ color: true, isTTY: false, env: {} })).toBe(true);
  });

  it("emits no ANSI escapes when disabled and emits ANSI when enabled", () => {
    const plain = createStyler({ color: false, env: {} });
    expect(plain.enabled).toBe(false);
    expect(plain.green("ok")).toBe("ok");
    expect(hasAnsi(plain.bold("title"))).toBe(false);

    const colored = createStyler({ color: true, env: {} });
    expect(colored.enabled).toBe(true);
    const styled = colored.cyan("catenext");
    expect(hasAnsi(styled)).toBe(true);
    expect(stripAnsi(styled)).toBe("catenext");
    expect(visibleWidth(styled)).toBe(8);
  });
});

describe("renderTable", () => {
  it("renders aligned columns with header and separator", () => {
    const plain = createStyler({ color: false, env: {} });
    const out = renderTable(
      [
        { key: "id", label: "ID" },
        { key: "count", label: "COUNT", align: "right" },
        { key: "status", label: "STATUS" },
      ],
      [
        { id: "u1", count: 4, status: "DONE" },
        { id: "u10", count: 120, status: "TODO" },
      ],
      { styler: plain },
    );

    const lines = out.split("\n");
    expect(lines).toEqual([
      "ID   COUNT  STATUS",
      "───  ─────  ──────",
      "u1       4  DONE",
      "u10    120  TODO",
    ]);
  });

  it("truncates wide cells with ellipsis and handles ANSI-styled cells accurately", () => {
    const colored = createStyler({ color: true, env: {} });
    const badge = statusBadge("DONE", colored);
    const out = renderTable(
      [
        { key: "title", label: "TITLE", maxWidth: 10 },
        { key: "status", label: "STATUS" },
      ],
      [
        { title: "Very long task title", status: badge },
        { title: "Short", status: statusBadge("TODO", colored) },
      ],
      { styler: colored },
    );

    const plainLines = stripAnsi(out).split("\n");
    expect(plainLines[0]).toBe("TITLE       STATUS");
    expect(plainLines[1]).toBe("──────────  ──────");
    expect(plainLines[2]).toBe("Very long…  ✓ DONE");
    expect(plainLines[3]).toBe("Short       ○ TODO");
  });

  it("handles empty rows, empty columns, nullish cells, and headerless mode", () => {
    const plain = createStyler({ color: false, env: {} });
    expect(renderTable([], [])).toBe("");
    expect(renderTable([{ key: "id" }], [], { emptyText: "No tasks." })).toBe("No tasks.");

    const noHeader = renderTable(
      [{ key: "a" }, { key: "b", minWidth: 4 }],
      [
        { a: null, b: undefined },
        { a: "x", b: "y" },
      ],
      { header: false, gap: 1, styler: plain },
    );
    expect(noHeader).toBe("\nx y");
  });
});

describe("statusBadge & checkBadge", () => {
  it("renders all task statuses without ANSI when disabled", () => {
    const plain = createStyler({ color: false, env: {} });
    const statuses = [
      "DRAFT",
      "TODO",
      "IN_PROGRESS",
      "NEEDS_REVIEW",
      "REVISION_REQUESTED",
      "BLOCKED",
      "DONE",
    ];

    for (const status of statuses) {
      const badge = statusBadge(status, plain);
      expect(badge).toContain(status);
      expect(hasAnsi(badge)).toBe(false);
    }

    expect(statusBadge("CUSTOM", plain)).toBe("CUSTOM");
  });

  it("applies ANSI colors when enabled", () => {
    const colored = createStyler({ color: true, env: {} });
    const done = statusBadge("DONE", colored);
    expect(hasAnsi(done)).toBe(true);
    expect(stripAnsi(done)).toBe("✓ DONE");
  });

  it("renders checkBadge for pass, warn, and fail", () => {
    const plain = createStyler({ color: false, env: {} });
    expect(checkBadge(true, plain)).toBe("✓");
    expect(checkBadge("pass", plain)).toBe("✓");
    expect(checkBadge("warn", plain)).toBe("!");
    expect(checkBadge(false, plain)).toBe("✗");
    expect(checkBadge("fail", plain)).toBe("✗");

    const colored = createStyler({ color: true, env: {} });
    expect(hasAnsi(checkBadge(true, colored))).toBe(true);
    expect(stripAnsi(checkBadge("warn", colored))).toBe("!");
  });
});

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");

  it("formats past timestamps across units", () => {
    expect(formatRelativeTime(now - 15_000, now)).toBe("just now");
    expect(formatRelativeTime(new Date(now - 5 * 60_000), now)).toBe("5m ago");
    expect(formatRelativeTime(new Date(now - 2 * 3_600_000).toISOString(), now)).toBe("2h ago");
    expect(formatRelativeTime(now - 3 * 86_400_000, now)).toBe("3d ago");
    expect(formatRelativeTime(now - 65 * 86_400_000, now)).toBe("2mo ago");
    expect(formatRelativeTime(now - 400 * 86_400_000, now)).toBe("1y ago");
  });

  it("formats future timestamps and invalid inputs safely", () => {
    expect(formatRelativeTime(now + 10_000, now)).toBe("just now");
    expect(formatRelativeTime(now + 5 * 60_000, now)).toBe("in 5m");
    expect(formatRelativeTime("not-a-date", now)).toBe("-");
    expect(formatRelativeTime(Number.NaN, now)).toBe("-");
  });
});

describe("renderCatenextBanner", () => {
  it("renders clean Unicode wordmark without ANSI when NO_COLOR or non-TTY", () => {
    const plain = createStyler({ isTTY: false, env: { NO_COLOR: "1" } });
    const banner = renderCatenextBanner({
      version: "0.20.1",
      subtitle: "MCP orchestrator & task handoff",
      styler: plain,
      glyphs: { platform: "linux", env: {} },
    });

    expect(hasAnsi(banner)).toBe(false);
    expect(banner).toBe(
      ["╭─╮╭─╮  catenext  v0.20.1", "│ ╰╯ │  MCP orchestrator & task handoff", "╰─╮╭─╯"].join("\n"),
    );
  });

  it("normalizes version prefix and applies ANSI when color is enabled", () => {
    const colored = createStyler({ color: true, env: {} });
    const banner = renderCatenextBanner({
      version: "v0.20.1",
      styler: colored,
      glyphs: { platform: "linux", env: {} },
    });

    expect(hasAnsi(banner)).toBe(true);
    expect(stripAnsi(banner)).toBe(["╭─╮╭─╮  catenext  v0.20.1", "│ ╰╯ │", "╰─╮╭─╯"].join("\n"));
  });
});

describe("glyph fallback", () => {
  it("selects ASCII on legacy win32 consoles and Unicode on Windows Terminal", () => {
    expect(supportsUnicode({ platform: "win32", env: {} })).toBe(false);
    expect(supportsUnicode({ platform: "win32", env: { WT_SESSION: "x" } })).toBe(true);
    expect(supportsUnicode({ platform: "win32", env: { LANG: "en_US.UTF-8" } })).toBe(true);
    expect(supportsUnicode({ platform: "linux", env: {} })).toBe(true);
  });

  it("honors CATENEXT_ASCII override both ways", () => {
    expect(supportsUnicode({ platform: "linux", env: { CATENEXT_ASCII: "1" } })).toBe(false);
    expect(supportsUnicode({ platform: "win32", env: { CATENEXT_ASCII: "0" } })).toBe(true);
  });

  it("renders a pure-ASCII banner and cross", () => {
    const glyphs = { platform: "win32", env: {} } as const;
    expect(getGlyphs(glyphs).cross).toBe("x");
    const banner = renderCatenextBanner({
      version: "1.0.0",
      styler: createStyler({ color: false }),
      glyphs,
    });
    expect(/^[\x20-\x7e\n]+$/.test(banner)).toBe(true);
    expect(banner).toContain("catenext  v1.0.0");
  });
});

describe("status colours", () => {
  const colored = createStyler({ color: true, env: {} });
  const plain = createStyler({ color: false });

  it("statusColor uses a distinct colour per status and gray for unknown ones", () => {
    const outputs = [
      "DRAFT",
      "TODO",
      "IN_PROGRESS",
      "NEEDS_REVIEW",
      "REVISION_REQUESTED",
      "BLOCKED",
      "DONE",
    ].map((status) => statusColor(status, "x", colored));
    expect(new Set(outputs).size).toBe(outputs.length);
    for (const out of outputs) expect(hasAnsi(out)).toBe(true);
    expect(statusColor("todo", "x", colored)).toBe(statusColor("TODO", "x", colored));
    expect(statusColor("WHATEVER", "x", colored)).toBe(colored.gray("x"));
    expect(statusColor("DONE", "x", plain)).toBe("x");
  });

  it("formatStatusCounts orders by lifecycle, skips zeros, and keeps unknown keys last", () => {
    const counts = { DONE: 2, EXTRA: 1, TODO: 1, DRAFT: 0, NEEDS_REVIEW: 3 };
    expect(formatStatusCounts(counts, { styler: plain })).toBe(
      "TODO:1 NEEDS_REVIEW:3 DONE:2 EXTRA:1",
    );
    expect(
      formatStatusCounts(counts, {
        styler: plain,
        pair: (s, n) => `${n} ${s}`,
        separator: ", ",
      }),
    ).toBe("1 TODO, 3 NEEDS_REVIEW, 2 DONE, 1 EXTRA");
    expect(formatStatusCounts({}, { styler: plain })).toBe("");
    const out = formatStatusCounts({ TODO: 1, DONE: 1 }, { styler: colored });
    expect(hasAnsi(out)).toBe(true);
    expect(stripAnsi(out)).toBe("TODO:1 DONE:1");
  });

  it("honours NO_COLOR even when colour is requested", () => {
    const noColor = createStyler({ color: true, env: { NO_COLOR: "1" } });
    expect(hasAnsi(formatStatusCounts({ TODO: 1 }, { styler: noColor }))).toBe(false);
    expect(hasAnsi(statusColor("BLOCKED", "x", noColor))).toBe(false);
  });
});
