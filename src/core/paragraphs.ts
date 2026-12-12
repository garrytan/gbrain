/**
 * Paragraph-level Source citations and value-substitution claims (GST-4444, the zero-LLM part of SoMem).
 *
 * A paragraph is a blank-line separated block of a page body, with headings, HTML comments and gbrain-managed
 * blocks (the facts fence and its siblings) left out, so a fact-row rewrite never moves a paragraph. Its id is a
 * content hash (`p-<12 hex>`): the same text always has the same id on any engine, whatever the page around it
 * does, so `(page, paragraph id, event_ts)` is an immutable citation. An edit to the paragraph makes a new id; the
 * old id stops resolving, which is how a citation reads as changed. Enclosing Markdown headings ride alongside
 * each paragraph as context without entering its hash.
 *
 * A text claim is the deterministic shape "<entity> ... <attribute words> <Value>" (plus subject-position role/HQ
 * forms) in one clause owned by the entity: temporal adverbs do not shift the attribute key, numeric signs stay
 * distinct, high-signal relocation/role/verb paraphrases normalize cleanly, and co-mentioned entities are guarded.
 * No model call, no network.
 */
import { createHash } from 'node:crypto';
import { CHANGE_CUE } from './facts/slots.ts';
import { protectedRegions } from './fence-scan.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';

export interface Paragraph {
  id: string;
  ordinal: number;
  line_start: number;
  line_end: number;
  text: string;
  headings: string[];
  /** Every heading stack where this exact paragraph appeared when repeated verbatim on the same page. */
  allHeadings?: string[][];
}

export const paragraphHeadingStacks = (p: Pick<Paragraph, 'headings' | 'allHeadings'>): readonly (readonly string[])[] => p.allHeadings ?? [p.headings];

export interface TextClaim {
  /** The attribute words in front of the value, lowercase; `@` is the entity. */
  attribute: string;
  /** The value, lowercase. */
  value: string;
  /** The value as written. */
  display: string;
  /** The sentence it came from, cut to QUOTE_CHARS. */
  quote: string;
  /** The sentence says the value changed ("moved", "no longer", "became"). */
  change_cue: boolean;
}

export interface TextClaimOpts {
  /** Enclosing heading (or entity page) scopes unanchored/pronoun clauses to this entity unless overridden. */
  headingEntity?: boolean;
}

export const QUOTE_CHARS = 240;

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;
const MANAGED_BEGIN = /^<!---?\s*gbrain:([\w-]+):begin\s*-->$/;
const MAX_CLAIM_CHARS = 8000;
const HEADING = /^\s{0,3}#{1,6}(\s|$)/;
const FENCE = /^\s{0,3}(```|~~~)/;
const INLINE_CHANGE_CUE = /\b(?:is|are|was|were)\s+(?:now|currently)\b/i;
const blankOut = (s: string) => s.replace(/[^\n]/g, ' ');

export const normalizeParagraph = (text: string): string => text.replace(/\s+/g, ' ').trim();

export function paragraphId(text: string): string {
  return `p-${createHash('sha256').update(normalizeParagraph(text)).digest('hex').slice(0, 12)}`;
}

export const paragraphAnchor = (slug: string, id: string): string => `${slug}#${id}`;

/**
 * The body a reader may quote, line numbers kept: protected fences as remote reads hide them (an ambiguous tail hidden
 * whole), then HTML comments and other gbrain managed blocks blanked, an unclosed comment or block hiding the rest.
 * One forward pass, linear in the body.
 */
function quotableBody(body: string): string {
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let text = '';
  let cursor = 0;
  for (const r of regions) { text += body.slice(cursor, r.start) + blankOut(body.slice(r.start, r.end)); cursor = r.end; }
  text += truncatedAt === -1 ? body.slice(cursor) : body.slice(cursor, truncatedAt);
  let out = '';
  for (let i = 0; ;) {
    const at = text.indexOf('<!--', i);
    if (at < 0) return out + text.slice(i);
    const close = text.indexOf('-->', at + 4);
    if (close < 0) return out + text.slice(i, at);
    const managed = MANAGED_BEGIN.exec(text.slice(at, close + 3));
    const endMark = managed ? text.indexOf(`gbrain:${managed[1]}:end`, close) : close;
    const end = endMark < 0 ? -1 : text.indexOf('-->', endMark);
    if (end < 0) return out + text.slice(i, at);
    out += text.slice(i, at) + blankOut(text.slice(at, end + 3));
    i = end + 3;
  }
}

/** The paragraphs of a page body, in order; a paragraph repeated verbatim keeps its first position. */
export function pageParagraphs(body: string): Paragraph[] {
  const lines = quotableBody((body ?? '').replace(/\r\n?/g, '\n').replace(FRONTMATTER, blankOut)).split('\n');
  const out: Paragraph[] = [];
  const byId = new Map<string, Paragraph>();
  const headingStack: Array<{ level: number; text: string }> = [];
  let start = -1;
  let kept: string[] = [];
  let inCode = false;
  const flush = (end: number) => {
    const joined = normalizeParagraph(kept.join('\n'));
    if (start >= 0 && joined) {
      const id = paragraphId(joined);
      const stack = headingStack.map(h => h.text);
      const existing = byId.get(id);
      if (!existing) {
        const entry: Paragraph = { id, ordinal: out.length + 1, line_start: start + 1, line_end: end + 1, text: joined, headings: stack };
        byId.set(id, entry);
        out.push(entry);
      } else {
        existing.allHeadings ??= [existing.headings];
        existing.allHeadings.push(stack);
      }
    }
    start = -1;
    kept = [];
  };
  lines.forEach((line, i) => {
    if (FENCE.test(line)) inCode = !inCode;
    if (!inCode && line.trim() === '') { flush(i - 1); return; }
    if (!inCode) {
      if (HEADING.test(line)) {
        if (kept.length) flush(i - 1);
        const hm = /^\s{0,3}(#{1,6})\s*/.exec(line)!;
        const level = hm[1]!.length;
        const title = normalizeParagraph(stripMarkdown(line.slice(hm[0].length).replace(/(?:^|\s)#+\s*$/, '')));
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) headingStack.pop();
        if (title) headingStack.push({ level, text: title });
        return;
      }
    }
    if (start < 0) start = i;
    kept.push(line);
  });
  flush(lines.length - 1);
  return out;
}

const STOP = new Set(('a an the is are was were be been being has have had do does did of in on at to for from by with and or nor as '
  + 'its it this that these those their his her he she they we i you our your my now also still then there here which who whom '
  + 'what when where why how will would can could should may might must not no so but if than into onto over under about after '
  + 'before since until all some any each every both either neither more most less very just only').split(' '));
const TEMPORAL_ADVERBS = new Set(('now currently recently today still previously formerly already newly presently originally initially lately').split(' '));
const SENTENCE_INITIAL_STOP = new Set([
  ...STOP, ...TEMPORAL_ADVERBS,
  'however', 'meanwhile', 'moreover', 'furthermore', 'additionally', 'instead', 'otherwise', 'therefore', 'notably', 'specifically',
  'generally', 'typically', 'usually', 'overall', 'finally', 'eventually', 'subsequently', 'earlier', 'later', 'yesterday', 'tomorrow',
  'according', 'during', 'despite', 'although', 'though', 'while', 'whereas', 'because', 'unless', 'without', 'within', 'across',
  'between', 'through', 'following', 'including', 'regarding', 'per', 'via', 'unlike', 'besides', 'beyond', 'throughout',
]);
const CALENDAR = new Set(('january february march april may june july august september october november december jan feb mar apr jun jul aug '
  + 'sep sept oct nov dec monday tuesday wednesday thursday friday saturday sunday').split(' '));
const RELATIVE_PRONOUNS = new Set(['which', 'who', 'whom', 'whose', 'where']);
const SUBORDINATING = new Set(['while', 'whereas', 'although', 'though', 'however', 'because']);
const INTRO_PREPS = new Set(['according', 'per', 'unlike', 'besides', 'for', 'with', 'after', 'before', 'during', 'since', 'from', 'to', 'in', 'at', 'on', 'despite', 'regarding']);
const REPORTING_WORDS = new Set(['said', 'says', 'confirmed', 'reported', 'noted', 'stated', 'believes', 'thinks', 'announced', 'wrote', 'claimed', 'told', 'that']);
const PRONOUN_ANAPHORS = new Set(['it', 'its', 'they', 'their', 'he', 'his', 'she', 'her']);
const ENTITY_NOUNS = new Set(['company', 'firm', 'organization', 'startup', 'business', 'team', 'account', 'client', 'person', 'founder', 'executive', 'group', 'entity']);
const TELEGRAPHIC_STARTERS = new Set(('based headquartered located situated moved relocated operates lives resides employs has have had builds built '
  + 'manufactures produces makes serves served became becomes works worked charges posted reported raised grew uses runs expanded opened '
  + 'headquarters hq location revenue arr mrr growth valuation headcount flagship product pricing price annual quarterly monthly').split(' '));
const GENERIC_SECTION_WORDS = new Set(('overview summary details detail notes note background profile about info information facts fact key highlights '
  + 'status current update updates recent history timeline events event changes change location locations headquarters hq office offices '
  + 'leadership team people executives management metrics metric financials financial revenue growth pricing product products operations '
  + 'milestones milestone q1 q2 q3 q4 fy annual quarterly monthly weekly daily review report log context misc other general section part').split(' '));
const NON_ENTITY_GROUP_SECTIONS = new Set(['partners', 'partner', 'competitors', 'competitor', 'customers', 'customer', 'clients', 'client', 'vendors', 'vendor', 'investors', 'investor', 'subsidiaries', 'affiliates', 'related']);

const MULTI_WORD_ROLES: ReadonlyArray<{ seq: readonly string[]; canonical: string; personPrimary: boolean; companyUnique: boolean }> = [
  { seq: ['chief', 'information', 'security', 'officer'], canonical: 'ciso', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'executive', 'officer'], canonical: 'ceo', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'technology', 'officer'], canonical: 'cto', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'technical', 'officer'], canonical: 'cto', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'financial', 'officer'], canonical: 'cfo', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'operating', 'officer'], canonical: 'coo', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'product', 'officer'], canonical: 'chief product officer', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'marketing', 'officer'], canonical: 'cmo', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'revenue', 'officer'], canonical: 'cro', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'information', 'officer'], canonical: 'cio', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'security', 'officer'], canonical: 'cso', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'legal', 'officer'], canonical: 'clo', personPrimary: true, companyUnique: true },
  { seq: ['chief', 'people', 'officer'], canonical: 'chief people officer', personPrimary: true, companyUnique: true },
  { seq: ['general', 'counsel'], canonical: 'general counsel', personPrimary: true, companyUnique: true },
  { seq: ['vice', 'president'], canonical: 'vp', personPrimary: true, companyUnique: false },
];
const SINGLE_PERSON_ROLES = new Set(['ceo', 'cto', 'cfo', 'coo', 'cpo', 'cmo', 'cro', 'cio', 'ciso', 'cso', 'clo', 'president', 'vp', 'svp', 'evp', 'gm']);
const SINGLE_COMPANY_ROLES: ReadonlyMap<string, string> = new Map([
  ['ceo', 'ceo'], ['cto', 'cto'], ['cfo', 'cfo'], ['coo', 'coo'], ['cpo', 'cpo'], ['cmo', 'cmo'], ['cro', 'cro'],
  ['cio', 'cio'], ['ciso', 'ciso'], ['cso', 'cso'], ['clo', 'clo'], ['president', 'president'],
  ['chair', 'chair'], ['chairman', 'chair'], ['chairwoman', 'chair'], ['chairperson', 'chair'],
]);
const ALL_ROLE_TOKENS = new Set([...SINGLE_PERSON_ROLES, ...SINGLE_COMPANY_ROLES.keys(), 'chief', 'executive', 'technology', 'technical', 'financial', 'operating', 'product', 'marketing', 'revenue', 'information', 'security', 'legal', 'people', 'officer', 'general', 'counsel', 'vice', 'head']);
const ROLE_MODIFIERS = new Set(['the', 'a', 'an', 'new', 'acting', 'interim', 'its', 'their', 'his', 'her']);
const HQ_NOUNS = new Set(['headquarters', 'hq', 'home', 'base']);
const ATTR_ACRONYMS = new Set(['hq', 'arr', 'mrr']);
const COPULA_WORDS = new Set(['is', 'was', 'are', 'were', 'became', 'becomes', 'remains', 'remained']);
const TEMPORAL_PREPS = new Set(['in', 'on', 'during', 'at', 'for', 'since', 'from', 'through', 'throughout', 'after', 'before', 'until', 'by', 'between', 'around', 'over', 'within']);
const DURATION_PREPS = new Set(['during', 'for', 'through', 'throughout']);
const PERIOD_NOUNS = new Set(['week', 'wk', 'month', 'quarter', 'year', 'sprint', 'cycle', 'day']);
const SINGULAR_DATE_VERBS = new Set(['founded', 'incorporated', 'established', 'born']);
const LOG_ROUTINE_WORDS = new Set(['weekly', 'daily', 'monthly', 'quarterly', 'check', 'checks', 'review', 'reviews', 'audit', 'audits', 'sync', 'syncs', 'log', 'logs', 'report', 'reports', 'passed', 'cleanly', 'completed', 'ran', 'finished', 'closed', 'ok', 'green', 'healthy', 'status', 'sprint', 'backup', 'backups', 'heartbeat', 'digest', 'standup', 'retro', 'meeting', 'call']);
const ISO_WEEK_TOKEN = /^(?:\d{4}-w\d{2}|w\d{2})$/;
const TEMPORAL_PERIOD_TOKEN = /^(?:\d{4}-w\d{2}|\d{4}-q[1-4]|\d{4}-\d{2}(?:-\d{2})?|\d{1,2}\/\d{1,2}\/\d{2,4}|q[1-4](?:[-\/]?\d{2,4})?|w\d{2}|fy\d{2,4})$/;
const YEAR_TOKEN = /^(?:19|20)\d{2}$/;
const DAY_OF_MONTH_TOKEN = /^(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$/i;
const PROSPECTIVE_MARKERS = new Set(['to', 'will', 'would', 'may', 'might', 'could', 'should', 'must', 'plan', 'plans', 'planned', 'planning', 'consider', 'considers', 'considered', 'considering', 'propose', 'proposes', 'proposed', 'proposing', 'intend', 'intends', 'intended', 'aim', 'aims', 'aimed', 'hope', 'hopes', 'hoped', 'refuse', 'refuses', 'refused', 'decline', 'declines', 'declined']);
const CLAUSE_PREDICATE_VERBS = new Set([...COPULA_WORDS, 'has', 'have', 'had', 'employs', 'employ', 'builds', 'built', 'manufactures', 'produces', 'makes', 'made', 'operates', 'lives', 'resides', 'works', 'worked', 'serves', 'served', 'moved', 'relocated', 'raised', 'launched', 'opened', 'closed', 'signed', 'based', 'headquartered', 'located', 'situated']);
const RELATIONAL_THIRD_PARTY = new Set(['partner', 'partners', 'supplier', 'suppliers', 'vendor', 'vendors', 'customer', 'customers', 'client', 'clients', 'competitor', 'competitors', 'rival', 'rivals', 'investor', 'investors', 'subsidiary', 'subsidiaries', 'affiliate', 'affiliates', 'parent', 'distributor', 'contractor', 'auditor', 'lender', 'sponsor', 'counterparty', 'acquirer', 'buyer', 'seller', 'neighbor', 'neighbour']);
const TELEGRAPHIC_FOLLOWERS = new Set(['a', 'an', 'the', 'its', 'their', 'his', 'her', 'our', 'new', 'all', 'both', 'more', 'most', 'some', 'no', 'in', 'on', 'to', 'for', 'with', 'over', 'under', 'into', 'out', 'up', 'down', 'off', 'from', 'at', 'by', 'as']);

const TOKEN = /(?:(?<![\p{L}\p{N}])[+−-](?=[$€£¥]?\p{N})[$€£¥]?)?[\p{L}\p{N}](?:(?:[\p{L}\p{N}'’&.-]|(?<=\p{N}),(?=\p{N}))*[\p{L}\p{N}])?(?:(?<=\p{N})%)?/gu;
const VALUE_BREAK = /[,()[\]:;]/;
const joinDigitGroups = (t: string) => t.replace(/(?<=\p{N}),(?=\p{N})/gu, '');
const normalizeToken = (t: string) => joinDigitGroups(t.toLowerCase()).replace(/^\+/, '').replace(/^−/, '-').replace(/^(-?)[$€£¥](?=\d)/, '$1');
const stripPossessive = (w: string) => w.replace(/['’]s$/, '');
const SENTENCE_END = /(?<=[.!?;])\s+/;
const MAX_VALUE_TOKENS = 5;

function stripMarkdown(text: string): string {
  return text
    .replace(/\[\[([^\]|]{1,200})\|([^\]]{1,200})\]\]/g, '$2')
    .replace(/\[\[([^\]]{1,200})\]\]/g, '$1')
    .replace(/!?\[([^\]]{0,200})\]\([^)]{0,400}\)/g, '$1')
    .replace(/[*_`~>|]+/g, ' ');
}

const words = (s: string): string[] => [...s.matchAll(TOKEN)].map(m => normalizeToken(m[0]));

/** The names an entity goes by: its title, its slug's last segment (also with spaces for dashes), and aliases. */
export function entityNames(slug: string, title?: string | null, aliases: unknown = []): string[] {
  const tail = slug.split('/').pop() ?? slug;
  const extra = Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === 'string') : [];
  return [...new Set([title ?? '', tail, tail.replace(/[-_]+/g, ' '), ...extra].map(n => n.trim()).filter(n => n.length >= 3))];
}

function textNamesEntity(text: string, nameSeqs: readonly (readonly string[])[]): boolean {
  const ws = words(text);
  for (const seq of nameSeqs) {
    for (let i = 0; i + seq.length <= ws.length; i++) {
      if (seq.every((w, j) => ws[i + j] === w || (j === seq.length - 1 && stripPossessive(ws[i + j]!) === w))) return true;
    }
  }
  return false;
}

function isGenericSectionHeading(heading: string): boolean {
  const ws = words(heading);
  if (ws.length === 0) return true;
  if (ws.some(w => NON_ENTITY_GROUP_SECTIONS.has(w))) return false;
  return ws.every(w => STOP.has(w) || CALENDAR.has(w) || GENERIC_SECTION_WORDS.has(w) || /^\d/.test(w));
}

/** True when a paragraph's enclosing heading stack attributes unanchored text to the entity without a competing sub-heading. */
export function headingMatchesEntity(headings: readonly string[] | undefined, names: readonly string[], ownPage = false): boolean {
  const nameSeqs = names.map(words).filter(s => s.length > 0);
  if (nameSeqs.length === 0) return false;
  const stack = headings ?? [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const h = stack[i]!;
    if (textNamesEntity(h, nameSeqs)) return true;
    if (!isGenericSectionHeading(h)) return false;
  }
  return ownPage;
}

/** Canonical comparison key for semantically equivalent text-claim attributes (keeps textClaims output human-readable). */
export function canonicalClaimAttribute(attribute: string): string {
  if (/^@ (?:employs|has) _ (?:people|employees|staff|workers)$/.test(attribute)) return '@ employs _ people';
  return attribute;
}

interface Tok { raw: string; lower: string; value: boolean; entity: boolean; breakAfter: boolean; possessive?: boolean; attrWord?: boolean }
interface Clause { toks: Tok[]; inheritedEntity: boolean; blockedHeading: boolean }
interface RoleMatch { end: number; canonical: string; display: string; personPrimary: boolean; companyUnique: boolean }

function tokens(sentence: string, nameSeqs: string[][]): Tok[] {
  const matches = [...sentence.matchAll(TOKEN)];
  const raw = matches.map(m => m[0]);
  const lower = raw.map(normalizeToken);
  const breakAfter = matches.map((m, i) => VALUE_BREAK.test(sentence.slice(m.index! + m[0].length, matches[i + 1]?.index ?? sentence.length)));
  const entity = new Array<boolean>(raw.length).fill(false);
  const possessive = new Array<boolean>(raw.length).fill(false);
  for (const seq of nameSeqs) {
    for (let i = 0; i + seq.length <= lower.length; i++) {
      if (seq.every((w, j) => lower[i + j] === w || (j === seq.length - 1 && stripPossessive(lower[i + j]!) === w))) {
        for (let j = 0; j < seq.length; j++) entity[i + j] = true;
        const lastIdx = i + seq.length - 1;
        const afterPos = matches[lastIdx]!.index! + raw[lastIdx]!.length;
        const afterCh = sentence[afterPos];
        const trailingApos = (afterCh === "'" || afterCh === '’') && !/[\p{L}\p{N}]/u.test(sentence[afterPos + 1] ?? '');
        if (stripPossessive(lower[lastIdx]!) !== lower[lastIdx]! || trailingApos) possessive[lastIdx] = true;
      }
    }
  }
  return raw.map((t, i) => {
    const valueLike = (/^\p{Lu}/u.test(t) || /\d/.test(t)) && !CALENDAR.has(lower[i]!) && !ATTR_ACRONYMS.has(lower[i]!) && !(i === 0 && SENTENCE_INITIAL_STOP.has(lower[i]!));
    return { raw: t, lower: lower[i]!, value: valueLike && !entity[i], entity: entity[i]!, breakAfter: breakAfter[i]!, ...(possessive[i] ? { possessive: true } : {}) };
  });
}

function collapseEntity(toks: Tok[]): Tok[] {
  const seq: Tok[] = [];
  for (const t of toks) {
    if (t.entity && seq[seq.length - 1]?.entity) {
      if (t.breakAfter || t.possessive) seq[seq.length - 1] = { ...seq[seq.length - 1]!, ...(t.breakAfter ? { breakAfter: true } : {}), ...(t.possessive ? { possessive: true } : {}) };
      continue;
    }
    seq.push(t.entity ? { ...t, lower: '@' } : t);
  }
  for (let i = 0; i + 1 < seq.length; i++) {
    if (!seq[i]!.entity || !seq[i]!.possessive) continue;
    const next = seq[i + 1]!;
    if (!next.value || !/^[A-Z]{2,6}$/.test(next.raw) || SINGLE_COMPANY_ROLES.has(next.lower)) continue;
    let j = i + 2;
    while (j < seq.length && TEMPORAL_ADVERBS.has(seq[j]!.lower)) j++;
    if (next.breakAfter || (j < seq.length && COPULA_WORDS.has(seq[j]!.lower))) {
      seq[i + 1] = { ...next, value: false, attrWord: true };
    }
  }
  return seq;
}

function splitClauses(seq: Tok[]): Clause[] {
  const clauses: Clause[] = [];
  let start = 0;
  let inheritedEntity = false;
  let blockedHeading = false;
  const push = (end: number, nextInherited: boolean, nextBlocked: boolean) => {
    if (end > start) clauses.push({ toks: seq.slice(start, end), inheritedEntity, blockedHeading });
    inheritedEntity = nextInherited;
    blockedHeading = nextBlocked;
  };
  for (let i = 0; i < seq.length; i++) {
    const prev = seq[i - 1];
    const cur = seq[i]!;
    if (i > start && prev?.breakAfter && RELATIVE_PRONOUNS.has(cur.lower)) {
      push(i, prev.entity, !prev.entity);
      start = i;
      continue;
    }
    if (i > start && SUBORDINATING.has(cur.lower)) {
      push(i, false, false);
      start = i;
      continue;
    }
    if (i > start && (cur.lower === 'and' || cur.lower === 'but' || cur.lower === 'yet')) {
      const next = seq[i + 1];
      if (next && (next.entity || (next.value && !/\d/.test(next.raw)))) {
        push(i, false, false);
        start = i + 1;
        continue;
      }
    }
    if (i > start && prev?.breakAfter) {
      const lead = seq[start]!.lower;
      const introStart = INTRO_PREPS.has(lead) || TEMPORAL_ADVERBS.has(lead) || SENTENCE_INITIAL_STOP.has(lead);
      if (introStart && (cur.entity || (cur.value && !/\d/.test(cur.raw)))) {
        push(i, false, false);
        start = i;
      }
    }
  }
  push(seq.length, false, false);
  return clauses;
}

function hasNegation(toks: readonly Tok[]): boolean {
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i]!.lower;
    if (w === 'not' || w === 'never') return true;
    if (w === 'no' && toks[i + 1]?.lower === 'longer') return true;
  }
  return false;
}

function matchRole(seq: readonly Tok[], idx: number): RoleMatch | null {
  for (const r of MULTI_WORD_ROLES) {
    if (idx + r.seq.length <= seq.length && r.seq.every((w, j) => seq[idx + j]!.lower === w)) {
      const span = seq.slice(idx, idx + r.seq.length);
      return { end: idx + r.seq.length - 1, canonical: r.canonical, display: span.map(t => t.raw).join(' '), personPrimary: r.personPrimary, companyUnique: r.companyUnique };
    }
  }
  const w = seq[idx]?.lower;
  if (!w) return null;
  if ((w === 'vp' || w === 'head' || w === 'director') && seq[idx + 1]?.lower === 'of' && seq[idx + 2] && !seq[idx + 2]!.entity && !STOP.has(seq[idx + 2]!.lower)) {
    const span = seq.slice(idx, idx + 3);
    return { end: idx + 2, canonical: `${w} of ${seq[idx + 2]!.lower}`, display: span.map(t => t.raw).join(' '), personPrimary: true, companyUnique: w === 'head' };
  }
  if (SINGLE_PERSON_ROLES.has(w) || SINGLE_COMPANY_ROLES.has(w)) {
    return { end: idx, canonical: SINGLE_COMPANY_ROLES.get(w) ?? w, display: seq[idx]!.raw, personPrimary: SINGLE_PERSON_ROLES.has(w), companyUnique: SINGLE_COMPANY_ROLES.has(w) };
  }
  return null;
}

function matchRoleVerb(seq: readonly Tok[], idx: number): number | null {
  let i = idx;
  while (i < seq.length && TEMPORAL_ADVERBS.has(seq[i]!.lower)) i++;
  const w = seq[i]?.lower;
  const w1 = seq[i + 1]?.lower;
  const w2 = seq[i + 2]?.lower;
  if (!w) return null;
  if (w === 'was' && (w1 === 'named' || w1 === 'appointed')) return i + 2;
  if (w === 'was' && w1 === 'promoted' && w2 === 'to') return i + 3;
  if (w === 'is' || w === 'was' || w === 'became' || w === 'becomes' || w === 'remains' || w === 'remained') return i + 1;
  if ((w === 'serves' || w === 'served' || w === 'serving' || w === 'acts' || w === 'acted' || w === 'works' || w === 'worked') && w1 === 'as') return i + 2;
  if (w === 'named' || w === 'appointed') return i + 1;
  if (w === 'promoted' && w1 === 'to') return i + 2;
  if (w === 'took' && w1 === 'over' && w2 === 'as') return i + 3;
  return null;
}

function readPersonSpan(seq: readonly Tok[], start: number): { end: number; value: string; display: string } | null {
  if (start >= seq.length) return null;
  const first = seq[start]!;
  if (!first.value || first.entity || /\d/.test(first.raw) || ALL_ROLE_TOKENS.has(first.lower)) return null;
  let end = start;
  while (end + 1 < seq.length && end - start + 1 < MAX_VALUE_TOKENS && seq[end + 1]!.value && !seq[end + 1]!.entity && !/\d/.test(seq[end + 1]!.raw) && !seq[end]!.breakAfter && !ALL_ROLE_TOKENS.has(seq[end + 1]!.lower)) end++;
  const span = seq.slice(start, end + 1);
  return { end, value: span.map(t => t.lower).join(' '), display: span.map(t => t.raw).join(' ') };
}

function skipModifiers(seq: readonly Tok[], idx: number): number {
  let i = idx;
  while (i < seq.length && (TEMPORAL_ADVERBS.has(seq[i]!.lower) || ROLE_MODIFIERS.has(seq[i]!.lower))) i++;
  return i;
}

function extractStructuredClaims(
  seq: readonly Tok[],
  headingEntity: boolean,
  emit: (attribute: string, value: string, display: string) => void,
  consumed: Set<number>,
): void {
  const mark = (a: number, b: number) => { for (let idx = a; idx <= b; idx++) consumed.add(idx); };
  for (let i = 0; i < seq.length; i++) {
    // R1: @ <role-verb> [the/new] <PERSON_PRIMARY_ROLE>
    if (seq[i]!.entity) {
      const afterVerb = matchRoleVerb(seq, i + 1);
      if (afterVerb !== null && !hasNegation(seq.slice(i + 1, afterVerb))) {
        const rStart = skipModifiers(seq, afterVerb);
        if (!hasNegation(seq.slice(afterVerb, rStart))) {
          const role = matchRole(seq, rStart);
          if (role?.personPrimary) {
            const prep = seq[role.end + 1]?.lower;
            const orgStart = prep === 'of' || prep === 'at' || prep === 'for' ? skipModifiers(seq, role.end + 2) : -1;
            const org = orgStart >= 0 ? readPersonSpan(seq, orgStart) : null;
            emit(org ? `@ role at ${org.value}` : '@ role', role.canonical, role.display);
            mark(rStart, role.end);
          }
        }
      }
      // R3a: @ <UNIQUE_ROLE> (is|was|became) <Person> (includes "Acme's CEO is Bob")
      const rStart = skipModifiers(seq, i + 1);
      const role = matchRole(seq, rStart);
      if (role?.companyUnique) {
        const afterVerb = matchRoleVerb(seq, role.end + 1);
        if (afterVerb !== null && !hasNegation(seq.slice(role.end + 1, afterVerb))) {
          const pStart = skipModifiers(seq, afterVerb);
          const person = readPersonSpan(seq, pStart);
          if (person) {
            emit(`${role.canonical} of @`, person.value, person.display);
            mark(rStart, role.end);
            mark(pStart, person.end);
          }
        }
      }
      // R3c: @ named|appointed|hired|promoted <Person> as|to [its/the/new] <UNIQUE_ROLE>
      let vIdx = i + 1;
      while (vIdx < seq.length && TEMPORAL_ADVERBS.has(seq[vIdx]!.lower)) vIdx++;
      const v = seq[vIdx]?.lower;
      if (v === 'named' || v === 'appointed' || v === 'hired' || v === 'promoted' || v === 'chose' || v === 'selected') {
        const person = readPersonSpan(seq, vIdx + 1);
        const prep = person ? seq[person.end + 1]?.lower : undefined;
        if (person && (prep === 'as' || prep === 'to')) {
          const roleAt = skipModifiers(seq, person.end + 2);
          const r = matchRole(seq, roleAt);
          const rolePrep = r ? seq[r.end + 1]?.lower : undefined;
          const otherOrg = (rolePrep === 'of' || rolePrep === 'at' || rolePrep === 'for') && !seq[r!.end + 2]?.entity;
          if (r?.companyUnique && !otherOrg) {
            emit(`${r.canonical} of @`, person.value, person.display);
            mark(vIdx + 1, person.end);
            mark(roleAt, r.end);
          }
        }
      }
      continue;
    }

    // R3b: [the] <UNIQUE_ROLE> (of|at|for) @ (is|was|became) <Person>
    const roleHere = matchRole(seq, i);
    if (roleHere?.companyUnique) {
      const prep = seq[roleHere.end + 1]?.lower;
      if ((prep === 'of' || prep === 'at' || prep === 'for') && seq[roleHere.end + 2]?.entity) {
        const afterVerb = matchRoleVerb(seq, roleHere.end + 3);
        if (afterVerb !== null && !hasNegation(seq.slice(roleHere.end + 3, afterVerb))) {
          const pStart = skipModifiers(seq, afterVerb);
          const person = readPersonSpan(seq, pStart);
          if (person) {
            emit(`${roleHere.canonical} of @`, person.value, person.display);
            mark(i, roleHere.end);
            mark(pStart, person.end);
          }
        }
      }
    }

    // R2: <Person> <role-verb> [the/new] <UNIQUE_ROLE> (of|at|for) @ (or end of clause under headingEntity)
    if (i === 0 || REPORTING_WORDS.has(seq[i - 1]!.lower)) {
      const person = readPersonSpan(seq, i);
      if (person) {
        if (seq[person.end + 1]?.lower === 'replaced') {
          const oldPerson = readPersonSpan(seq, person.end + 2);
          if (oldPerson && seq[oldPerson.end + 1]?.lower === 'as') {
            const rStart = skipModifiers(seq, oldPerson.end + 2);
            const role = matchRole(seq, rStart);
            if (role?.companyUnique) {
              const prep = seq[role.end + 1]?.lower;
              const targetsEntity = (prep === 'of' || prep === 'at' || prep === 'for') && Boolean(seq[role.end + 2]?.entity);
              const omitsOrg = headingEntity && prep !== 'of' && prep !== 'at' && prep !== 'for';
              if (targetsEntity || omitsOrg) {
                emit(`${role.canonical} of @`, person.value, person.display);
                mark(i, person.end);
                mark(person.end + 2, oldPerson.end);
                mark(rStart, role.end);
              }
            }
          }
        }
        const afterVerb = matchRoleVerb(seq, person.end + 1);
        if (afterVerb !== null && !hasNegation(seq.slice(person.end + 1, afterVerb))) {
          const rStart = skipModifiers(seq, afterVerb);
          if (!hasNegation(seq.slice(afterVerb, rStart))) {
            const role = matchRole(seq, rStart);
            if (role?.companyUnique) {
              const prep = seq[role.end + 1]?.lower;
              const orgTok = seq[role.end + 2];
              const targetsEntity = (prep === 'of' || prep === 'at' || prep === 'for') && Boolean(orgTok?.entity);
              const omitsOrg = headingEntity && prep !== 'of' && prep !== 'at' && prep !== 'for';
              if (targetsEntity || omitsOrg) {
                emit(`${role.canonical} of @`, person.value, person.display);
                mark(i, person.end);
                mark(rStart, role.end);
              }
            }
          }
          // R4: <Place> is|was [the] headquarters|hq of|for @
          const hStart = skipModifiers(seq, afterVerb);
          if (HQ_NOUNS.has(seq[hStart]?.lower ?? '') && (seq[hStart + 1]?.lower === 'of' || seq[hStart + 1]?.lower === 'for') && seq[hStart + 2]?.entity) {
            emit('based in', person.value, person.display);
            mark(i, person.end);
          }
        }
      }
    }
  }
}

function normalizeAttribute(ctxWords: string[], right: string | null): string {
  const wordsNorm = ctxWords.map(w => (w === 'was' || w === 'were' || w === 'are' ? 'is' : w));
  if (right === null) {
    const joined = wordsNorm.join(' ');
    if (/^(?:@ )?(?:is )?(?:based|headquartered|located|situated) in$/.test(joined)
      || /^(?:@ )?(?:lives|resides) in$/.test(joined)
      || /^(?:@ )?operates out of$/.test(joined)
      || /^@ (?:moved|relocated) to$/.test(joined)
      || /^(?:moved|relocated) (?:its |their |his |her |the )?(?:headquarters|hq|head office) to$/.test(joined)
      || /^(?:@ )?(?:its |their |the )?(?:headquarters|hq|head office) (?:moved|relocated) to$/.test(joined)
      || /^(?:@ )?(?:its |their |the )?(?:headquarters|hq|head office) is(?: in)?$/.test(joined)
      || /^(?:the )?(?:headquarters|hq|head office) of @ is(?: in)?$/.test(joined)
      || /^(?:@ )?has (?:its |their )?(?:headquarters|hq|head office) in$/.test(joined)) {
      return 'based in';
    }
    const ofEntity = /^([a-z]{3,}) of @ is$/.exec(joined);
    if (ofEntity) return `@ ${ofEntity[1]} is`;
    if (/^(?:@ )?(?:works for|is employed (?:at|by))$/.test(joined)) return '@ works at';
    const synVerb = wordsNorm.map(w => (w === 'manufactures' || w === 'manufactured' || w === 'produces' || w === 'produced' || w === 'makes' || w === 'made' ? 'builds' : w));
    return synVerb.join(' ');
  }
  return `${wordsNorm.join(' ')} _ ${right}`;
}

function isDatedLogTimestamp(ctx: readonly Tok[], span: readonly Tok[], right: string | null, prevBreak: boolean): boolean {
  const last = ctx[ctx.length - 1]?.lower ?? '';
  const prev = ctx[ctx.length - 2]?.lower ?? '';
  const singularOrigin = (last === 'in' || last === 'on') && SINGULAR_DATE_VERBS.has(prev);
  if (COPULA_WORDS.has(last) || singularOrigin) return false;
  const routineCtx = prevBreak || DURATION_PREPS.has(last) || DURATION_PREPS.has(prev) || ctx.some(t => LOG_ROUTINE_WORDS.has(t.lower));
  const allPeriod = span.every(t => TEMPORAL_PERIOD_TOKEN.test(t.lower) || YEAR_TOKEN.test(t.raw));
  if (allPeriod && span.some(t => ISO_WEEK_TOKEN.test(t.lower))) return true;
  if (allPeriod && span.some(t => TEMPORAL_PERIOD_TOKEN.test(t.lower))) return routineCtx;
  if (right !== null || span.length !== 1) return false;
  const raw = span[0]!.raw;
  if (TEMPORAL_PREPS.has(prev) && PERIOD_NOUNS.has(last) && /^\d+$/.test(raw)) return true;
  if (YEAR_TOKEN.test(raw)) {
    return routineCtx && (TEMPORAL_PREPS.has(last) || (TEMPORAL_PREPS.has(prev) && (CALENDAR.has(last) || PERIOD_NOUNS.has(last))));
  }
  if (TEMPORAL_PREPS.has(prev) && CALENDAR.has(last) && DAY_OF_MONTH_TOKEN.test(raw)) return routineCtx;
  return false;
}

const KEY_VALUE_RE = /^(?:[-•*]\s*)?([A-Za-z][A-Za-z ]{1,28}):\s+(.+)$/;
function rewriteHeadingKeyValue(sentence: string): string | null {
  const m = KEY_VALUE_RE.exec(sentence.trim());
  if (!m) return null;
  const label = normalizeParagraph(m[1]!).toLowerCase();
  const rest = m[2]!.trim();
  if (!rest) return null;
  if (label === 'headquarters' || label === 'hq' || label === 'location' || label === 'based in' || label === 'city') return `is based in ${rest}`;
  if (label === 'employees' || label === 'headcount') return `has ${rest} employees`;
  if (label === 'role' || label === 'title') return `is ${rest}`;
  if (SINGLE_COMPANY_ROLES.has(label) || MULTI_WORD_ROLES.some(r => r.seq.join(' ') === label)) return `${label} is ${rest}`;
  if (label === 'revenue' || label === 'revenue growth' || label === 'arr' || label === 'mrr' || label === 'valuation' || label === 'flagship product' || label === 'product' || label === 'pricing' || label === 'status') {
    return `${label} is ${rest}`;
  }
  return null;
}

function applyHeadingAnchor(seq: Tok[]): { toks: Tok[]; anchored: boolean } {
  if (seq.length === 0) return { toks: seq, anchored: false };
  const first = seq[0]!;
  if (PRONOUN_ANAPHORS.has(first.lower)) {
    return { toks: [{ raw: '@', lower: '@', value: false, entity: true, breakAfter: first.breakAfter }, ...seq.slice(1)], anchored: true };
  }
  if ((first.lower === 'the' || first.lower === 'this') && seq[1] && ENTITY_NOUNS.has(seq[1]!.lower)) {
    return { toks: [{ raw: '@', lower: '@', value: false, entity: true, breakAfter: seq[1]!.breakAfter }, ...seq.slice(2)], anchored: true };
  }
  if (TELEGRAPHIC_STARTERS.has(first.lower) || SINGLE_COMPANY_ROLES.has(first.lower)) {
    const fixedFirst = SINGLE_COMPANY_ROLES.has(first.lower) ? first : { ...first, value: false };
    return { toks: [{ raw: '@', lower: '@', value: false, entity: true, breakAfter: false }, fixedFirst, ...seq.slice(1)], anchored: true };
  }
  return { toks: seq, anchored: false };
}

/** True when a sentence under an entity heading opens with a competing proper-noun subject rather than the heading entity. */
export function hasCompetingSubject(text: string, names: readonly string[]): boolean {
  const nameSeqs = names.map(words).filter(s => s.length > 0);
  const sentence = stripMarkdown(text.slice(0, MAX_CLAIM_CHARS)).split(SENTENCE_END)[0]?.trim() ?? '';
  if (!sentence) return false;
  if (rewriteHeadingKeyValue(sentence)) return false;
  const rawSeq = collapseEntity(tokens(sentence, nameSeqs));
  let idx = 0;
  while (idx < rawSeq.length) {
    const cur = rawSeq[idx]!;
    if (TEMPORAL_ADVERBS.has(cur.lower)) { idx++; continue; }
    if (cur.lower === 'in' || cur.lower === 'on' || cur.lower === 'during' || cur.lower === 'after' || cur.lower === 'before') {
      let end = idx + 1;
      while (end < rawSeq.length && !rawSeq[end]!.breakAfter && end - idx <= 3) end++;
      if (end < rawSeq.length && rawSeq[end]!.breakAfter) { idx = end + 1; continue; }
    }
    break;
  }
  const seq = rawSeq.slice(idx);
  if (seq.length === 0 || seq[0]!.entity) return false;
  if (PRONOUN_ANAPHORS.has(seq[0]!.lower)) return false;
  if ((seq[0]!.lower === 'the' || seq[0]!.lower === 'this') && seq[1] && ENTITY_NOUNS.has(seq[1]!.lower)) return false;
  if (TELEGRAPHIC_STARTERS.has(seq[0]!.lower) || SENTENCE_INITIAL_STOP.has(seq[0]!.lower) || SINGLE_COMPANY_ROLES.has(seq[0]!.lower)) return false;
  if (seq[0]!.value && !/\d/.test(seq[0]!.raw)) {
    // Subject-omitted telegraphic milestones ("Signed a lease.", "Closed its seed round.", "Raised $10M.") start with a single capitalized verb followed by a determiner/preposition/number.
    const next = seq[1];
    if (next && ((!next.value && TELEGRAPHIC_FOLLOWERS.has(next.lower)) || /\d/.test(next.raw))) return false;
    // Allow heading-scoped subject-position role statements like "Alice Example became CEO." (no other org named).
    const person = readPersonSpan(seq, 0);
    if (person) {
      const afterVerb = matchRoleVerb(seq, person.end + 1);
      if (afterVerb !== null) {
        const rStart = skipModifiers(seq, afterVerb);
        const role = matchRole(seq, rStart);
        const prep = role ? seq[role.end + 1]?.lower : undefined;
        if (role?.companyUnique && prep !== 'of' && prep !== 'at' && prep !== 'for') return false;
      }
    }
    return true;
  }
  return false;
}

interface ClauseSubjectIndex {
  /** Largest competing proper-noun run start index with runEnd < k (-1 if none). */
  competingStartBefore: Int32Array;
  /** Earliest token index at which a possessive relational noun + predicate verb blocks values (Infinity if none). */
  possessiveBlockAt: Int32Array;
}

function buildClauseSubjectIndex(seq: readonly Tok[]): ClauseSubjectIndex {
  const n = seq.length;
  const competingStartBefore = new Int32Array(n + 1).fill(-1);
  const possessiveBlockAt = new Int32Array(n + 1).fill(n + 1);
  const runStartsAtEnd = new Int32Array(n).fill(-1);
  for (let m = 0; m < n; m++) {
    const t = seq[m]!;
    if (!t.value || t.entity || /\d/.test(t.raw) || ALL_ROLE_TOKENS.has(t.lower)) continue;
    let end = m;
    while (end + 1 < n && seq[end + 1]!.value && !seq[end + 1]!.entity && !/\d/.test(seq[end + 1]!.raw) && !seq[end]!.breakAfter) end++;
    const before = m > 0 ? seq[m - 1]!.lower : '';
    const after = seq[end + 1]?.lower ?? '';
    if (seq[end]!.breakAfter || RELATIVE_PRONOUNS.has(after) || REPORTING_WORDS.has(before) || CLAUSE_PREDICATE_VERBS.has(after)) {
      runStartsAtEnd[end] = m;
    }
    m = end;
  }
  let maxStart = -1;
  for (let k = 0; k <= n; k++) {
    if (k > 0 && runStartsAtEnd[k - 1]! > maxStart) maxStart = runStartsAtEnd[k - 1]!;
    competingStartBefore[k] = maxStart;
  }
  let activeRel = false;
  let blockAt = n + 1;
  for (let i = 0; i < n; i++) {
    possessiveBlockAt[i] = blockAt;
    const t = seq[i]!;
    if (t.entity) { activeRel = false; blockAt = n + 1; continue; }
    if (RELATIONAL_THIRD_PARTY.has(t.lower)) { activeRel = true; continue; }
    if (activeRel && CLAUSE_PREDICATE_VERBS.has(t.lower)) {
      const candidate = COPULA_WORDS.has(t.lower) ? i + 2 : i + 1;
      if (candidate < blockAt) blockAt = candidate;
    }
  }
  possessiveBlockAt[n] = blockAt;
  return { competingStartBefore, possessiveBlockAt };
}

function splitSentences(text: string): string[] {
  const cleaned = stripMarkdown(text.slice(0, MAX_CLAIM_CHARS)).trim();
  if (!cleaned) return [];
  const pieces = cleaned.startsWith('- ') ? cleaned.split(/(?:^|\s+)-\s+/) : [cleaned];
  return pieces.flatMap(p => p.split(SENTENCE_END)).map(s => s.trim()).filter(Boolean);
}

/** The text claims about one entity in a paragraph, a fact or an answer sentence (see the module comment). */
export function textClaims(text: string, names: readonly string[], opts?: TextClaimOpts): TextClaim[] {
  const nameSeqs = names.map(words).filter(s => s.length > 0);
  if (nameSeqs.length === 0) return [];
  const headingEntity = opts?.headingEntity === true;
  const out: TextClaim[] = [];
  const seen = new Set<string>();
  let headingActive = headingEntity;
  for (const sentence of splitSentences(text)) {
    const changeCue = CHANGE_CUE.test(sentence) || INLINE_CHANGE_CUE.test(sentence);
    const quote = sentence.slice(0, QUOTE_CHARS);
    const emit = (attribute: string, value: string, display: string) => {
      const key = `${attribute}\u0000${value}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ attribute, value, display, quote, change_cue: changeCue });
    };
    const kv = headingActive ? rewriteHeadingKeyValue(sentence) : null;
    const rawSeq = kv
      ? [{ raw: '@', lower: '@', value: false, entity: true, breakAfter: false }, ...collapseEntity(tokens(kv, nameSeqs))]
      : collapseEntity(tokens(sentence, nameSeqs));
    const sentenceHasEntity = rawSeq.some(t => t.entity);
    if (sentenceHasEntity) headingActive = headingEntity;
    const clauses = kv ? [{ toks: rawSeq, inheritedEntity: false, blockedHeading: false }] : splitClauses(rawSeq);
    let sentenceAnchored = sentenceHasEntity;
    for (const clause of clauses) {
      let cSeq = clause.toks;
      let hasEntity = clause.inheritedEntity || cSeq.some(t => t.entity);
      let headingAnchored = false;
      if (!hasEntity && headingActive && !clause.blockedHeading) {
        const applied = applyHeadingAnchor(cSeq);
        if (applied.anchored) { cSeq = applied.toks; hasEntity = true; headingAnchored = true; sentenceAnchored = true; }
      }
      const consumed = new Set<number>();
      if (hasEntity || (headingActive && !clause.blockedHeading)) {
        extractStructuredClaims(cSeq, headingActive && !clause.blockedHeading, emit, consumed);
      }
      if (!hasEntity) continue;
      const subjectIdx = buildClauseSubjectIndex(cSeq);
      let lastEntity = -1;
      for (let k = 0; k < cSeq.length; k++) {
        if (cSeq[k]!.entity) { lastEntity = k; continue; }
        if (consumed.has(k) || !cSeq[k]!.value || cSeq[k - 1]?.value) continue;
        let end = k;
        while (end + 1 < cSeq.length && cSeq[end + 1]!.value && !cSeq[end]!.breakAfter && !consumed.has(end + 1)) end++;
        if (end - k + 1 > MAX_VALUE_TOKENS) continue;
        if (lastEntity < 0 && !clause.inheritedEntity) continue;
        const guardStart = lastEntity >= 0 ? lastEntity + 1 : 0;
        const possessiveEntity = lastEntity >= 0 && cSeq[lastEntity]!.possessive === true;
        if (subjectIdx.competingStartBefore[k]! >= guardStart || (possessiveEntity && k >= subjectIdx.possessiveBlockAt[k]!)) continue;
        if (hasNegation(cSeq.slice(Math.max(guardStart, k - 6), k))) continue;
        const ctx: Tok[] = [];
        let ctxStartIdx = k;
        let inspected = 0;
        for (let j = k - 1; j >= 0 && inspected < 5 && !cSeq[j]!.value; j--) {
          const tok = cSeq[j]!;
          if (TEMPORAL_ADVERBS.has(tok.lower)) continue;
          ctx.unshift(tok);
          ctxStartIdx = j;
          inspected++;
          const content = ctx.some(t => !t.entity && (t.attrWord || ATTR_ACRONYMS.has(t.lower) || (t.lower.length >= 3 && !STOP.has(t.lower))));
          if (ctx.length >= 3 && content) break;
        }
        const span = cSeq.slice(k, end + 1);
        const numeric = span.every(t => /\d/.test(t.raw));
        const next = cSeq[end + 1];
        const right = numeric && next && !next.value && !next.entity && !STOP.has(next.lower) && !TEMPORAL_ADVERBS.has(next.lower) ? next.lower : null;
        const hasRightAttr = right !== null && (ATTR_ACRONYMS.has(right) || (right.length >= 3 && !STOP.has(right)));
        const headingPossessiveUnit = hasRightAttr && ctx.length >= 2 && (ctx[1]!.lower === 'has' || ctx[1]!.lower === 'have' || ctx[1]!.lower === 'had')
          && ctx.slice(2).every(t => t.lower === 'about' || t.lower === 'over' || t.lower === 'under' || t.lower === 'only' || t.lower === 'just');
        if (headingAnchored && !headingPossessiveUnit && ctx.length > 0 && ctx[0]!.entity && ctx.every(t => t.entity || STOP.has(t.lower))) continue;
        const hasAttrWord = ctx.some(t => !t.entity && (t.attrWord || ATTR_ACRONYMS.has(t.lower) || (t.lower.length >= 3 && !STOP.has(t.lower))))
          || hasRightAttr;
        if (ctx.length < 2 || !hasAttrWord) continue;
        if (isDatedLogTimestamp(ctx, span, right, Boolean(cSeq[k - 1]?.breakAfter))) continue;
        const ctxWords = ctx.map(t => t.lower);
        if (/^(?:its |their |his |her |the )?(?:headquarters|hq|head office) to$/.test(ctxWords.join(' '))) {
          let vIdx = ctxStartIdx - 1;
          while (vIdx >= 0 && TEMPORAL_ADVERBS.has(cSeq[vIdx]!.lower)) vIdx--;
          const verb = cSeq[vIdx]?.lower;
          let pIdx = vIdx - 1;
          while (pIdx >= 0 && TEMPORAL_ADVERBS.has(cSeq[pIdx]!.lower)) pIdx--;
          const prevMarker = cSeq[pIdx]?.lower ?? '';
          if ((verb === 'moved' || verb === 'relocated') && !PROSPECTIVE_MARKERS.has(prevMarker)) ctxWords.unshift(verb);
        }
        const attribute = normalizeAttribute(ctxWords, right);
        const value = span.map(t => t.lower).join(' ');
        emit(attribute, value, span.map(t => t.raw).join(' '));
      }
    }
    if (headingActive && !sentenceAnchored && rawSeq.some(t => t.value && !/\d/.test(t.raw) && !ALL_ROLE_TOKENS.has(t.lower))) {
      headingActive = false;
    }
  }
  return out;
}

/** True when `text` names `value` as a word run (used to skip a claim the answer already states). */
export function mentionsValue(text: string, value: string): boolean {
  const hay = words(stripMarkdown(text)).join(' ');
  const needle = words(value).join(' ');
  return needle.length > 0 && ` ${hay} `.includes(` ${needle} `);
}
