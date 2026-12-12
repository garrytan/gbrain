#!/usr/bin/env bun
/**
 * Rust whitespace ratchet (docs/ci-guards.md#rust-whitespace-ratchet).
 *
 * Rust's `str::trim` and `char::is_whitespace` are not JavaScript's `trim`: they strip U+0085 and keep U+FEFF.
 * A Rust site that mirrors a TypeScript `trim()` or `isBlankBody` must use `src/js_text.rs` instead. This guard
 * counts, per file under rust/crates/gbrain-store/src, the raw Rust whitespace calls left in non-test code:
 *
 *   trim        `.trim()`, `.trim_start()`, `.trim_end()` (and the deprecated `.trim_left()` / `.trim_right()`)
 *   whitespace  `.is_whitespace()`, `.is_ascii_whitespace()`, `.split_whitespace()`, `.split_ascii_whitespace()`
 *
 * Comments, string and char literals, `#[cfg(test)]` items and the test files (`tests/`, `tests.rs`, `*_tests.rs`,
 * `test_support.rs`) never count, and neither does `js_text.rs`, where the JavaScript rule lives. A site that
 * deliberately follows Postgres (a cast, `btrim`) stays on its own rule and keeps its row.
 *
 * Baseline: scripts/rust-js-trim-baseline.tsv, rows path<TAB>metric<TAB>count[<TAB>note].
 * Counts fall; a raise edits the row in the same PR with a note saying why (scripts/lib/count-ratchet.ts): a rise or
 * a new file fails, a lower count fails until its row is lowered (`--prune` lowers stale rows and never raises one).
 * `--print` prints the current counts.
 *
 * Seam: GBRAIN_GUARD_ROOT (fixture tree root; baseline read from <root>/scripts/rust-js-trim-baseline.tsv).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runCountRatchet } from './lib/count-ratchet.ts';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
const SRC = 'rust/crates/gbrain-store/src';
export const METRICS = ['trim', 'whitespace'] as const;
export type Metric = (typeof METRICS)[number];

const TRIM = /\.trim(?:_start|_end|_left|_right)?\(\s*\)|\bstr::trim(?:_start|_end|_left|_right)?\b/g;
const WHITESPACE = /\.(?:is_whitespace|is_ascii_whitespace|split_whitespace|split_ascii_whitespace)\b|\bchar::(?:is_whitespace|is_ascii_whitespace)\b/g;

/** Source text with comments, string literals and char literals blanked to spaces (newlines kept). */
export function blankLiterals(src: string): string {
  const out = src.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (two === '//') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = src.length;
      blank(i, j);
      i = j;
    } else if (two === '/*') {
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth > 0) {
        if (src.startsWith('/*', j)) { depth++; j += 2; } else if (src.startsWith('*/', j)) { depth--; j += 2; } else j++;
      }
      blank(i, j);
      i = j;
    } else if (src[i] === 'r' && /^r#*"/.test(src.slice(i, i + 40)) && !/[A-Za-z0-9_]/.test(/[bc]/.test(src[i - 1] ?? ' ') ? (src[i - 2] ?? ' ') : (src[i - 1] ?? ' '))) {
      const hashes = /^r(#*)"/.exec(src.slice(i, i + 40))![1]!.length;
      const close = '"' + '#'.repeat(hashes);
      let j = src.indexOf(close, i + 2 + hashes);
      j = j < 0 ? src.length : j + close.length;
      blank(i, j);
      i = j;
    } else if (src[i] === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      blank(i, j + 1);
      i = j + 1;
    } else if (src[i] === "'") {
      const m = /^'(?:\\(?:u\{[0-9A-Fa-f_]+\}|x[0-9A-Fa-f]{2}|.)|[^\\'])'/u.exec(src.slice(i, i + 16));
      if (m) { blank(i, i + m[0].length); i += m[0].length; } else i++;
    } else i++;
  }
  return out.join('');
}

/** `text` with every `#[cfg(test)]` item (attribute through its closing brace or semicolon) blanked. */
export function withoutTestItems(text: string): string {
  const out = text.split('');
  const attr = /#\[cfg\(test\)\]/g;
  for (let m = attr.exec(text); m; m = attr.exec(text)) {
    let j = m.index + m[0].length;
    // An item ends at its `{` or `;`. A struct field, enum variant, argument or expression ends at its `,`
    // (or at the enclosing `}` when it is the last one, which stays).
    const head = text.slice(j, j + 200).replace(/^(?:\s*#\[[^\]]*\])*\s*(?:pub(?:\s*\([^)]*\))?\s+)?/, '');
    const isItem = /^(?:(?:async|unsafe|const|default)\s+)*(?:extern\s+)?(?:fn|mod|impl|struct|enum|union|trait|use|static|type|const|macro_rules!|extern)\b/.test(head);
    let nest = 0;
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === '(' || ch === '[') nest++;
      else if (ch === ')' || ch === ']') {
        // The closer of the enclosing parameter list or array ends a last argument or field; it stays.
        if (--nest < 0) break;
      } else if (nest <= 0 && (isItem ? ch === '{' || ch === ';' : ch === '{' || ch === ';' || ch === ',' || ch === '}')) break;
      j++;
    }
    if (text[j] === '}' || text[j] === ')' || text[j] === ']') j--;
    else if (text[j] === '{') {
      let depth = 0;
      for (; j < text.length; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}' && --depth === 0) break;
      }
    }
    for (let k = m.index; k <= j && k < text.length; k++) if (out[k] !== '\n') out[k] = ' ';
    attr.lastIndex = Math.max(attr.lastIndex, j + 1);
  }
  return out.join('');
}

export function countFile(text: string): Record<Metric, number> {
  const code = withoutTestItems(blankLiterals(text));
  return { trim: code.match(TRIM)?.length ?? 0, whitespace: code.match(WHITESPACE)?.length ?? 0 };
}

function isTestFile(rel: string): boolean {
  return /(^|\/)tests\//.test(rel) || /(^|\/)tests\.rs$/.test(rel) || /_tests\.rs$/.test(rel) || /(^|\/)test_support\.rs$/.test(rel);
}

function rustFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...rustFiles(full));
    else if (entry.endsWith('.rs')) out.push(full);
  }
  return out;
}

export function scanTree(root: string): Map<string, number> {
  const out = new Map<string, number>();
  const src = join(root, SRC);
  try { statSync(src); } catch { return out; }
  for (const abs of rustFiles(src)) {
    const rel = relative(root, abs).replace(/\\/g, '/');
    if (isTestFile(relative(src, abs).replace(/\\/g, '/')) || rel === `${SRC}/js_text.rs`) continue;
    const counts = countFile(readFileSync(abs, 'utf8'));
    for (const m of METRICS) if (counts[m] > 0) out.set(rel + '\t' + m, counts[m]);
  }
  return out;
}

if (import.meta.main) {
  runCountRatchet({
    name: 'check-rust-js-trim-ratchet',
    script: 'scripts/check-rust-js-trim-ratchet.ts',
    baselineRel: 'scripts/rust-js-trim-baseline.tsv',
    anchor: 'docs/ci-guards.md#rust-whitespace-ratchet',
    metrics: METRICS,
    why: 'Rust str::trim and char::is_whitespace differ from JavaScript trim at U+0085 and U+FEFF; a site that mirrors a TypeScript trim must use js_text.rs, and the raw calls only fall.',
    riseFix: 'use js_trim / is_js_blank from rust/crates/gbrain-store/src/js_text.rs when the TypeScript side trims; a site that follows a Postgres cast or btrim keeps its raw call and a baseline note',
    scan: scanTree,
  }, ROOT, process.argv);
}
