export const MAX_INDEXED_FILE_SYMBOLS = 80;

export const CODE_EXT = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".php",
  ".vue",
  ".svelte",
]);

export const DOC_EXT = new Set([".md", ".mdx"]);
export const INDEXABLE_EXT = new Set([...CODE_EXT, ...DOC_EXT]);

export const TS_JS_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
export const SFC_EXT = new Set([".vue", ".svelte"]);

export const TS_JS_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [
    /^(?:\s*export\s+(?:default\s+)?|(?=\S))(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_][\w$]*)/,
    "function",
  ],
  [
    /^(?:\s*export\s+(?:default\s+)?|(?=\S))(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_][\w$]*)/,
    "class",
  ],
  [/^(?:\s*export\s+|(?=\S))(?:declare\s+)?interface\s+([A-Za-z_][\w$]*)/, "interface"],
  [/^(?:\s*export\s+|(?=\S))(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_][\w$]*)/, "enum"],
  [/^(?:\s*export\s+|(?=\S))(?:declare\s+)?type\s+([A-Za-z_][\w$]*)\b(?:\s*<.*>)?\s*=/, "type"],
  [
    /^(?:\s*export\s+|(?=\S))(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_][\w$]*)\s*(?::[^=]+)?=/,
    "variable",
  ],
];

const PYTHON_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:async\s+)?def\s+([A-Za-z_][\w$]*)\s*\(/, "function"],
  [/^class\s+([A-Za-z_][\w$]*)\s*[:(]/, "class"],
];

const GO_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/, "function"],
  [/^type\s+([A-Za-z_]\w*)\b/, "type"],
];

const RUST_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [
    /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:const|async|unsafe|extern(?:\s+"[^"]+")?)\s+)*fn\s+([A-Za-z_]\w*)/,
    "function",
  ],
  [/^(?:pub(?:\s*\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, "struct"],
  [/^(?:pub(?:\s*\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, "enum"],
  [/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/, "trait"],
];

const PHP_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [/^\s*namespace\s+([A-Za-z_][A-Za-z0-9_\\]*)\s*[;{]/, "namespace"],
  [/^\s*(?:(?:abstract|final|readonly)\s+)*class\s+([A-Za-z_]\w*)/, "class"],
  [/^\s*interface\s+([A-Za-z_]\w*)/, "interface"],
  [/^\s*trait\s+([A-Za-z_]\w*)/, "trait"],
  [/^\s*enum\s+([A-Za-z_]\w*)/, "enum"],
  [
    /^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/,
    "function",
  ],
];

const JAVA_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [
    /^\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed|strictfp)\s+)*(?:class|record)\s+([A-Za-z_]\w*)/,
    "class",
  ],
  [
    /^\s*(?:(?:public|protected|private|abstract|static|sealed|non-sealed)\s+)*@?interface\s+([A-Za-z_]\w*)/,
    "interface",
  ],
  [/^\s*(?:(?:public|protected|private|static)\s+)*enum\s+([A-Za-z_]\w*)/, "enum"],
  [
    /^\s*(?:@[A-Za-z_]\w*(?:\([^)]*\))?\s+)*(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+)*(?:<[^>{};]+>\s+)?(?:[^=;{}()]+\s+)?([A-Za-z_]\w*)\s*\(/,
    "function",
  ],
  [
    /^\s*(?!(?:return|throw|new|if|else|for|while|switch|catch|try|do|case|assert|package|import|super|this)\b)(?:<[^>{};]+>\s+)?[A-Za-z_][\w$.<>[\],\s?]*\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:throws\s+[A-Za-z0-9_.,\s]+)?(?:\{.*|;)\s*$/,
    "function",
  ],
];

const KOTLIN_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [/^\s*(?:(?:public|private|protected|internal)\s+)*enum\s+class\s+([A-Za-z_]\w*)/, "enum"],
  [
    /^\s*(?:(?:public|private|protected|internal|sealed|fun)\s+)*interface\s+([A-Za-z_]\w*)/,
    "interface",
  ],
  [
    /^\s*(?:(?:public|private|protected|internal|open|abstract|final|sealed|data|inner|value|annotation|expect|actual)\s+)*class\s+([A-Za-z_]\w*)/,
    "class",
  ],
  [/^\s*(?:(?:public|private|protected|internal|companion)\s+)*object\s+([A-Za-z_]\w*)/, "class"],
  [
    /^\s*(?:(?:public|private|protected|internal|override|open|final|abstract|suspend|inline|infix|operator|tailrec|external|expect|actual)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[A-Za-z_][\w.<>?,\s]*\.)?([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\(/,
    "function",
  ],
];

const ALL_SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  ...TS_JS_SYMBOL_PATTERNS,
  ...PYTHON_SYMBOL_PATTERNS,
  ...RUST_SYMBOL_PATTERNS,
  ...GO_SYMBOL_PATTERNS,
  ...PHP_SYMBOL_PATTERNS,
  ...KOTLIN_SYMBOL_PATTERNS,
  ...JAVA_SYMBOL_PATTERNS,
];

export function patternsForExt(ext?: string): Array<[RegExp, string]> {
  const normalizedExt = ext?.toLowerCase();
  if (!normalizedExt) return ALL_SYMBOL_PATTERNS;
  if (TS_JS_EXT.has(normalizedExt) || SFC_EXT.has(normalizedExt)) return TS_JS_SYMBOL_PATTERNS;
  if (normalizedExt === ".py") return PYTHON_SYMBOL_PATTERNS;
  if (normalizedExt === ".go") return GO_SYMBOL_PATTERNS;
  if (normalizedExt === ".rs") return RUST_SYMBOL_PATTERNS;
  if (normalizedExt === ".php") return PHP_SYMBOL_PATTERNS;
  if (normalizedExt === ".java") return JAVA_SYMBOL_PATTERNS;
  if (normalizedExt === ".kt") return KOTLIN_SYMBOL_PATTERNS;
  return ALL_SYMBOL_PATTERNS;
}
