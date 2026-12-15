/**
 * CLI-local file & stdin JSON decoding and pre-RPC target validation for
 * `gbrain edit` (`edit_page`).
 *
 * `--edits-file <path>` and `--section-file <path>` accept `-` for stdin or
 * a file path resolved against `GBRAIN_CALLER_CWD ?? process.cwd()` via the
 * shared `resolveCallerPath` helper. Both are explicitly JSON-decoded and
 * validated before any remote MCP call or local engine connection so
 * `edits`/`section` XOR and malformed JSON fail fast without relying on raw
 * `cliHints.stdin`.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolveCallerPath } from '../core/caller-path.ts';
import type { OperationMeta } from '../core/ops/contract.ts';
import { opError } from '../core/ops/contract.ts';
import { isKnownOpFlag } from '../core/op-flag-tokens.ts';
import { PAGE_MAX_BYTES } from '../core/page-size-policy.ts';
import { checkEditInput, isRevisionlessSectionEdit } from '../core/persistence/page-edit.ts';
import { readStdinPayload } from '../core/stdin-read.ts';
import { exitCliError, usageError } from './cli-error.ts';

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function decodeUtf8Strict(flag: '--edits-file' | '--section-file', label: string, raw: Buffer): string {
  try {
    return utf8FatalDecoder.decode(raw);
  } catch {
    throw usageError(
      `${flag} ${label} contains invalid UTF-8 bytes.`,
      'Save the JSON payload as valid UTF-8 and retry; nothing was written.',
    );
  }
}

async function readJsonPayload(flag: '--edits-file' | '--section-file', rawPath: string): Promise<string> {
  if (rawPath === '-') {
    const example = `cat payload.json | gbrain edit <slug> --expected-revision <rev> ${flag} -`;
    const res = await readStdinPayload(example, { maxBytes: PAGE_MAX_BYTES });
    if (!res.ok) {
      if (res.reason === 'error' && /exceeds|maxBytes|ceiling/i.test(res.message)) {
        throw opError(
          'payload_too_large',
          `${flag} stdin payload exceeds ${PAGE_MAX_BYTES} bytes (the 24 MiB ceiling).`,
          'Nothing was written. Split the edit into smaller calls.',
        );
      }
      throw usageError(res.message, `Pipe valid JSON into stdin (e.g. ${example}).`);
    }
    const text = decodeUtf8Strict(flag, 'stdin', res.raw);
    if (text.trim().length === 0) {
      throw usageError(
        `${flag} - received empty stdin.`,
        `Pipe valid JSON into stdin for ${flag} -.`,
      );
    }
    return text;
  }

  const resolvedPath = resolveCallerPath(rawPath, process.env, process.cwd());
  let fd: number;
  try {
    fd = openSync(resolvedPath, 'r');
  } catch (err) {
    throw usageError(
      `${flag} could not read '${rawPath}': ${err instanceof Error ? err.message : String(err)}`,
      `Pass an existing readable JSON file path or '-' for stdin.`,
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw usageError(`${flag} path '${rawPath}' is not a regular file.`, `Pass a JSON file path or '-' for stdin.`);
    }
    if (st.size > PAGE_MAX_BYTES) {
      throw opError(
        'payload_too_large',
        `${flag} file '${rawPath}' exceeds ${PAGE_MAX_BYTES} bytes (the 24 MiB ceiling).`,
        'Nothing was written. Split the edit into smaller calls.',
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 64 * 1024;
    while (true) {
      const remaining = PAGE_MAX_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > PAGE_MAX_BYTES) {
        throw opError(
          'payload_too_large',
          `${flag} file '${rawPath}' exceeds ${PAGE_MAX_BYTES} bytes (the 24 MiB ceiling).`,
          'Nothing was written. Split the edit into smaller calls.',
        );
      }
      chunks.push(n === buf.length ? buf : buf.subarray(0, n));
    }
    return decodeUtf8Strict(flag, `file '${rawPath}'`, Buffer.concat(chunks, total));
  } catch (err) {
    if (err instanceof Error && err.name === 'OperationError') throw err;
    throw usageError(
      `${flag} could not read '${rawPath}': ${err instanceof Error ? err.message : String(err)}`,
      `Pass a readable UTF-8 JSON file path or '-' for stdin.`,
    );
  } finally {
    closeSync(fd);
  }
}

export interface PreprocessedEditArgs {
  subArgs: string[];
  fileParams: { edits?: unknown; section?: unknown };
}

/**
 * Strip `--edits-file` / `--section-file` from `subArgs`, enforce conflict
 * rules before reading files or stdin, and decode the JSON payload into
 * `fileParams`.
 */
export async function preprocessEditFileFlags(
  op: OperationMeta,
  subArgs: string[],
): Promise<PreprocessedEditArgs> {
  const cleaned: string[] = [];
  let editsFile: string | undefined;
  let sectionFile: string | undefined;
  let hasInlineEdits = false;
  let hasInlineSection = false;
  let endOfOptions = false;

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i]!;
    if (arg === '--' && !endOfOptions) {
      endOfOptions = true;
      cleaned.push(arg);
      continue;
    }
    if (!endOfOptions) {
      if (arg === '--edits' || arg.startsWith('--edits=')) {
        hasInlineEdits = true;
        cleaned.push(arg);
        continue;
      }
      if (arg === '--section' || arg.startsWith('--section=')) {
        hasInlineSection = true;
        cleaned.push(arg);
        continue;
      }
      if (arg === '--edits-file' || arg.startsWith('--edits-file=')) {
        if (editsFile !== undefined) {
          throw usageError('Pass --edits-file at most once.', 'Combine replacements into a single JSON array file.');
        }
        if (arg.startsWith('--edits-file=')) {
          const val = arg.slice('--edits-file='.length);
          if (!val) throw usageError('--edits-file requires a path or "-".', 'Pass --edits-file <path> or --edits-file -.');
          editsFile = val;
        } else {
          const next = subArgs[i + 1];
          if (next === undefined || next === '--' || isKnownOpFlag(op, next)) {
            throw usageError('--edits-file requires a path or "-".', 'Pass --edits-file <path> or --edits-file -.');
          }
          editsFile = next;
          i++;
        }
        continue;
      }
      if (arg === '--section-file' || arg.startsWith('--section-file=')) {
        if (sectionFile !== undefined) {
          throw usageError('Pass --section-file at most once.', 'Pass one section edit per call.');
        }
        if (arg.startsWith('--section-file=')) {
          const val = arg.slice('--section-file='.length);
          if (!val) throw usageError('--section-file requires a path or "-".', 'Pass --section-file <path> or --section-file -.');
          sectionFile = val;
        } else {
          const next = subArgs[i + 1];
          if (next === undefined || next === '--' || isKnownOpFlag(op, next)) {
            throw usageError('--section-file requires a path or "-".', 'Pass --section-file <path> or --section-file -.');
          }
          sectionFile = next;
          i++;
        }
        continue;
      }
    }
    cleaned.push(arg);
  }

  if (hasInlineEdits && editsFile !== undefined) {
    throw usageError('Pass either --edits or --edits-file, not both.', 'Use one source for the edits JSON array.');
  }
  if (hasInlineSection && sectionFile !== undefined) {
    throw usageError('Pass either --section or --section-file, not both.', 'Use one source for the section JSON object.');
  }
  const hasAnyEdits = hasInlineEdits || editsFile !== undefined;
  const hasAnySection = hasInlineSection || sectionFile !== undefined;
  if (hasAnyEdits && hasAnySection) {
    throw usageError(
      'Pass either edits (--edits / --edits-file) or section (--section / --section-file), not both.',
      'Use edits for exact-string replacements or section for a heading-scoped edit, in separate calls.',
    );
  }

  const fileParams: { edits?: unknown; section?: unknown } = {};
  if (editsFile !== undefined) {
    const text = await readJsonPayload('--edits-file', editsFile);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw usageError(
        '--edits-file must contain valid JSON (an array of { "old_text", "new_text" } objects).',
        'Fix the JSON syntax in the edits payload (e.g. [{"old_text":"old","new_text":"new"}]).',
      );
    }
    if (!Array.isArray(parsed)) {
      throw usageError(
        '--edits-file must contain a JSON array of edit objects.',
        'Wrap the edit object(s) in a JSON array: [{"old_text":"old","new_text":"new"}].',
      );
    }
    fileParams.edits = parsed;
  }
  if (sectionFile !== undefined) {
    const text = await readJsonPayload('--section-file', sectionFile);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw usageError(
        '--section-file must contain valid JSON (a { "heading", "mode", "content" } object).',
        'Fix the JSON syntax in the section payload (e.g. {"heading":"Notes","mode":"append","content":"..."}).',
      );
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw usageError(
        '--section-file must contain a JSON object.',
        'Pass a section JSON object: {"heading":"Notes","mode":"replace|append|prepend","content":"..."}.',
      );
    }
    fileParams.section = parsed;
  }

  return { subArgs: cleaned, fileParams };
}

export async function parseEditOpArgs(
  op: OperationMeta,
  subArgs: string[],
  parseOpArgs: (op: OperationMeta, args: string[]) => Record<string, unknown>,
  command: string,
): Promise<Record<string, unknown>> {
  try {
    const { subArgs: cleaned, fileParams } = await preprocessEditFileFlags(op, subArgs);
    return Object.assign(parseOpArgs(op, cleaned), fileParams);
  } catch (err) {
    exitCliError(err, command);
  }
}

/**
 * Pre-RPC validation of `edit_page` target params (`edits` XOR `section`,
 * `within` not combined with `section`, and per-item structure).
 */
export function validateEditCliParams(params: Record<string, unknown>): void {
  const sourceHint = typeof params.source_id === 'string' && params.source_id
    ? params.source_id
    : typeof params.source === 'string' && params.source
      ? params.source
      : 'default';
  checkEditInput(params, sourceHint, false);
  if (isRevisionlessSectionEdit(params) && params.request_id === undefined) {
    params.request_id = randomUUID();
  }
}

export function validateEditCliParamsOrExit(params: Record<string, unknown>, command: string): void {
  try {
    validateEditCliParams(params);
  } catch (err) {
    exitCliError(err, command);
  }
}
