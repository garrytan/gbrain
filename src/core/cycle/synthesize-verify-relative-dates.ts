/**
 * #10531 / #10534: resolve relative date phrases in a transcript against its
 * observation date (filename YYYY-MM-DD, else YAML frontmatter `date:`),
 * returning year-exact YYYY-MM-DD strings.
 *
 * Pure helper kept alongside synthesize-verify.ts so both whole-source and
 * per-speaker numeric grounding share one implementation.
 */

import { utcDate } from './cycle-date.ts';

const DAY_MS = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_DATE_RE = /^[ \t]*date:[ \t]*["']?(\d{4}-\d{2}-\d{2})(?:$|[\s"'T])/m;

const WEEKDAY_RE = /(?:\b(last|previous|prior|past|next|coming|upcoming|this|by|until|before|due)\s+)?\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/g;
const MONTH_NAME_SRC = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const EXPLICIT_DATE_AFTER_RE = new RegExp(
  `^[ \\t]*(?:,[ \\t]*|\\([ \\t]*)?(?:${MONTH_NAME_SRC}[ \\t]+\\d{1,2}(?:st|nd|rd|th)?\\b|\\d{1,2}(?:st|nd|rd|th)?[ \\t]+(?:of[ \\t]+)?${MONTH_NAME_SRC}\\b|\\d{4}-\\d{2}-\\d{2}\\b|\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?\\b)`,
);
const EXPLICIT_DATE_BEFORE_RE = new RegExp(
  `(?:\\b${MONTH_NAME_SRC}[ \\t]+\\d{1,2}(?:st|nd|rd|th)?(?:,[ \\t]*\\d{4})?|\\b\\d{1,2}(?:st|nd|rd|th)?[ \\t]+(?:of[ \\t]+)?${MONTH_NAME_SRC}(?:[ \\t]+\\d{4})?|\\b\\d{4}-\\d{2}-\\d{2}|\\b\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?)[ \\t]*(?:,[ \\t]*|\\([ \\t]*)?$`,
);
const PAST_MODS = new Set(['last', 'previous', 'prior', 'past']);
const FUTURE_MODS = new Set(['next', 'coming', 'upcoming']);
const DEADLINE_MODS = new Set(['by', 'until', 'before', 'due']);

const CLAUSE_BREAK_RE = /[.!?;\n]|\b(?:and|but|so|while|whereas|then|that|because)\b/g;
const PROSPECTIVE_RE = /\b(?:will|shall|due|upcoming|next|going to|plans? to|planning to|scheduled|slated|set for|expected|need(?:s)? to|have to|must|let'?s|should|can we|would like to)\b|'ll\b/;
const PASSIVE_PARTICIPLE_RE = /\b(?:is|are|am|be|been|being|get|gets|getting|stay|stays|remain|remains|to)\s+[a-z]+ed\b/g;
const IRREGULAR_PAST_RE = /\b(?:was|were|had|did|met|went|sent|got|told|said|made|gave|took|saw|came|left|found|ran|spoke|wrote|built|sold|bought|paid|held|kept|brought|thought|knew|heard|felt|began|broke|chose|fell|flew|grew|lost|sat|spent|stood|understood|won)\b/;
const REGULAR_PAST_RE = /\b[a-z]{3,}ed\b/g;
const NON_PAST_ED = new Set([
  'need', 'speed', 'seed', 'feed', 'bleed', 'breed', 'greed', 'creed', 'steed', 'weed',
  'hundred', 'united', 'naked', 'wicked', 'sacred', 'beloved',
  'interested', 'excited', 'tired', 'worried', 'expected', 'scheduled', 'slated', 'planned', 'targeted', 'supposed',
]);

function parseValidIsoDay(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return ms;
}

/** Extract the transcript's observation date (UTC midnight ms) from its filename or leading YAML frontmatter `date:`. */
export function anchorDateMs(name: string, content: string): number | null {
  const nameMatch = name.match(/(\d{4}-\d{2}-\d{2})/);
  if (nameMatch) return parseValidIsoDay(nameMatch[1]);
  const fm = FRONTMATTER_RE.exec(content);
  if (fm) {
    const dateMatch = FRONTMATTER_DATE_RE.exec(fm[1]);
    if (dateMatch) return parseValidIsoDay(dateMatch[1]);
  }
  return null;
}

export function stripLeadingFrontmatter(content: string): string {
  return content.replace(FRONTMATTER_RE, '');
}

function hasPastVerb(clause: string): boolean {
  const stripped = clause.replace(PASSIVE_PARTICIPLE_RE, ' ');
  if (IRREGULAR_PAST_RE.test(stripped)) return true;
  for (const m of stripped.matchAll(REGULAR_PAST_RE)) {
    if (!NON_PAST_ED.has(m[0])) return true;
  }
  return false;
}

function clausePartsAround(lower: string, matchStart: number, matchEnd: number): { before: string; after: string } {
  let segStart = 0;
  let segEnd = lower.length;
  CLAUSE_BREAK_RE.lastIndex = 0;
  for (const b of lower.matchAll(CLAUSE_BREAK_RE)) {
    const idx = b.index ?? 0;
    const end = idx + b[0].length;
    if (end <= matchStart) segStart = end;
    else if (idx >= matchEnd) { segEnd = idx; break; }
  }
  return { before: lower.slice(segStart, matchStart), after: lower.slice(matchEnd, segEnd) };
}

const isoOfUtc = (ms: number): string => utcDate(new Date(ms));

/**
 * Resolve relative date references (yesterday/today/tomorrow and weekday names)
 * in `text` against `anchorMs` (UTC midnight), returning year-exact YYYY-MM-DD strings.
 */
export function withRelativeDateKeys(base: Set<string>, text: string, anchorMs: number | null): Set<string> {
  if (anchorMs !== null) for (const d of resolvedRelativeDates(text, anchorMs)) base.add(`date:${d}`);
  return base;
}

export function resolvedRelativeDates(text: string, anchorMs: number): string[] {
  const lower = stripLeadingFrontmatter(text).toLowerCase();
  const offsets = new Set<number>();
  if (/\byesterday\b/.test(lower)) offsets.add(-1);
  if (/\btoday\b/.test(lower)) offsets.add(0);
  if (/\btomorrow\b/.test(lower)) offsets.add(1);

  const dow = new Date(anchorMs).getUTCDay();
  for (const m of lower.matchAll(WEEKDAY_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (EXPLICIT_DATE_AFTER_RE.test(lower.slice(end)) || EXPLICIT_DATE_BEFORE_RE.test(lower.slice(0, start))) continue;
    const mod = m[1] ?? '';
    const targetDow = WEEKDAYS.indexOf(m[2]);
    const ahead = ((targetDow - dow + 6) % 7) + 1;
    const behind = ahead === 7 ? -7 : ahead - 7;
    if (PAST_MODS.has(mod)) {
      offsets.add(behind);
    } else if (FUTURE_MODS.has(mod)) {
      offsets.add(ahead);
    } else if (DEADLINE_MODS.has(mod)) {
      offsets.add(targetDow === dow ? 0 : ahead);
    } else if (mod === 'this' && targetDow === dow) {
      offsets.add(0);
    } else {
      const { before, after } = clausePartsAround(lower, start, end);
      if (PROSPECTIVE_RE.test(before)) offsets.add(ahead);
      else if (hasPastVerb(before)) offsets.add(behind);
      else if (PROSPECTIVE_RE.test(after)) offsets.add(ahead);
      else if (hasPastVerb(after)) offsets.add(behind);
      else offsets.add(ahead);
    }
  }
  return [...offsets].map(d => isoOfUtc(anchorMs + d * DAY_MS));
}
