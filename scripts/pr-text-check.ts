#!/usr/bin/env bun
/**
 * pr-text-check: report-only check of pull request text (title + body, or a commit
 * message) against the repo's writing rules:
 *
 *   1. internal words: lane, crew, Captain, autobot, train, stamp (and plurals) as whole
 *      words, case-insensitive. Fenced code, inline code spans and HTML comments are
 *      skipped. `training`, `timestamp`, `constraint` are different words and pass.
 *   2. fold: more than 3 non-blank lines before the fold. The repo documents no
 *      definition, so the fold is the first Markdown heading or the first `<details>`
 *      tag (headings inside code and HTML comment lines do not count). With neither, every
 *      line shows, so all non-blank lines count. Body only; --no-fold skips it.
 *   3. approval lines: a line with approval / approved / go-ahead / go ahead must read
 *      `Owner go-ahead: "<the words>", 10:14 PM PST Mon Nov 30` (ISO dates also pass) and name
 *      no person (@mention, email, "by Alice Example") and no Slack id, #channel or "Slack".
 *
 * Usage: bun scripts/pr-text-check.ts [--title "<title>"] [--strict] [--no-fold] [file | -]
 *   Reads the body from the file, or stdin. Prints one line per finding, exits 0.
 *   --strict exits 1 when there are findings. Exit 2: usage error. Not part of
 *   `bun run verify` or required CI; run it by hand: bun run audit:pr-text.
 */
import { readFileSync } from 'node:fs';

export interface Finding { rule: 'internal-word' | 'fold' | 'approval'; part: 'title' | 'body'; line: number; word: string; message: string }
export interface CheckInput { title?: string; body: string; checkFold?: boolean }

export const MAX_LINES_BEFORE_FOLD = 3;
const INTERNAL_WORD = /\b(?:lane|crew|captain|autobot|train|stamp)s?\b/gi;
const APPROVAL_WORD = /\b(?:approvals?|approved|go-?ahead|go ahead)\b/i;
const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*';
const DATE = `(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]* )?${MONTH} \\d{1,2}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b`;
const GO_AHEAD_FORM = new RegExp(`^[\\s>*_-]*Owner go-ahead:? ["“][^"”]+["”],? \\d{1,2}:\\d{2}(?: ?[AP]M)? [A-Z]{2,5},? (?:${DATE})`);
const SLACK_ID = /\b[CUWDG]0[A-Z0-9]{3,}\b|\b\d{10}\.\d{6}\b|(?:^|\s)#[a-z][\w-]*|\bslack\b/gi;
const PERSON = /(?:^|\s)@[\w-]+|[\w.+-]+@[\w-]+\.[\w.-]+|\b(?:by|from|per) (?!Owner\b)[A-Z][a-z]+(?: [A-Z][a-z]+)?/g;

interface Line { no: number; raw: string; code: boolean; prose: string }

/** Split text into lines, marking fenced code and blanking inline code spans and HTML comments. */
function scan(text: string): Line[] {
  const uncommented = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
  let fence: { ch: string; len: number } | null = null;
  return uncommented.split('\n').map((raw, i) => {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (fence) {
      if (open && open[1]![0] === fence.ch && open[1]!.length >= fence.len && /^ {0,3}[`~]+\s*$/.test(raw)) fence = null;
      return { no: i + 1, raw, code: true, prose: '' };
    }
    if (open) {
      fence = { ch: open[1]![0]!, len: open[1]!.length };
      return { no: i + 1, raw, code: true, prose: '' };
    }
    return { no: i + 1, raw, code: false, prose: raw.replace(/(`+)[^`]*?\1/g, (m) => ' '.repeat(m.length)) };
  });
}

function internalWords(lines: Line[], part: Finding['part']): Finding[] {
  return lines.flatMap((l) => [...l.prose.matchAll(INTERNAL_WORD)].map((m): Finding => ({
    rule: 'internal-word', part, line: l.no, word: m[0], message: `internal word "${m[0]}": say it in plain words`,
  })));
}

function fold(lines: Line[]): Finding[] {
  const foldAt = lines.findIndex((l) => !l.code && (/^ {0,3}#{1,6}(?:\s|$)/.test(l.prose) || /<details[\s>]/i.test(l.prose)));
  const shown = foldAt < 0 ? lines : lines.slice(0, foldAt);
  const counted = shown.filter((l) => l.raw.trim() !== '');
  if (counted.length <= MAX_LINES_BEFORE_FOLD) return [];
  const at = foldAt < 0 ? counted[counted.length - 1]!.no : lines[foldAt]!.no;
  return [{ rule: 'fold', part: 'body', line: at, word: `${counted.length} lines`, message: `${counted.length} non-blank lines show before the fold (limit ${MAX_LINES_BEFORE_FOLD}); the fold is the first heading or <details>` }];
}

function approvals(lines: Line[], part: Finding['part']): Finding[] {
  const found: Finding[] = [];
  for (const l of lines) {
    if (l.code || !APPROVAL_WORD.test(l.prose)) continue;
    const add = (word: string, message: string) => found.push({ rule: 'approval', part, line: l.no, word: word.trim(), message });
    for (const m of l.raw.matchAll(SLACK_ID)) add(m[0], `approval line names a Slack channel, thread, message or user ("${m[0].trim()}")`);
    for (const m of l.raw.replace(/["“][^"”]*["”]/g, '').matchAll(PERSON)) add(m[0], `approval line names a person ("${m[0].trim()}"): say "Owner"`);
    if (!new RegExp(DATE).test(l.raw)) add(l.raw.trim().slice(0, 40), 'approval line has no date');
    else if (!GO_AHEAD_FORM.test(l.raw)) add(l.raw.trim().slice(0, 40), 'approval line is not in the form: Owner go-ahead: "<words>", 10:14 PM PST Mon Nov 30');
  }
  return found;
}

export function checkPrText({ title, body, checkFold = true }: CheckInput): Finding[] {
  const out: Finding[] = [];
  if (title !== undefined) {
    const lines = scan(title);
    out.push(...internalWords(lines, 'title'), ...approvals(lines, 'title'));
  }
  const lines = scan(body);
  out.push(...internalWords(lines, 'body'), ...approvals(lines, 'body'));
  if (checkFold) out.push(...fold(lines));
  return out.sort((a, b) => Number(a.part === 'body') - Number(b.part === 'body') || a.line - b.line);
}

export function main(argv: string[], io: { stdin?: () => string; log?: (line: string) => void } = {}): number {
  const log = io.log ?? ((line: string) => console.log(line));
  let title: string | undefined;
  let strict = false;
  let checkFold = true;
  let file: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--strict') strict = true;
    else if (a === '--no-fold') checkFold = false;
    else if (a === '--title') title = argv[++i];
    else if (a.startsWith('--') || (file !== undefined && a !== '-')) { log(`usage: pr-text-check [--title <title>] [--strict] [--no-fold] [file | -]`); return 2; }
    else file = a;
  }
  let body: string;
  try {
    body = file && file !== '-' ? readFileSync(file, 'utf8') : (io.stdin ?? (() => readFileSync(0, 'utf8')))();
  } catch (err) {
    log(`pr-text-check: cannot read ${file ?? 'stdin'}: ${(err as Error).message}`);
    return 2;
  }
  const findings = checkPrText({ title, body, checkFold });
  for (const f of findings) log(`${f.part}:${f.line}: ${f.message}`);
  log(findings.length ? `pr-text-check: ${findings.length} finding(s)${strict ? '' : ' (report only, exit 0)'}` : 'pr-text-check: ok');
  return strict && findings.length ? 1 : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
