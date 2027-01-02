/**
 * export-json.ts — shared loader for monolithic consumer-export JSON
 * (cathedral-4). One home for the cap/parse/shape checks and their error
 * strings so the two export adapters cannot drift apart: monolithic JSON
 * cannot be partially parsed, so over-cap files are REJECTED (never
 * truncated), and a zip or wrong-shape file gets the unzip-first hint. Also
 * the one code-block writer for documents the exports keep apart from the text.
 */

import { readFileSync, statSync } from 'node:fs';
import { TRANSCRIPT_EXPORT_JSON_HARD_CAP } from './types.ts';

/** Load an extracted conversations.json: returns the top-level array. */
export function loadExportConversations(
  path: string,
  opts: { maxBytes?: number; label: string; /** One conversation on its own is a file of this format too. */ one?: (data: object) => boolean },
): { data: unknown[]; bytes: number } {
  const cap = opts.maxBytes ?? TRANSCRIPT_EXPORT_JSON_HARD_CAP;
  const size = statSync(path).size;
  if (size > cap) {
    throw new Error(
      `${opts.label} export too large for import: ${size} bytes (cap ${cap}) — split the export`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(
      `not an extracted conversations.json (unzip the export first): ${String(err)}`,
    );
  }
  if (typeof data === 'object' && data !== null && opts.one?.(data)) data = [data];
  if (!Array.isArray(data)) {
    throw new Error(
      'not an extracted conversations.json (expected a top-level array) — unzip the export first',
    );
  }
  return { data, bytes: size };
}

/** `text` as a code block whose fence is longer than any run of backticks in it, so the text can't close it early. */
export function fencedBlock(text: string, language: string): string {
  let longest = 2;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\s+$/, '')}\n${fence}`;
}

/** A Markdown document as it is, or as a code block when it leaves one of its own open, which would take in the rest of the page. */
export function markdownDocument(text: string): string {
  let open = '';
  for (const line of text.split('\n')) {
    const [, fence, rest] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, '')) ?? [];
    if (!fence) continue;
    if (!open) { if (fence[0] === '~' || !rest!.includes('`')) open = fence; }
    else if (fence.startsWith(open) && !rest!.trim()) open = '';
  }
  return open ? fencedBlock(text, 'markdown') : text.trim();
}
