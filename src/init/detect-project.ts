import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, statfs } from "node:fs/promises";
import { devNull } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { type InitAnswers, InitAnswersSchema, ProjectContextTextSchema } from "@catenext/shared";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { pathEntries, resolveBin } from "../core/bin-resolve.js";
import { scrubText, scrubUrlCredentials } from "../core/scrubber.js";

export const DETECT_LIMITS = { maxDepth: 3, maxEntries: 200, maxFileBytes: 128 * 1024 } as const;

const MARKERS = {
  node: [
    "package.json",
    "pnpm-lock.yaml",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "pnpm-workspace.yaml",
  ],
  python: ["pyproject.toml", "requirements.txt", "poetry.lock", "uv.lock", "pytest.ini"],
  go: ["go.mod", "go.work", "go.sum"],
  rust: ["Cargo.toml", "Cargo.lock"],
  php: ["composer.json", "composer.lock"],
  ruby: ["Gemfile", "Gemfile.lock"],
  jvm: [
    "pom.xml",
    "mvnw",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "gradlew",
  ],
  android: ["AndroidManifest.xml"],
  dart: ["pubspec.yaml", "pubspec.lock"],
  dotnet: [],
} as const;
type Ecosystem = keyof typeof MARKERS;
export type PackageManager =
  | "pnpm"
  | "npm"
  | "yarn"
  | "bun"
  | "uv"
  | "poetry"
  | "pip"
  | "go"
  | "cargo"
  | "composer"
  | "bundler"
  | "maven"
  | "gradle"
  | "flutter"
  | "dotnet";
type Commands = InitAnswers["commands"];
export interface ProjectDetection {
  stack: string[];
  ecosystems: Ecosystem[];
  /** Null for no known manager or conflicting/multiple managers. See candidates and scan limits. */
  package_manager: PackageManager | null;
  package_manager_candidates: Partial<Record<Ecosystem, PackageManager[]>>;
  monorepo: boolean;
  ci: Array<"github-actions" | "gitlab-ci" | "circleci">;
  commit_convention: InitAnswers["conventions"]["commit"] | null;
  disk: { free_bytes: number; free_percent: number; recommended_isolation: "epic" | "task" } | null;
  folder_map: Array<InitAnswers["folder_map"][number] & { guessed: true }>;
  /** Suggested argv only; confirm before adopting or running. */
  commands: Commands;
  docs_index: InitAnswers["docs_index"];
  /** Entry/size limit or inaccessible entries prevented a full scan of the allowed depth. */
  truncated: boolean;
}

const MARKER_NAMES = new Set<string>(Object.values(MARKERS).flat());
const CI_FILES = new Set([".gitlab-ci.yml", ".circleci/config.yml"]);
const WORKSPACES = new Set([
  "pnpm-workspace.yaml",
  "turbo.json",
  "nx.json",
  "lerna.json",
  "go.work",
]);
const COMMITLINT =
  /^(?:\.commitlintrc(?:\.(?:json|yaml|yml|js|cjs|mjs|ts|cts))?|commitlint\.config\.(?:js|cjs|mjs|ts|cts))$/;
const DOC =
  /^(README|CONTRIBUTING|ARCHITECTURE|DEVELOPMENT|RUNBOOK|DESIGN|TESTING)(?:\.(?:md|mdx|rst|adoc|txt))?$/i;
const DOTNET_PROJECT = /\.(?:sln|slnx|csproj|fsproj|vbproj)$/i;
const SKIP_DIR =
  /^(?:\..*|node_modules|vendor|target|dist|build|coverage|__pycache__|venv|deps|bin|obj|Pods|secrets|credentials)$/i;
const SECRET_PATH =
  /(?:^|\/)(?:\.env[^/]*|id_[^/]*|[^/]+\.(?:pem|key|p12|pfx)|\.?credentials(?:\.[^/]*)?|\.?secrets\.(?:json|ya?ml|toml)|\.git-credentials|\.netrc|\.npmrc|\.pypirc)(?:\/|$)/i;
const CI_DIRS = new Set([".github", ".github/workflows", ".circleci"]);
const ANDROID_GRADLE =
  /(?:^|[\s(])(?:id\s*\(?\s*|apply\s+plugin:\s*)["']com\.android\.(?:application|library|test|dynamic-feature)["']/m;
const CONTENT_FILES = new Set([
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "package.json",
  "composer.json",
  "pyproject.toml",
  "Cargo.toml",
  "Makefile",
]);
const FOLDER_ROLES: Readonly<Record<string, string>> = {
  web: "fe",
  frontend: "fe",
  ui: "fe",
  app: "fe",
  extension: "fe",
  apk: "fe",
  mobile: "fe",
  api: "be",
  server: "be",
  backend: "be",
  services: "be",
  migrations: "db",
  db: "db",
  prisma: "db",
  infra: "devops",
  deploy: "devops",
  ".github": "devops",
  docs: "scribe",
  tests: "tester",
  e2e: "tester",
};
const lexical = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function safeHint(text: string): boolean {
  return (
    ProjectContextTextSchema.safeParse(text).success &&
    scrubText(text) === text &&
    scrubUrlCredentials(text) === text
  );
}

export function safePath(path: string): boolean {
  return (
    /^(?:[\w .-]+\/)*[\w .-]+$/.test(path) &&
    !path.includes("..") &&
    !SECRET_PATH.test(path) &&
    path.trim() === path &&
    safeHint(path)
  );
}

function relevant(path: string, name: string): boolean {
  return (
    MARKER_NAMES.has(name) ||
    DOTNET_PROJECT.test(name) ||
    WORKSPACES.has(name) ||
    COMMITLINT.test(name) ||
    CI_FILES.has(path) ||
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) ||
    name === "Makefile" ||
    DOC.test(name) ||
    (/^docs\//.test(path) && /\.mdx?$/i.test(name))
  );
}

async function scan(root: string) {
  const dirs = [""];
  const folders = new Set<string>();
  const files: string[] = [];
  let seen = 0;
  let truncated = false;
  outer: for (const dir of dirs) {
    const absolute = join(root, dir);
    try {
      if ((await realpath(absolute)) !== absolute) continue;
      for await (const entry of await opendir(absolute)) {
        if (++seen > DETECT_LIMITS.maxEntries) {
          truncated = true;
          break outer;
        }
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (!safePath(path) || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (SKIP_DIR.test(entry.name) && !CI_DIRS.has(path)) continue;
          folders.add(path);
          if (path.split("/").length < DETECT_LIMITS.maxDepth) dirs.push(path);
        } else if (entry.isFile() && relevant(path, entry.name)) {
          files.push(path);
        }
      }
    } catch {
      truncated = true;
    }
  }
  return { files: files.sort(lexical), folders, truncated };
}

/** At most one capped read per allowlisted manifest. No links, special files, or source bodies. */
async function readIndicator(
  root: string,
  path: string,
): Promise<{ text?: string; digest?: string; skipped?: true }> {
  const absolute = join(root, path);
  try {
    if ((await realpath(absolute)) !== absolute) return { skipped: true };
    const before = await lstat(absolute);
    if (!before.isFile() || before.nlink !== 1 || before.size > DETECT_LIMITS.maxFileBytes)
      return { skipped: true };
    const fd = await open(
      absolute,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const file = await fd.stat();
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        file.ino !== before.ino ||
        file.dev !== before.dev ||
        (await realpath(absolute)) !== absolute
      )
        return { skipped: true };
      const bytes = Buffer.alloc(DETECT_LIMITS.maxFileBytes + 1);
      let count = 0;
      while (count < bytes.length) {
        const { bytesRead } = await fd.read(bytes, count, bytes.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      return count === bytes.length
        ? { skipped: true }
        : {
            text: bytes.toString("utf8", 0, count),
            digest: createHash("sha256").update(bytes.subarray(0, count)).digest("hex"),
          };
    } finally {
      await fd.close();
    }
  } catch {
    return { skipped: true };
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function json(text?: string): Record<string, unknown> {
  try {
    return text === undefined ? {} : object(JSON.parse(text));
  } catch {
    return {};
  }
}

function toml(text?: string): Record<string, unknown> {
  try {
    return text === undefined
      ? {}
      : object(getStaticTOMLValue(parseTOML(text, { tomlVersion: "1.0" })));
  } catch {
    return {};
  }
}

function scripts(pkg: Record<string, unknown>): Record<string, unknown> {
  return object(pkg.scripts);
}

const NODE_STACK = {
  typescript: "typescript",
  next: "nextjs",
  react: "react",
  vue: "vue",
  svelte: "svelte",
  hono: "hono",
  express: "express",
  "@nestjs/core": "nestjs",
  "drizzle-orm": "drizzle",
  prisma: "prisma",
  wxt: "wxt",
  plasmo: "plasmo",
  "@crxjs/vite-plugin": "vite-crxjs",
  expo: "expo",
  "@capacitor/core": "capacitor",
};
const LOCKS = {
  "pnpm-lock.yaml": "pnpm",
  "pnpm-workspace.yaml": "pnpm",
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
  "uv.lock": "uv",
  "poetry.lock": "poetry",
} as const;
function nodeManager(pkg: Record<string, unknown>): PackageManager | undefined {
  const raw = pkg.packageManager;
  const name = typeof raw === "string" ? /^(pnpm|npm|yarn|bun)@\d/.exec(raw)?.[1] : undefined;
  if (name === "pnpm" || name === "npm" || name === "yarn" || name === "bun") return name;
  return undefined;
}

function pythonManagers(py: Record<string, unknown>): PackageManager[] {
  const result: PackageManager[] = [];
  const tool = object(py.tool);
  if (Object.hasOwn(tool, "uv")) result.push("uv");
  if (
    Object.hasOwn(tool, "poetry") ||
    object(py["build-system"])["build-backend"] === "poetry.core.masonry.api"
  )
    result.push("poetry");
  return result;
}

const EXEC = promisify(execFile);
const CONVENTIONAL =
  /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([^\r\n()]+\))?!?:\s+\S/;

/** Only run Git itself, with fixed read-only args; never invoke repo tooling or fetch objects. */
async function commitConvention(
  root: string,
  explicit: boolean,
): Promise<ProjectDetection["commit_convention"]> {
  if (explicit) return "conventional";
  try {
    const dotGit = await lstat(join(root, ".git"));
    if (!dotGit.isDirectory() && !dotGit.isFile()) return null;
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(?:SystemRoot|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key)) env[key] = value;
    }
    const safeEntries: string[] = [];
    const entries = pathEntries(process.env, process.platform);
    for (const dir of entries) {
      try {
        if (!isInside(root, await realpath(dir))) safeEntries.push(dir);
      } catch {
        /* nonexistent PATH entry */
      }
    }
    env.PATH = safeEntries.join(delimiter);
    const git = resolveBin("git", { cwd: root, env });
    if (!git || isInside(root, await realpath(git))) return null;
    const { stdout } = await EXEC(
      git,
      [
        "--no-pager",
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        `core.hooksPath=${devNull}`,
        "-c",
        "core.fsmonitor=false",
        "log",
        "-50",
        "--no-notes",
        "--no-show-signature",
        "--format=%s",
        "HEAD",
        "--",
      ],
      {
        cwd: root,
        shell: false,
        timeout: process.platform === "win32" ? 4000 : 1500,
        maxBuffer: 64 * 1024,
        env: {
          ...env,
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "",
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "",
        },
      },
    );
    const subjects = stdout.trimEnd().split(/\r?\n/).filter(Boolean).slice(0, 50);
    if (subjects.length === 0) return null;
    return subjects.filter((subject) => CONVENTIONAL.test(subject)).length / subjects.length >= 0.7
      ? "conventional"
      : "free";
  } catch {
    return null;
  }
}

async function diskHint(root: string): Promise<ProjectDetection["disk"]> {
  try {
    const { bavail, blocks, bsize } = await statfs(root);
    if (blocks <= 0 || bsize <= 0 || bavail < 0) return null;
    const free_bytes = bavail * bsize;
    const free_percent = Math.round((1000 * bavail) / blocks) / 10;
    return {
      free_bytes,
      free_percent,
      recommended_isolation: free_bytes < 10 * 1024 ** 3 || free_percent < 10 ? "epic" : "task",
    };
  } catch {
    return null;
  }
}

function selectManager(choices: Set<PackageManager>): PackageManager | null {
  return choices.size === 1 ? ([...choices][0] ?? null) : null;
}

const SCRIPT_KEYS = ["build", "test", "lint", "test_scoped"] as const;

function suggestedCommands(
  rootFiles: ReadonlySet<string>,
  rootPackage: Record<string, unknown>,
  rootPython: Record<string, unknown>,
  makefile: string | undefined,
  managers: ProjectDetection["package_manager_candidates"],
  folders: ReadonlySet<string>,
): Commands {
  const commands: Commands = {};
  // Fixed argv plus validated relative paths only; never copy raw package scripts or recipes.
  const put = (key: keyof Commands, argv: string[]) => {
    if (
      !commands[key] &&
      argv.every(safeHint) &&
      InitAnswersSchema.shape.commands.safeParse({ [key]: argv }).success
    )
      commands[key] = argv;
  };
  const nodeRootManagers = new Set<PackageManager>();
  const declared = nodeManager(rootPackage);
  if (declared) nodeRootManagers.add(declared);
  for (const [lock, manager] of Object.entries(LOCKS)) {
    if (rootFiles.has(lock) && manager !== "uv" && manager !== "poetry")
      nodeRootManagers.add(manager);
  }
  const pm = selectManager(nodeRootManagers);
  if (pm && rootFiles.has("package.json")) {
    const nodeScripts = scripts(rootPackage);
    for (const key of SCRIPT_KEYS) {
      const script = nodeScripts[key];
      if (typeof script === "string" && script.trim() && safeHint(script))
        put(key, [pm, "run", key]);
    }
    if (
      !commands.test_scoped &&
      typeof nodeScripts.test === "string" &&
      /^vitest(?: run)?$/.test(nodeScripts.test.trim()) &&
      (Object.hasOwn(object(rootPackage.dependencies), "vitest") ||
        Object.hasOwn(object(rootPackage.devDependencies), "vitest"))
    ) {
      put(
        "test_scoped",
        pm === "npm"
          ? [pm, "exec", "--no", "--", "vitest", "run", "--changed"]
          : pm === "yarn"
            ? [pm, "vitest", "run", "--changed"]
            : pm === "bun"
              ? [pm, "run", "vitest", "run", "--changed"]
              : [pm, "exec", "vitest", "run", "--changed"],
      );
    }
  }
  for (const key of [...SCRIPT_KEYS, "install"] as const) {
    if (new RegExp(`^${key}[ \\t]*:(?![=])`, "m").test(makefile ?? "")) put(key, ["make", key]);
  }

  const rootEcosystems = (Object.keys(MARKERS) as Ecosystem[]).filter(
    (ecosystem) =>
      ecosystem !== "android" &&
      (MARKERS[ecosystem].some((name) => rootFiles.has(name)) ||
        (ecosystem === "dotnet" && [...rootFiles].some((path) => DOTNET_PROJECT.test(path)))),
  );
  // Explicit root scripts/targets are useful in polyglot repos; don't pick a default runner arbitrarily.
  if (rootEcosystems.length !== 1) return commands;
  if (rootFiles.has("go.mod")) {
    put("build", ["go", "build", "./..."]);
    put("test", ["go", "test", "./..."]);
    const dir = ["pkg", "internal", "cmd"].find((path) => folders.has(path));
    if (dir && commands.test?.[0] === "go") put("test_scoped", ["go", "test", `./${dir}/...`]);
  }
  if (rootFiles.has("Cargo.toml")) {
    put("build", ["cargo", "build"]);
    put("test", ["cargo", "test"]);
  }
  const pyManagers = new Set(pythonManagers(rootPython));
  if (rootFiles.has("uv.lock")) pyManagers.add("uv");
  if (rootFiles.has("poetry.lock")) pyManagers.add("poetry");
  const py = selectManager(pyManagers);
  if (
    (rootFiles.has("pytest.ini") ||
      object(object(rootPython.tool).pytest).ini_options !== undefined) &&
    pyManagers.size <= 1
  ) {
    const test =
      py === "uv" || py === "poetry" ? [py, "run", "pytest"] : ["python", "-m", "pytest"];
    put("test", test);
    const dir = ["tests/unit", "tests", "test"].find((path) => folders.has(path));
    if (dir && commands.test === test) put("test_scoped", [...test, dir]);
  }
  if (rootFiles.has("pom.xml") && managers.jvm?.length === 1) {
    put("build", ["mvn", "package"]);
    put("test", ["mvn", "test"]);
  }
  if (
    (rootFiles.has("build.gradle") || rootFiles.has("build.gradle.kts")) &&
    managers.jvm?.length === 1
  ) {
    put("build", ["gradle", "build"]);
    put("test", ["gradle", "test"]);
  }
  if (rootFiles.has("pubspec.yaml")) {
    put("lint", ["flutter", "analyze"]);
    put("test", ["flutter", "test"]);
    put("build", ["flutter", "build", "apk", "--debug"]);
  }
  if ([...rootFiles].some((path) => DOTNET_PROJECT.test(path))) {
    put("build", ["dotnet", "build"]);
    put("test", ["dotnet", "test"]);
  }
  return commands;
}

const PACKAGE_JSON_CONTEXT_FIELDS = ["scripts", "workspaces", "packageManager", "engines"] as const;

function packageJsonContextDigest(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const pkg = object(parsed);
  if (
    Object.keys(pkg).length === 0 &&
    (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
  ) {
    return undefined;
  }
  const relevant: Record<string, unknown> = {};
  for (const key of PACKAGE_JSON_CONTEXT_FIELDS) {
    if (Object.hasOwn(pkg, key)) relevant[key] = pkg[key];
  }
  return createHash("sha256").update(JSON.stringify(relevant)).digest("hex");
}

/** Scan exactly the supplied directory; no state DB, init files, source reads, or project commands. */
/** Bounded manifest inventory for persisted context. No subprocesses, source or credentials. */
export async function inspectContextInputs(directory: string) {
  const root = await realpath(directory);
  const { files, folders, truncated } = await scan(root);
  const hash = createHash("sha256");
  let incomplete = truncated;
  for (const path of files) {
    const name = path.split("/").at(-1) ?? "";
    if (
      (!MARKER_NAMES.has(name) &&
        !WORKSPACES.has(name) &&
        !DOTNET_PROJECT.test(name) &&
        name !== "Makefile") ||
      /^(?:mvnw|gradlew)$/.test(name)
    )
      continue;
    const { text, digest } = await readIndicator(root, path);
    if (!digest) incomplete = true;
    const effectiveDigest =
      name === "package.json" && text !== undefined
        ? (packageJsonContextDigest(text) ?? digest)
        : digest;
    hash.update(JSON.stringify([path, effectiveDigest ?? null])).update("\n");
  }
  return { fingerprint: hash.digest("hex"), folders, incomplete, scanTruncated: truncated };
}

export async function detectProject(directory: string): Promise<ProjectDetection> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Detection root must be a directory");
  const { files, folders, truncated: scanTruncated } = await scan(root);
  let truncated = scanTruncated;
  const content = new Map<string, string>();
  for (const path of files) {
    const name = path.split("/").at(-1) ?? "";
    if (
      !CONTENT_FILES.has(name) ||
      (path !== name && (name === "Cargo.toml" || name === "Makefile"))
    )
      continue;
    const read = await readIndicator(root, path);
    if (read.text !== undefined) content.set(path, read.text);
    if (read.skipped) truncated = true;
  }
  const allNames = new Set(files.map((path) => path.split("/").at(-1) ?? ""));
  const rootFiles = new Set(files.filter((path) => !path.includes("/")));
  const androidGradle = [...content].some(
    ([path, text]) =>
      /(?:^|\/)(?:build|settings)\.gradle(?:\.kts)?$/.test(path) &&
      ANDROID_GRADLE.test(text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\r\n]*/gm, "")),
  );
  const ecosystems = (Object.keys(MARKERS) as Ecosystem[]).filter(
    (ecosystem) =>
      MARKERS[ecosystem].some((name) => allNames.has(name)) ||
      (ecosystem === "android" && androidGradle) ||
      (ecosystem === "dotnet" && files.some((path) => DOTNET_PROJECT.test(path))),
  );
  const stack = new Set<string>(ecosystems);
  const managers: ProjectDetection["package_manager_candidates"] = {};
  const choices = (ecosystem: Ecosystem, ...values: PackageManager[]) => {
    const list = managers[ecosystem] ?? [];
    for (const value of values) if (!list.includes(value)) list.push(value);
    if (list.length) managers[ecosystem] = list.sort(lexical);
  };
  const rootPackage = json(content.get("package.json"));
  const rootPython = toml(content.get("pyproject.toml"));
  let monorepo = [...rootFiles].some((path) => WORKSPACES.has(path));
  for (const [path, text] of content) {
    const name = path.split("/").at(-1);
    if (name === "package.json") {
      const pkg = path === "package.json" ? rootPackage : json(text);
      const manager = nodeManager(pkg);
      if (manager) choices("node", manager);
      const deps = { ...object(pkg.dependencies), ...object(pkg.devDependencies) };
      for (const [dep, label] of Object.entries(NODE_STACK))
        if (typeof deps[dep] === "string") stack.add(label);
      if (path === "package.json") {
        const workspaces = Array.isArray(pkg.workspaces)
          ? pkg.workspaces
          : object(pkg.workspaces).packages;
        if (
          Array.isArray(workspaces) &&
          workspaces.some((entry) => typeof entry === "string" && entry.length > 0)
        )
          monorepo = true;
      }
    }
    if (name === "pyproject.toml")
      choices("python", ...pythonManagers(path === "pyproject.toml" ? rootPython : toml(text)));
    if (name === "composer.json" && Object.hasOwn(object(json(text).require), "laravel/framework"))
      stack.add("laravel");
    if (path === "Cargo.toml" && Object.hasOwn(toml(text), "workspace")) monorepo = true;
  }
  for (const [lock, manager] of Object.entries(LOCKS)) {
    if (allNames.has(lock))
      choices(manager === "uv" || manager === "poetry" ? "python" : "node", manager);
  }
  if (!managers.python && allNames.has("requirements.txt")) choices("python", "pip");
  if (ecosystems.includes("go")) choices("go", "go");
  if (ecosystems.includes("rust")) choices("rust", "cargo");
  if (ecosystems.includes("php")) choices("php", "composer");
  if (ecosystems.includes("ruby")) choices("ruby", "bundler");
  if (allNames.has("pom.xml") || allNames.has("mvnw")) choices("jvm", "maven");
  if (MARKERS.jvm.some((name) => /gradle/.test(name) && allNames.has(name)))
    choices("jvm", "gradle");
  if (ecosystems.includes("dart")) choices("dart", "flutter");
  if (ecosystems.includes("dotnet")) choices("dotnet", "dotnet");

  const ci: ProjectDetection["ci"] = [];
  if (files.some((path) => /^\.github\/workflows\//.test(path))) ci.push("github-actions");
  if (rootFiles.has(".gitlab-ci.yml")) ci.push("gitlab-ci");
  if (files.includes(".circleci/config.yml")) ci.push("circleci");
  const [commit_convention, disk] = await Promise.all([
    commitConvention(
      root,
      [...rootFiles].some((path) => COMMITLINT.test(path)) ||
        Object.hasOwn(rootPackage, "commitlint"),
    ),
    diskHint(root),
  ]);
  const folder_map: ProjectDetection["folder_map"] = [...folders]
    .sort(lexical)
    .flatMap((path) => {
      const name = path.split("/").at(-1)?.toLowerCase() ?? "";
      const persona = Object.hasOwn(FOLDER_ROLES, name) ? FOLDER_ROLES[name] : undefined;
      return persona && path.length <= 197
        ? [{ glob: `${path}/**`, persona, guessed: true as const }]
        : [];
    })
    .slice(0, 24);
  const docs_index: ProjectDetection["docs_index"] = files
    .filter((path) => {
      const name = path.split("/").at(-1) ?? "";
      return (
        !name.startsWith(".") &&
        (DOC.test(name) || (path.startsWith("docs/") && /\.mdx?$/i.test(name)))
      );
    })
    .sort((left, right) => left.split("/").length - right.split("/").length || lexical(left, right))
    .slice(0, 12)
    .map((path) => ({
      path,
      title: (path.split("/").at(-1) ?? path).replace(/\.[^.]+$/, ""),
    }));
  return {
    stack: [...stack].slice(0, 20),
    ecosystems,
    package_manager: selectManager(new Set(Object.values(managers).flat())),
    package_manager_candidates: managers,
    monorepo,
    ci,
    commit_convention,
    disk,
    folder_map,
    commands: suggestedCommands(
      rootFiles,
      rootPackage,
      rootPython,
      content.get("Makefile"),
      managers,
      folders,
    ),
    docs_index,
    truncated,
  };
}
