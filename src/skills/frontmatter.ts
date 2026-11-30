// SKILL.md frontmatter parser.
//
// The skills extension forwards frontmatter to hosts "unchanged", so
// the parse has to agree with what a real YAML parser would produce.
// The toolkit keeps runtime deps minimal, so instead of pulling in a
// YAML library this accepts the subset skill authors actually write —
// scalars (plain, quoted, folded `>` and literal `|` blocks), nested
// mappings, and sequences of scalars — and throws on anything else.
// A loud failure at server boot beats silently shipping frontmatter
// that differs from what the author meant.

export class FrontmatterError extends Error {
  constructor(
    message: string,
    // 1-based line number within the SKILL.md file, when known.
    readonly line?: number,
  ) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = "FrontmatterError";
  }
}

export type FrontmatterValue =
  | string
  | number
  | boolean
  | null
  | FrontmatterValue[]
  | { [key: string]: FrontmatterValue };

export interface ParsedFrontmatter {
  data: Record<string, FrontmatterValue>;
  // Everything after the closing `---` line.
  body: string;
}

interface Line {
  // 1-based line number in the original file.
  no: number;
  indent: number;
  // Line content with indentation removed; "" for blank lines.
  text: string;
  // Original line, for block scalars that need exact indentation.
  raw: string;
}

const KEY_RE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?:\s+(.*))?$/;
const BLOCK_HEADER_RE = /^([|>])([+-]?)$/;
const INT_RE = /^[-+]?[0-9]+$/;
const FLOAT_RE = /^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*|[0-9]+(?:\.[0-9]*)?[eE][-+]?[0-9]+)$/;

export function parseFrontmatter(source: string): ParsedFrontmatter {
  const text = source.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    throw new FrontmatterError("SKILL.md must start with a `---` frontmatter line", 1);
  }
  const rawLines = text.split("\n");
  const end = rawLines.indexOf("---", 1);
  if (end === -1) {
    throw new FrontmatterError("frontmatter is missing its closing `---` line");
  }

  const lines: Line[] = [];
  for (let i = 1; i < end; i++) {
    const raw = rawLines[i];
    if (/^ *\t/.test(raw)) {
      throw new FrontmatterError("tabs are not allowed for indentation", i + 1);
    }
    const trimmed = raw.trimStart();
    lines.push({ no: i + 1, indent: raw.length - trimmed.length, text: trimmed.trimEnd(), raw });
  }

  const state = { lines, pos: 0 };
  skipBlank(state);
  const data = state.pos < lines.length ? parseMapping(state, 0) : {};
  skipBlank(state);
  if (state.pos < lines.length) {
    const l = lines[state.pos];
    throw new FrontmatterError(`unexpected indentation`, l.no);
  }
  return { data, body: rawLines.slice(end + 1).join("\n") };
}

interface State {
  lines: Line[];
  pos: number;
}

function isBlank(l: Line): boolean {
  return l.text === "" || l.text.startsWith("#");
}

function skipBlank(s: State): void {
  while (s.pos < s.lines.length && isBlank(s.lines[s.pos])) s.pos++;
}

function parseMapping(s: State, indent: number): Record<string, FrontmatterValue> {
  const out: Record<string, FrontmatterValue> = {};
  while (true) {
    skipBlank(s);
    if (s.pos >= s.lines.length) return out;
    const line = s.lines[s.pos];
    if (line.indent < indent) return out;
    if (line.indent > indent) {
      throw new FrontmatterError("unexpected indentation", line.no);
    }
    const m = KEY_RE.exec(line.text);
    if (!m) {
      throw new FrontmatterError(`expected \`key: value\`, got \`${line.text}\``, line.no);
    }
    const key = m[1];
    if (Object.hasOwn(out, key)) {
      throw new FrontmatterError(`duplicate key \`${key}\``, line.no);
    }
    s.pos++;
    out[key] = parseValue(s, line, indent, m[2] ?? "");
  }
}

// Parses the value that follows `key:` on `line`. `rest` is the text
// after the colon; an empty `rest` means the value (if any) is a
// nested block on the following lines.
function parseValue(s: State, line: Line, indent: number, rest: string): FrontmatterValue {
  const header = BLOCK_HEADER_RE.exec(rest);
  if (header) {
    return parseBlockScalar(s, indent, header[1] as "|" | ">", header[2] as "" | "+" | "-");
  }
  if (rest !== "" && !rest.startsWith("#")) {
    return parseInlineScalar(rest, line.no);
  }

  // Nested block: find the first content line to decide its shape.
  let peek = s.pos;
  while (peek < s.lines.length && isBlank(s.lines[peek])) peek++;
  const next = s.lines[peek];
  // A sequence may sit at the same indent as its key (`key:\n- a`).
  if (next && next.text.startsWith("- ") && next.indent >= indent) {
    s.pos = peek;
    return parseSequence(s, next.indent);
  }
  if (next && next.indent > indent) {
    s.pos = peek;
    return parseMapping(s, next.indent);
  }
  return null;
}

function parseSequence(s: State, indent: number): FrontmatterValue[] {
  const out: FrontmatterValue[] = [];
  while (true) {
    skipBlank(s);
    if (s.pos >= s.lines.length) return out;
    const line = s.lines[s.pos];
    if (line.indent < indent || !(line.text === "-" || line.text.startsWith("- "))) return out;
    if (line.indent > indent) {
      throw new FrontmatterError("unexpected indentation", line.no);
    }
    const item = line.text.slice(1).trim();
    if (item === "" || KEY_RE.test(item) || item.startsWith("- ")) {
      throw new FrontmatterError(
        "only sequences of scalars are supported (no nested mappings or sequences)",
        line.no,
      );
    }
    s.pos++;
    out.push(parseInlineScalar(item, line.no));
  }
}

function parseBlockScalar(
  s: State,
  parentIndent: number,
  style: "|" | ">",
  chomp: "" | "+" | "-",
): string {
  // Collect the block: every following line that is blank or indented
  // deeper than the parent key. Block indent comes from the first
  // non-blank line, per YAML's auto-detection rule.
  const collected: Line[] = [];
  let blockIndent = -1;
  while (s.pos < s.lines.length) {
    const l = s.lines[s.pos];
    const blank = l.raw.trim() === "";
    if (!blank && l.indent <= parentIndent) break;
    if (!blank && blockIndent === -1) blockIndent = l.indent;
    if (!blank && l.indent < blockIndent) {
      throw new FrontmatterError("block scalar line is less indented than the block", l.no);
    }
    collected.push(l);
    s.pos++;
  }
  if (blockIndent === -1) return "";

  const content = collected.map((l) => (l.raw.trim() === "" ? "" : l.raw.slice(blockIndent)));
  let trailing = 0;
  while (content.length > 0 && content[content.length - 1] === "") {
    content.pop();
    trailing++;
  }

  const joined = style === "|" ? content.join("\n") : fold(content);
  if (chomp === "-") return joined;
  if (chomp === "+") return `${joined}\n${"\n".repeat(trailing)}`;
  return `${joined}\n`;
}

// YAML folding: line breaks between adjacent normal lines become
// spaces; blank lines become newlines; lines indented past the block
// indent ("more-indented") keep their surrounding line breaks.
function fold(lines: string[]): string {
  let out = "";
  let breaks = 0;
  let first = true;
  let prevMore = false;
  for (const line of lines) {
    if (line === "") {
      breaks++;
      continue;
    }
    const more = /^\s/.test(line);
    if (first) {
      out += "\n".repeat(breaks) + line;
      first = false;
    } else if (breaks === 0) {
      out += (more || prevMore ? "\n" : " ") + line;
    } else {
      out += "\n".repeat(more || prevMore ? breaks + 1 : breaks) + line;
    }
    breaks = 0;
    prevMore = more;
  }
  return out;
}

function parseInlineScalar(raw: string, lineNo: number): FrontmatterValue {
  const text = raw.trim();
  if (text.startsWith('"')) return parseDoubleQuoted(text, lineNo);
  if (text.startsWith("'")) return parseSingleQuoted(text, lineNo);
  if (text.startsWith("[")) return parseFlowSequence(text, lineNo);
  if (text.startsWith("{")) {
    throw new FrontmatterError("flow mappings (`{...}`) are not supported", lineNo);
  }
  if (/^[&*!%@`]/.test(text)) {
    throw new FrontmatterError(
      `anchors, aliases, tags, and reserved indicators are not supported: \`${text}\``,
      lineNo,
    );
  }
  // A plain scalar ends at ` #` (an inline comment).
  const hash = text.search(/\s#/);
  const plain = hash === -1 ? text : text.slice(0, hash).trimEnd();
  if (/:\s/.test(plain) || plain.endsWith(":")) {
    throw new FrontmatterError(
      `plain value contains \`: \`; quote it: \`${plain}\``,
      lineNo,
    );
  }
  return resolvePlain(plain);
}

function resolvePlain(text: string): FrontmatterValue {
  if (/^(?:null|Null|NULL|~)$/.test(text) || text === "") return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (INT_RE.test(text) || FLOAT_RE.test(text)) return Number(text);
  return text;
}

function parseDoubleQuoted(text: string, lineNo: number): string {
  const end = findClosingDoubleQuote(text);
  if (end === -1) throw new FrontmatterError("unterminated double-quoted string", lineNo);
  assertOnlyComment(text.slice(end + 1), lineNo);
  // YAML double-quoted escapes are a superset of JSON's; the common
  // ones (\n, \t, \", \\, \uXXXX) agree, and JSON.parse rejects the
  // rest rather than misreading them.
  try {
    return JSON.parse(text.slice(0, end + 1)) as string;
  } catch {
    throw new FrontmatterError(`unsupported escape in ${text.slice(0, end + 1)}`, lineNo);
  }
}

function findClosingDoubleQuote(text: string): number {
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i;
  }
  return -1;
}

function parseSingleQuoted(text: string, lineNo: number): string {
  let out = "";
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      assertOnlyComment(text.slice(i + 1), lineNo);
      return out;
    }
    out += text[i];
  }
  throw new FrontmatterError("unterminated single-quoted string", lineNo);
}

function parseFlowSequence(text: string, lineNo: number): FrontmatterValue[] {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  let closed = -1;
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      current += c;
      if (c === "\\" && quote === '"') current += text[++i] ?? "";
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === "[" || c === "{") {
      throw new FrontmatterError("nested flow collections are not supported", lineNo);
    } else if (c === ",") {
      items.push(current);
      current = "";
    } else if (c === "]") {
      closed = i;
      break;
    } else {
      current += c;
    }
  }
  if (closed === -1) throw new FrontmatterError("unterminated flow sequence", lineNo);
  assertOnlyComment(text.slice(closed + 1), lineNo);
  if (current.trim() !== "" || items.length > 0) items.push(current);
  return items
    .map((item) => item.trim())
    .filter((item, i, all) => !(item === "" && i === all.length - 1))
    .map((item) => {
      if (item === "") throw new FrontmatterError("empty flow sequence entry", lineNo);
      return parseInlineScalar(item, lineNo);
    });
}

function assertOnlyComment(rest: string, lineNo: number): void {
  const t = rest.trim();
  if (t !== "" && !t.startsWith("#")) {
    throw new FrontmatterError(`unexpected text after quoted value: \`${t}\``, lineNo);
  }
}
