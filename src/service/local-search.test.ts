import { describe, expect, it } from "vitest";
import { clipSnippet, LOCAL_SNIPPET_MAX_CHARS, searchLocalContext } from "./local-search.js";

describe("searchLocalContext", () => {
  it("ranks title hits above body hits and respects limit", () => {
    const hits = searchLocalContext(
      "auth token",
      [
        { source: "task", ref: "t1", title: "Setup DB", text: "Store auth token hash in table." },
        { source: "document", ref: "auth", title: "Auth Token Flow", text: "Uses auth token." },
        { source: "skill", ref: "be:lint", title: "Lint", text: "Run biome check." },
      ],
      2,
    );
    expect(hits).toHaveLength(2);
    expect(hits[0]?.ref).toBe("auth");
    expect(hits[1]?.ref).toBe("t1");
  });

  it("returns empty array for punctuation-only query", () => {
    expect(
      searchLocalContext("---", [{ source: "document", ref: "a", title: "A", text: "hello" }], 5),
    ).toEqual([]);
  });

  // LOCAL_SNIPPET_MAX_CHARS is a hard cap: leading/trailing "…" markers count toward it.
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `lorem${i}`).join(" ");

  it("keeps snippets within 280 chars (ellipsis included) around a deep match", () => {
    const text = `${filler(400)} the rotationkey lives here ${filler(400)}`;
    const [hit] = searchLocalContext(
      "rotationkey",
      [{ source: "document", ref: "d", title: "Doc", text }],
      5,
    );
    expect(LOCAL_SNIPPET_MAX_CHARS).toBe(280);
    expect(hit?.snippet.length).toBeLessThanOrEqual(LOCAL_SNIPPET_MAX_CHARS);
    expect(hit?.snippet).toContain("rotationkey");
    expect(hit?.snippet.startsWith("…")).toBe(true);
    expect(hit?.snippet.endsWith("…")).toBe(true);
    // Cuts land on word boundaries: every inner word is a whole filler token.
    const inner = (hit?.snippet ?? "").slice(1, -1).split(" ");
    for (const w of inner) expect(w).toMatch(/^(lorem\d+|the|rotationkey|lives|here)$/);
  });

  it("returns short text unchanged and windows matches near the start or end", () => {
    const [short] = searchLocalContext(
      "alpha",
      [{ source: "task", ref: "t", title: "T", text: "  alpha\n beta  " }],
      1,
    );
    expect(short?.snippet).toBe("alpha beta");

    const head = clipSnippet(`needle ${filler(200)}`, 0, 6);
    expect(head.startsWith("needle")).toBe(true);
    expect(head.endsWith("…")).toBe(true);
    expect(head.length).toBeLessThanOrEqual(LOCAL_SNIPPET_MAX_CHARS);

    const tailText = `${filler(200)} needle`;
    const tail = clipSnippet(tailText, tailText.indexOf("needle"), 6);
    expect(tail.startsWith("…")).toBe(true);
    expect(tail.endsWith("needle")).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(LOCAL_SNIPPET_MAX_CHARS);
    // Budget is used fully even when the match sits at the very end.
    expect(tail.length).toBeGreaterThan(LOCAL_SNIPPET_MAX_CHARS - 30);
  });

  it("never splits surrogate pairs at either cut", () => {
    const emoji = "\u{1F600}".repeat(400);
    for (const [pre, max] of [
      ["", 279],
      ["", 280],
      ["x", 279],
      ["x", 280],
    ] as const) {
      const text = `${pre}${emoji}needle${emoji}`;
      const out = clipSnippet(text, text.indexOf("needle"), 6, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out).toContain("needle");
      expect(out).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
  });

  it("falls back to the text head when only the title matches", () => {
    const [hit] = searchLocalContext(
      "deploy",
      [{ source: "document", ref: "d", title: "Deploy", text: filler(200) }],
      1,
    );
    expect(hit?.snippet.startsWith("lorem0 ")).toBe(true);
    expect(hit?.snippet.length).toBeLessThanOrEqual(LOCAL_SNIPPET_MAX_CHARS);
  });
});
