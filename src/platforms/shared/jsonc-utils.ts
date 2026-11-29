import { applyEdits, createScanner, type Edit, type Node } from "jsonc-parser";

// jsonc-parser publishes SyntaxKind as an ambient const enum.
export const COMMA_TOKEN = 5;
export const LINE_COMMENT = 12;
export const BLOCK_COMMENT = 13;
export const EOF_TOKEN = 17;

export const keyOf = (node: Node): unknown => node.children?.[0]?.value;
export const endOf = (node: Node): number => node.offset + node.length;
const blank = (text: string) => /^[ \t]*\r?$/.test(text);

export function scanNext(source: string, from: number) {
  const scanner = createScanner(source, true);
  scanner.setPosition(from);
  const kind = scanner.scan();
  return { kind, offset: scanner.getTokenOffset() };
}

export function formatJsonc(source: string) {
  return {
    eol: source.includes("\r\n") ? "\r\n" : "\n",
    indent: /^([ \t]+)"/m.exec(source)?.[1] ?? "  ",
  };
}

export function depthOf(node: Node): number {
  let depth = 0;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "object" || parent.type === "array") depth++;
  }
  return depth;
}

/** Erase one object property or array element plus its comma; drop its line if it stood alone. */
export function eraseMember(source: string, container: Node, member: Node): string {
  const members = container.children ?? [];
  const prev = members[members.indexOf(member) - 1];
  const next = scanNext(source, endOf(member));
  let start = member.offset;
  let end = endOf(member);
  if (next.kind === COMMA_TOKEN) {
    end = next.offset + 1;
  } else if (prev) {
    const comma = scanNext(source, endOf(prev));
    if (comma.kind === COMMA_TOKEN && blank(source.slice(comma.offset + 1, start))) {
      start = comma.offset;
    } else if (comma.kind === COMMA_TOKEN) {
      source = applyEdits(source, [{ offset: comma.offset, length: 1, content: "" }]);
      start--;
      end--;
    }
  }
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  const newline = source.indexOf("\n", end);
  const lineEnd = newline === -1 ? source.length : newline;
  if (blank(source.slice(lineStart, start)) && blank(source.slice(end, lineEnd))) {
    start = lineStart;
    end = newline === -1 ? source.length : newline + 1;
  } else {
    // Inline member: swallow the spaces it leaves behind on the same line.
    while (end < lineEnd && (source[end] === " " || source[end] === "\t")) end++;
  }
  const edit: Edit = { offset: start, length: end - start, content: "" };
  return applyEdits(source, [edit]);
}

/** Append rendered members (JSON text, may span lines) before the container's closing token. */
export function appendMembers(
  source: string,
  container: Node,
  rendered: readonly string[],
): string {
  const { eol, indent } = formatJsonc(source);
  const close = endOf(container) - 1;
  const lineStart = source.lastIndexOf("\n", close - 1) + 1;
  const closingIndent = source.slice(lineStart, close);
  const ownLine = /^[ \t]*$/.test(closingIndent) && lineStart > container.offset;
  const outer = ownLine ? closingIndent : indent.repeat(depthOf(container));
  const member = outer + indent;
  const body = rendered
    .map((text) => member + text.replace(/\r?\n/g, `${eol}${member}`))
    .join(`,${eol}`);
  const edits: Edit[] = [];
  const last = container.children?.at(-1);
  if (last && scanNext(source, endOf(last)).kind !== COMMA_TOKEN) {
    edits.push({ offset: endOf(last), length: 0, content: "," });
  }
  edits.push(
    ownLine
      ? { offset: lineStart, length: 0, content: `${body}${eol}` }
      : { offset: close, length: 0, content: `${eol}${body}${eol}${outer}` },
  );
  return applyEdits(source, edits);
}

/** Single-line container without comments (safe to re-render as a whole). */
export function isPlainInline(source: string, container: Node): boolean {
  const text = source.slice(container.offset, endOf(container));
  if (text.includes("\n")) return false;
  const scanner = createScanner(text, false);
  for (let kind = scanner.scan(); kind !== EOF_TOKEN; kind = scanner.scan()) {
    if (kind === LINE_COMMENT || kind === BLOCK_COMMENT) return false;
  }
  return true;
}

/**
 * After erasing, re-inline a container whose remaining members start on its opening line
 * (`["a"\n  ]` -> `["a"]`, `[\n  ]` -> `[]`), undoing the layout `appendMembers` produced.
 */
export function collapseTail(source: string, container: Node): string {
  const close = endOf(container) - 1;
  const last = container.children?.at(-1);
  const from = last ? endOf(last) : container.offset + 1;
  const gap = source.slice(from, close);
  if (!gap.includes("\n") || !/^\s*$/.test(gap)) return source;
  if (last && source.slice(container.offset, last.offset).includes("\n")) return source;
  return applyEdits(source, [{ offset: from, length: gap.length, content: "" }]);
}

export const renderProperty = (source: string, key: string, value: unknown) =>
  `${JSON.stringify(key)}: ${JSON.stringify(value, null, formatJsonc(source).indent)}`;
