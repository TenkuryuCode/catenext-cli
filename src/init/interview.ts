import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  DEFAULT_ISOLATION_MAX_PARALLEL,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  INIT_ANSWERS_SCHEMA_VERSION,
  InitAnswersSchema,
  InitLocaleSchema,
  type IsolationMode,
  IsolationModeSchema,
  PersonaSeedSchema,
  type PlatformId,
  type ProjectLayout,
  WorkStyleSchema,
} from "@catenext/shared";
import { parseDocument } from "yaml";
import { CONFIG_PATH, ConfigError, parseConfig } from "../core/config.js";
import { scrubText, scrubUrlCredentials } from "../core/scrubber.js";
import { checkBadge, createStyler, type Styler } from "../ui/index.js";
import { MONOREPO_WORKSPACE_TOOLS, type MonorepoWorkspaceTool } from "../workspace/layout.js";
import {
  DEFAULT_PROJECT_REQUIREMENTS,
  PROJECT_REQUIREMENTS_SCHEMA_VERSION,
  ProjectDeployTargetSchema,
  ProjectExperienceSchema,
  type ProjectRequirements,
  ProjectRequirementsSchema,
  type ProjectTarget,
  ProjectTeamSizeSchema,
  readProjectRequirements,
  writeProjectRequirements,
} from "./answers.js";
import { FRESH_INIT_ISOLATION_MODE } from "./config-file.js";
import { detectStack } from "./detect.js";
import { detectProject } from "./detect-project.js";
import {
  type BootstrapAnswers,
  BootstrapAnswersSchema,
  buildInterviewSetup,
  buildLayoutSetup,
  buildProjectRequirementsSetup,
  buildStackSuggestions,
  describeRepoSuggestions,
  type InterviewSetupResult,
  parseLayoutChoice,
  parsePlatformChoices,
  parseProjectNeeds,
  parseProjectTargets,
  type RepoSuggestions,
  type ResolvedStackDecision,
  repoSuggestions,
  resolveStackChoices,
  type StackSelectionInput,
} from "./interview-setup.js";
import { readRepoFile } from "./repo-files.js";
import type { PersonaSeedMode } from "./seed.js";

export {
  buildInterviewSetup,
  buildProjectRequirementsSetup,
  type InterviewSetupResult,
  type ProjectRequirementsStep,
  parsePlatformChoices,
  parseProjectNeeds,
  parseProjectTargets,
  type SetupOptionCard,
} from "./interview-setup.js";

const MAX_REPROMPTS = 5;

type InterviewOptions = {
  yes?: boolean;
  platforms?: PlatformId[];
  styler?: Styler;
  isTTY?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
};

function askLine(
  rl: ReturnType<typeof createInterface>,
  prompt: string,
  cancelMessage = "Interview setup dibatalkan. Tidak ada yang ditulis.",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new ConfigError(cancelMessage));
    rl.once("close", onClose);
    try {
      rl.question(prompt, (answer) => {
        rl.off("close", onClose);
        resolve(answer.trim());
      });
    } catch {
      rl.off("close", onClose);
      onClose();
    }
  });
}

export function parsePersonaSeed(raw: string): PersonaSeedMode {
  const parsed = PersonaSeedSchema.safeParse(raw);
  return parsed.success ? parsed.data : "matched";
}

function renderStepOptions(
  step: number,
  cards: InterviewSetupResult,
  styler: Styler,
  writeLine: (line: string) => void,
  totalSteps = 6,
): void {
  writeLine(`\n${styler.cyan(`[${step}/${totalSteps}]`)} ${styler.bold(cards.ask)}`);
  for (const card of cards.options) {
    const mark = card.recommended ? styler.green("*") : " ";
    writeLine(`  ${mark} ${card.id} — ${card.why}`);
  }
}

/** Preserve the old recommendations for --yes, --dry-run, JSON, and non-TTY calls. */
async function legacySetup(root: string, opts: InterviewOptions) {
  const stack = await detectStack(root);
  const platformCards = buildInterviewSetup(root, "platform", stack);
  const fresh = (await readRepoFile(root, CONFIG_PATH)) === null;
  const isolationMode: IsolationMode | undefined = fresh ? FRESH_INIT_ISOLATION_MODE : undefined;
  return {
    kind: "legacy" as const,
    platforms: opts.platforms?.length
      ? opts.platforms
      : (platformCards.recommended_ids as PlatformId[]),
    personaSeed: "matched" as const,
    locale: "follow_user",
    stack,
    isolationMode,
  };
}

const repoKeys = ["stack", "commands", "folder_map", "conventions", "docs_index"] as const;
const repoSchema = InitAnswersSchema.pick({
  stack: true,
  commands: true,
  folder_map: true,
  conventions: true,
  docs_index: true,
});

function isScrubbed(value: unknown): boolean {
  const text = JSON.stringify(value);
  return scrubText(text) === text && scrubUrlCredentials(text) === text;
}

function editRepoSuggestions(raw: string, current: RepoSuggestions): RepoSuggestions | undefined {
  if (raw === "use") return current;
  if (raw === "skip") return repoSuggestions();
  let patch: unknown;
  try {
    patch = JSON.parse(raw);
  } catch {
    return;
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
  if (Object.keys(patch).some((key) => !repoKeys.some((allowed) => allowed === key))) return;
  const parsed = repoSchema.safeParse({ ...current, ...patch });
  if (!parsed.success) return;
  return isScrubbed(parsed.data) ? parsed.data : undefined;
}

/** TTY intake emits InitAnswers v1 in memory. Only the separate apply gate can write setup. */
export async function runInitInterview(root: string, opts: InterviewOptions) {
  if (opts.yes || !(opts.isTTY ?? Boolean(process.stdin.isTTY))) return legacySetup(root, opts);

  const configText = await readRepoFile(root, CONFIG_PATH);
  let config: ReturnType<typeof parseConfig> | null;
  try {
    config = configText === null ? null : parseConfig(configText);
  } catch {
    throw new ConfigError(
      "Konfigurasi setup tidak bisa dibaca; periksa secara lokal. Tidak ada yang ditulis.",
    );
  }
  const current = config?.project_context;
  const detection = await detectProject(root);
  const suggestions = current
    ? Object.fromEntries(repoKeys.map((key) => [key, current[key]]))
    : repoSuggestions(detection);
  // Validate detections before displaying them. These are suggestions, not commands to run.
  const safeSuggestions = repoSchema.safeParse(suggestions);
  if (!safeSuggestions.success || !isScrubbed(safeSuggestions.data)) {
    throw new ConfigError(
      "Saran setup repo tidak valid. Pakai --answers untuk mengatur secara manual.",
    );
  }
  const repo = safeSuggestions.data;
  const styler = opts.styler ?? createStyler();
  const output = opts.output ?? process.stdout;
  const writeLine = (line: string) => output.write(`${line}\n`);
  const rl = createInterface({ input: opts.input ?? process.stdin, output });
  // A closed terminal or Ctrl-C cannot select a default or enter the apply step.
  rl.on("SIGINT", () => rl.close());

  async function ask<T>(
    question: string,
    fallback: string | undefined,
    parse: (raw: string) => T | undefined,
    invalid: string,
  ): Promise<T> {
    const hint = fallback === undefined ? "" : ` ${styler.dim(`[bawaan: ${fallback}]`)}`;
    for (let attempt = 0; attempt < MAX_REPROMPTS; attempt++) {
      const answer = await askLine(rl, `${question}${hint}: `);
      const value = parse(answer || fallback || "");
      if (value !== undefined) return value;
      writeLine(`  ${checkBadge(false, styler)} ${invalid}`);
    }
    throw new ConfigError("Terlalu banyak jawaban setup tidak valid. Tidak ada yang ditulis.");
  }

  try {
    renderStepOptions(1, buildInterviewSetup(root, "locale"), styler, writeLine);
    const locale = await ask(
      "Kode locale",
      "follow_user",
      (raw) => {
        const parsed = InitLocaleSchema.safeParse(raw);
        return parsed.success ? parsed.data : undefined;
      },
      "Isi follow_user atau kode bahasa seperti en, id, atau pt-BR.",
    );

    renderStepOptions(2, buildInterviewSetup(root, "work_style"), styler, writeLine);
    const work_style = await ask(
      "Gaya kerja",
      current?.work_style ?? "balanced",
      (raw) => {
        const parsed = WorkStyleSchema.safeParse(raw.toLowerCase());
        return parsed.success ? parsed.data : undefined;
      },
      "Pilih lean, balanced, atau thorough.",
    );

    const platformsCard = buildInterviewSetup(root, "platform");
    renderStepOptions(3, platformsCard, styler, writeLine);
    const recommended = opts.platforms?.length
      ? opts.platforms
      : (platformsCard.recommended_ids as PlatformId[]);
    const platforms = await ask(
      "Platform (pisahkan dengan koma, atau rekomendasi)",
      recommended.join(","),
      (raw) => {
        try {
          const choices = parsePlatformChoices(raw, recommended).filter((id) => id !== "windsurf");
          return choices.length ? choices : undefined;
        } catch {
          return undefined;
        }
      },
      "Pilih minimal satu platform yang didukung dari daftar.",
    );

    renderStepOptions(4, buildInterviewSetup(root, "personas", repo.stack), styler, writeLine);
    const persona_seed = await ask(
      "Seed persona",
      current?.persona_seed ?? "matched",
      (raw) => {
        const normalized = raw.toLowerCase();
        if (normalized === "default") return "matched";
        const parsed = PersonaSeedSchema.safeParse(normalized);
        return parsed.success ? parsed.data : undefined;
      },
      "Pilih matched, minimal, all, atau none.",
    );

    writeLine(
      `\n${styler.cyan("[5/6]")} ${styler.bold("Tinjau setup repo (hanya saran; tidak ada perintah yang dijalankan).")}`,
    );
    for (const line of describeRepoSuggestions(repo, detection, Boolean(current))) writeLine(line);
    writeLine(
      "  Ketik use untuk menerima, skip untuk fakta kosong dan commit bebas, atau isi JSON satu baris untuk mengganti field.",
    );
    writeLine(
      '  Contoh: {"commands":{"test":["go","test","./..."]},"conventions":{"commit":"free"}}. Jangan pernah mengisi secret.',
    );
    const selectedRepo = await ask(
      "Setup repo",
      undefined,
      (raw) => editRepoSuggestions(raw, repo),
      "Isi use, skip, atau JSON valid yang hanya memakai stack, commands (array argv), folder_map, conventions, dan docs_index. Tanpa secret.",
    );

    let isolation = config?.isolation;
    if (config) {
      writeLine(`\n[6/6] Isolasi yang ada tidak diubah (${isolation?.mode ?? "legacy task"}).`);
    } else {
      renderStepOptions(6, buildInterviewSetup(root, "isolation"), styler, writeLine);
      writeLine(
        "  (Juga menerima `inplace`: kerja berurutan langsung di branch root tanpa worktree.)",
      );
      const mode = await ask(
        "Mode isolasi",
        FRESH_INIT_ISOLATION_MODE,
        (raw) => {
          const parsed = IsolationModeSchema.safeParse(raw.toLowerCase());
          return parsed.success ? parsed.data : undefined;
        },
        "Pilih epic, task, atau inplace.",
      );
      isolation = {
        mode,
        max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
        max_parallel: DEFAULT_ISOLATION_MAX_PARALLEL,
        epic_branch: true,
      };
    }

    const parsed = InitAnswersSchema.safeParse({
      schema_version: INIT_ANSWERS_SCHEMA_VERSION,
      locale,
      work_style,
      platforms,
      persona_seed,
      ...selectedRepo,
      ...(isolation ? { isolation } : {}),
      confirmed: true,
    });
    if (!parsed.success || !isScrubbed(parsed.data)) {
      throw new ConfigError("Jawaban setup tidak valid. Tidak ada yang ditulis.");
    }
    return { kind: "versioned" as const, answers: parsed.data };
  } finally {
    rl.close();
  }
}

export type ProjectRequirementsInterviewOptions = {
  yes?: boolean;
  isTTY?: boolean;
  answersFile?: string;
  save?: boolean;
  outputFile?: string;
  styler?: Styler;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  rl?: ReturnType<typeof createInterface>;
};

export type ProjectRequirementsInterviewResult = {
  kind: "requirements";
  answers: ProjectRequirements;
  replayed: boolean;
  savedPath?: string;
};

const REQUIREMENTS_CANCELLED = "Interview kebutuhan proyek dibatalkan. Tidak ada yang ditulis.";
const RETRY_SIGNAL = Symbol("retry");

/**
 * Interview kebutuhan proyek baru (maks 5 pertanyaan, default aman untuk sisanya, opsi ulangi/batal).
 * Mendukung replay non-interaktif lewat `answersFile` dan persistensi YAML terstruktur.
 */
export async function runProjectRequirementsInterview(
  root: string,
  opts: ProjectRequirementsInterviewOptions = {},
): Promise<ProjectRequirementsInterviewResult> {
  const persistIfRequested = async (answers: ProjectRequirements): Promise<string | undefined> => {
    if (!opts.save) return undefined;
    return writeProjectRequirements(root, answers, opts.outputFile);
  };

  if (opts.answersFile) {
    const answers = await readProjectRequirements(opts.answersFile);
    if (!answers.confirmed) {
      throw new ConfigError("Menerapkan jawaban kebutuhan proyek butuh confirmed: true.");
    }
    const savedPath = await persistIfRequested(answers);
    return { kind: "requirements", answers, replayed: true, savedPath };
  }

  if (opts.yes || !(opts.isTTY ?? Boolean(process.stdin.isTTY))) {
    const answers = { ...DEFAULT_PROJECT_REQUIREMENTS };
    const savedPath = await persistIfRequested(answers);
    return { kind: "requirements", answers, replayed: false, savedPath };
  }

  const styler = opts.styler ?? createStyler();
  const output = opts.output ?? process.stdout;
  const writeLine = (line: string) => output.write(`${line}\n`);
  const ownsRl = !opts.rl;
  const rl = opts.rl ?? createInterface({ input: opts.input ?? process.stdin, output });
  if (ownsRl) rl.on("SIGINT", () => rl.close());

  async function askReq<T>(
    question: string,
    fallback: string,
    parse: (raw: string) => T | undefined,
    invalid: string,
  ): Promise<T | typeof RETRY_SIGNAL> {
    const hint = ` ${styler.dim(`[bawaan: ${fallback} | ulangi | batal]`)}`;
    for (let attempt = 0; attempt < MAX_REPROMPTS; attempt++) {
      const raw = await askLine(rl, `${question}${hint}: `, REQUIREMENTS_CANCELLED);
      const control = raw.toLowerCase();
      if (control === "batal" || control === "cancel") {
        throw new ConfigError(REQUIREMENTS_CANCELLED);
      }
      if (control === "ulangi" || control === "retry") {
        return RETRY_SIGNAL;
      }
      const value = parse(raw || fallback);
      if (value !== undefined) return value;
      writeLine(`  ${checkBadge(false, styler)} ${invalid}`);
    }
    throw new ConfigError(
      "Terlalu banyak jawaban kebutuhan proyek tidak valid. Tidak ada yang ditulis.",
    );
  }

  try {
    while (true) {
      renderStepOptions(1, buildProjectRequirementsSetup("target"), styler, writeLine, 5);
      const targets = await askReq(
        "Target proyek",
        DEFAULT_PROJECT_REQUIREMENTS.targets.join(","),
        (raw) => {
          try {
            return parseProjectTargets(raw, DEFAULT_PROJECT_REQUIREMENTS.targets);
          } catch {
            return undefined;
          }
        },
        "Pilih satu atau lebih dari: web, api, extension, apk.",
      );
      if (targets === RETRY_SIGNAL) {
        writeLine("Mengulang interview dari awal...");
        continue;
      }

      renderStepOptions(2, buildProjectRequirementsSetup("experience"), styler, writeLine, 5);
      const experience = await askReq(
        "Tingkat pengalaman",
        DEFAULT_PROJECT_REQUIREMENTS.experience,
        (raw) => {
          const parsed = ProjectExperienceSchema.safeParse(raw.toLowerCase());
          return parsed.success ? parsed.data : undefined;
        },
        "Pilih beginner, intermediate, atau experienced.",
      );
      if (experience === RETRY_SIGNAL) {
        writeLine("Mengulang interview dari awal...");
        continue;
      }

      renderStepOptions(3, buildProjectRequirementsSetup("team_size"), styler, writeLine, 5);
      const team_size = await askReq(
        "Ukuran tim",
        DEFAULT_PROJECT_REQUIREMENTS.team_size,
        (raw) => {
          const parsed = ProjectTeamSizeSchema.safeParse(raw.toLowerCase());
          return parsed.success ? parsed.data : undefined;
        },
        "Pilih solo, small, medium, atau large.",
      );
      if (team_size === RETRY_SIGNAL) {
        writeLine("Mengulang interview dari awal...");
        continue;
      }

      renderStepOptions(4, buildProjectRequirementsSetup("needs"), styler, writeLine, 5);
      const needs = await askReq(
        "Kebutuhan SEO/offline",
        "none",
        (raw) => parseProjectNeeds(raw),
        "Pilih none, seo, offline, atau both.",
      );
      if (needs === RETRY_SIGNAL) {
        writeLine("Mengulang interview dari awal...");
        continue;
      }

      renderStepOptions(5, buildProjectRequirementsSetup("deploy"), styler, writeLine, 5);
      const deploy = await askReq(
        "Target deploy",
        DEFAULT_PROJECT_REQUIREMENTS.deploy,
        (raw) => {
          const parsed = ProjectDeployTargetSchema.safeParse(raw.toLowerCase());
          return parsed.success ? parsed.data : undefined;
        },
        "Pilih undecided, vercel, cloudflare, docker, vps, atau store.",
      );
      if (deploy === RETRY_SIGNAL) {
        writeLine("Mengulang interview dari awal...");
        continue;
      }

      const candidate = ProjectRequirementsSchema.safeParse({
        schema_version: PROJECT_REQUIREMENTS_SCHEMA_VERSION,
        targets,
        experience,
        team_size,
        needs,
        deploy,
        confirmed: true,
      });
      if (!candidate.success || !isScrubbed(candidate.data)) {
        throw new ConfigError("Jawaban kebutuhan proyek tidak valid. Tidak ada yang ditulis.");
      }

      writeLine("\nRingkasan kebutuhan proyek:");
      writeLine(`  Target: ${candidate.data.targets.join(", ")}`);
      writeLine(`  Pengalaman: ${candidate.data.experience}`);
      writeLine(`  Ukuran tim: ${candidate.data.team_size}`);
      writeLine(
        `  Kebutuhan: seo=${candidate.data.needs.seo}, offline=${candidate.data.needs.offline}`,
      );
      writeLine(`  Deploy: ${candidate.data.deploy}`);

      const decision = await askReq(
        "Simpan jawaban kebutuhan proyek? (y/ulangi/batal)",
        "y",
        (raw) => {
          const normalized = raw.toLowerCase();
          if (normalized === "y" || normalized === "yes" || normalized === "use") return "save";
          if (normalized === "n" || normalized === "no") return "cancel";
          return undefined;
        },
        "Pilih y untuk lanjut, ulangi untuk mengulang, atau batal untuk membatalkan.",
      );
      if (decision === RETRY_SIGNAL) {
        writeLine("Mengulang interview dari awal...");
        continue;
      }
      if (decision === "cancel") {
        throw new ConfigError(REQUIREMENTS_CANCELLED);
      }

      const savedPath = await persistIfRequested(candidate.data);
      return { kind: "requirements", answers: candidate.data, replayed: false, savedPath };
    }
  } finally {
    if (ownsRl) rl.close();
  }
}

const MAX_BOOTSTRAP_YAML_BYTES = 96 * 1024;
const CREDENTIAL_YAML_PATH_RE =
  /(?:^|[/\\])(?:\.env[^/\\]*|credentials[^/\\]*|secrets[^/\\]*|id_[^/\\]*)(?:[/\\]|$)/i;

async function readStrictBootstrapYaml(file: string): Promise<unknown> {
  const invalid =
    "Jawaban bootstrap tidak valid: perlu file YAML yang terbaca, berukuran wajar, dan tanpa alias.";
  try {
    const path = resolve(file);
    if (!/\.ya?ml$/i.test(path) || CREDENTIAL_YAML_PATH_RE.test(path)) throw new Error();
    const parentCanonical = await realpath(dirname(path));
    const canonical = await realpath(path);
    if (canonical !== resolve(parentCanonical, basename(path))) throw new Error();
    if (CREDENTIAL_YAML_PATH_RE.test(canonical)) throw new Error();
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BOOTSTRAP_YAML_BYTES)
      throw new Error();
    const handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev)
        throw new Error();
      const bytes = Buffer.alloc(MAX_BOOTSTRAP_YAML_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const result = await handle.read(bytes, size, bytes.length - size, size);
        if (!result.bytesRead) break;
        size += result.bytesRead;
      }
      if (size > MAX_BOOTSTRAP_YAML_BYTES) throw new Error();
      const doc = parseDocument(bytes.toString("utf8", 0, size), {
        schema: "core",
        strict: true,
        uniqueKeys: true,
      });
      if (doc.errors.length || doc.warnings.length) throw new Error();
      return doc.toJS({ maxAliasCount: 0 });
    } finally {
      await handle.close();
    }
  } catch {
    throw new ConfigError(invalid);
  }
}

export type ParsedBootstrapAnswers =
  | { kind: "bootstrap"; answers: BootstrapAnswers }
  | { kind: "requirements-only"; requirements: ProjectRequirements };

/** Read either a full BootstrapAnswers v1 YAML or a ProjectRequirements v1 YAML for replay. */
export async function readBootstrapAnswers(file: string): Promise<ParsedBootstrapAnswers> {
  const raw = await readStrictBootstrapYaml(file);
  const full = BootstrapAnswersSchema.safeParse(raw);
  if (full.success) {
    if (!isScrubbed(full.data)) {
      throw new ConfigError("Jawaban bootstrap mengandung rahasia/kredensial terlarang.");
    }
    return { kind: "bootstrap", answers: full.data };
  }
  const reqOnly = ProjectRequirementsSchema.safeParse(raw);
  if (reqOnly.success) {
    if (!isScrubbed(reqOnly.data)) {
      throw new ConfigError("Jawaban kebutuhan proyek mengandung rahasia/kredensial terlarang.");
    }
    return { kind: "requirements-only", requirements: reqOnly.data };
  }
  throw new ConfigError(
    "Jawaban bootstrap tidak valid: perlu format BootstrapAnswers v1 atau ProjectRequirements v1.",
  );
}

export type BootstrapInterviewOptions = {
  yes?: boolean;
  isTTY?: boolean;
  answersFile?: string;
  platforms?: PlatformId[];
  featureIdea?: string;
  styler?: Styler;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
};

export type BootstrapInterviewResult = {
  requirements: ProjectRequirements;
  stackDecision: ResolvedStackDecision;
  layout: ProjectLayout;
  workspaceTool: MonorepoWorkspaceTool;
  repoPaths: Partial<Record<ProjectTarget, string>>;
  platforms: PlatformId[];
  featureIdea?: string;
  replayed: boolean;
  interactive: boolean;
};

function defaultPolyrepoPaths(
  targets: readonly ProjectTarget[],
): Partial<Record<ProjectTarget, string>> {
  const out: Partial<Record<ProjectTarget, string>> = {};
  for (const target of targets) {
    out[target] = targets.length === 1 ? "." : `../${target}`;
  }
  return out;
}

function defaultStackSelections(
  requirements: ProjectRequirements,
  provided?: Partial<Record<ProjectTarget, StackSelectionInput>>,
): Partial<Record<ProjectTarget, StackSelectionInput>> {
  const selections: Partial<Record<ProjectTarget, StackSelectionInput>> = {};
  for (const target of requirements.targets) {
    selections[target] = provided?.[target] ?? "recommended";
  }
  return selections;
}

/**
 * Run the unified zero-to-setup interview (requirements -> stack -> layout -> platforms -> optional roadmap idea)
 * strictly in memory. Supports `--answers` replay and non-TTY/yes defaults without writing files.
 */
export async function runBootstrapInterview(
  root: string,
  opts: BootstrapInterviewOptions = {},
): Promise<BootstrapInterviewResult> {
  const platformCards = buildInterviewSetup(root, "platform");
  const defaultPlatforms = (
    opts.platforms?.length ? opts.platforms : platformCards.recommended_ids
  ) as PlatformId[];

  if (opts.answersFile) {
    const parsed = await readBootstrapAnswers(opts.answersFile);
    if (parsed.kind === "requirements-only") {
      if (!parsed.requirements.confirmed) {
        throw new ConfigError("Menerapkan jawaban bootstrap butuh confirmed: true.");
      }
      const req = parsed.requirements;
      const layoutSetup = buildLayoutSetup(req);
      const layout = layoutSetup.recommended_ids[0] ?? "polyrepo";
      return {
        requirements: req,
        stackDecision: resolveStackChoices(req, defaultStackSelections(req)),
        layout,
        workspaceTool: "pnpm",
        repoPaths: layout === "polyrepo" ? defaultPolyrepoPaths(req.targets) : {},
        platforms: defaultPlatforms,
        featureIdea: opts.featureIdea?.trim() || undefined,
        replayed: true,
        interactive: false,
      };
    }

    const ans = parsed.answers;
    if (!ans.confirmed || !ans.requirements.confirmed) {
      throw new ConfigError("Menerapkan jawaban bootstrap butuh confirmed: true.");
    }
    const req = ans.requirements;
    const layoutSetup = buildLayoutSetup(req);
    const layout = ans.layout ?? layoutSetup.recommended_ids[0] ?? "polyrepo";
    const repoPaths =
      layout === "polyrepo" ? { ...defaultPolyrepoPaths(req.targets), ...ans.repo_paths } : {};
    const idea = opts.featureIdea?.trim() || ans.feature_idea?.trim() || undefined;
    if (idea && !isScrubbed(idea)) {
      throw new ConfigError("Ide fitur mengandung rahasia/kredensial terlarang.");
    }
    return {
      requirements: req,
      stackDecision: resolveStackChoices(req, defaultStackSelections(req, ans.stacks)),
      layout,
      workspaceTool: ans.workspace_tool ?? "pnpm",
      repoPaths,
      platforms: opts.platforms?.length ? opts.platforms : (ans.platforms ?? defaultPlatforms),
      featureIdea: idea,
      replayed: true,
      interactive: false,
    };
  }

  const interactive = !opts.yes && (opts.isTTY ?? Boolean(process.stdin.isTTY));
  if (!interactive) {
    const reqResult = await runProjectRequirementsInterview(root, {
      yes: opts.yes,
      isTTY: false,
      styler: opts.styler,
      input: opts.input,
      output: opts.output,
    });
    const req = reqResult.answers;
    const suggestions = buildStackSuggestions(req);
    const layoutSetup = buildLayoutSetup(req);
    const defaultLayout = layoutSetup.recommended_ids[0] ?? "polyrepo";
    const idea = opts.featureIdea?.trim() || undefined;
    if (idea && !isScrubbed(idea)) {
      throw new ConfigError("Ide fitur mengandung rahasia/kredensial terlarang.");
    }
    return {
      requirements: req,
      stackDecision: resolveStackChoices(req, defaultStackSelections(req), suggestions),
      layout: defaultLayout,
      workspaceTool: "pnpm",
      repoPaths: defaultLayout === "polyrepo" ? defaultPolyrepoPaths(req.targets) : {},
      platforms: defaultPlatforms,
      featureIdea: idea,
      replayed: false,
      interactive: false,
    };
  }

  const styler = opts.styler ?? createStyler();
  const output = opts.output ?? process.stdout;
  const writeLine = (line: string) => output.write(`${line}\n`);
  const rl = createInterface({ input: opts.input ?? process.stdin, output });
  rl.on("SIGINT", () => rl.close());

  async function askBootstrap<T>(
    question: string,
    fallback: string | undefined,
    parse: (raw: string) => T | undefined,
    invalid: string,
  ): Promise<T> {
    const hint = fallback === undefined ? "" : ` ${styler.dim(`[bawaan: ${fallback}]`)}`;
    for (let attempt = 0; attempt < MAX_REPROMPTS; attempt++) {
      const answer = await askLine(
        rl,
        `${question}${hint}: `,
        "Interview bootstrap dibatalkan. Tidak ada yang ditulis.",
      );
      const value = parse(answer || fallback || "");
      if (value !== undefined) return value;
      writeLine(`  ${checkBadge(false, styler)} ${invalid}`);
    }
    throw new ConfigError("Terlalu banyak jawaban bootstrap tidak valid. Tidak ada yang ditulis.");
  }

  try {
    const reqResult = await runProjectRequirementsInterview(root, {
      yes: false,
      isTTY: true,
      styler,
      input: opts.input,
      output,
      rl,
    });
    const req = reqResult.answers;
    const suggestions = buildStackSuggestions(req);
    const layoutSetup = buildLayoutSetup(req);
    const defaultLayout = layoutSetup.recommended_ids[0] ?? "polyrepo";
    const stackSelections: Partial<Record<ProjectTarget, StackSelectionInput>> = {};
    for (const block of suggestions.targets) {
      writeLine(`\n${styler.cyan("[Stack]")} ${styler.bold(block.ask)}`);
      for (const opt of block.options) {
        const mark = opt.recommended ? styler.green("*") : " ";
        writeLine(`  ${mark} ${opt.id} (${opt.label}) — ${opt.why}`);
        writeLine(`    ${styler.dim(`Trade-off: ${opt.tradeoff}`)}`);
      }
      writeLine(`  ${styler.dim("Ketik id opsi, 'recommended', atau 'custom: <nama stack>'")}`);
      const chosen = await askBootstrap(
        `Stack untuk ${block.target}`,
        "recommended",
        (raw) => {
          try {
            const single = resolveStackChoices(
              { ...req, targets: [block.target] },
              { [block.target]: raw },
              { ...suggestions, targets: [block] },
            );
            return single.choices[0]?.optionId ?? `custom: ${single.choices[0]?.stack ?? raw}`;
          } catch {
            return undefined;
          }
        },
        "Isi id opsi yang tersedia, 'recommended', atau 'custom: <nama stack>'.",
      );
      stackSelections[block.target] = chosen;
    }
    const stackDecision = resolveStackChoices(req, stackSelections, suggestions);

    writeLine(`\n${styler.cyan("[Layout]")} ${styler.bold(layoutSetup.ask)}`);
    for (const opt of layoutSetup.options) {
      const mark = opt.recommended ? styler.green("*") : " ";
      writeLine(`  ${mark} ${opt.id} — ${opt.why}`);
      writeLine(`    ${styler.dim(opt.tradeoff)}`);
    }
    const layout = await askBootstrap(
      "Arsitektur repo",
      defaultLayout,
      (raw) => {
        try {
          return parseLayoutChoice(raw, defaultLayout);
        } catch {
          return undefined;
        }
      },
      "Pilih monorepo atau polyrepo.",
    );

    let workspaceTool: MonorepoWorkspaceTool = "pnpm";
    const repoPaths: Partial<Record<ProjectTarget, string>> = {};
    if (layout === "monorepo") {
      workspaceTool = await askBootstrap(
        "Workspace tool monorepo (pnpm/turbo/nx)",
        "pnpm",
        (raw) => {
          const normalized = raw.trim().toLowerCase();
          return MONOREPO_WORKSPACE_TOOLS.includes(normalized as MonorepoWorkspaceTool)
            ? (normalized as MonorepoWorkspaceTool)
            : undefined;
        },
        "Pilih pnpm, turbo, atau nx.",
      );
    } else {
      const defaults = defaultPolyrepoPaths(req.targets);
      for (const target of req.targets) {
        repoPaths[target] = await askBootstrap(
          `Path repo untuk target ${target}`,
          defaults[target],
          (raw) => {
            const trimmed = raw.trim();
            return trimmed && isScrubbed(trimmed) ? trimmed : undefined;
          },
          "Path repo tidak boleh kosong atau mengandung rahasia.",
        );
      }
    }

    let platforms = defaultPlatforms;
    if (!opts.platforms?.length) {
      renderStepOptions(1, platformCards, styler, writeLine, 1);
      platforms = await askBootstrap(
        "Platform MCP (pisahkan dengan koma, atau recommended)",
        defaultPlatforms.join(","),
        (raw) => {
          try {
            const choices = parsePlatformChoices(raw, defaultPlatforms).filter(
              (id) => id !== "windsurf",
            );
            return choices.length ? choices : undefined;
          } catch {
            return undefined;
          }
        },
        "Pilih minimal satu platform yang didukung.",
      );
    }

    let featureIdea = opts.featureIdea?.trim() || undefined;
    if (!featureIdea) {
      const rawIdea = await askBootstrap(
        "Ide fitur awal untuk roadmap DRAFT (opsional, Enter untuk lewati)",
        "",
        (raw) => {
          const trimmed = raw.trim();
          if (!trimmed) return "";
          if (trimmed.length < 3 || !isScrubbed(trimmed)) return undefined;
          return trimmed;
        },
        "Ide fitur minimal 3 karakter dan tanpa rahasia.",
      );
      featureIdea = rawIdea || undefined;
    }

    return {
      requirements: req,
      stackDecision,
      layout,
      workspaceTool,
      repoPaths,
      platforms,
      featureIdea,
      replayed: false,
      interactive: true,
    };
  } finally {
    rl.close();
  }
}
