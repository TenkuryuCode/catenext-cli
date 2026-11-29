import { describe, expect, it } from "vitest";
import { isWithin, pathKey, posixRelative, relativeKey, samePath, toPosix } from "./paths.js";

const win = { platform: "win32" as const };
const realpath = (p: string): string => {
  if (/missing/i.test(p)) throw new Error("ENOENT");
  return p.replace(/raihan~1/i, "Raihan Prasetia");
};
const identity = (p: string): string => p;

describe("toPosix", () => {
  it.each([
    ["a\\b\\c", "a/b/c"],
    ["a/b\\c", "a/b/c"],
    ["C:\\x\\y", "C:/x/y"],
  ])("%s -> %s", (input, out) => expect(toPosix(input)).toBe(out));
});

describe("pathKey win32", () => {
  it.each([
    ["mixed slashes", "C:/Users/me\\repo", "c:\\users\\me\\repo"],
    ["drive-letter case", "c:\\Users\\Me\\Repo", "c:\\users\\me\\repo"],
    ["trailing separators", "C:\\Users\\me\\repo\\\\", "c:\\users\\me\\repo"],
    ["extended prefix", "\\\\?\\C:\\Users\\me", "c:\\users\\me"],
    ["dot segments", "C:\\Users\\x\\..\\me", "c:\\users\\me"],
  ])("%s", (_name, input, key) => {
    expect(pathKey(input, { ...win, realpath: identity })).toBe(key);
  });

  it("matches 8.3 short name with long form via injected realpath", () => {
    const opts = { ...win, realpath };
    expect(pathKey("C:\\Users\\RAIHAN~1\\repo", opts)).toBe(
      pathKey("c:/users/raihan prasetia/REPO/", opts),
    );
    expect(samePath("C:\\Users\\RAIHAN~1\\repo", "C:\\Users\\Raihan Prasetia\\repo", opts)).toBe(
      true,
    );
  });

  it("falls back to string normalize when path is missing", () => {
    expect(pathKey("C:\\Missing\\Dir\\", { ...win, realpath })).toBe("c:\\missing\\dir");
  });
});

describe("pathKey posix", () => {
  it("is case-sensitive", () => {
    expect(samePath("/a/B", "/a/b", { platform: "linux", realpath: identity })).toBe(false);
    expect(pathKey("/a//b/", { platform: "linux", realpath: identity })).toBe("/a/b");
  });
});

describe("isWithin", () => {
  const opts = { ...win, realpath: identity };
  it.each([
    ["C:\\Repo\\src", "c:/repo", true],
    ["C:\\repo", "C:\\REPO\\", true],
    ["C:\\repo2", "C:\\repo", false],
    ["D:\\repo\\a", "C:\\repo", false],
    ["C:\\repo\\..\\x", "C:\\repo", false],
  ])("%s in %s -> %s", (child, parent, expected) => {
    expect(isWithin(child, parent, opts)).toBe(expected);
  });
});

describe("posixRelative / relativeKey", () => {
  it("emits POSIX separators on win32", () => {
    expect(posixRelative("C:\\repo", "C:\\repo\\apps\\cli", win)).toBe("apps/cli");
  });
  it("folds case and strips ./ on win32 only", () => {
    expect(relativeKey(".\\Apps\\CLI\\", win)).toBe("apps/cli");
    expect(relativeKey("./Apps/CLI", { platform: "linux" })).toBe("Apps/CLI");
  });
});
