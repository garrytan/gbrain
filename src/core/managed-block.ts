/**
 * managed-block.ts — one marker-delimited block inside a text file the user
 * also edits (CLAUDE.md, AGENTS.md, SOUL.md, a Cursor rule).
 *
 * Discipline (shared by the ambient-writeback block and the brain-first
 * block): exact-line marker match at column 0; no markers → append a fresh
 * block at EOF; exactly one in-order pair → replace the interior; anything
 * else (duplicates, an orphan, out of order) → THROW, because those are
 * hand-edits we must not guess through. Markers inside the body are quoted
 * (`> ` in front) so a body can never self-wedge the next splice. Text outside the markers is never touched.
 */

import { readFileSync } from 'node:fs';
import { lossyRewriteRefusal } from './lossy-rewrite.ts';

export interface BlockMarkers {
  begin: string;
  end: string;
  /** Names the block and the command that rewrites it, for the damaged-markers error. */
  label: string;
  rerun: string;
}

function damagedMarkersError(m: BlockMarkers, begins: number, ends: number, inexact: boolean): Error {
  return new Error(
    `the gbrain ${m.label} markers in this file are damaged ` +
      `(${begins} begin / ${ends} end` +
      `${inexact ? ', and one with spaces or text beside it' : begins === 1 && ends === 1 ? ', out of order' : ''}) — ` +
      `the managed block was hand-edited. Fix the markers (or delete the whole block, ` +
      `markers included) and re-run \`${m.rerun}\`.`,
  );
}

/** A line as an editor may have saved it: a CRLF line ending or a leading BOM does not hide a marker. */
function bare(line: string, i: number): string {
  return (i === 0 ? line.replace(/^\uFEFF/, '') : line).replace(/\r$/, '');
}

/**
 * The one in-order marker pair in `lines`, 'absent' without markers; anything else throws. A line is a marker only when it is
 * exactly one, so a marker with spaces around it, or one with text beside it inside the block, throws too: passing over a
 * damaged marker would pair its partner with a later one, over the user's own text.
 */
export function scanMarkers(m: BlockMarkers, lines: string[]): { begin: number; end: number } | 'absent' {
  const begins: number[] = [];
  const ends: number[] = [];
  let inexact = false;
  lines.forEach((line, i) => {
    if (bare(line, i) === m.begin) begins.push(i);
    else if (bare(line, i) === m.end) ends.push(i);
    else if (line.trim() === m.begin || line.trim() === m.end) inexact = true;
  });
  if (!inexact && begins.length === 0 && ends.length === 0) return 'absent';
  const quoted = [m.begin, m.end].map((marker) => QUOTED + marker);
  inexact ||= lines.slice(begins[0]! + 1, ends[0]).some((line) => (line.includes(m.begin) || line.includes(m.end)) && !quoted.includes(line.replace(/\r$/, '')));
  if (inexact || begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) throw damagedMarkersError(m, begins.length, ends.length, inexact);
  return { begin: begins[0], end: ends[0] };
}

/** Before a marker that is part of the block's own text, so no later read takes it for a real one. */
const QUOTED = '> ';

/** `body` with every marker in it quoted, or escaped when it shares its line with other text. */
function withoutMarkers(m: BlockMarkers, body: string): string {
  return body.split('\n').map((line) => [m.begin, m.end].reduce((l, marker) => (l.trim() === marker ? QUOTED + marker
    : l === QUOTED + m.begin || l === QUOTED + m.end ? l : l.replaceAll(marker, marker.replace('<', '&lt;'))), line)).join('\n');
}

/** Non-throwing probe: absent, present (with its interior) or damaged. */
export function probeBlock(m: BlockMarkers, text: string): { state: 'absent' | 'present' | 'damaged'; interior?: string } {
  const lines = text.split('\n');
  try {
    const scan = scanMarkers(m, lines);
    if (scan === 'absent') return { state: 'absent' };
    return { state: 'present', interior: lines.slice(scan.begin + 1, scan.end).map((l) => l.replace(/\r$/, '')).join('\n') };
  } catch {
    return { state: 'damaged' };
  }
}

/** Splice `body` into the block; no markers → append at EOF; damaged markers throw. */
export function spliceBlock(m: BlockMarkers, existing: string, body: string): string {
  const lines = existing.length > 0 ? existing.split('\n') : [];
  const scan = scanMarkers(m, lines);
  const neutralized = withoutMarkers(m, body);
  const interior = neutralized.endsWith('\n') ? neutralized.slice(0, -1) : neutralized;
  if (scan === 'absent') {
    const head = existing.length === 0 ? '' : existing.endsWith('\n') ? existing : `${existing}\n`;
    return `${head}${m.begin}\n${interior}\n${m.end}\n`;
  }
  const out = [...lines.slice(0, scan.begin + 1), ...interior.split('\n'), ...lines.slice(scan.end)];
  const joined = out.join('\n');
  return joined.endsWith('\n') ? joined : `${joined}\n`;
}

/**
 * Strip the block (markers, interior and at most one trailing blank line).
 * No markers → `removed: false` with the text unchanged; damaged markers throw.
 */
export function removeBlock(m: BlockMarkers, existing: string): { text: string; removed: boolean } {
  const lines = existing.length > 0 ? existing.split('\n') : [];
  const scan = scanMarkers(m, lines);
  if (scan === 'absent') return { text: existing, removed: false };
  let after = scan.end + 1;
  if (after < lines.length - 1 && bare(lines[after], after) === '') after++;
  const out = [...lines.slice(0, scan.begin), ...lines.slice(after)];
  const bom = scan.begin === 0 && lines[0].startsWith('\uFEFF') ? '\uFEFF' : '';
  return { text: bom + out.join('\n'), removed: true };
}

/**
 * The refusal for a file gbrain cannot read exactly (saved as Windows-1252 or UTF-16), null for every other file (#13615).
 * With `begin`, only when the file holds that marker: UTF-16 puts a zero byte beside each letter, so no line there reads as one.
 */
export function unreadableFileRefusal(path: string, begin: string | RegExp = ''): Error | null {
  const refusal = lossyRewriteRefusal(path, '\uFFFD');
  return refusal && readFileSync(path, 'latin1').replaceAll('\0', '').search(begin) >= 0 ? refusal : null;
}

/** True when any exact marker line is present, well-formed or damaged. */
export function blockPresent(m: BlockMarkers, text: string): boolean {
  return text.split('\n').some((l, i) => bare(l, i) === m.begin || bare(l, i) === m.end);
}
