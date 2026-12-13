import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, win32 as winPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runSchemaMigrations } from "./migrate.js";

/**
 * Windows ACL hardening/inspection for Catenext state files (POSIX keeps chmod 0600).
 *
 * Policy: Catenext only rewrites the DACL of files it creates itself (new SQLite state and
 * its sidecars at creation time, backups, safety backups, restore staging). The DACL becomes
 * protected (inheritance removed) with full control for the current user and SYSTEM only.
 * Existing files and directories are never rewritten; `verify` / `doctor` report broad ACLs
 * with the exact `icacls` command for the human to run. Hardening failure only warns.
 *
 * Identity: the current account comes from `whoami /user /groups` (SID + the localized names
 * icacls prints), not from %USERNAME%, so service accounts (e.g. a CI runner service) and names
 * with spaces resolve correctly. Principals are compared by SID whenever one is known: the DACL
 * is read as SDDL (`icacls /save`, locale-independent) and display names come from the listing.
 * Opening an existing database never spawns icacls or whoami.
 */
export interface WinAclProbe {
  /** Run `%SystemRoot%\System32\icacls.exe` with `args`; return stdout or throw. */
  icacls(args: readonly string[]): string;
  /**
   * DACL of `target` as SDDL text (`icacls <target> /save`), or throw. Optional: without it
   * inspection classifies principals by name (with SID lookups from {@link currentUser}).
   */
  sddl?(target: string): string;
  /** Current account; null when unknown. */
  currentUser(): WinAccount | null;
  /** Non-fatal warning sink (stderr by default; never stdout, MCP uses stdio). */
  warn(message: string): void;
}

export interface WinPrincipal {
  /** Display name as Windows prints it (localized), e.g. `BUILTIN\Administrators`. */
  name: string;
  sid: string;
}

export interface WinAccount {
  name: string;
  domain?: string;
  computer?: string;
  /** Account SID (preferred for hardening and matching). */
  sid?: string;
  /** Groups of the current token (localized names + SIDs), used to resolve listing names. */
  groups?: readonly WinPrincipal[];
}

export interface StatePermissionOptions {
  /** Injectable platform (tests). Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Injectable win32 ACL probe (tests). Default spawns the real icacls. */
  aclProbe?: WinAclProbe;
}

let schemaUpgradeNotice: ((fromVersion: number, toVersion: number) => void) | null = null;

/**
 * Register how the user is told that a command migrated an existing database to a newer schema.
 * The CLI prints one line on stderr; library and MCP use stay silent unless they set it.
 */
export function setSchemaUpgradeNotice(
  notice: ((fromVersion: number, toVersion: number) => void) | null,
): void {
  schemaUpgradeNotice = notice;
}

export interface OpenDatabaseOptions extends StatePermissionOptions {
  readOnly?: boolean;
  /** Called after an existing database was migrated to a newer schema (not for a new file). */
  onMigrated?: (fromVersion: number, toVersion: number) => void;
}

export const ICACLS_TIMEOUT_MS = 5000;
const SYSTEM_SID = "*S-1-5-18";
const SID_PATTERN = /^S-1-\d{1,15}(?:-\d{1,10}){0,15}$/i;
/** Well-known SIDs that may hold access besides the current user. */
const ALLOWED_SIDS: ReadonlySet<string> = new Set([
  "S-1-5-18", // SYSTEM
  "S-1-5-32-544", // Administrators
  "S-1-3-4", // OWNER RIGHTS
  "S-1-3-0", // CREATOR OWNER
]);
/** English display names of {@link ALLOWED_SIDS} (lower-case), used when no SID is known. */
const ALLOWED_NAMES: ReadonlySet<string> = new Set([
  "nt authority\\system",
  "system",
  "builtin\\administrators",
  "administrators",
  "owner rights",
  "creator owner",
]);
/** SDDL SID aliases (locale-independent). Domain-relative aliases stay unresolved on purpose. */
const SDDL_SID_ALIASES: Readonly<Record<string, string>> = {
  SY: "S-1-5-18",
  BA: "S-1-5-32-544",
  BU: "S-1-5-32-545",
  BG: "S-1-5-32-546",
  PU: "S-1-5-32-547",
  AO: "S-1-5-32-548",
  SO: "S-1-5-32-549",
  PO: "S-1-5-32-550",
  BO: "S-1-5-32-551",
  RU: "S-1-5-32-554",
  RD: "S-1-5-32-555",
  NO: "S-1-5-32-556",
  AU: "S-1-5-11",
  WD: "S-1-1-0",
  CO: "S-1-3-0",
  CG: "S-1-3-1",
  OW: "S-1-3-4",
  LS: "S-1-5-19",
  NS: "S-1-5-20",
  IU: "S-1-5-4",
  NU: "S-1-5-2",
  SU: "S-1-5-6",
  AN: "S-1-5-7",
  PS: "S-1-5-10",
  RC: "S-1-5-12",
  AC: "S-1-15-2-1",
};
/** English labels for well-known SIDs, shown when the listing cannot supply a name. */
const WELL_KNOWN_LABELS: Readonly<Record<string, string>> = {
  "S-1-1-0": "Everyone",
  "S-1-5-11": "NT AUTHORITY\\Authenticated Users",
  "S-1-5-32-545": "BUILTIN\\Users",
  "S-1-5-32-546": "BUILTIN\\Guests",
  "S-1-5-4": "NT AUTHORITY\\INTERACTIVE",
  "S-1-5-19": "NT AUTHORITY\\LOCAL SERVICE",
  "S-1-5-20": "NT AUTHORITY\\NETWORK SERVICE",
  "S-1-5-7": "NT AUTHORITY\\ANONYMOUS LOGON",
};
const ACE_FLAGS: ReadonlySet<string> = new Set(["I", "OI", "CI", "IO", "NP", "DENY"]);
/** icacls simple and specific rights that allow changing data, metadata or the DACL. */
const WRITE_RIGHTS: ReadonlySet<string> = new Set([
  "F",
  "M",
  "W",
  "D",
  "DE",
  "DC",
  "WDAC",
  "WO",
  "GA",
  "GW",
  "WD",
  "AD",
  "WEA",
  "WA",
  "MA",
]);
/** SDDL access-right codes -> mask (file rights use the directory-service bit names). */
const SDDL_RIGHTS: Readonly<Record<string, number>> = {
  FA: 0x1f01ff,
  FR: 0x120089,
  FW: 0x120116,
  FX: 0x1200a0,
  GA: 0x10000000,
  GX: 0x20000000,
  GW: 0x40000000,
  GR: 0x80000000,
  SD: 0x10000,
  RC: 0x20000,
  WD: 0x40000,
  WO: 0x80000,
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100,
};
/** write data, append, write EA, delete child, write attributes, DELETE, WRITE_DAC,
 * WRITE_OWNER, MAXIMUM_ALLOWED, GENERIC_ALL, GENERIC_WRITE. */
const WRITE_MASK =
  0x2 |
  0x4 |
  0x10 |
  0x40 |
  0x100 |
  0x10000 |
  0x40000 |
  0x80000 |
  0x2000000 |
  0x10000000 |
  0x40000000;
// Windows account names may contain spaces, dots and hyphens but never these characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are rejected on purpose
const ACCOUNT_PART = /^[^\x00-\x1f"/\\[\]:;|=,+*?<>@]{1,256}$/;

/** Absolute `%SystemRoot%\System32\<exe>` (never a PATH lookup); throws unless a local drive. */
export function resolveSystem32Exe(exe: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  if (!root || !/^[A-Za-z]:\\[^\0]*$/.test(root)) {
    throw new Error(`SystemRoot is not a local absolute path; cannot locate ${exe}.`);
  }
  return winPath.join(root, "System32", exe);
}

/** Absolute icacls path from %SystemRoot% (never a PATH lookup); throws unless a local drive. */
export function resolveIcaclsPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveSystem32Exe("icacls.exe", env);
}

/** icacls may write UTF-16LE when redirected; otherwise decode as UTF-8. */
export function decodeIcaclsOutput(out: Buffer): string {
  const utf16 = out.length >= 2 && ((out[0] === 0xff && out[1] === 0xfe) || out[1] === 0);
  return (utf16 ? out.toString("utf16le") : out.toString("utf8")).replace(/^\uFEFF/, "");
}

function normalizeSid(value: string): string | null {
  const sid = value.trim().replace(/^\*/, "");
  return SID_PATTERN.test(sid) ? sid.toUpperCase() : null;
}

/** Minimal RFC 4180 line splitter for `whoami /fo csv` rows. */
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      fields.push(current);
      current = "";
    } else current += ch;
  }
  fields.push(current);
  return fields;
}

function splitAccountName(full: string): { name: string; domain?: string } {
  const slash = full.lastIndexOf("\\");
  if (slash <= 0) return { name: full };
  return { name: full.slice(slash + 1), domain: full.slice(0, slash) };
}

/**
 * Parse `whoami /user /groups /fo csv /nh`: a 2-field row is the user (name, SID); 4-field rows
 * are groups (name, type, SID, attributes). Header rows and noise are ignored (no SID field).
 */
export function parseWhoamiOutput(stdout: string): WinAccount | null {
  let user: WinPrincipal | null = null;
  const groups: WinPrincipal[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('"')) continue;
    const fields = splitCsvLine(line);
    if (fields.length === 2) {
      const sid = normalizeSid(fields[1] ?? "");
      if (sid && fields[0] && !user) user = { name: fields[0], sid };
    } else if (fields.length >= 4) {
      const sid = normalizeSid(fields[2] ?? "");
      if (sid && fields[0]) groups.push({ name: fields[0], sid });
    }
  }
  if (!user) return null;
  return { ...splitAccountName(user.name), sid: user.sid, groups };
}

function runSystem32(exe: string, args: readonly string[]): Buffer {
  return execFileSync(resolveSystem32Exe(exe), [...args], {
    shell: false,
    timeout: ICACLS_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function assertIcaclsTarget(target: string | undefined): string {
  // A target that looks like a switch would be parsed as an icacls option.
  if (!target || target.startsWith("/") || target.startsWith("-")) {
    throw new Error("Refusing icacls target that is not an absolute Windows path.");
  }
  return target;
}

function envAccount(): WinAccount | null {
  try {
    const name = userInfo().username;
    const domain = process.env.USERDOMAIN;
    const computer = process.env.COMPUTERNAME;
    return { name, ...(domain ? { domain } : {}), ...(computer ? { computer } : {}) };
  } catch {
    return null;
  }
}

let cachedAccount: WinAccount | null | undefined;

export const defaultWinAclProbe: WinAclProbe = {
  icacls(args) {
    assertIcaclsTarget(args[0]);
    return decodeIcaclsOutput(runSystem32("icacls.exe", args));
  },
  sddl(target) {
    assertIcaclsTarget(target);
    const dir = mkdtempSync(join(tmpdir(), "catenext-acl-"));
    try {
      const out = join(dir, "acl.txt");
      runSystem32("icacls.exe", [target, "/save", out]);
      return decodeIcaclsOutput(readFileSync(out));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  currentUser() {
    // One whoami per process; never on the database reopen path (callers only harden on create).
    if (cachedAccount !== undefined) return cachedAccount;
    let account: WinAccount | null = null;
    try {
      account = parseWhoamiOutput(
        decodeIcaclsOutput(runSystem32("whoami.exe", ["/user", "/groups", "/fo", "csv", "/nh"])),
      );
    } catch {
      account = null;
    }
    if (account) {
      const computer = process.env.COMPUTERNAME;
      if (computer) account.computer = computer;
    }
    cachedAccount = account ?? envAccount();
    return cachedAccount;
  },
  warn(message) {
    try {
      process.stderr.write(`catenext: warning: ${message}\n`);
    } catch {
      /* a warning must never fail the CLI */
    }
  },
};

/** icacls principal for grants: `*SID` when known (no name mapping), else `DOMAIN\name`. */
export function accountPrincipal(account: WinAccount | null): string | null {
  const sid = account?.sid ? normalizeSid(account.sid) : null;
  if (sid) return `*${sid}`;
  if (!account || !ACCOUNT_PART.test(account.name)) return null;
  if (account.domain && ACCOUNT_PART.test(account.domain)) {
    return `${account.domain}\\${account.name}`;
  }
  return account.name;
}

function nameMatchesAccount(principal: string, account: WinAccount | null): boolean {
  if (!account?.name) return false;
  const name = account.name.toLowerCase();
  const value = principal.toLowerCase();
  if (value === name) return true;
  return [account.domain, account.computer]
    .filter((part): part is string => Boolean(part))
    .some((part) => value === `${part.toLowerCase()}\\${name}`);
}

/** SID for a listing name: literal `*S-1-...`, the current user, or one of its groups. */
function resolveNameSid(principal: string, account: WinAccount | null): string | null {
  const literal = normalizeSid(principal);
  if (literal) return literal;
  if (!account) return null;
  const userSid = account.sid ? normalizeSid(account.sid) : null;
  if (userSid && nameMatchesAccount(principal, account)) return userSid;
  const lower = principal.toLowerCase();
  const group = account.groups?.find((entry) => entry.name.toLowerCase() === lower);
  return group ? normalizeSid(group.sid) : null;
}

/**
 * Whether an ACE principal is the current user, SYSTEM, Administrators, OWNER RIGHTS or
 * CREATOR OWNER. A known SID decides (locale-independent); names are only a fallback.
 */
function isAllowedPrincipal(
  principal: string,
  sid: string | undefined,
  account: WinAccount | null,
): boolean {
  const userSid = account?.sid ? normalizeSid(account.sid) : null;
  const resolved = sid ?? resolveNameSid(principal, account) ?? undefined;
  if (resolved) {
    if (ALLOWED_SIDS.has(resolved)) return true;
    // Without the user's SID a SID-only comparison is impossible; fall back to the name.
    if (userSid) return resolved === userSid;
  }
  return ALLOWED_NAMES.has(principal.toLowerCase()) || nameMatchesAccount(principal, account);
}

/**
 * Best-effort: protect `target` so only the current user and SYSTEM have access
 * (`icacls <target> /inheritance:r /grant:r *<user SID>:(F) *S-1-5-18:(F)`).
 * Returns false and warns (never throws) when hardening fails.
 */
export function hardenWin32Acl(target: string, probe: WinAclProbe = defaultWinAclProbe): boolean {
  if (probe === defaultWinAclProbe && process.env.CATENEXT_TEST_SKIP_WIN32_PROBES === "1") {
    return true;
  }
  const user = accountPrincipal(probe.currentUser());
  if (!user) {
    probe.warn(
      `Could not determine the current Windows account; state file ACL was not restricted: ${target}`,
    );
    return false;
  }
  try {
    probe.icacls([target, "/inheritance:r", "/grant:r", `${user}:(F)`, `${SYSTEM_SID}:(F)`]);
    return true;
  } catch {
    probe.warn(
      `Could not restrict the Windows ACL of a Catenext state file (run \`catenext doctor\`): ${target}`,
    );
    return false;
  }
}

export interface IcaclsAce {
  /** Display name from the listing, or the SID when only SDDL is known. */
  principal: string;
  /** SID when known (SDDL or a resolved name). */
  sid?: string;
  /** Inheritance / type flags (I, OI, CI, IO, NP, DENY). */
  flags: string[];
  /** Simple (F, M, RX, ...) or specific (WD, AD, WDAC, ...) rights. */
  rights: string[];
  /** SDDL only: whether the access mask allows any write/delete/DACL change. */
  write?: boolean;
}

const ACE_LINE = /^(.+?):((?:\([A-Za-z,]+\))+)\s*$/;

function parseAce(text: string): IcaclsAce | null {
  // Principal names never contain ':' (rejected by Windows), so the first ':' that is followed
  // only by (...) groups ends the name; spaces and non-ASCII letters stay part of it.
  const match = ACE_LINE.exec(text.trim());
  if (!match?.[1] || !match[2]) return null;
  const tokens = [...match[2].matchAll(/\(([^()]*)\)/g)].flatMap((group) =>
    (group[1] ?? "").split(",").map((token) => token.trim().toUpperCase()),
  );
  return {
    principal: match[1].trim(),
    flags: tokens.filter((token) => ACE_FLAGS.has(token)),
    rights: tokens.filter((token) => token !== "" && !ACE_FLAGS.has(token)),
  };
}

/**
 * Parse `icacls <target>` output. The first line starts with the target as passed;
 * continuation lines are indented to the principal column; a blank line ends the list.
 * Returns null when the output does not look like an ACL listing for `target`.
 */
export function parseIcaclsOutput(stdout: string, target: string): IcaclsAce[] | null {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() !== "");
  const first = start < 0 ? undefined : lines[start];
  if (first === undefined) return null;
  let firstAce: string;
  if (first.toLowerCase().startsWith(target.toLowerCase())) {
    firstAce = first.slice(target.length);
  } else {
    const indent = /^( +)\S/.exec(lines[start + 1] ?? "")?.[1]?.length ?? 0;
    if (indent === 0 || indent >= first.length) return null;
    firstAce = first.slice(indent);
  }
  const aces: IcaclsAce[] = [];
  const head = parseAce(firstAce);
  if (head) aces.push(head);
  else if (firstAce.trim() !== "") return null;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") break;
    const ace = parseAce(line);
    if (!ace) break;
    aces.push(ace);
  }
  return aces;
}

function sddlMask(rights: string): number | null {
  if (/^0x[0-9a-f]{1,8}$/i.test(rights)) return Number.parseInt(rights, 16);
  if (rights.length % 2 !== 0) return null;
  let mask = 0;
  for (let i = 0; i < rights.length; i += 2) {
    const bits = SDDL_RIGHTS[rights.slice(i, i + 2).toUpperCase()];
    if (bits === undefined) return null;
    mask |= bits;
  }
  return mask;
}

/**
 * Parse the DACL from `icacls /save` output (`<name>` line, then an SDDL `D:...` line).
 * SIDs come out locale-independent. Allow ACE types: A, OA, XA, ZA; deny: D, OD, XD (others,
 * e.g. audit or label ACEs, are skipped). Unknown right codes count as write (conservative).
 * Returns null when no DACL can be read.
 */
export function parseSddlDacl(text: string): IcaclsAce[] | null {
  // Optional O:/G: parts, then D:<control flags>( — never the entry-name line (a path).
  const head = /^((?:O:[^()\s]*?)?(?:G:[^()\s]*?)?D:)[A-Z]*\(/i;
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => head.test(entry));
  if (!line) return null;
  const prefix = head.exec(line)?.[1]?.length ?? 0;
  const dacl = line.slice(prefix).split(/S:(?=[A-Z(])/)[0] ?? "";
  const aces: IcaclsAce[] = [];
  for (const match of dacl.matchAll(/\(([^()]*)\)/g)) {
    const fields = (match[1] ?? "").split(";");
    if (fields.length < 6) return null;
    const [type = "", flagText = "", rightText = ""] = fields;
    const sidText = fields[5] ?? "";
    const allow = ["A", "OA", "XA", "ZA"].includes(type.toUpperCase());
    const deny = ["D", "OD", "XD"].includes(type.toUpperCase());
    if (!allow && !deny) continue;
    const sid = SDDL_SID_ALIASES[sidText.toUpperCase()] ?? normalizeSid(sidText) ?? undefined;
    const flags: string[] = [];
    for (let i = 0; i + 1 < flagText.length; i += 2) {
      const flag = flagText.slice(i, i + 2).toUpperCase();
      if (flag === "ID") flags.push("I");
      else if (ACE_FLAGS.has(flag)) flags.push(flag);
    }
    if (deny) flags.push("DENY");
    const mask = sddlMask(rightText);
    aces.push({
      principal: sid ?? sidText,
      ...(sid ? { sid } : {}),
      flags,
      rights: [rightText.toUpperCase()],
      write: mask === null ? true : (mask & WRITE_MASK) !== 0,
    });
  }
  return aces;
}

/**
 * SDDL decides classification; the listing (same DACL order) supplies display names when the
 * ACE counts agree. Otherwise well-known SIDs get an English label and others show the SID.
 */
export function mergeAclViews(
  listing: readonly IcaclsAce[] | null,
  sddl: readonly IcaclsAce[],
): IcaclsAce[] {
  const named = listing !== null && listing.length === sddl.length;
  return sddl.map((ace, index) => {
    const display = named ? listing[index]?.principal : undefined;
    const label = ace.sid ? WELL_KNOWN_LABELS[ace.sid] : undefined;
    return { ...ace, principal: display ?? label ?? ace.principal };
  });
}

export type StateAclKind = "file" | "directory";

export interface BroadPrincipal {
  principal: string;
  write: boolean;
}

export type Win32AclReport =
  | { status: "ok" }
  | {
      status: "broad";
      principals: BroadPrincipal[];
      /** Validated icacls principal for the remediation command (`*SID` when known). */
      user?: string;
    }
  | { status: "unknown"; reason: "probe_failed" | "unparseable" };

/**
 * Principals beyond the current user, SYSTEM, Administrators (and OWNER RIGHTS / CREATOR
 * OWNER). File: any allow ACE that applies to the file. Directory: write access, or an ACE
 * that new files (sidecars, backups) inherit. DENY ACEs only restrict and are ignored.
 */
export function broadPrincipals(
  aces: readonly IcaclsAce[],
  kind: StateAclKind,
  account: WinAccount | null,
): BroadPrincipal[] {
  const out = new Map<string, BroadPrincipal>();
  for (const ace of aces) {
    if (ace.flags.includes("DENY")) continue;
    if (kind === "file" && ace.flags.includes("IO")) continue;
    if (isAllowedPrincipal(ace.principal, ace.sid, account)) continue;
    const write = ace.write ?? ace.rights.some((right) => WRITE_RIGHTS.has(right));
    if (kind === "directory" && !write && !ace.flags.includes("OI")) continue;
    const key = (ace.sid ?? ace.principal).toLowerCase();
    const prev = out.get(key);
    out.set(key, { principal: ace.principal, write: write || Boolean(prev?.write) });
  }
  return [...out.values()];
}

/** Inspect `target` with icacls (listing + SDDL when the probe supports it); never throws. */
export function inspectWin32Acl(
  target: string,
  kind: StateAclKind,
  probe: WinAclProbe = defaultWinAclProbe,
): Win32AclReport {
  if (probe === defaultWinAclProbe && process.env.CATENEXT_TEST_SKIP_WIN32_PROBES === "1") {
    return { status: "ok" };
  }
  let stdout: string | null = null;
  try {
    stdout = probe.icacls([target]);
  } catch {
    stdout = null;
  }
  let sddl: IcaclsAce[] | null = null;
  if (probe.sddl) {
    try {
      sddl = parseSddlDacl(probe.sddl(target));
    } catch {
      sddl = null;
    }
  }
  if (stdout === null && sddl === null) return { status: "unknown", reason: "probe_failed" };
  const listing = stdout === null ? null : parseIcaclsOutput(stdout, target);
  const aces = sddl ? mergeAclViews(listing, sddl) : listing;
  if (!aces) return { status: "unknown", reason: "unparseable" };
  const account = probe.currentUser();
  const principals = broadPrincipals(aces, kind, account);
  if (!principals.length) return { status: "ok" };
  const user = accountPrincipal(account);
  return { status: "broad", principals, ...(user?.startsWith("*") ? { user } : {}) };
}

/**
 * Exact cmd.exe command restricting `target` to the current user and SYSTEM. `user` is a
 * validated `*SID` from {@link inspectWin32Acl}; without it the command uses %USERDOMAIN%\%USERNAME%.
 */
export function win32AclRemediation(target: string, kind: StateAclKind, user?: string): string {
  const inherit = kind === "directory" ? "(OI)(CI)" : "";
  const sid = user ? normalizeSid(user) : null;
  const who = sid ? `*${sid}` : "%USERDOMAIN%\\%USERNAME%";
  return `icacls "${target}" /inheritance:r /grant:r "${who}:${inherit}(F)" "${SYSTEM_SID}:${inherit}(F)"`;
}

/** Short, bounded principal list for diagnostics. */
export function describeBroadPrincipals(principals: readonly BroadPrincipal[]): string {
  const shown = principals
    .slice(0, 3)
    .map(({ principal, write }) => `${principal} (${write ? "write" : "read"})`);
  const more = principals.length > 3 ? ` and ${principals.length - 3} more` : "";
  return `${shown.join(", ")}${more}`;
}

export interface CheckpointOptions {
  busyTimeoutMs?: number;
}

export interface CheckpointFileOptions extends CheckpointOptions {
  onlyIfSidecarExists?: boolean;
}

export interface CheckpointResult {
  ok: boolean;
  busy: boolean;
  log: number;
  checkpointed: number;
  skippedReason?: "memory" | "missing" | "non_regular" | "no_sidecar" | "busy" | "readonly";
}

function isInMemoryPath(file: string): boolean {
  return file === ":memory:" || file.startsWith("file::memory:");
}

function boundedBusyTimeout(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return 250;
  return Math.max(0, Math.min(5000, Math.floor(ms)));
}

function classifyBusyOrReadonlyError(error: unknown): "busy" | "readonly" | null {
  if (!(error instanceof Error)) return null;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "readonly";

  const errcode =
    "errcode" in error && typeof error.errcode === "number" ? error.errcode : undefined;
  if (errcode !== undefined) {
    const base = errcode & 0xff;
    if (base === 5 || base === 6) return "busy";
    // 8 = SQLITE_READONLY; 778 = SQLITE_IOERR_WRITE (often raised on 0o400 WAL files)
    if (base === 8 || errcode === 778) return "readonly";
  }

  if (/database is locked|sqlite_busy|busy/i.test(error.message)) return "busy";
  if (/readonly|read-only|sqlite_readonly|attempt to write a readonly/i.test(error.message)) {
    return "readonly";
  }
  return null;
}

export interface EnsurePermissionOptions extends StatePermissionOptions {
  /** win32: restrict the DACL (only for files Catenext just created). Ignored on POSIX. */
  hardenAcl?: boolean;
}

/**
 * POSIX: chmod 0600 on the database and its sidecars. win32: chmod is not an access
 * control, so nothing happens unless `hardenAcl` is set (best-effort DACL restriction).
 */
export function ensureDatabasePermissions(
  file: string,
  options: EnsurePermissionOptions = {},
): void {
  if (isInMemoryPath(file)) return;
  if ((options.platform ?? process.platform) === "win32") {
    if (!options.hardenAcl) return;
    if (!options.aclProbe && process.env.CATENEXT_TEST_SKIP_WIN32_PROBES === "1") return;
    for (const target of [file, `${file}-wal`, `${file}-shm`]) {
      if (existsSync(target)) hardenWin32Acl(target, options.aclProbe);
    }
    return;
  }
  for (const target of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      chmodSync(target, 0o600);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTSUP")
      ) {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Run a bounded `PRAGMA wal_checkpoint(TRUNCATE)` on an open SQLite handle.
 * Gracefully ignores `SQLITE_BUSY` and read-only states without throwing.
 */
export function checkpointWal(db: DatabaseSync, options: CheckpointOptions = {}): CheckpointResult {
  const timeoutMs = boundedBusyTimeout(options.busyTimeoutMs);
  try {
    db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    const busy = (row?.busy ?? 0) !== 0;
    return {
      ok: !busy,
      busy,
      log: row?.log ?? 0,
      checkpointed: row?.checkpointed ?? 0,
      ...(busy ? { skippedReason: "busy" as const } : {}),
    };
  } catch (error) {
    const reason = classifyBusyOrReadonlyError(error);
    if (reason) {
      return {
        ok: false,
        busy: reason === "busy",
        log: 0,
        checkpointed: 0,
        skippedReason: reason,
      };
    }
    throw error;
  }
}

/** Checkpoint WAL cleanly (ignoring busy/read-only) and close the database handle. */
export function checkpointWalAndClose(
  db: DatabaseSync,
  options: CheckpointOptions = {},
): CheckpointResult {
  try {
    return checkpointWal(db, options);
  } finally {
    try {
      db.close();
    } catch {
      /* ignore close errors */
    }
  }
}

/**
 * Best-effort bounded WAL checkpoint for a SQLite file path on shutdown.
 * Never creates a missing database file and never fails caller exit on busy/read-only state.
 */
export function checkpointDatabaseFile(
  file: string,
  options: CheckpointFileOptions = {},
): CheckpointResult {
  if (isInMemoryPath(file)) {
    return { ok: true, busy: false, log: 0, checkpointed: 0, skippedReason: "memory" };
  }

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { ok: true, busy: false, log: 0, checkpointed: 0, skippedReason: "missing" };
    }
    const reason = classifyBusyOrReadonlyError(error);
    if (reason) {
      return {
        ok: false,
        busy: reason === "busy",
        log: 0,
        checkpointed: 0,
        skippedReason: reason,
      };
    }
    throw error;
  }

  if (!stat.isFile() || stat.nlink !== 1) {
    return { ok: false, busy: false, log: 0, checkpointed: 0, skippedReason: "non_regular" };
  }

  if (options.onlyIfSidecarExists && !existsSync(`${file}-wal`) && !existsSync(`${file}-shm`)) {
    return { ok: true, busy: false, log: 0, checkpointed: 0, skippedReason: "no_sidecar" };
  }

  try {
    accessSync(file, constants.W_OK);
  } catch (error) {
    const reason = classifyBusyOrReadonlyError(error);
    if (reason) {
      return { ok: false, busy: false, log: 0, checkpointed: 0, skippedReason: reason };
    }
    throw error;
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    const result = checkpointWal(db, options);
    if (result.ok) {
      try {
        ensureDatabasePermissions(file);
      } catch (permError) {
        const reason = classifyBusyOrReadonlyError(permError);
        if (!reason) throw permError;
      }
    }
    return result;
  } catch (error) {
    const reason = classifyBusyOrReadonlyError(error);
    if (reason) {
      return {
        ok: false,
        busy: reason === "busy",
        log: 0,
        checkpointed: 0,
        skippedReason: reason,
      };
    }
    throw error;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
}

export function openDatabaseAt(file: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  const readOnly = Boolean(options.readOnly);
  const created = !readOnly && !isInMemoryPath(file) && !existsSync(file);
  const perm: StatePermissionOptions = { platform: options.platform, aclProbe: options.aclProbe };
  const db = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    if (readOnly) {
      return db;
    }
    if (!isInMemoryPath(file)) {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
      if (mode?.journal_mode?.toLowerCase() !== "wal") {
        db.exec("PRAGMA journal_mode = WAL");
      }
      ensureDatabasePermissions(file, perm);
    }
    const migration = runSchemaMigrations(db);
    if (migration.fromVersion > 0 && migration.toVersion > migration.fromVersion) {
      (options.onMigrated ?? schemaUpgradeNotice)?.(migration.fromVersion, migration.toVersion);
    }
    // Sidecars exist only after the first write, so harden once at the end of creation.
    ensureDatabasePermissions(file, { ...perm, hardenAcl: created });
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      /* ignore close errors */
    }
    throw error;
  }
}
