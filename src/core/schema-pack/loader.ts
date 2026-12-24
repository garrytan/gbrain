// v0.38 Schema Pack loader — YAML/JSON sniffing + normalization.
//
// Pack authors choose YAML or JSON. The loader sniffs by file extension
// (`.yaml` / `.yml` / `.json`), parses through the appropriate path, and
// normalizes to a single `SchemaPackManifest` shape before validation
// (manifest-v1.ts handles the validation half).
//
// Fail-loud: a file that does not parse throws SchemaPackLoaderError with
// the line; a pack is never returned without the rest of its file. Empty
// file → INVALID_SHAPE. An unknown extension is read as YAML.

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { CORE_SCHEMA, YAMLException } from 'js-yaml';
import { loadBoundedYamlDocuments, YamlAliasBoundError } from '../data-frontmatter.ts';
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
      return loadPackFromString(decodeUtf8(bundled, path), path);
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
    content = decodeUtf8(buf.subarray(0, read), path);
  } catch (e) {
    if (e instanceof SchemaPackLoaderError) throw e;
    throw new SchemaPackLoaderError('FILE_NOT_FOUND', `cannot read pack file: ${(e as Error).message}`, path);
  } finally {
    if (fd !== -1) try { closeSync(fd); } catch { /* already closed */ }
  }
  return loadPackFromString(content, path);
}

/** Refuses to write a pack that the next command would refuse to read; a value repeated through an anchor is written out each time. */
export function assertPackFits(path: string, body: string): void {
  const size = Buffer.byteLength(body);
  if (size > schemaPackMaxBytes()) throw new SchemaPackLoaderError('PACK_TOO_LARGE', `the changed pack would be ${formatPackBytes(size)}, above the ${formatPackBytes(schemaPackMaxBytes())} bound, so ${path} was not written`, path);
}

/** A byte that isn't UTF-8 would decode to U+FFFD, and the next mutation would write that over the author's letter. */
function decodeUtf8(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SchemaPackLoaderError('PARSE_ERROR', `pack file ${path} is not saved as UTF-8 text; save it as UTF-8 in your editor and run this again`, path);
  }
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
 * JSON.parse, anything else is read as YAML. Test seam.
 */
export function loadPackFromString(content: string, hint: string): SchemaPackManifest {
  const ext = extname(hint).toLowerCase();
  let raw: unknown;
  if (ext === '.json') {
    try {
      raw = JSON.parse(content);
      refuseLossyJson(content);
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
 * Read a pack's YAML, whole or not at all (#13510): every schema mutation writes back what this returns, so a value
 * skipped here would be deleted from the author's file. js-yaml reads it (YAML 1.2 core types, one document, a key once)
 * and a file it refuses is refused with the line number.
 *
 * Older releases also took a bare one-line value that YAML can't read (`description: Note: old beds`,
 * `regex: [A-Z]+ Ltd`, `- @bed`) and wrote some themselves, so the value on a refused line is quoted and the file read
 * again. The structure is still js-yaml's, so nothing can go missing.
 *
 * An anchor may stand for a single value, not for a list or mapping: one list referenced many times would be written out
 * in full at each place.
 */
export function parseYamlMini(content: string): unknown {
  const value = loadQuotingBareValues(content);
  const seen = new Set<object>();
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    if (seen.has(node)) throw new Error('a list or mapping is used twice through an anchor (`&name`, `*name`); write it out at each place');
    seen.add(node);
    for (const child of Object.values(node)) visit(child);
  };
  visit(value);
  return value;
}

const DUPLICATE_KEY = 'duplicated mapping key';
const KEY_TWICE = 'a key is given twice; keep one, because only one of them can be read';
const LONG_NUMBER = 'gbrain cannot keep every digit of this number; put it in quotes';

/** Each retry parses the file again; a pack with more unreadable values than this is refused. */
const MAX_QUOTED_VALUES = 1000;

function loadQuotingBareValues(content: string): unknown {
  const lines = content.split(/(\r\n|\r|\n)/);
  const quoted = new Map<number, unknown>();
  for (;;) {
    try {
      return loadOneDocument(lines.join(''));
    } catch (e) {
      const at = e instanceof YAMLException && e.mark && e.reason !== DUPLICATE_KEY ? e.mark.line * 2 : -1;
      const m = /^(\s*(?:-\s+)*(?:[\w./-]+:\s+)?)([^\s"'#|>].*)$/.exec(lines[at] ?? '');
      // Before a `#`, a quote makes it unclear whether the text or a comment goes on; guessing could cut the value.
      if (!m || m[1]!.trim() === '' || /["'].*\s#/.test(m[2]!) || quoted.has(at) || quoted.size >= MAX_QUOTED_VALUES) throw new Error(whereAndWhy(quoted.get(at) ?? quoted.get(at - 2) ?? e));
      quoted.set(at, e);
      lines[at] = `${m[1]}${JSON.stringify(m[2]!.replace(/\s+#.*$/, '').trimEnd())}`;
    }
  }
}

function loadOneDocument(content: string): unknown {
  const starts: number[] = [];
  const documents: number[] = [];
  /** The line `position` is on, or the one that led to it when only blanks lie between. */
  const lineAt = (position: number) => content.slice(0, position).trimEnd().split(/\r\n|\r|\n/).length;
  /** Where each `[` or `{` that is still open stands. */
  const brackets = (input: string) => starts.flatMap(start => {
    const bracket = /\s*(?:#[^\r\n]*[\r\n]\s*|[&!]\S*\s+)*[[{]/y;
    bracket.lastIndex = start;
    return bracket.test(input) ? [bracket.lastIndex - 1] : [];
  });
  let values: unknown[];
  try {
    values = loadBoundedYamlDocuments(content, {
      schema: CORE_SCHEMA,
      listener(event, state) {
        if (event === 'open') {
          if (starts.length === 0) documents.push(state.position);
          starts.push(state.position);
          return;
        }
        const opened = starts.pop()!;
        if (state.kind !== 'scalar') return;
        const before = /(?:\s|#[^\r\n]*[\r\n])*/y;
        before.lastIndex = opened;
        before.exec(state.input);
        const start = before.lastIndex;
        const text = state.input.slice(start, state.position).trimEnd();
        const refuse = (why: string): never => { throw new Error(`line ${lineAt(start + 1)}: ${why}`); };
        if (typeof state.result === 'number' && !readsExactly(text, state.result)) refuse(LONG_NUMBER);
        // The line break that ends a `|` or `>` block has never been part of a pack value.
        if (typeof state.result === 'string' && state.result.endsWith('\n') && /^(?:[&!]\S*\s+)*[|>]\d?[ \t]*(?:#.*)?[\r\n]/.test(text)) {
          if (/^(?:!\S*\s+)*&/.test(text)) refuse('write `|-` or `>-` for a block of text that is repeated through an anchor');
          state.result = state.result.replace(/\n+$/, '');
        }
        // `See "issue # 4" first` is `See "issue` in YAML, and the rest would be gone after the next write.
        const comment = /(?:[ \t]*[,\]}:])*[ \t]+#[^\r\n]*/y;
        comment.lastIndex = start + text.length;
        const rest = /^["'|>]/.test(text) ? null : comment.exec(state.input);
        if (!rest) return;
        // Any same quote mark before and after the `#` counts, without guessing which ones pair up. Seen from the start of
        // the line or of the `[ ]` around it, because there a comma in the quotes has already split the text.
        const line = Math.max(state.input.lastIndexOf('\n', start - 1), state.input.lastIndexOf('\r', start - 1)) + 1;
        const ahead = state.input.slice(Math.min(line, ...brackets(state.input)), start) + text;
        if (['"', "'"].some(quote => ahead.includes(quote) && rest[0].includes(quote))) refuse('this `#` starts a comment, but there are quotes on both sides of it; put the whole value in quotes, or move the comment to its own line');
      },
    });
  } catch (e) {
    if (!(e instanceof YAMLException)) throw e;
    if (e.reason?.startsWith('unexpected end of the stream')) throw new Error(`line ${lineAt(starts.at(-1) ?? 0)}: the quote or bracket opened here is never closed`);
    // Inside `[ ]` or `{ }` opened on an earlier line, a line holds more than one value and must not be quoted as one.
    const openedAbove = brackets(content).some(at => e.mark && lineAt(at + 1) <= e.mark.line);
    if (openedAbove) throw new Error(whereAndWhy(e));
    throw e;
  }
  // A closing `---` or `...` opens nothing, but `--- null` is a document that would be gone after the next write.
  const rest = documents.length > 1 ? content.slice(documents[1]!).split(/\r\n|\r|\n/) : [];
  if (values.slice(1).some(value => value !== null) || rest.some(line => !/^\s*(?:(?:---|\.\.\.)(?=\s|$)\s*)?(?:#.*)?$/.test(line))) throw new Error(`line ${lineAt(documents[1]!)}: a second document starts here; keep one`);
  return values[0] ?? null;
}

function whereAndWhy(e: unknown): string {
  if (e instanceof YamlAliasBoundError) return `line ${e.mark.line + 1}: a value is repeated through an anchor (\`&name\`, \`*name\`) too many times; write it out at each place`;
  if (!(e instanceof YAMLException)) return (e as Error).message;
  const reason = e.reason === DUPLICATE_KEY ? KEY_TWICE
    : e.reason === 'unknown escape sequence' ? 'a double-quoted value has a backslash escape YAML does not know; use single quotes for literal text'
    : e.reason?.includes('implicit key') ? 'this line, or the one above it, is not `key: value`' : e.reason;
  return `${e.mark ? `line ${e.mark.line + 1}: ` : ''}${reason}`;
}

/** Whether the number holds every digit written; a long id would come back rounded and no longer match its page. */
function readsExactly(written: string, value: number): boolean {
  const text = written.replace(/^(?:[&!]\S*\s+)*/, '');
  if (text.startsWith('*')) return true;
  if (/^[-+]?0[xob]/.test(text)) return Number.isSafeInteger(value);
  const digits = (n: string) => n.replace(/e.*$/i, '').replace(/\D/g, '').replace(/^0+|0+$/g, '');
  return digits(text) === digits(String(value));
}

/**
 * JSON.parse keeps the last of two equal keys and drops the first, and rounds a long number, without a word. `content`
 * is valid JSON.
 */
function refuseLossyJson(content: string): void {
  const open: Array<Set<string>> = [];
  for (const m of content.matchAll(/("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|[{}]|-?\d[\d.eE+-]*/g)) {
    const refuse = (why: string): never => { throw new Error(`line ${content.slice(0, m.index).split('\n').length}: ${why}`); };
    if (m[0] === '{') open.push(new Set());
    else if (m[0] === '}') open.pop();
    else if (m[2]) {
      const key = JSON.parse(m[1]!) as string;
      const keys = open.at(-1)!;
      if (keys.has(key)) refuse(KEY_TWICE);
      keys.add(key);
    } else if (!m[1] && !readsExactly(m[0], Number(m[0]))) refuse(LONG_NUMBER);
  }
}
