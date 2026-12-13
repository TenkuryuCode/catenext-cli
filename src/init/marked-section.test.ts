import { describe, expect, it } from "vitest";
import { ConfigError } from "../core/config.js";
import {
  appendSection,
  cutSection,
  locateSection,
  removeMarkedSection,
  scanLines,
  upsertMarkedSection,
} from "./marked-section.js";

const S = "<!-- x:start -->";
const E = "<!-- x:end -->";
const BLOCK = `${S}\nbody\n${E}`;

describe("managed sections", () => {
  it.each(["", "\n", "# A\n", "# A", "# A\n\n", "# A\r\n\r\ntext\r\n", "# A\r\ntext", "﻿# A\n"])(
    "appending and removing a block gives back the exact bytes of %j",
    (source) => {
      const added = appendSection(source, BLOCK);
      expect(added.startsWith(source)).toBe(true);
      if (source.includes("\r\n")) expect(added.replace(/\r\n/g, "")).not.toContain("\n");
      const found = locateSection(added, S, E);
      if (found.state !== "found") throw new Error(found.state);
      expect(cutSection(added, found)).toBe(source);
    },
  );

  it("ignores markers in prose and code fences, also next to a real block", () => {
    const docs = `Use ${S} like this:\n\n\`\`\`html\n${S}\n${E}\n\`\`\`\n`;
    expect(locateSection(docs, S, E)).toEqual({ state: "absent" });
    const both = appendSection(docs, BLOCK);
    const found = locateSection(both, S, E);
    expect(found).toMatchObject({ state: "found", from: both.lastIndexOf(S) });
  });

  it.each([
    ["start without end", `a\n${S}\nuser text\n`],
    ["end without start", `a\n${E}\nuser text\n`],
    ["end before start", `${E}\nuser text\n${S}\n`],
    ["duplicate blocks", `${BLOCK}\nuser text\n${BLOCK}\n`],
    ["nested start", `${S}\n${S}\nbody\n${E}\n`],
  ])("refuses broken markers: %s", (_name, source) => {
    expect(locateSection(source, S, E).state).toBe("broken");
    expect(() => upsertMarkedSection(source, S, E, BLOCK, "# F.md")).toThrow(ConfigError);
    expect(removeMarkedSection(source, S, E, "# F.md")).toBe(source);
  });

  it("reports a code fence that is never closed and still finds a block after it", () => {
    const source = `\`\`\`\ncode\n\n${BLOCK}\n`;
    expect(scanLines(source).openFence).toBe(true);
    expect(locateSection(source, S, E).state).toBe("found");
  });
});
