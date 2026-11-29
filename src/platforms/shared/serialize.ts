const SAFE_YAML_PLAIN_SCALAR = /^[A-Za-z0-9](?:[A-Za-z0-9 ._/:@-]*[A-Za-z0-9._/:@-])?$/;
const YAML_RESERVED_WORDS = /^(?:true|false|null|yes|no|on|off|~)$/i;

/**
 * Render a string as a safe YAML scalar value.
 * Simple alphanumeric/model identifiers stay unquoted; anything with control chars,
 * newlines, quotes, `: `, ` #`, or reserved YAML words is JSON-double-quoted so
 * frontmatter injection is impossible.
 */
export function yamlScalar(value: string): string {
  if (
    SAFE_YAML_PLAIN_SCALAR.test(value) &&
    !YAML_RESERVED_WORDS.test(value) &&
    !value.includes(": ") &&
    !value.includes(" #")
  ) {
    return value;
  }
  return JSON.stringify(value);
}

export function tomlQuote(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check for ASCII control chars
  if (!/[\u0000-\u001f\u007f"\\]/.test(value)) {
    return `"${value}"`;
  }
  return JSON.stringify(value);
}

export function markdownFrontmatterLines(
  name: string,
  description: string,
  extraLines: readonly string[] = [],
): string[] {
  return [
    "---",
    `name: ${yamlScalar(name)}`,
    `description: ${yamlScalar(description)}`,
    ...extraLines,
    "---",
  ];
}

export function resolveModel(rawModel: string | undefined): {
  model: string;
  explicitModel: string | undefined;
} {
  const trimmed = rawModel?.trim();
  const model = trimmed && trimmed.length > 0 ? trimmed : "inherit";
  return { model, explicitModel: model !== "inherit" ? model : undefined };
}
