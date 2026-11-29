import { existsSync } from "node:fs";
import { lstat, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  accountPrincipal,
  broadPrincipals,
  checkpointWalAndClose,
  decodeIcaclsOutput,
  hardenWin32Acl,
  inspectWin32Acl,
  openDatabaseAt,
  parseIcaclsOutput,
  parseSddlDacl,
  parseWhoamiOutput,
  resolveIcaclsPath,
  resolveSystem32Exe,
  type WinAccount,
  type WinAclProbe,
  win32AclRemediation,
} from "./open.js";

// Synthetic fixtures only: no real account names or SIDs.
const TARGET = "C:\\src\\repo\\.catenext\\catenext.sqlite";
const ACCOUNT = { name: "dev", domain: "EXAMPLE-PC", computer: "EXAMPLE-PC" };

/** Format ACE lines the way icacls does: target, space, then aligned continuation lines. */
function listing(target: string, aces: string[]): string {
  const pad = " ".repeat(target.length + 1);
  const [head, ...rest] = aces;
  return [
    `${target} ${head}`,
    ...rest.map((ace) => `${pad}${ace}`),
    "",
    "Successfully processed 1 files; Failed processing 0 files",
    "",
  ].join("\r\n");
}

const INHERITED_BROAD = [
  "NT AUTHORITY\\SYSTEM:(I)(F)",
  "BUILTIN\\Administrators:(I)(F)",
  "EXAMPLE-PC\\dev:(I)(F)",
  "NT AUTHORITY\\Authenticated Users:(I)(M)",
  "BUILTIN\\Users:(I)(RX)",
];
const HARDENED = ["EXAMPLE-PC\\dev:(F)", "NT AUTHORITY\\SYSTEM:(F)"];

function fakeProbe(output: (target: string) => string | Error) {
  const calls: string[][] = [];
  const warnings: string[] = [];
  const probe: WinAclProbe = {
    icacls(args) {
      calls.push([...args]);
      const out = output(args[0] ?? "");
      if (out instanceof Error) throw out;
      return out;
    },
    currentUser: () => ACCOUNT,
    warn: (message) => warnings.push(message),
  };
  return { probe, calls, warnings };
}

describe("icacls parsing", () => {
  it("parses inherited ACEs and flags principals beyond user/SYSTEM/Administrators", () => {
    const aces = parseIcaclsOutput(listing(TARGET, INHERITED_BROAD), TARGET);
    expect(aces).toHaveLength(5);
    expect(aces?.[3]).toEqual({
      principal: "NT AUTHORITY\\Authenticated Users",
      flags: ["I"],
      rights: ["M"],
    });
    expect(broadPrincipals(aces ?? [], "file", ACCOUNT)).toEqual([
      { principal: "NT AUTHORITY\\Authenticated Users", write: true },
      { principal: "BUILTIN\\Users", write: false },
    ]);
  });

  it("treats a hardened owner-only listing as ok", () => {
    const aces = parseIcaclsOutput(listing(TARGET, HARDENED), TARGET) ?? [];
    expect(broadPrincipals(aces, "file", ACCOUNT)).toEqual([]);
  });

  it("handles specific rights, DENY, inherit-only and directory inheritance", () => {
    const dir = "C:\\src\\repo\\.catenext";
    const aces =
      parseIcaclsOutput(
        listing(dir, [
          "EXAMPLE-PC\\dev:(OI)(CI)(F)",
          "Everyone:(DENY)(W)",
          "CREATOR OWNER:(OI)(CI)(IO)(F)",
          "BUILTIN\\Users:(CI)(RX)",
          "BUILTIN\\Guests:(OI)(CI)(RX)",
          "EXAMPLE-PC\\other:(S,WD,AD)",
        ]),
        dir,
      ) ?? [];
    expect(aces.find((ace) => ace.principal === "EXAMPLE-PC\\other")?.rights).toEqual([
      "S",
      "WD",
      "AD",
    ]);
    // Users only gets read on subfolders; Guests' read is inherited by new files.
    expect(broadPrincipals(aces, "directory", ACCOUNT)).toEqual([
      { principal: "BUILTIN\\Guests", write: false },
      { principal: "EXAMPLE-PC\\other", write: true },
    ]);
    // Inherit-only ACEs do not apply to a file itself.
    expect(
      broadPrincipals(
        [{ principal: "BUILTIN\\Users", flags: ["IO"], rights: ["F"] }],
        "file",
        null,
      ),
    ).toEqual([]);
  });

  it("falls back to the continuation indent and rejects unrelated output", () => {
    const shortName = "catenext.sqlite";
    const aces = parseIcaclsOutput(listing(TARGET, HARDENED), shortName);
    expect(aces?.map((ace) => ace.principal)).toEqual(["EXAMPLE-PC\\dev", "NT AUTHORITY\\SYSTEM"]);
    expect(parseIcaclsOutput("", TARGET)).toBeNull();
    expect(parseIcaclsOutput("Access is denied.\r\n", TARGET)).toBeNull();
    expect(parseIcaclsOutput(`${TARGET} garbage here\r\n`, TARGET)).toBeNull();
  });

  it("decodes UTF-16LE and UTF-8 icacls output", () => {
    const text = listing(TARGET, HARDENED);
    expect(decodeIcaclsOutput(Buffer.from(`\uFEFF${text}`, "utf16le"))).toBe(text);
    expect(decodeIcaclsOutput(Buffer.from(text, "utf8"))).toBe(text);
  });

  it("resolves icacls only from a local %SystemRoot%", () => {
    expect(resolveIcaclsPath({ SystemRoot: "C:\\Windows" })).toBe(
      "C:\\Windows\\System32\\icacls.exe",
    );
    expect(() => resolveIcaclsPath({})).toThrow(/SystemRoot/);
    expect(() => resolveIcaclsPath({ SystemRoot: "\\\\evil\\share" })).toThrow(/SystemRoot/);
    expect(() => resolveIcaclsPath({ SystemRoot: "Windows" })).toThrow(/SystemRoot/);
    expect(resolveSystem32Exe("whoami.exe", { SystemRoot: "C:\\Windows" })).toBe(
      "C:\\Windows\\System32\\whoami.exe",
    );
    expect(() => resolveSystem32Exe("whoami.exe", { SystemRoot: "\\\\evil\\share" })).toThrow();
  });

  it("emits an exact cmd.exe remediation command", () => {
    expect(win32AclRemediation(TARGET, "file")).toBe(
      `icacls "${TARGET}" /inheritance:r /grant:r "%USERDOMAIN%\\%USERNAME%:(F)" "*S-1-5-18:(F)"`,
    );
    expect(win32AclRemediation("C:\\d", "directory")).toContain(":(OI)(CI)(F)");
  });
});

describe("win32 ACL probe", () => {
  it("reports broad, ok and unknown without throwing", () => {
    expect(
      inspectWin32Acl(TARGET, "file", fakeProbe(() => listing(TARGET, HARDENED)).probe),
    ).toEqual({ status: "ok" });
    expect(
      inspectWin32Acl(TARGET, "file", fakeProbe(() => listing(TARGET, INHERITED_BROAD)).probe)
        .status,
    ).toBe("broad");
    expect(inspectWin32Acl(TARGET, "file", fakeProbe(() => new Error("timeout")).probe)).toEqual({
      status: "unknown",
      reason: "probe_failed",
    });
    expect(inspectWin32Acl(TARGET, "file", fakeProbe(() => "noise").probe)).toEqual({
      status: "unknown",
      reason: "unparseable",
    });
  });

  it("hardens with inheritance removed and user + SYSTEM full control", () => {
    const { probe, calls, warnings } = fakeProbe(() => "processed file");
    expect(hardenWin32Acl(TARGET, probe)).toBe(true);
    expect(calls).toEqual([
      [TARGET, "/inheritance:r", "/grant:r", "EXAMPLE-PC\\dev:(F)", "*S-1-5-18:(F)"],
    ]);
    expect(warnings).toEqual([]);
  });

  it("warns instead of throwing when hardening fails or the account is unsafe", () => {
    const failing = fakeProbe(() => new Error("Access is denied"));
    expect(hardenWin32Acl(TARGET, failing.probe)).toBe(false);
    expect(failing.warnings).toEqual([expect.stringContaining("catenext doctor")]);

    const odd = fakeProbe(() => "processed file");
    odd.probe.currentUser = () => ({ name: "a:b" });
    expect(hardenWin32Acl(TARGET, odd.probe)).toBe(false);
    expect(odd.calls).toEqual([]);
    expect(odd.warnings).toEqual([expect.stringContaining("current Windows account")]);
  });
});

// Made-up SIDs and account names only.
const USER_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const OTHER_SID = "S-1-5-21-1111111111-2222222222-3333333333-1002";
const SPACED = { name: "Dev User", domain: "EXAMPLE-PC", computer: "EXAMPLE-PC" };

function sidProbe(opts: {
  listing: (target: string) => string | Error;
  sddl?: (target: string) => string | Error;
  account: WinAccount | null;
}) {
  const calls = { icacls: 0, sddl: 0, currentUser: 0 };
  const probe: WinAclProbe = {
    icacls(args) {
      calls.icacls++;
      const out = opts.listing(args[0] ?? "");
      if (out instanceof Error) throw out;
      return out;
    },
    currentUser() {
      calls.currentUser++;
      return opts.account;
    },
    warn: () => undefined,
  };
  const sddl = opts.sddl;
  if (sddl) {
    probe.sddl = (target) => {
      calls.sddl++;
      const out = sddl(target);
      if (out instanceof Error) throw out;
      return out;
    };
  }
  return { probe, calls };
}

describe("principals with spaces, service accounts, SIDs and localized names", () => {
  it("keeps principal names with spaces intact and matches the current user by name", () => {
    const aces =
      parseIcaclsOutput(
        listing(TARGET, [
          "EXAMPLE-PC\\Dev User:(F)",
          "NT AUTHORITY\\SYSTEM:(F)",
          "EXAMPLE-PC\\Build Agent Svc:(I)(M)",
        ]),
        TARGET,
      ) ?? [];
    expect(aces.map((ace) => ace.principal)).toEqual([
      "EXAMPLE-PC\\Dev User",
      "NT AUTHORITY\\SYSTEM",
      "EXAMPLE-PC\\Build Agent Svc",
    ]);
    expect(broadPrincipals(aces, "file", SPACED)).toEqual([
      { principal: "EXAMPLE-PC\\Build Agent Svc", write: true },
    ]);
  });

  it("parses whoami /user /groups CSV (quoted names, spaces, localized groups)", () => {
    const out = [
      `"example-pc\\dev user","${USER_SID}"`,
      "",
      '"Jeder","Bekannte Gruppe","S-1-1-0","Verbindlich"',
      '"VORDEFINIERT\\Administratoren","Alias","S-1-5-32-544","Nur Verweigern"',
      '"VORDEFINIERT\\Benutzer","Alias","S-1-5-32-545","Verbindlich"',
      '"Odd ""Quoted"" Group","Alias","not-a-sid","x"',
    ].join("\r\n");
    expect(parseWhoamiOutput(out)).toEqual({
      name: "dev user",
      domain: "example-pc",
      sid: USER_SID,
      groups: [
        { name: "Jeder", sid: "S-1-1-0" },
        { name: "VORDEFINIERT\\Administratoren", sid: "S-1-5-32-544" },
        { name: "VORDEFINIERT\\Benutzer", sid: "S-1-5-32-545" },
      ],
    });
    expect(parseWhoamiOutput("ERROR: access denied")).toBeNull();
    expect(parseWhoamiOutput('"x","not-a-sid"')).toBeNull();
  });

  it("hardens a service-account user by SID, never by display name", () => {
    const service: WinAccount = {
      name: "NETWORK SERVICE",
      domain: "NT AUTHORITY",
      sid: "S-1-5-20",
    };
    const { probe, calls } = fakeProbe(() => "processed file");
    probe.currentUser = () => service;
    expect(accountPrincipal(service)).toBe("*S-1-5-20");
    expect(hardenWin32Acl(TARGET, probe)).toBe(true);
    expect(calls).toEqual([
      [TARGET, "/inheritance:r", "/grant:r", "*S-1-5-20:(F)", "*S-1-5-18:(F)"],
    ]);
    // A service-account DACL hardened by SID is ok even though %USERNAME% would differ.
    const { probe: inspect } = sidProbe({
      listing: (t) => listing(t, ["NT AUTHORITY\\NETWORK SERVICE:(F)", "NT AUTHORITY\\SYSTEM:(F)"]),
      sddl: () => "catenext.sqlite\r\nD:PAI(A;;FA;;;NS)(A;;FA;;;SY)\r\n",
      account: service,
    });
    expect(inspectWin32Acl(TARGET, "file", inspect)).toEqual({ status: "ok" });
  });

  it("compares by SID: same SID under another display name is ok, another SID is broad", () => {
    const account: WinAccount = { name: "dev", domain: "EXAMPLE-PC", sid: USER_SID };
    const { probe } = sidProbe({
      // The listing shows a different (e.g. renamed or full) name for the same SID.
      listing: (t) =>
        listing(t, [
          "EXAMPLE-PC\\Dev User:(F)",
          "NT AUTHORITY\\SYSTEM:(F)",
          "EXAMPLE-PC\\Other Person:(I)(F)",
        ]),
      sddl: () =>
        `catenext.sqlite\r\nD:AI(A;;FA;;;${USER_SID})(A;;FA;;;SY)(A;ID;FA;;;${OTHER_SID})\r\n`,
      account,
    });
    const report = inspectWin32Acl(TARGET, "file", probe);
    expect(report).toEqual({
      status: "broad",
      principals: [{ principal: "EXAMPLE-PC\\Other Person", write: true }],
      user: `*${USER_SID}`,
    });
    // A display name equal to the user's but with a foreign SID is NOT the current user.
    const spoof = sidProbe({
      listing: (t) => listing(t, ["EXAMPLE-PC\\dev:(F)"]),
      sddl: () => `x\r\nD:P(A;;FA;;;${OTHER_SID})\r\n`,
      account,
    });
    expect(inspectWin32Acl(TARGET, "file", spoof.probe).status).toBe("broad");
    expect(win32AclRemediation(TARGET, "file", `*${USER_SID}`)).toBe(
      `icacls "${TARGET}" /inheritance:r /grant:r "*${USER_SID}:(F)" "*S-1-5-18:(F)"`,
    );
    // Anything but a SID falls back to the environment form.
    expect(win32AclRemediation(TARGET, "file", 'evil" & calc')).toContain("%USERDOMAIN%");
  });

  it("classifies localized well-known names by SID (SDDL) and keeps the localized label", () => {
    const account: WinAccount = { name: "dev", domain: "EXAMPLE-PC", sid: USER_SID };
    const { probe } = sidProbe({
      listing: (t) =>
        listing(t, [
          "NT-AUTORITÄT\\SYSTEM:(I)(F)",
          "VORDEFINIERT\\Administratoren:(I)(F)",
          "EXAMPLE-PC\\dev:(I)(F)",
          "NT-AUTORITÄT\\Authentifizierte Benutzer:(I)(M)",
          "VORDEFINIERT\\Benutzer:(I)(RX)",
        ]),
      sddl: () =>
        `catenext.sqlite\r\nD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${USER_SID})(A;ID;0x1301bf;;;AU)(A;ID;0x1200a9;;;BU)\r\n`,
      account,
    });
    expect(inspectWin32Acl(TARGET, "file", probe)).toMatchObject({
      status: "broad",
      principals: [
        { principal: "NT-AUTORITÄT\\Authentifizierte Benutzer", write: true },
        { principal: "VORDEFINIERT\\Benutzer", write: false },
      ],
    });
  });

  it("resolves localized group names via whoami groups when SDDL is unavailable", () => {
    const account: WinAccount = {
      name: "dev",
      domain: "EXAMPLE-PC",
      sid: USER_SID,
      groups: [{ name: "VORDEFINIERT\\Administratoren", sid: "S-1-5-32-544" }],
    };
    const aces =
      parseIcaclsOutput(
        listing(TARGET, [
          "EXAMPLE-PC\\dev:(F)",
          "VORDEFINIERT\\Administratoren:(F)",
          "*S-1-5-18:(F)",
          "VORDEFINIERT\\Unbekannt:(R)",
        ]),
        TARGET,
      ) ?? [];
    // Unknown localized names are reported (never silently allowed).
    expect(broadPrincipals(aces, "file", account)).toEqual([
      { principal: "VORDEFINIERT\\Unbekannt", write: false },
    ]);
  });

  it("parses SDDL rights, deny and inherit-only flags conservatively", () => {
    const aces =
      parseSddlDacl(
        "D:PAI(D;;FA;;;WD)(A;OICIIO;FA;;;CO)(A;;0x1200a9;;;BU)(A;;FRFW;;;IU)(A;;KA;;;AN)(AU;SA;FA;;;WD)S:AI(AU;SA;FA;;;WD)",
      ) ?? [];
    expect(aces.map((ace) => [ace.sid, ace.flags, ace.write])).toEqual([
      ["S-1-1-0", ["DENY"], true],
      ["S-1-3-0", ["OI", "CI", "IO"], true],
      ["S-1-5-32-545", [], false],
      ["S-1-5-4", [], true],
      ["S-1-5-7", [], true],
    ]);
    expect(parseSddlDacl("catenext.sqlite\r\n")).toBeNull();
    expect(parseSddlDacl("D:\\path(1)\\x\r\n")).toBeNull();
  });

  it("falls back to SDDL when the listing fails, and to the listing when SDDL fails", () => {
    const account: WinAccount = { name: "dev", domain: "EXAMPLE-PC", sid: USER_SID };
    const noListing = sidProbe({
      listing: () => new Error("timeout"),
      sddl: () => `x\r\nD:P(A;;FA;;;${USER_SID})(A;;FA;;;SY)(A;;FR;;;BU)\r\n`,
      account,
    });
    expect(inspectWin32Acl(TARGET, "file", noListing.probe)).toMatchObject({
      status: "broad",
      principals: [{ principal: "BUILTIN\\Users", write: false }],
    });
    const noSddl = sidProbe({
      listing: (t) => listing(t, HARDENED),
      sddl: () => new Error("save failed"),
      account: ACCOUNT,
    });
    expect(inspectWin32Acl(TARGET, "file", noSddl.probe)).toEqual({ status: "ok" });
    const neither = sidProbe({
      listing: () => new Error("x"),
      sddl: () => new Error("y"),
      account,
    });
    expect(inspectWin32Acl(TARGET, "file", neither.probe)).toEqual({
      status: "unknown",
      reason: "probe_failed",
    });
  });
});

describe("openDatabaseAt state permissions", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-open-")));
    file = join(dir, "catenext.sqlite");
  });
  afterEach(async () => {
    await rmTemp(dir);
  });

  it("hardens the ACL of a newly created database and its sidecars on win32 only once", () => {
    const { probe, calls, warnings } = fakeProbe(() => "processed file");
    const db = openDatabaseAt(file, { platform: "win32", aclProbe: probe });
    const hardened = calls.map((args) => args[0]);
    expect(hardened).toContain(file);
    for (const suffix of ["-wal", "-shm"]) {
      expect(hardened.includes(file + suffix)).toBe(existsSync(file + suffix));
    }
    expect(calls.every((args) => args[1] === "/inheritance:r")).toBe(true);
    checkpointWalAndClose(db);

    calls.length = 0;
    checkpointWalAndClose(openDatabaseAt(file, { platform: "win32", aclProbe: probe }));
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("never spawns icacls, icacls /save or whoami when reopening an existing database", () => {
    const { probe, calls } = sidProbe({
      listing: () => "processed file",
      sddl: () => "D:P(A;;FA;;;SY)",
      account: { name: "dev", sid: USER_SID },
    });
    checkpointWalAndClose(openDatabaseAt(file, { platform: "win32", aclProbe: probe }));
    expect(calls.icacls).toBeGreaterThan(0);
    expect(calls.currentUser).toBeGreaterThan(0);
    expect(calls.sddl).toBe(0);

    for (const key of ["icacls", "sddl", "currentUser"] as const) calls[key] = 0;
    checkpointWalAndClose(openDatabaseAt(file, { platform: "win32", aclProbe: probe }));
    checkpointWalAndClose(
      openDatabaseAt(file, { platform: "win32", aclProbe: probe, readOnly: true }),
    );
    expect(calls).toEqual({ icacls: 0, sddl: 0, currentUser: 0 });
  });

  it("still opens the database and only warns when win32 hardening fails", () => {
    const { probe, warnings } = fakeProbe(() => new Error("icacls timed out"));
    const db = openDatabaseAt(file, { platform: "win32", aclProbe: probe });
    expect(db.prepare("SELECT 1 AS one").get()).toEqual({ one: 1 });
    checkpointWalAndClose(db);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")(
    "keeps POSIX chmod 0600 and never probes ACLs",
    async () => {
      const { probe, calls } = fakeProbe(() => "processed file");
      checkpointWalAndClose(openDatabaseAt(file, { platform: "linux", aclProbe: probe }));
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      expect(calls).toEqual([]);
    },
  );
});
