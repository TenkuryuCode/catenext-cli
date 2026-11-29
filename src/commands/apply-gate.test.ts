import { describe, expect, it, vi } from "vitest";
import { decideApply, editActions } from "./apply-gate.js";

describe("decideApply", () => {
  it("--yes applies without asking, even without a TTY", async () => {
    const ask = vi.fn(async () => false);
    expect(await decideApply({ yes: true, isTTY: false, ask })).toBe("apply");
    expect(ask).not.toHaveBeenCalled();
  });

  it("non-TTY without --yes never applies and never asks", async () => {
    const ask = vi.fn(async () => true);
    expect(await decideApply({ isTTY: false, ask })).toBe("needs-yes");
    expect(ask).not.toHaveBeenCalled();
  });

  it("TTY asks and honours the answer", async () => {
    expect(await decideApply({ isTTY: true, ask: async () => true })).toBe("apply");
    expect(await decideApply({ isTTY: true, ask: async () => false })).toBe("declined");
  });
});

describe("editActions", () => {
  it("classifies create, update and delete", () => {
    expect(
      editActions([
        { path: "a", before: null, after: "x" },
        { path: "b", before: "x", after: "y" },
        { path: "c", before: "x", after: null },
      ]),
    ).toEqual([
      { path: "a", action: "create" },
      { path: "b", action: "update" },
      { path: "c", action: "delete" },
    ]);
  });
});
