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
 *                  first fold), folded, or code (a fenced or indented code
 *                  block). A phrase
 *                  wrapped onto the next line is found at the line it starts
 *                  on; one split by inline formatting (`**Acme** Example`) is
 *                  found in the text `marked` renders and has no line number.
 *   visible-lines  more than 3 lines before the first fold (`<details` or the
 *                  `<!-- gstack:agent-notes -->` marker). Blank lines and HTML
 *                  comments do not count; a body with no fold counts every line.
 *   approval-form  an approval line without "YYYY-MM-DD owner go-ahead". An
 *                  approval line is a line in an Approvals section that names an
 *                  approval (approv, go-ahead, "do it", consent) and is not a
 *                  `Ruled note:` line, or any line that starts with `Plan:`,
 *                  `Approval:`, `Approvals:` or `Approved:`.
 *   author-line    no rendered paragraph says <opener> opened the PR (one aside
 *                  allowed: "Ember, an agent, opened") through the sandbox's
 *                  GitHub login and that GitHub shows the repository owner as
 *                  author. Comments, link titles and code blocks do not count.
 *                  The opener defaults to Ember.
 *
 * --words-file adds words or phrases (one per line, `#` comments) to the
 * internal-word rule. Keep that file out of the repo: it is for private names.
 *
 * Known limits:
 *   - An inline code span that runs over a line break and holds `<!--` still
 *     opens a comment for the line rules.
 *   - Indented code blocks come from `marked`'s top-level blocks only; one
 *     inside a list item or a quote is read as text, so a `<!--` in it still
 *     opens a comment for the line rules.
 *   - The rendered-text count for a word leaves out HTML comments but not image
 *     alt text or link titles, so a formatting-split phrase can hide when the
 *     same phrase also sits in one of those.
 *   - The line rules read source lines, not Markdown, so these miss or
 *     invent findings:
 *     - A code span closes at a shorter backtick run, or at an escaped one
 *       (\`), so a `<!--` after it opens a comment or a hidden date counts.
 *     - An escaped comment opener (\<!--) still opens a comment.
 *     - A fence that starts a list item (`- ~~~`) is not seen, so its
 *       closing line opens a fence that runs to the end.
 *     - A setext heading (`Approvals` over `---`) is not an Approvals heading,
 *       and only lowercase `<details` that starts a line is a fold (any text
 *       after it counts, such as `<details pending`).
 *     - An approval label or date in a link title counts as written, and
 *       `- **Approval:**` outside an Approvals section is not an approval line.
 *   - Only six named entities and numeric references are decoded, so a word
 *     written with another entity (`Caf&eacute;`) is not found.
 *   - Tags are stripped up to the first `>`, so text in a quoted attribute
 *     that holds `>` can count as rendered text, also for the author line.
 *   - The author line checks that the opener, "opened" and the login wording
 *     sit in one paragraph, not that the opener is who opened this PR.
 *   - Only http(s) URLs are skipped: link paths (`./docs/crew.md`) and
 *     `www.` autolinks are checked for words.
 *   - Phrase matching runs over the whole joined source with URLs blanked, so
 *     a phrase can match across paragraphs or across a URL.
 *   - URL masking recurses once per URL with no space between them, so a very
 *     long line of joined URLs can overflow the stack.
 *
 * Exit: 0 no findings, 1 findings, 2 usage or read error.
 */
import { readFileSync } from 'node:fs';
import { marked } from 'marked';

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

/**
 * The line with HTML comments blanked to spaces (same length), and whether a
 * comment is still open after it. A `<!--` inside an inline code span on the
 * same line is text.
 */
function stripComments(line: string, open: boolean): { text: string; open: boolean } {
  let text = '';
  let i = 0;
  while (i < line.length) {
    if (open) {
      const close = line.indexOf('-->', i);
      const end = close < 0 ? line.length : close + 3;
      text += ' '.repeat(end - i);
      i = end;
      open = close < 0;
      continue;
    }
    const comment = line.indexOf('<!--', i);
    const tick = line.indexOf('`', i);
    if (tick >= 0 && (comment < 0 || tick < comment)) {
      const run = /^`+/.exec(line.slice(tick))![0];
      const close = line.indexOf(run, tick + run.length);
      const end = close < 0 ? tick + run.length : close + run.length;
      text += line.slice(i, end);
      i = end;
      continue;
    }
    if (comment < 0) {
      text += line.slice(i);
      break;
    }
    text += line.slice(i, comment) + '    ';
    i = comment + 4;
    open = true;
  }
  return { text, open };
}

/**
 * Blanks each URL (any scheme case) up to the first character that ends it in
 * Markdown or HTML, a table cell border included; balanced () and [] stay
 * inside. The text after that character is scanned again, so a second URL in
 * a linked badge is blanked too.
 */
function maskUrls(line: string): string {
  return line.replace(/https?:\/\/\S+/gi, (u) => {
    let end = 0;
    for (let paren = 0, square = 0; end < u.length; end++) {
      const c = u[end];
      if ('<>"\'`|'.includes(c)) break;
      if (c === '(') paren++;
      else if (c === '[') square++;
      else if (c === ')' && paren-- === 0) break;
      else if (c === ']' && square-- === 0) break;
    }
    return ' '.repeat(end) + maskUrls(u.slice(end));
  });
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** A numeric reference outside Unicode, or to a surrogate, reads as U+FFFD, as in HTML. */
const codePoint = (n: number) => (n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '\ufffd');
const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
    e[0] !== '#' ? ENTITIES[e.toLowerCase()] ?? m : codePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
const BLOCK_TAG = /<\/?(?:p|li|ul|ol|h[1-6]|table|thead|tbody|tr|td|th|pre|blockquote|details|summary|div|hr|br)\b[^>]*>/gi;

/**
 * The body as a reader sees it once GitHub renders it, from `marked`: one
 * string per block (paragraph, list item, table cell, heading), with soft
 * line breaks as spaces. HTML comments, tags, link definitions and link or
 * image attributes are gone. Code blocks are kept only when asked for.
 */
function renderedBlocks(body: string, keepCode: boolean): string[] {
  let html = marked.parse(body, { async: false, gfm: true }) as string;
  html = html.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  if (!keepCode) html = html.replace(/<pre\b[\s\S]*?<\/pre>/gi, '\n\n');
  return decodeEntities(html.replace(BLOCK_TAG, '\n\n').replace(/<[^>]*>/g, ''))
    .split(/\n\s*\n/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter((b) => b !== '');
}

/**
 * The 0-based source lines of top-level indented code blocks, as `marked`
 * lexes them. Its top-level tokens' raw text joins back to the source, so a
 * token's offset gives its lines. List items and quotes are not looked into.
 */
function indentedCodeLines(body: string): Set<number> {
  const found = new Set<number>();
  let line = 0;
  for (const token of marked.lexer(body, { gfm: true })) {
    const spans = token.raw.replace(/\n$/, '').split('\n').length;
    if (token.type === 'code' && (token as { codeBlockStyle?: string }).codeBlockStyle === 'indented') {
      for (let k = 0; k < spans; k++) found.add(line + k);
    }
    line += token.raw.split('\n').length - 1;
  }
  return found;
}

const termKey = (m: string) => m.toLowerCase().replace(/\s+/g, ' ');

export function checkPrBody(body: string, opts: CheckOptions = {}): Finding[] {
  body = body.replace(/\r\n?/g, '\n');
  const lines = body.split('\n');
  const indentedCode = indentedCodeLines(body);
  const words = wordPattern((opts.extraWords ?? []).filter((w) => w.trim() !== ''));
  const opener = opts.opener ?? 'Ember';
  const findings: Finding[] = [];
  let fence: { char: string; len: number } | null = null;
  let inComment = false;
  let folded = false;
  let visible = 0;
  let inApprovals = false;
  const whereAt: Where[] = [];
  const masked: string[] = [];
  const blanked: string[] = [];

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
    const code = fence !== null || fenceLine || indentedCode.has(i);
    let shown = raw;
    if (!code) {
      const stripped = stripComments(raw, inComment);
      shown = stripped.text;
      inComment = stripped.open;
    }
    const text = shown.trim();
    if (!code && ((!startsInComment && t === AGENT_NOTES_MARKER) || text.startsWith('<details'))) folded = true;
    whereAt.push(code ? 'code' : folded ? 'folded' : 'visible');
    masked.push(maskUrls(raw));
    blanked.push(maskUrls(shown));

    if (!folded && !fenceLine && text !== '' && ++visible === MAX_VISIBLE_LINES + 1) {
      findings.push({ rule: 'visible-lines', line: n, message: '' });
    }

    if (!code && text !== '') {
      const plain = text.replace(/<\/?(?:b|strong|em|i|code)>/gi, '').replace(/[*_`~]/g, '');
      if (APPROVALS_HEADING.test(plain)) inApprovals = true;
      else if (SECTION_END.test(plain)) inApprovals = false;
      else if (((inApprovals && APPROVAL_WORD.test(text) && !RULED_NOTE.test(text)) || APPROVAL_LEAD.test(text)) && !DATED_GO_AHEAD.test(text)) {
        const excerpt = text.length > 120 ? `${text.slice(0, 117)}...` : text;
        findings.push({ rule: 'approval-form', line: n, text: excerpt, message: `approval line lacks the dated "YYYY-MM-DD owner go-ahead" form: ${excerpt}` });
      }
    }
  });

  // Internal words: scan the whole URL-masked source, so a phrase wrapped onto
  // the next line is found, and report the line it starts on.
  const source = masked.join('\n');
  const starts = [0];
  for (const line of masked) starts.push(starts[starts.length - 1] + line.length + 1);
  const lineOf = (offset: number) => { let l = 0; while (starts[l + 1] <= offset) l++; return l; };
  for (const m of source.matchAll(words)) {
    const l = lineOf(m.index!);
    const word = termKey(m[0]);
    findings.push({ rule: 'internal-word', line: l + 1, word, where: whereAt[l], message: `"${word}" (${whereAt[l]})` });
  }
  // A phrase that only joins up once Markdown renders (split by inline markup
  // such as **bold**) has no source hit: compare per-term counts with the
  // rendered text, leaving out source hits inside HTML comments, which never render.
  const sourceCount = new Map<string, number>();
  for (const m of blanked.join('\n').matchAll(words)) sourceCount.set(termKey(m[0]), (sourceCount.get(termKey(m[0])) ?? 0) + 1);
  const renderedCount = new Map<string, number>();
  for (const block of renderedBlocks(body, true)) {
    for (const m of maskUrls(block).matchAll(words)) renderedCount.set(termKey(m[0]), (renderedCount.get(termKey(m[0])) ?? 0) + 1);
  }
  for (const [word, count] of renderedCount) {
    for (let k = sourceCount.get(word) ?? 0; k < count; k++) {
      findings.push({ rule: 'internal-word', line: 0, word, message: `"${word}" (rendered text: split by Markdown formatting in the source)` });
    }
  }

  const over = findings.find((f) => f.rule === 'visible-lines');
  if (over) over.message = `${visible} lines show before the first fold (at most ${MAX_VISIBLE_LINES})`;
  // The author line is read from the rendered text, outside code blocks, so a
  // comment, link title or code example cannot supply it, and the opener must
  // be the one who "opened" the PR.
  // One aside may sit between the opener and "opened": "Ember, an agent, opened" or "Ember (the bot) opened".
  const openerOpened = new RegExp(`(?<![A-Za-z0-9])${escapeRe(opener)}(?:\\s*,[^,.;]*,|\\s*\\([^()]*\\))?\\s+opened\\b`);
  const authorSeen = renderedBlocks(body, false).some(
    (b) => openerOpened.test(b) && /sandbox['’]?s GitHub login/i.test(b) && OWNER_AS_AUTHOR.test(b),
  );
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
    if (!['--body-file', '--words-file', '--opener'].includes(k) || v === undefined || v.trim() === '') { io.out(USAGE); return 2; }
    flags[k] = v;
  }
  const bodyFile = flags['--body-file'];
  if (!bodyFile) { io.out(USAGE); return 2; }
  let body: string;
  let extraWords: string[] = [];
  try {
    body = bodyFile === '-' ? io.readStdin() : readFileSync(bodyFile, 'utf8');
    if (flags['--words-file'] !== undefined) {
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
