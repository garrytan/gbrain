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
 *   3. approval claims: a line that asserts an approval (`Approved by ...`, `Approval: ...`,
 *      `Plan check: approved`, "the owner approved it", any go-ahead) must read
 *      `Owner go-ahead: "<the words>", 10:14 PM PST Mon Nov 30` (a real time and date; an ISO
 *      date also passes). A noun in feature prose ("Fix approval checks") or a heading is not a claim.
 *   4. names: on all prose (not code), no @mention, email, Slack id, <@U...> mention, Slack
 *      timestamp, hyphenated #channel, or "Reviewed by / Thanks to Alice Example". On an
 *      approval claim line also: "by/from/per Name", any #channel and the word "Slack".
 *      The person check is a heuristic; npm scopes such as @types/node are not mentions.
 *
 * Code is exempt from every rule: fenced blocks (also blockquoted), inline code spans (also
 * across lines, equal backtick runs) and HTML comments, read in Markdown order.
 *
 * Usage: bun scripts/pr-text-check.ts [--title "<title>"] [--strict] [--no-fold] [file | -]
 *   Reads the body from the file, or stdin. Prints one line per finding, exits 0.
 *   --strict exits 1 when there are findings. Exit 2: usage error. Not part of
 *   `bun run verify` or required CI; run it by hand: bun run audit:pr-text.
 */
import { readFileSync } from 'node:fs';

export interface Finding { rule: 'internal-word' | 'fold' | 'approval' | 'privacy'; part: 'title' | 'body'; line: number; word: string; message: string }
export interface CheckInput { title?: string; body: string; checkFold?: boolean }

export const MAX_LINES_BEFORE_FOLD = 3;
const INTERNAL_WORD = /\b(?:lane|crew|captain|autobot|train|stamp)s?\b/gi;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

// Approval claims and the owner go-ahead form.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DATE_ANY = new RegExp(`\\b${MONTH} \\d{1,2}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b`);
const GO_AHEAD_FORM = new RegExp(
  '^[\\s>*_-]*Owner go-ahead:? ["“][^"”]+["”],? (?<h>\\d{1,2}):(?<min>\\d{2})(?: ?(?<ap>[AP]M))? [A-Z]{2,5},? ' +
  `(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]{0,6} )?(?:(?<mon>${MONTH}) (?<d>\\d{1,2})|(?<iso>\\d{4}-\\d{2}-\\d{2}))\\b`,
);
const CLAIMS = [
  /\bgo-?ahead\b|\bgo ahead\b/i,
  /\b(?:approved|ok'd|signed off) by\b/i,
  /^[\s>*_-]*(?:approved|approval)\s*(?::|on\b|by\b|at\b)/i,
  /:\s*approved\b/i,
  /\b(?:owner|reviewers?|maintainers?|I|we|they|he|she)\s+(?:has |have |had )?approved\b/i,
];

// Names and Slack places.
const NAME = String.raw`(?!(?:Owner|The|CI|GitHub)\b)[A-Z][a-z]+(?:\s[A-Z][a-z]+)?\b`;
const VERBS = '(?:[Rr]eviewed|[Aa]pproved|[Cc]onfirmed|[Rr]equested|[Aa]sked|[Ss]uggested|[Rr]eported|[Ww]ritten|[Aa]uthored|[Cc]o-authored|[Ss]igned[- ]off|[Tt]hanks|[Cc]c)';
// `names: true` patterns look for a name outside the quoted words.
interface Detector { re: RegExp; names?: boolean }
const ALWAYS: Detector[] = [
  { re: /(?<![\w@./+<-])@(?![\w-]*\/)[A-Za-z0-9][\w-]*(?![\w-])/g }, // @mention; not an npm scope (@types/node)
  { re: /[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g }, // email
  { re: new RegExp(`\\b${VERBS}(?:\\s+(?:by|to)|:)\\s+${NAME}`, 'g'), names: true }, // Reviewed by Alice Example
  { re: /<[@#][A-Z0-9]+(?:\|[^>]*)?>/g }, // Slack mention syntax
  { re: /\b[CUWDGT]0[A-Z0-9]{3,}\b|\b[CUWDGT](?=[A-Z0-9]*\d)[A-Z0-9]{8,}\b/g }, // Slack ids (C0..., U123ABC456)
  { re: /\b\d{10}\.\d{6}\b/g }, // Slack message timestamp
  { re: /(?<=^|\s)#[a-z][a-z0-9]*[-_][\w-]+/g }, // #private-review
];
const ON_CLAIM: Detector[] = [
  { re: new RegExp(`\\b(?:[Bb]y|from|per)\\s+${NAME}`, 'g'), names: true },
  { re: /(?<=^|\s)#[a-z][\w-]*/g },
  { re: /\bslack\b/gi },
];

interface Line { no: number; text: string; code: boolean; prose: string }

const blank = (s: string) => s.replace(/[^\n]/g, ' ');
const maskSpans = (s: string) => s.replace(CODE_SPAN, blank);

/** Blank HTML comments in one line; `open` says the line starts inside a comment. */
function blankComments(line: string, open: boolean): { text: string; open: boolean } {
  const masked = maskSpans(line);
  let text = '';
  let pos = 0;
  while (pos < line.length) {
    if (open) {
      const end = line.indexOf('-->', pos);
      const to = end < 0 ? line.length : end + 3;
      text += ' '.repeat(to - pos);
      pos = to;
      open = end < 0;
    } else {
      const start = masked.indexOf('<!--', pos);
      if (start < 0) { text += line.slice(pos); break; }
      text += line.slice(pos, start) + '    ';
      pos = start + 4;
      open = true;
    }
  }
  return { text, open };
}

/** Read text in Markdown order: fences, then HTML comments, then code spans. Line numbers are kept. */
function scan(text: string): Line[] {
  let fence: { ch: string; len: number } | null = null;
  let inComment = false;
  const lines: Line[] = text.split('\n').map((raw, i) => {
    const no = i + 1;
    if (inComment) {
      const r = blankComments(raw, true);
      inComment = r.open;
      return { no, text: r.text, code: false, prose: '' };
    }
    const inner = raw.replace(/^(?: {0,3}>)+ ?/, '');
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(inner)?.[1];
    if (fence) {
      const close = /^ {0,3}(`+|~+)\s*$/.exec(inner)?.[1];
      if (close && close[0] === fence.ch && close.length >= fence.len) fence = null;
      return { no, text: raw, code: true, prose: '' };
    }
    if (open) {
      fence = { ch: open[0]!, len: open.length };
      return { no, text: raw, code: true, prose: '' };
    }
    const r = blankComments(raw, false);
    inComment = r.open;
    return { no, text: r.text, code: false, prose: '' };
  });
  // Code spans can run over several lines of one paragraph.
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.code || lines[i]!.text.trim() === '') { i++; continue; }
    let j = i;
    while (j < lines.length && !lines[j]!.code && lines[j]!.text.trim() !== '') j++;
    maskSpans(lines.slice(i, j).map((l) => l.text).join('\n')).split('\n').forEach((p, k) => { lines[i + k]!.prose = p; });
    i = j;
  }
  return lines;
}

function internalWords(lines: Line[], part: Finding['part']): Finding[] {
  return lines.flatMap((l) => [...l.prose.matchAll(INTERNAL_WORD)].map((m): Finding => ({
    rule: 'internal-word', part, line: l.no, word: m[0], message: `internal word "${m[0]}": say it in plain words`,
  })));
}

const isClaim = (prose: string) => !HEADING.test(prose) && CLAIMS.some((re) => re.test(prose));

/** Person and Slack detectors. Quoted words may hold a name, so name-by-word patterns skip them. */
function privacy(lines: Line[], part: Finding['part']): Finding[] {
  return lines.flatMap((l) => {
    if (l.code || !l.prose.trim()) return [];
    const claim = isClaim(l.prose);
    const unquoted = l.prose.replace(/["“][^"”]*["”]/g, blank);
    const hits = (claim ? [...ALWAYS, ...ON_CLAIM] : ALWAYS).flatMap(({ re, names }) => {
      return [...(names ? unquoted : l.prose).matchAll(re)].map((m) => ({ at: m.index!, end: m.index! + m[0].length, word: m[0].trim() }));
    });
    const covered = (h: (typeof hits)[number], i: number) =>
      hits.some((o, j) => j !== i && o.at <= h.at && o.end >= h.end && (o.end - o.at > h.end - h.at || j < i));
    return hits
      .filter((h, i) => !covered(h, i))
      .sort((a, b) => a.at - b.at)
      .map((h): Finding => ({ rule: 'privacy', part, line: l.no, word: h.word, message: `names a person or a Slack place ("${h.word}"): say "Owner" and leave Slack out` }));
  });
}

function validStamp(g: Record<string, string | undefined>): boolean {
  const hour = Number(g.h);
  if (g.ap ? hour < 1 || hour > 12 : hour > 23) return false;
  if (Number(g.min) > 59) return false;
  if (g.iso) {
    const [y, m, d] = g.iso.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }
  const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][MONTHS.indexOf(g.mon!.slice(0, 3))]!;
  return Number(g.d) >= 1 && Number(g.d) <= days;
}

function approvals(lines: Line[], part: Finding['part']): Finding[] {
  const found: Finding[] = [];
  for (const l of lines) {
    if (l.code || !isClaim(l.prose)) continue;
    const add = (message: string) => found.push({ rule: 'approval', part, line: l.no, word: l.prose.trim().slice(0, 40), message });
    const form = GO_AHEAD_FORM.exec(l.prose);
    if (!DATE_ANY.test(l.prose)) add('approval line has no date');
    else if (!form) add('approval line is not in the form: Owner go-ahead: "<words>", 10:14 PM PST Mon Nov 30');
    else if (!validStamp(form.groups!)) add('approval line has an impossible time or date');
  }
  return found;
}

function fold(lines: Line[]): Finding[] {
  const foldAt = lines.findIndex((l) => !l.code && (HEADING.test(l.prose) || /<details[\s>]/i.test(l.prose)));
  const shown = foldAt < 0 ? lines : lines.slice(0, foldAt);
  const counted = shown.filter((l) => l.text.trim() !== '');
  if (counted.length <= MAX_LINES_BEFORE_FOLD) return [];
  const at = foldAt < 0 ? counted[counted.length - 1]!.no : lines[foldAt]!.no;
  return [{ rule: 'fold', part: 'body', line: at, word: `${counted.length} lines`, message: `${counted.length} non-blank lines show before the fold (limit ${MAX_LINES_BEFORE_FOLD}); the fold is the first heading or <details>` }];
}

export function checkPrText({ title, body, checkFold = true }: CheckInput): Finding[] {
  const out: Finding[] = [];
  if (title !== undefined) {
    const lines = scan(title);
    out.push(...internalWords(lines, 'title'), ...privacy(lines, 'title'), ...approvals(lines, 'title'));
  }
  const lines = scan(body);
  out.push(...internalWords(lines, 'body'), ...privacy(lines, 'body'), ...approvals(lines, 'body'));
  if (checkFold) out.push(...fold(lines));
  return out.sort((a, b) => Number(a.part === 'body') - Number(b.part === 'body') || a.line - b.line);
}

const USAGE = 'usage: pr-text-check [--title <title>] [--strict] [--no-fold] [file | -]';

export function main(argv: string[], io: { stdin?: () => string; log?: (line: string) => void } = {}): number {
  const log = io.log ?? ((line: string) => console.log(line));
  let title: string | undefined;
  let strict = false;
  let checkFold = true;
  const operands: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--strict') strict = true;
    else if (a === '--no-fold') checkFold = false;
    else if (a === '--title') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) { log(`pr-text-check: --title needs a value\n${USAGE}`); return 2; }
      title = value;
    } else if (a.startsWith('--')) { log(USAGE); return 2; }
    else operands.push(a);
  }
  if (operands.length > 1) { log(`pr-text-check: one input only, got ${operands.length}\n${USAGE}`); return 2; }
  const file = operands[0];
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
