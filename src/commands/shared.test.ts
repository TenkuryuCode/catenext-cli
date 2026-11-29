import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { parseKeys, trySetRawMode } from "./shared.js";

describe("parseKeys", () => {
  it("maps CR, LF and CRLF to a single Enter", () => {
    expect(parseKeys("\r")).toEqual(["\n"]);
    expect(parseKeys("\r\n")).toEqual(["\n"]);
    expect(parseKeys("\n")).toEqual(["\n"]);
    expect(parseKeys("\r\r\n")).toEqual(["\n", "\n"]);
  });

  it("maps Ctrl-C to q and splits chunked multi-key input", () => {
    expect(parseKeys("\u0003")).toEqual(["q"]);
    expect(parseKeys("av\r")).toEqual(["a", "v", "\n"]);
  });

  it("drops escape sequences", () => {
    expect(parseKeys("\u001b[A")).toEqual([]);
    expect(parseKeys("\u001b[1;5Cq")).toEqual(["q"]);
    expect(parseKeys("\u001bOP")).toEqual([]);
  });
});

describe("trySetRawMode", () => {
  it("returns false when setRawMode is unavailable", () => {
    const input = new EventEmitter() as unknown as NodeJS.ReadStream;
    expect(trySetRawMode(input, true)).toBe(false);
  });

  it("returns false instead of throwing when setRawMode throws", () => {
    const input = {
      setRawMode() {
        throw new Error("EIO");
      },
    } as unknown as NodeJS.ReadStream;
    expect(trySetRawMode(input, true)).toBe(false);
  });

  it("returns true when setRawMode works", () => {
    const calls: boolean[] = [];
    const input = { setRawMode: (m: boolean) => calls.push(m) } as unknown as NodeJS.ReadStream;
    expect(trySetRawMode(input, true)).toBe(true);
    expect(calls).toEqual([true]);
  });
});
