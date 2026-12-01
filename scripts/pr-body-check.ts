#!/usr/bin/env bun
/**
 * pr-body-check: an opt-in check for a PR body, run by a PR session before it
 * edits a body. It is not part of CI or `bun run verify`.
 *
 *   bun run scripts/pr-body-check.ts --body-file <body.md|-> [--words-file <path>] [--opener <name>]
 *
 * Rules (one output line per finding, then a summary line):
 *   internal-word  lane, Captain, autobot, crew, train or stamp (or a plural)
 *                  anywhere in the body, any case, as a whole word. URLs are
 *                  skipped. Each hit says where it sits: visible (before the
 *                  first fold), folded, or code (a fenced block).
 *   visible-lines  more than 3 lines before the first fold (`<details` or the
 *                  `<!-- gstack:agent-notes -->` marker). Blank lines and HTML
 *                  comments do not count; a body with no fold counts every line.
 *   approval-form  an approval line without "YYYY-MM-DD owner go-ahead". An
 *                  approval line is a line in an Approvals section that names an
 *                  approval (approv, go-ahead, "do it", consent) and is not a
 *                  `Ruled note:` line, or any line that starts with `Plan:`,
 *                  `Approval:`, `Approvals:` or `Approved:`.
 *   author-line    no line says <opener> opened the PR through the sandbox's
 *                  GitHub login and that GitHub shows the repository owner as
 *                  author. The opener defaults to Ember.
 *
 * --words-file adds words or phrases (one per line, `#` comments) to the
 * internal-word rule. Keep that file out of the repo: it is for private names.
 *
 * Exit: 0 no findings, 1 findings, 2 usage or read error.
 */
import { readFileSync } from 'node:fs';

export const INTERNAL_WORDS = ['lane', 'captain', 'autobot', 'crew', 'train', 'stamp'];
const AGENT_NOTES_MARKER = '<!-- gstack:agent-notes -->';
const MAX_VISIBLE_LINES = 3;
const DATED_GO_AHEAD = /\b\d{4}-\d{2}-\d{2} owner go-ahead\b/;
const APPROVAL_LEAD = /^(?:[-*]\s+)?(?:plan|approvals?|approved)\s*:/i;
const APPROVAL_WORD = /approv|go-ahead|go ahead|\bdo it\b|consent/i;
const RULED_NOTE = /^(?:[-*]\s+)?ruled note:/i;
const APPROVALS_HEADING = /^(?:#{1,6}\s+|(?:<details[^>]*>\s*)?<summary>\s*)approvals?\b/i;
const SECTION_END = /^(?:#{1,6}\s|<\/?details|<summary)/i;

export type Where = 'visible' | 'folded' | 'code';
export interface Finding {
  rule: 'internal-word' | 'visible-lines' | 'approval-form' | 'author-line';
  line: number; // 1-based; 0 when the finding is about the whole body
  message: string;
  word?: string;
  where?: Where;
  text?: string;
}
export interface CheckOptions { extraWords?: string[]; opener?: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function wordPattern(extra: string[]): RegExp {
  const terms = [
    ...INTERNAL_WORDS.map((w) => `${w}s?`),
    ...extra.map((w) => escapeRe(w.trim()).replace(/\s+/g, '\\s+')),
  ];
  return new RegExp(`(?<![A-Za-z])(?:${terms.join('|')})(?![A-Za-z])`, 'gi');
}

const OWNER_AS_AUTHOR = /repository owner(?:['’]s account)?\s+(?:shows\s+)?as\s+(?:the\s+)?(?:PR\s+)?author\b/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** The line's text with HTML comments removed, and whether a comment is still open after it. */
function stripComments(line: string, open: boolean): { text: string; open: boolean } {
  let text = '';
  let i = 0;
  while (i < line.length) {
    const next = line.indexOf(open ? '-->' : '<!--', i);
    if (next < 0) {
      if (!open) text += line.slice(i);
      break;
    }
    if (!open) text += line.slice(i, next);
    i = next + (open ? 3 : 4);
    open = !open;
  }
  return { text, open };
}

/** Blanks each URL up to the first character that ends it in Markdown or HTML; balanced () and [] stay inside. */
function maskUrls(line: string): string {
  return line.replace(/https?:\/\/\S+/g, (u) => {
    let end = 0;
    for (let paren = 0, square = 0; end < u.length; end++) {
      const c = u[end];
      if ('<>"\'`'.includes(c)) break;
      if (c === '(') paren++;
      else if (c === '[') square++;
      else if (c === ')' && paren-- === 0) break;
      else if (c === ']' && square-- === 0) break;
    }
    return ' '.repeat(end) + u.slice(end);
  });
}

export function checkPrBody(body: string, opts: CheckOptions = {}): Finding[] {
  const lines = body.split(/\r?\n/);
  const words = wordPattern((opts.extraWords ?? []).filter((w) => w.trim() !== ''));
  const opener = opts.opener ?? 'Ember';
  const findings: Finding[] = [];
  let fence: { char: string; len: number } | null = null;
  let inComment = false;
  let folded = false;
  let visible = 0;
  let inApprovals = false;
  let authorSeen = false;

  lines.forEach((raw, i) => {
    const n = i + 1;
    const t = raw.trim();
    const startsInComment = inComment;
    const fenceMark = startsInComment ? null : FENCE.exec(raw);
    let fenceLine = false;
    if (fenceMark && !fence && !(fenceMark[1][0] === '`' && fenceMark[2].includes('`'))) {
      fence = { char: fenceMark[1][0], len: fenceMark[1].length };
      fenceLine = true;
    } else if (fenceMark && fence && fenceMark[1][0] === fence.char && fenceMark[1].length >= fence.len && fenceMark[2].trim() === '') {
      fence = null;
      fenceLine = true;
    }
    const code = fence !== null || fenceLine;
    let text = t;
    if (!code) {
      const stripped = stripComments(raw, inComment);
      text = stripped.text.trim();
      inComment = stripped.open;
    }
    if (!code && ((!startsInComment && t === AGENT_NOTES_MARKER) || text.startsWith('<details'))) folded = true;
    const where: Where = code ? 'code' : folded ? 'folded' : 'visible';

    for (const m of maskUrls(raw).matchAll(words)) {
      findings.push({ rule: 'internal-word', line: n, word: m[0].toLowerCase(), where, message: `"${m[0].toLowerCase()}" (${where})` });
    }

    if (!folded && !fenceLine && text !== '' && ++visible === MAX_VISIBLE_LINES + 1) {
      findings.push({ rule: 'visible-lines', line: n, message: '' });
    }

    if (!code && text !== '') {
      if (APPROVALS_HEADING.test(text)) inApprovals = true;
      else if (SECTION_END.test(text)) inApprovals = false;
      else if (((inApprovals && APPROVAL_WORD.test(text) && !RULED_NOTE.test(text)) || APPROVAL_LEAD.test(text)) && !DATED_GO_AHEAD.test(text)) {
        const shown = text.length > 120 ? `${text.slice(0, 117)}...` : text;
        findings.push({ rule: 'approval-form', line: n, text: shown, message: `approval line lacks the dated "YYYY-MM-DD owner go-ahead" form: ${shown}` });
      }

      if (new RegExp(`\\b${escapeRe(opener)}\\b`).test(text) && /\bopened\b/i.test(text) && /sandbox['’]?s GitHub login/i.test(text) && OWNER_AS_AUTHOR.test(text)) authorSeen = true;
    }
  });

  const over = findings.find((f) => f.rule === 'visible-lines');
  if (over) over.message = `${visible} lines show before the first fold (at most ${MAX_VISIBLE_LINES})`;
  if (!authorSeen) {
    findings.push({
      rule: 'author-line',
      line: 0,
      message: `no line says ${opener} opened this PR through the sandbox's GitHub login, so GitHub shows the repository owner as author`,
    });
  }
  return findings.sort((a, b) => (a.line || Infinity) - (b.line || Infinity));
}

const USAGE = 'usage: bun run scripts/pr-body-check.ts --body-file <body.md|-> [--words-file <path>] [--opener <name>]';

export function main(argv: string[], io: { out: (line: string) => void; readStdin: () => string }): number {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (!['--body-file', '--words-file', '--opener'].includes(k) || v === undefined) { io.out(USAGE); return 2; }
    flags[k] = v;
  }
  const bodyFile = flags['--body-file'];
  if (!bodyFile) { io.out(USAGE); return 2; }
  let body: string;
  let extraWords: string[] = [];
  try {
    body = bodyFile === '-' ? io.readStdin() : readFileSync(bodyFile, 'utf8');
    if (flags['--words-file']) {
      extraWords = readFileSync(flags['--words-file'], 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
    }
  } catch (e) {
    io.out(`pr-body-check: cannot read ${(e as NodeJS.ErrnoException).path ?? bodyFile}`);
    return 2;
  }
  const findings = checkPrBody(body, { extraWords, opener: flags['--opener'] });
  const label = bodyFile === '-' ? '<stdin>' : bodyFile;
  for (const f of findings) io.out(`${label}${f.line ? `:${f.line}` : ''}: ${f.rule}: ${f.message}`);
  io.out(findings.length ? `pr-body-check: ${findings.length} finding(s)` : 'pr-body-check: ok');
  return findings.length ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2), { out: (line) => console.log(line), readStdin: () => readFileSync(0, 'utf8') }));
}
