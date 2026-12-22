// v0.38 Schema Pack loader — YAML/JSON sniffing + normalization.
//
// Pack authors choose YAML or JSON. The loader sniffs by file extension
// (`.yaml` / `.yml` / `.json`), parses through the appropriate path, and
// normalizes to a single `SchemaPackManifest` shape before validation
// (manifest-v1.ts handles the validation half).
//
// YAML parsing: hand-rolled following the `storage-config.ts` pattern.
// Avoids js-yaml dependency add (gbrain already ships ~70% of its YAML
// touchpoints hand-parsed). For pack manifests, the YAML subset we accept
// is intentionally narrow: scalars, lists, nested objects up to 4 levels
// deep, no anchors, no aliases, no tags. If users want broader YAML,
// they ship JSON.
//
// Fail-loud: a line the parser cannot place throws SchemaPackLoaderError
// with its number; a pack is never returned without the rest of its file. Empty file → INVALID_SHAPE. Unknown extension → falls
// through to JSON.parse attempt.

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { parseSchemaPackManifest, type SchemaPackManifest } from './manifest-v1.ts';

export type SchemaPackLoaderErrorCode = 'PARSE_ERROR' | 'FILE_NOT_FOUND' | 'UNSUPPORTED_EXTENSION' | 'PACK_TOO_LARGE';

export class SchemaPackLoaderError extends Error {
  readonly code: SchemaPackLoaderErrorCode;
  readonly path: string;

  constructor(code: SchemaPackLoaderErrorCode, message: string, path: string) {
    super(message);
    this.name = 'SchemaPackLoaderError';
    this.code = code;
    this.path = path;
  }
}

/**
 * The most bytes a pack file may hold (#6432). A hand-written manifest is
 * tens of KB; a mutable pack past this bound is almost certainly the
 * backslash-doubling growth an older release produced, and loading it is
 * what took every CLI process to tens of GB of memory. The bound is read
 * from the file size before any byte is allocated. Override:
 * `GBRAIN_SCHEMA_PACK_MAX_BYTES` (also the doctor warn bound's default).
 */
export const SCHEMA_PACK_MAX_BYTES_DEFAULT = 8 * 1024 * 1024;
export const OVERSIZED_PACK_RUNBOOK = 'docs/architecture/schema-packs.md#oversized-pack';

export function schemaPackMaxBytes(): number {
  const raw = process.env.GBRAIN_SCHEMA_PACK_MAX_BYTES;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : SCHEMA_PACK_MAX_BYTES_DEFAULT;
}

export function formatPackBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/**
 * Load + parse + validate a pack from disk. Returns the validated manifest.
 * Throws SchemaPackLoaderError (file/parse/size errors) or
 * SchemaPackManifestError (shape/version errors). The size check runs on
 * the open descriptor before the read, and the read is bounded to that
 * size, so a file that grows under us never allocates past the bound.
 */
export function loadPackFromFile(path: string, opts: { maxBytes?: number } = {}): SchemaPackManifest {
  const maxBytes = opts.maxBytes ?? schemaPackMaxBytes();
  let fd = -1;
  let content: string;
  try {
    try {
      fd = openSync(path, 'r');
    } catch (e) {
      // A pack bundled into a compiled binary lives on Bun's virtual
      // filesystem (`/$bunfs/...`), which serves readFileSync but has no
      // descriptors; the bound is checked on the bytes read instead.
      if (!path.startsWith('/$bunfs/')) throw e;
      const bundled = readFileSync(path);
      if (bundled.byteLength > maxBytes) throw tooLarge(path, bundled.byteLength, maxBytes);
      return loadPackFromString(bundled.toString('utf-8'), path);
    }
    const size = fstatSync(fd).size;
    if (size > maxBytes) throw tooLarge(path, size, maxBytes);
    const buf = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, buf, read, size - read, read);
      if (n === 0) break;
      read += n;
    }
    content = buf.subarray(0, read).toString('utf-8');
  } catch (e) {
    if (e instanceof SchemaPackLoaderError) throw e;
    throw new SchemaPackLoaderError('FILE_NOT_FOUND', `cannot read pack file: ${(e as Error).message}`, path);
  } finally {
    if (fd !== -1) try { closeSync(fd); } catch { /* already closed */ }
  }
  return loadPackFromString(content, path);
}

function tooLarge(path: string, size: number, maxBytes: number): SchemaPackLoaderError {
  return new SchemaPackLoaderError(
    'PACK_TOO_LARGE',
    `pack file ${path} is ${formatPackBytes(size)}, above the ${formatPackBytes(maxBytes)} bound; it was not read. A pack this large is usually a quoted scalar (a link-type regex) whose backslashes an older release doubled on every mutation: open the file in an editor, restore the affected lines by hand, and re-run. Runbook: ${OVERSIZED_PACK_RUNBOOK}.`,
    path,
  );
}

/**
 * Parse a manifest from a raw string. Extension-driven; `.json` uses
 * JSON.parse, anything else uses the YAML mini-parser. Test seam.
 */
export function loadPackFromString(content: string, hint: string): SchemaPackManifest {
  const ext = extname(hint).toLowerCase();
  let raw: unknown;
  if (ext === '.json') {
    try {
      raw = JSON.parse(content);
    } catch (e) {
      throw new SchemaPackLoaderError('PARSE_ERROR', `JSON parse error: ${(e as Error).message}`, hint);
    }
  } else {
    // Default to YAML for .yaml, .yml, and unknown extensions.
    try {
      raw = parseYamlMini(content);
    } catch (e) {
      throw new SchemaPackLoaderError('PARSE_ERROR', `YAML parse error: ${(e as Error).message}`, hint);
    }
  }
  return parseSchemaPackManifest(raw, { path: hint });
}

/**
 * Mini YAML parser for the schema-pack manifest subset.
 *
 * Accepted syntax:
 *   - Top-level mapping (key: value pairs)
 *   - Nested mappings via indentation
 *   - Sequences via "- item" lines (lists of scalars or maps)
 *   - Scalar values: strings (quoted or bare), integers, booleans, null
 *   - A bare string wrapped onto more-indented lines, joined by one space
 *   - Block strings via `|` (literal) or `>` (folded)
 *   - `#` comments, at the start of a line or after a blank
 *   - One document, with or without its `---` / `...` markers
 *
 * Rejected by design: anchors (&), aliases (*), tags (!), flow style
 * ({...}, [...] except as JSON or a list of bare words), a second document.
 * Pack authors who need these features should ship JSON.
 *
 * The file is read whole or refused (#13510): a line that fits nothing above
 * it, or a key given twice, throws with its line number. Every schema
 * mutation writes back what this returns, so a value skipped here would be
 * deleted from the author's file.
 *
 * This is intentionally narrow. The skill-pack and storage-config parsers
 * use similar hand-rolled patterns; this one is shape-customized for pack
 * manifests (4-level nest, sequences-of-maps for page_types/link_types).
 */
export function parseYamlMini(content: string): unknown {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  let i = 0;

  const excerpt = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text);

  function stripComment(line: string): string {
    // Strip comments outside quoted strings; `#` opens one only at the start
    // of the line or after a blank, so `C#` is content. Inside double quotes a
    // backslash escapes the next character (so `\"` and `\\` never toggle
    // the state, #6432); inside single quotes `''` toggles twice and lands
    // back inside, which is the YAML rule.
    let result = '';
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (inDouble && c === '\\' && j + 1 < line.length) {
        result += c + line[j + 1];
        j++;
        continue;
      }
      if (c === "'" && !inDouble) inSingle = !inSingle;
      else if (c === '"' && !inSingle) inDouble = !inDouble;
      else if (c === '#' && !inSingle && !inDouble && (j === 0 || /\s/.test(line[j - 1]!))) break;
      result += c;
    }
    return result;
  }

  /**
   * Decode a quoted scalar (#6432). Double quotes carry the JSON escape
   * subset (`\\ \" \/ \b \f \n \r \t \uXXXX`), which is exactly what the
   * emitter writes; anything else (`\q`, a YAML-only `\x41` or `\e`) is
   * outside the supported subset and refuses naming the line, never a raw
   * slice that would keep the escapes as content. Single quotes hold
   * literal text with `''` for one quote.
   */
  function decodeQuoted(trimmed: string): string {
    if (trimmed.startsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
    try {
      const decoded = JSON.parse(trimmed);
      if (typeof decoded === 'string') return decoded;
    } catch { /* fall through to the declared refusal */ }
    throw new Error(
      `line ${i}: double-quoted scalar ${excerpt(trimmed)} is outside the supported escape subset (JSON escapes only: \\\\ \\" \\/ \\b \\f \\n \\r \\t \\uXXXX); use single quotes for literal text or ship JSON`,
    );
  }

  function parseScalar(raw: string): unknown {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '~' || trimmed === 'null') return null;
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    // JSON-style array or object — try JSON.parse first
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) ||
        (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try { return JSON.parse(trimmed); } catch { /* fall through to flow-sequence parse */ }
      // YAML flow sequence: [foo, bar, baz] with bare words.
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1).trim();
        if (inner === '') return [];
        return inner.split(',').map(part => {
          const item = part.trim();
          if (/^["']/.test(item) && (item.length < 2 || !item.endsWith(item[0]!))) {
            throw new Error(`line ${i}: the list ${excerpt(trimmed)} has a comma inside a quoted item; put each item on its own \`- \` line`);
          }
          return parseScalar(item);
        });
      }
    }
    // Quoted string
    if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
      return decodeQuoted(trimmed);
    }
    // Number
    if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10);
    if (/^-?\d+\.\d+$/.test(trimmed)) return parseFloat(trimmed);
    // Bare string
    return trimmed;
  }

  function indentOf(line: string): number {
    let n = 0;
    while (n < line.length && line[n] === ' ') n++;
    return n;
  }

  function isBlank(line: string): boolean {
    return stripComment(line).trim() === '';
  }

  function skipBlank(): void {
    while (i < lines.length && isBlank(lines[i])) i++;
  }

  /** The block under a key at `keyIndent`: a more-indented mapping, or a list, which may start in the key's own column. */
  function parseBlock(keyIndent: number): unknown {
    skipBlank();
    if (i >= lines.length) return null;
    const line = stripComment(lines[i]);
    const indent = indentOf(line);
    if (line.startsWith('- ', indent)) return indent >= keyIndent ? parseSequence(keyIndent) : null;
    return indent > keyIndent ? parseMapping(indent) : null;
  }

  /**
   * A bare scalar may wrap: the more-indented lines below belong to it, joined by one space. A line that reads as a key
   * or a list item is left in place, so a mis-indented one is refused instead of becoming text.
   */
  function foldPlain(first: string, parentIndent: number): string {
    if (/^["'[{|>]/.test(first)) return first;
    let text = first;
    while (i < lines.length && !isBlank(lines[i])) {
      const line = stripComment(lines[i]);
      const more = line.trim();
      if (indentOf(line) <= parentIndent || /^-(\s|$)/.test(more) || /:(\s|$)/.test(more)) break;
      text += ` ${more}`;
      i++;
    }
    return text;
  }

  /** Reads `key: value` at the current line, `text` being that line from the key on; false when it is not one. */
  function readEntry(text: string, keyIndent: number, into: Record<string, unknown>): boolean {
    const colonIdx = text.indexOf(':');
    if (colonIdx < 0 || /^(\s|- )/.test(text)) return false;
    const key = text.slice(0, colonIdx).trim();
    const rest = text.slice(colonIdx + 1).trim();
    i++;
    if (Object.hasOwn(into, key)) {
      throw new Error(`line ${i}: \`${excerpt(key)}\` is given twice; keep one, because only one of them can be read`);
    }
    if (rest === '') into[key] = parseBlock(keyIndent);
    else if (/^[|>][-+]?$/.test(rest)) into[key] = parseBlockScalar(keyIndent, rest[0] === '>');
    else into[key] = parseScalar(foldPlain(rest, keyIndent));
    return true;
  }

  function parseBlockScalar(parentIndent: number, folded: boolean): string {
    const contentIndent = parentIndent + 2;
    const out: string[] = [];
    while (i < lines.length) {
      const raw = lines[i];
      // Inside a block scalar everything is literal content — '#' is NOT a
      // comment here, so use the raw line (no stripComment / isBlank).
      if (raw.trim() === '') {
        out.push('');
        i++;
        continue;
      }
      const indent = indentOf(raw);
      if (indent <= parentIndent) break;
      out.push(raw.slice(Math.min(contentIndent, indent)));
      i++;
    }
    if (folded) {
      return out.join(' ').replace(/\s+$/u, '');
    }
    return out.join('\n').replace(/\n+$/u, '');
  }

  function parseSequence(baseIndent: number): unknown[] {
    const result: unknown[] = [];
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const line = stripComment(lines[i]);
      const indent = indentOf(line);
      if (indent < baseIndent || !line.startsWith('- ', indent)) break;
      const item = line.slice(indent + 2).trim();
      if (!item.includes(':')) {
        i++;
        result.push(parseScalar(foldPlain(item, indent)));
        continue;
      }
      // "- key: value" opens a mapping; its other keys stand in the first key's column, or two past the dash.
      const keyIndent = line.indexOf(item, indent + 1);
      const map: Record<string, unknown> = {};
      readEntry(item, keyIndent, map);
      for (;;) {
        skipBlank();
        if (i >= lines.length) break;
        const next = stripComment(lines[i]);
        const nextIndent = indentOf(next);
        if (nextIndent !== keyIndent && nextIndent !== indent + 2) break;
        if (!readEntry(next.slice(nextIndent), nextIndent, map)) break;
      }
      result.push(map);
    }
    return result;
  }

  function parseMapping(baseIndent: number): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const line = stripComment(lines[i]);
      if (indentOf(line) !== baseIndent || !readEntry(line.slice(baseIndent), baseIndent, result)) break;
    }
    return result;
  }

  const isMarker = (marker: RegExp): boolean => i < lines.length && marker.test(stripComment(lines[i]).trimEnd());
  skipBlank();
  if (isMarker(/^---$/)) i++;
  const parsed = parseBlock(-1);
  skipBlank();
  if (isMarker(/^(---|\.\.\.)$/)) {
    i++;
    skipBlank();
  }
  if (i < lines.length) {
    throw new Error(
      `line ${i + 1}: \`${excerpt(lines[i].trim())}\` does not fit what is above it, so the rest of the file cannot be read. Check its indentation; keep a quoted value or a [list] on one line, and put long text in a block (\`key: |\`)`,
    );
  }
  return parsed;
}
