/**
 * #6191: which role verbs a link target can take. A role verb in a link's
 * context window ("VP of Sales", "founded … after") only types the edge when
 * the target can hold that role:
 *   - `works_at` needs an employer: never a person, a temporal or media page
 *     (meeting, calendar event, media, image, transcript), nor a document
 *     (conversation, email, source, note, inbox);
 *   - `founded` / `invested_in` / `advises` never point at a temporal or
 *     media page nor a document (#9727; people found, invest and advise
 *     together, so a person target keeps them).
 * With no target type, the slug's directory decides (`people/`, `meetings/`,
 * `calendar/`, `cal/`, `emails/`, ...). Every other target is allowed, so
 * pack-defined organization types keep working.
 */
const TEMPORAL_OR_MEDIA_TYPES = new Set(['meeting', 'calendar', 'calendar-event', 'media', 'image', 'transcript']);
const TEMPORAL_PREFIXES = ['meetings/', 'calendar/', 'cal/'];
const DOCUMENT_TYPES = ['conversation', 'email', 'source', 'note', 'inbox'];
const DOCUMENT_PREFIXES = ['conversations/', 'emails/', 'sources/', 'notes/', 'inbox/'];
const ROLE_VERBS = new Set(['works_at', 'founded', 'invested_in', 'advises']);
const ORG_SOURCE_TYPES = new Set(['company', 'fund', 'deal']);

/** #6953: never employers. Shared with edge_contradictions' stored-edge admission; custom employer types stay allowed. */
export const NON_EMPLOYER_TYPES: readonly string[] = [...TEMPORAL_OR_MEDIA_TYPES, 'person', ...DOCUMENT_TYPES];
export const NON_EMPLOYER_PREFIXES: readonly string[] = [...TEMPORAL_PREFIXES, 'people/', ...DOCUMENT_PREFIXES];

export function targetTakesVerb(verb: string, targetSlug?: string, targetType?: string | null): boolean {
  if (!ROLE_VERBS.has(verb)) return true;
  const [types, prefixes] = verb === 'works_at'
    ? [NON_EMPLOYER_TYPES, NON_EMPLOYER_PREFIXES]
    : [[...TEMPORAL_OR_MEDIA_TYPES, ...DOCUMENT_TYPES], [...TEMPORAL_PREFIXES, ...DOCUMENT_PREFIXES]];
  return targetType ? !types.includes(targetType) : !prefixes.some(p => targetSlug?.startsWith(p));
}

export function edgeTakesVerb(sourceType: string | null | undefined, verb: string, targetSlug?: string, targetType?: string | null): boolean {
  if (!targetTakesVerb(verb, targetSlug, targetType)) return false;
  if (!ROLE_VERBS.has(verb)) return true;
  const isPersonTarget = targetType ? targetType === 'person' : !!targetSlug?.startsWith('people/');
  const isOrgSource = !!sourceType && ORG_SOURCE_TYPES.has(sourceType);
  if (verb === 'works_at' && isOrgSource) return false;
  if (verb === 'invested_in' && isPersonTarget) return false;
  if (verb === 'founded' && isOrgSource && isPersonTarget) return false;
  return true;
}

const MD_LINK_AT_START = /^\[[^\]\n]*\]\([^)\n]*\)/;

export function locateLinkSpan(context: string, targetSlug?: string, anchor?: number): [number, number] | undefined {
  if (anchor !== undefined && anchor >= 0 && anchor < context.length) {
    if (context.startsWith('[[', anchor)) {
      const end = context.indexOf(']]', anchor + 2);
      if (end >= 0 && !context.slice(anchor + 2, end).includes('\n')) return [anchor, end + 2];
    }
    if (context[anchor] === '[') {
      const m = MD_LINK_AT_START.exec(context.slice(anchor));
      if (m) return [anchor, anchor + m[0].length];
    }
  }
  const fromAnchor = targetSlug && anchor !== undefined ? context.indexOf(targetSlug, anchor) : -1;
  const at = fromAnchor >= 0 ? fromAnchor : targetSlug ? context.indexOf(targetSlug) : -1;
  if (at < 0) return undefined;
  const open = context.lastIndexOf('[', at);
  const linkStart = open >= 0 && at - open <= 120 ? (context[open - 1] === '[' ? open - 1 : open) : at;
  const close = context.slice(at).search(/\)|\]\]/);
  const linkEnd = close >= 0 ? at + close + (context[at + close] === ')' ? 1 : 2) : at + targetSlug!.length;
  return [linkStart, linkEnd];
}

const SENTENCE_BREAK_RE = /(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|Jr|Sr|St|vs|Inc|Ltd|Corp|Co|No))\.\s|[!?]\s|;\s|\n|\s[-*]\s+\*\*\d{4}-\d{2}-\d{2}\*\*|\s#{2,6}\s/;
const SENTENCE_BREAK_GLOBAL_RE = new RegExp(SENTENCE_BREAK_RE.source, 'g');

export function hasSentenceBreak(between: string): boolean {
  return SENTENCE_BREAK_RE.test(between);
}

const PASSIVE_INVESTED_RE = /^(?:backed by|funded by|funding from|raised from)$/i;

export function isPassiveInvestmentBefore(verb: string, matched: string): boolean {
  return verb === 'invested_in' && PASSIVE_INVESTED_RE.test(matched);
}

const ACTIVE_OBJECT_AFTER_RE = /^(?:invest(?:ed|s|ing)?\s+in|investments?\s+in|led\b.+|participated\s+in\b.+|wrote\s+(?:a\s+|the\s+)?check|early\s+investor|portfolio\s+includes|term\s+sheet\s+for|board\s+seat\s+(?:at|in|on)|(?:co-?)?founded|founder\s+of|founders?\s+(?:include|are)|advis(?:es|ed|ing)|advis[eo]r\s+(?:to|at|for|of)|consults\s+for)$/i;
const WORKS_AT_OBJECT_AFTER_RE = /\b(?:works?\s+at|worked\s+at|working\s+at|employed\s+(?:by|at)|(?:ceo|cto|coo|cfo|cmo|cro|vp|director|engineer|partner|principal|associate|role|position|stint|tenure|currently|previously|time)\s+(?:at|of|for))$/i;
const BACKREF_PRONOUN_RE = /^\s+(?:it|them|there|here|this|that)\b(?![\s-]+(?:is|was|are|were|has|have|had|invested|founded|works|advises))/i;
const NO_FOLLOWING_OBJECT_RE = /^\s*(?:[,.;:!?)}\]]|$|\b(?:by|in\s+\d{4}|during|before|after|since|last|this\s+year|earlier|recently|on\s+\w+)\b)/i;
const TRAILING_AUX_RE = /\b(?:has|have|had|also|recently|previously|early|now|still|later|first|is|was|are|were)\s+$/i;

function stripTrailingAux(text: string): string {
  let cur = text;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(TRAILING_AUX_RE, '');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const SUBJECT_RELATIVE_BETWEEN_RE = /(?:,\s*|\(\s*)(?:(?:a|an|the)\s+[^,.;\n]{1,40}\s+)?(?:which|who|that|whose)\s+$|^\s*(?:which|who|that)\s+$/i;

export function isPostLinkObjectVerb(verb: string, matched: string, between: string, after: string): boolean {
  const takesObjectAfter = verb === 'works_at' ? WORKS_AT_OBJECT_AFTER_RE.test(matched) : ACTIVE_OBJECT_AFTER_RE.test(matched);
  if (!takesObjectAfter) return false;
  if (SUBJECT_RELATIVE_BETWEEN_RE.test(stripTrailingAux(between))) return true;
  if (BACKREF_PRONOUN_RE.test(after)) return false;
  return !NO_FOLLOWING_OBJECT_RE.test(after);
}

const ORG_NOUN_WORDS = '(?:fund|firm|company|venture|vc|capital|investor|group|organization|org|startup|studio|incubator|accelerator|bank|partnership|team)';
const PERSON_DELEGATED_REL_RE = new RegExp(
  '(?:,\\s*|\\(\\s*|(?:\\]\\]|\\))\\s*)which\\s+$'
  + '|(?:,\\s*|\\(\\s*|(?:\\]\\]|\\))\\s*)whose\\s+[\\w\\s-]{0,30}$'
  + '|\\b(?:a|an|the)\\s+(?:[\\w-]+\\s){0,4}?' + ORG_NOUN_WORDS + '\\s+(?:(?:that|which)\\s+)?$'
  + '|(?:\\]\\]|\\))\\s*(?:,\\s*|\\(\\s*)(?:(?:a|an|the)\\s+)?(?:(?:seed|early|early-stage|growth|lead|venture|angel|major|key|longtime)\\s+)?$'
  + '|^\\s*(?:\\[\\[(?:companies|funds)\\/[^\\]|\\n]+\\]\\]|\\[[^\\]\\n]*\\]\\([^)\\n]*(?:companies|funds)\\/[^)\\n]+\\))\\s+$',
  'i',
);
const ORG_LINK_REL_RE = /(?:\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]|\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\))\s*(?:,\s*|\(\s*)(?:(?:a|an|the)\s+(?:[\w-]+\s){0,4})?(?:which|that|whose)\s+$/i;

export function isDelegatedRelativeClause(pageType: string | null | undefined, clauseBeforeVerb: string, pageSlug?: string): boolean {
  const trimmed = stripTrailingAux(clauseBeforeVerb);
  if (pageType === 'person') return PERSON_DELEGATED_REL_RE.test(trimmed);
  if (pageType && ORG_SOURCE_TYPES.has(pageType)) {
    const m = ORG_LINK_REL_RE.exec(trimmed);
    if (!m) return false;
    const raw = (m[1] ?? m[2] ?? '').replace(/^(?:\.\.\/)+/, '').replace(/\.md$/i, '').toLowerCase();
    return !pageSlug || (!!raw && raw !== pageSlug && !pageSlug.endsWith('/' + raw));
  }
  return false;
}

export function endsWithOtherOrgName(clauseBeforeVerb: string, otherOrgNames?: readonly string[]): boolean {
  if (!otherOrgNames || otherOrgNames.length === 0) return false;
  const trimmed = stripTrailingAux(clauseBeforeVerb).trimEnd().toLowerCase();
  for (const name of otherOrgNames) {
    const lower = name.toLowerCase();
    if (!lower || !trimmed.endsWith(lower)) continue;
    const beforeIdx = trimmed.length - lower.length - 1;
    if (beforeIdx < 0 || !/[\w]/.test(trimmed[beforeIdx]!)) {
      const prefix = trimmed.slice(0, trimmed.length - lower.length).trimEnd();
      if (!/\band$/i.test(prefix)) return true;
    }
  }
  return false;
}

export function nerClauseBeforeMention(body: string, offset: number, prevMentionEnd: number, windowChars: number): string {
  const start = Math.max(0, offset - windowChars, prevMentionEnd);
  const slice = body.slice(start, offset);
  let cut = 0;
  for (const m of slice.matchAll(SENTENCE_BREAK_GLOBAL_RE)) {
    cut = (m.index ?? 0) + m[0].length;
  }
  return slice.slice(cut);
}

const PASSIVE_NER_INVESTED_RE = /^(?:backed|funded|seeded)\s+by\b/i;

export function isPassiveNerBefore(verb: string, fromMatch: string): boolean {
  return verb === 'invested_in' && PASSIVE_NER_INVESTED_RE.test(fromMatch);
}
