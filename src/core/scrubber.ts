import type { McpToolName } from "@catenext/shared";

/** Best-effort redaction of recognizable secrets before text is stored or returned by Catenext. */

interface Rule {
  kind: string;
  pattern: RegExp;
  /** Bila ada, hanya grup ini yang disensor (prefiks/nama variabel tetap terlihat). */
  replace?: (match: string, ...groups: string[]) => string;
}

const redact = (kind: string) => `[REDACTED:${kind}]`;

const RULES: Rule[] = [
  {
    kind: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 _-]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    kind: "url_password",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"[\]()<>'`{},;]*:)([^\s@/"[\]()<>'`{},;]+)(@)/gi,
    replace: (m, pre, pw, at) =>
      pw.includes("[REDACTED:") ? m : `${pre}${redact("url_password")}${at}`,
  },
  { kind: "catenext_key", pattern: /\bctnx_[A-Za-z0-9_-]{8,}/g },
  { kind: "aws_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  },
  { kind: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{20,}/g },
  {
    kind: "slack_token",
    pattern: /\b(?:xox[abposr]-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})/g,
  },
  { kind: "stripe_key", pattern: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g },
  {
    kind: "llm_api_key",
    pattern: /\bsk-(?:(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{20,})/g,
  },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{20,}/g },
  { kind: "huggingface_token", pattern: /\bhf_[A-Za-z0-9]{20,}/g },
  { kind: "gitlab_token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: "pypi_token", pattern: /\bpypi-[A-Za-z0-9_-]{20,}/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    kind: "bearer_token",
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: (m, pre, tok) => (tok.includes("[REDACTED:") ? m : `${pre}${redact("bearer_token")}`),
  },
  {
    // Azure storage / Service Bus connection strings: `AccountKey=<base64>`, `SharedAccessKey=...`.
    kind: "azure_key",
    pattern: /\b((?:Account|SharedAccess)Key\s*=\s*)([A-Za-z0-9+/]{16,}={0,2})/gi,
    replace: (_m, pre) => `${pre}${redact("azure_key")}`,
  },
  {
    // Azure SAS signature (`?sv=...&sig=<urlencoded base64>`). Requires `sig=` as a whole word so
    // prose like "signature" or "sig" never matches.
    kind: "azure_sas",
    pattern: /\b(sig=)([A-Za-z0-9%+/_-]{16,}={0,2})/gi,
    replace: (_m, pre) => `${pre}${redact("azure_sas")}`,
  },
  {
    // `cmdkey /generic:host /user:me /pass:secret` (quoted or bare). Bounded window keeps it linear.
    kind: "cmdkey_password",
    pattern: /\b(cmdkey\b[^\r\n]{0,300}?[\s"']\/pass:)("[^"\r\n]*"|[^\s"]+)/gi,
    replace: (m, pre, pw) => (pw.includes("[REDACTED:") ? m : `${pre}${redact("cmdkey_password")}`),
  },
  {
    // `net use Z: \\server\share <password> /user:me` — positional password after the UNC share.
    kind: "net_use_password",
    pattern:
      /\b(net\s+use\s+(?:(?:[A-Za-z]:|\*)\s+)?\\\\[^\s"]+\s+)("[^"\r\n]*"|[^\s"/*&|;][^\s"]*)/gi,
    replace: (m, pre, pw) =>
      pw.includes("[REDACTED:") ? m : `${pre}${redact("net_use_password")}`,
  },
  {
    // `net use \\server\share /user:me <password>` — positional password right after /user.
    kind: "net_use_password",
    pattern:
      /\b(net\s+use\b[^\r\n]{0,300}?\s\/u(?:ser)?:[^\s"]+\s+)("[^"\r\n]*"|[^\s"/*&|;][^\s"]*)/gi,
    replace: (m, pre, pw) =>
      pw.includes("[REDACTED:") ? m : `${pre}${redact("net_use_password")}`,
  },
  {
    // KEY=value / password: value / "api_key": "secret-val" / PASSWORD="my secret pass".
    // Nilai dianggap secret bila >= 12 karakter, atau >= 6 karakter dan mengandung angka/simbol
    // (agar prosa biasa tidak ikut tersensor).
    kind: "assignment",
    pattern:
      /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|auth)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*)(?:(["'])((?:\\.|(?!\3)[^\\\n\r])+)\3|([^\s"'`,;]*[^\s"'`,;.)]))/gi,
    replace: (m, name, sep, quote, quotedVal, unquotedVal) => {
      const value = quotedVal ?? unquotedVal ?? "";
      if (value.includes("[REDACTED:")) return m;
      const looksSecret = value.length >= 12 || (value.length >= 6 && /[0-9\W_]/.test(value));
      if (!looksSecret) return m;
      const q = quote ?? "";
      return `${name}${sep}${q}${redact("assignment")}${q}`;
    },
  },
];

/** Structured identity/metadata keys exempted per MCP tool so free text is scrubbed cleanly. */
export const SCRUB_TOOL_FIELDS: Partial<Record<McpToolName, readonly string[]>> = {
  review_pull_request: ["action", "task_id", "head_sha"],
  manage_task: [
    "action",
    "task_id",
    "agent_alias",
    "role",
    "category",
    "last_commit_hash",
    "head_sha",
    "git_branch",
    "base_branch",
  ],
  save_document: ["slug", "kind", "expected_version"],
  get_document: ["slug", "section"],
  search_context: ["sources", "limit"],
  create_epic: [],
  update_task: [
    "task_id",
    "persona",
    "persona_id",
    "role",
    "target_repo",
    "scope_files",
    "doc_refs",
  ],
  update_epic: ["epic_id"],
  create_tasks: [
    "epic_id",
    "ref",
    "depends_on",
    "target_repo",
    "role",
    "persona",
    "scope_files",
    "doc_refs",
  ],
  upsert_persona: ["alias", "role", "repos"],
  remove_persona: ["alias"],
  save_repo_skill: ["name"],
  manage_roots: ["action", "persona", "root_id", "path"],
  graph_neighbors: ["path", "paths"],
  symbol_search: ["query"],
  graph_summary: [],
  graph_impact: ["path"],
};

export const DEFAULT_SCRUB_SKIP_KEYS: ReadonlySet<string> = new Set([
  "task_id",
  "epic_id",
  "lease_id",
  "last_commit_hash",
  "head_sha",
  "session_id",
  "worktree_path",
  "branch",
  "git_branch",
  "base_branch",
  "url",
  "ref",
  "depends_on",
  "action",
  "decision",
  "agent_alias",
  "alias",
  "role",
  "persona",
  "persona_id",
  "repos",
  "target_repo",
  "category",
  "status",
  "slug",
  "section",
  "outline_only",
  "compact",
  "kind",
  "name",
  "revision",
  "sources",
  "path",
  "paths",
  "scope_files",
  "doc_refs",
  "query",
  "root_id",
  "expected_version",
  "limit",
]);

export interface ScrubResult<T> {
  value: T;
  /** Jumlah sensor per jenis, mis. { github_token: 1 }. */
  redactions: Record<string, number>;
  total: number;
}

/**
 * Rules still applied to exempted (skip-key) fields: credentials embedded in a URL userinfo
 * (`https://user:token@host`, `https://ghp_...@host`), secret-named query/fragment params, or
 * high-confidence token patterns inside URLs are never legitimate identity metadata.
 */
const URL_TOKEN_KINDS = new Set([
  "catenext_key",
  "aws_key",
  "github_token",
  "npm_token",
  "slack_token",
  "stripe_key",
  "llm_api_key",
  "google_api_key",
  "huggingface_token",
  "gitlab_token",
  "pypi_token",
  "jwt",
]);

const URL_TOKEN_RULES = RULES.filter((rule) => URL_TOKEN_KINDS.has(rule.kind));
const URL_USERINFO_TOKEN_PATTERNS = URL_TOKEN_RULES.map(
  (rule) => new RegExp(rule.pattern.source, rule.pattern.flags.replace("g", "")),
);

const URL_SPAN_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s"[\]()<>'`{},;]|\[REDACTED:[a-z_]+\])+/gi;

const URL_SECRET_PARAM_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret|token|passw(?:or)?d|pwd|auth|authorization|signature|sig|credential|key)(?:$|[_-])|token|secret|passw(?:or)?d|api[_-]?key|apikey/i;

const URL_USERINFO_RULE: Rule = {
  kind: "url_password",
  pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@"[\]()<>'`{},;]+)(@)/gi,
  replace: (m, scheme, userinfo, at) => {
    if (userinfo.includes("[REDACTED:")) return m;
    const colon = userinfo.indexOf(":");
    if (colon >= 0) return `${scheme}${userinfo.slice(0, colon + 1)}${redact("url_password")}${at}`;
    const tokenLike = URL_USERINFO_TOKEN_PATTERNS.some((pattern) => pattern.test(userinfo));
    return tokenLike ? `${scheme}${redact("url_password")}${at}` : m;
  },
};

const URL_QUERY_SECRET_RULE: Rule = {
  kind: "url_query_secret",
  pattern: /([?&#])([^=&#]+)=([^&#]*)/g,
  replace: (m, sep, name, value) => {
    if (!value || value.includes("[REDACTED:") || !URL_SECRET_PARAM_RE.test(name)) return m;
    return `${sep}${name}=${redact("url_query_secret")}`;
  },
};

const URL_CREDENTIAL_RULES: readonly Rule[] = [
  URL_USERINFO_RULE,
  URL_QUERY_SECRET_RULE,
  ...URL_TOKEN_RULES,
];

function applyRules(text: string, rules: readonly Rule[], counts: Record<string, number>): string {
  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      const match = args[0] as string;
      const groups = args.slice(1, -2) as string[];
      const replaced = rule.replace ? rule.replace(match, ...groups) : redact(rule.kind);
      if (replaced !== match) counts[rule.kind] = (counts[rule.kind] ?? 0) + 1;
      return replaced;
    });
  }
  return out;
}

export function scrubText(text: string, counts: Record<string, number> = {}): string {
  return applyRules(text, RULES, counts);
}

/** Minimal scrub for exempted fields: only URL-embedded credentials are redacted. */
export function scrubUrlCredentials(text: string, counts: Record<string, number> = {}): string {
  return text.replace(URL_SPAN_RE, (url) => applyRules(url, URL_CREDENTIAL_RULES, counts));
}

/** Sensor semua string di dalam objek/array (rekursif). Kunci objek tidak diubah. */
export function scrubDeep<T>(value: T, skipKeys: ReadonlySet<string> = new Set()): ScrubResult<T> {
  const counts: Record<string, number> = {};
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") {
      return key && skipKeys.has(key) ? scrubUrlCredentials(v, counts) : scrubText(v, counts);
    }
    if (Array.isArray(v)) return v.map((item) => walk(item, key));
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, inner]) => [k, walk(inner, k)]));
    }
    return v;
  };
  const scrubbed = walk(value) as T;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return { value: scrubbed, redactions: counts, total };
}

export function describeRedactions(r: { redactions: Record<string, number>; total: number }) {
  const parts = Object.entries(r.redactions).map(([k, n]) => `${k}×${n}`);
  return `Secret scrubber menyensor ${r.total} potensi secret (${parts.join(", ")}).`;
}
