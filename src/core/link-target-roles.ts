/**
 * #6191: which role verbs a link target can take. A role verb in a link's
 * context window ("VP of Sales", "founded … after") only types the edge when
 * the target can hold that role:
 *   - `works_at` needs an employer: never a person, a temporal or media page
 *     (meeting, calendar event, media, image, transcript), nor a document
 *     (conversation, email, source, note, inbox);
 *   - `founded` / `invested_in` / `advises` never point at a temporal or
 *     media page nor a document (#9727);
 *   - `founded` / `invested_in` never point at a person (#14749: "[[people/x]]
 *     is a co-founder" says what x is, not what the subject founded).
 * With no target type, the slug's directory decides (`people/`, `meetings/`,
 * `calendar/`, `cal/`, `emails/`, ...). Every other target is allowed, so
 * pack-defined organization types keep working.
 */
const TEMPORAL_OR_MEDIA_TYPES = new Set([
  'meeting', 'calendar', 'calendar-event', 'media', 'image', 'transcript',
  'slack', 'slack-message', 'slack-thread',
]);
const TEMPORAL_PREFIXES = ['meetings/', 'calendar/', 'cal/', 'slack/'];
const DOCUMENT_TYPES = [
  'conversation', 'email', 'email-thread', 'source', 'source/article', 'sources/article', 'note', 'inbox',
];
const DOCUMENT_PREFIXES = ['conversations/', 'emails/', 'sources/', 'notes/', 'inbox/'];
const ROLE_VERBS = new Set(['works_at', 'founded', 'invested_in', 'advises']);
const ORG_SOURCE_TYPES = new Set(['company', 'fund', 'deal']);
const NON_ENTITY_SUBJECT_ONLY_TYPES = [
  'imessage', 'daily', 'weekly', 'podcast', 'podcast-episode', 'video', 'youtube-video',
  'tweet', 'tweet-bundle', 'tweet-single', 'tweet-stub', 'tweet-thread', 'twitter-post',
  'social-digest', 'social-digest-daily', 'social-digest-monthly', 'diary', 'trip',
  'writing', 'article', 'blog-post', 'book', 'code', 'draft', 'essay',
  'guide', 'memo', 'post-draft', 'ref', 'research', 'analysis', 'architecture', 'runbook',
  'concept', 'concept-stub', 'event', 'decision', 'reflection', 'synthesis', 'atom', 'question', 'rule',
];
const NON_ENTITY_SUBJECT_TYPES = new Set([
  ...TEMPORAL_OR_MEDIA_TYPES, ...DOCUMENT_TYPES, ...NON_ENTITY_SUBJECT_ONLY_TYPES,
]);
const NON_ENTITY_SUBJECT_PREFIXES = [...TEMPORAL_PREFIXES, ...DOCUMENT_PREFIXES, 'imessage/', 'writing/'];

/** #6953: never employers. Shared with edge_contradictions' stored-edge admission; custom employer types stay allowed. */
export const NON_EMPLOYER_TYPES: readonly string[] = [...TEMPORAL_OR_MEDIA_TYPES, 'person', ...DOCUMENT_TYPES];
export const NON_EMPLOYER_PREFIXES: readonly string[] = [...TEMPORAL_PREFIXES, 'people/', ...DOCUMENT_PREFIXES];

export function subjectTakesVerb(verb: string, pageType?: string | null, pageSlug?: string): boolean {
  if (!ROLE_VERBS.has(verb)) return true;
  if (pageType) return !NON_ENTITY_SUBJECT_TYPES.has(pageType);
  return !NON_ENTITY_SUBJECT_PREFIXES.some(p => pageSlug?.startsWith(p));
}

export function targetTakesVerb(verb: string, targetSlug?: string, targetType?: string | null): boolean {
  if (!ROLE_VERBS.has(verb)) return true;
  const [types, prefixes] = verb === 'works_at'
    ? [NON_EMPLOYER_TYPES, NON_EMPLOYER_PREFIXES]
    : [[...TEMPORAL_OR_MEDIA_TYPES, ...DOCUMENT_TYPES], [...TEMPORAL_PREFIXES, ...DOCUMENT_PREFIXES]];
  return targetType ? !types.includes(targetType) : !prefixes.some(p => targetSlug?.startsWith(p));
}

export function edgeTakesVerb(sourceType: string | null | undefined, verb: string, targetSlug?: string, targetType?: string | null, sourceSlug?: string): boolean {
  if (!subjectTakesVerb(verb, sourceType, sourceSlug ?? activePageSlug)) return false;
  if (!targetTakesVerb(verb, targetSlug, targetType)) return false;
  if (!ROLE_VERBS.has(verb)) return true;
  const isPersonTarget = targetType ? targetType === 'person' : !!targetSlug?.startsWith('people/');
  const isOrgSource = !!sourceType && ORG_SOURCE_TYPES.has(sourceType);
  if (verb === 'works_at' && isOrgSource) return false;
  if (verb === 'invested_in' && isPersonTarget) return false;
  if (verb === 'founded' && isPersonTarget) return false;
  if (verb === 'advises' && isOrgSource && isPersonTarget) return false;
  return true;
}

let activePageSlug: string | undefined;

export function currentPageSlug(): string | undefined {
  return activePageSlug;
}

export function withPageSlug<T>(pageSlug: string | undefined, fn: () => T): T {
  const prev = activePageSlug;
  activePageSlug = pageSlug;
  try {
    return fn();
  } finally {
    activePageSlug = prev;
  }
}

const MD_LINK_AT_START = /^\[[^\]\n]*\]\([^)\n]*\)/;
/** A link opened at the anchor whose closing delimiter the excerpt cut off. */
const CUT_LINK_AT_START = /^\[[^\]\n]*(?:\](?:\([^)\n]*)?)?$/;

export function locateLinkSpan(context: string, targetSlug?: string, anchor?: number): [number, number] | undefined {
  if (anchor !== undefined && anchor >= 0 && anchor < context.length) {
    if (context.startsWith('[[', anchor)) {
      const end = context.indexOf(']]', anchor + 2);
      if (end >= 0 && !context.slice(anchor + 2, end).includes('\n')) return [anchor, end + 2];
    }
    if (context[anchor] === '[') {
      const rest = context.slice(anchor);
      const m = MD_LINK_AT_START.exec(rest);
      if (m) return [anchor, anchor + m[0].length];
      if (CUT_LINK_AT_START.test(rest)) return [anchor, context.length];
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
const PASSIVE_ADVISED_RE = /^advised\s+by$/i;
/** "founded in 2020 by", "advised at Acme by": a date or place between a passive verb and its agent. */
const PASSIVE_MODIFIER = String.raw`(?:(?:in|on|at|during|around|circa)\s+[^,.;\n\[\]]{1,30}(?:,\s*\d{4})?\s+)?`;
const PASSIVE_BY_BETWEEN_RE = new RegExp(String.raw`^\s+${PASSIVE_MODIFIER}by\s*$`, 'i');
const PASSIVE_BY_AFTER_RE = /^\s+by\b/i;

export function isPassiveInvestmentBefore(verb: string, matched: string, between = ''): boolean {
  return (verb === 'invested_in' && PASSIVE_INVESTED_RE.test(matched))
    || (verb === 'advises' && (PASSIVE_ADVISED_RE.test(matched) || (/^advised$/i.test(matched) && PASSIVE_BY_BETWEEN_RE.test(between))))
    || (verb === 'founded' && /^(?:co-?)?founded$/i.test(matched) && PASSIVE_BY_BETWEEN_RE.test(between));
}

const ACTIVE_OBJECT_AFTER_RE = /^(?:invest(?:ed|s|ing)?\s+in|investments?\s+in|led\b.+|participated\s+in\b.+|wrote\s+(?:a\s+|the\s+)?check|early\s+investor|portfolio\s+includes|term\s+sheet\s+for|board\s+seat\s+(?:at|in|on)|(?:co-?)?founded|founder\s+of|founders?\s+(?:include|are)|advis(?:es|ed|ing)|(?:(?:strategic|technical|security|product|industry|senior|board)\s+)?advis[eo]r\s+(?:to|at|for|of)|consults\s+for)$/i;
/** "led Acme's Series A": the round's company is written inside the verb match. */
const LED_POSSESSIVE_OBJECT_RE = /^led\s+(?!the\b|a\b|an\b|its\b|our\b|their\b|her\b|his\b).+?(?:'s|’s)\s+/i;
const PORTFOLIO_COMPANY_RE = /^portfolio\s+compan(?:y|ies)$/i;
const FIRST_CHECK_RE = /^first\s+check$/i;
const WORKS_AT_OBJECT_AFTER_RE = /\b(?:works?\s+at|worked\s+at|working\s+at|employed\s+(?:by|at)|(?:ceo|cto|coo|cfo|cmo|cro|vp|director|engineer|partner|principal|associate|role|position|stint|tenure|currently|previously|time)\s+(?:at|of|for))$/i;
const BACKREF_PRONOUN_RE = /^\s+(?:it|them|there|here|this|that)\b(?![\s-]+(?:is|was|are|were|has|have|had|invested|founded|works|advises))/i;
const NO_FOLLOWING_OBJECT_RE = /^(?:\s*\b(?:Series\s+[A-Z]|seed|round|stage)\b)*\s*(?:[,.;:!?)}\]]|$|\b(?:by|with|in\s+\d{4}|during|before|after|since|last|this\s+year|earlier|recently|on\s+\w+)\b)/i;
const NO_AGENT_AFTER_BY_RE = /^\s*(?:[,.;:!?)}\]]|$|\b(?:\d{4}|then|now|today|yesterday|earlier|recently|default|design|accident|chance)\b)/i;
const TRAILING_AUX_RE = /\b(?:has|have|had|also|recently|previously|early|now|still|later|first|is|was|are|were)\s+$/i;
const TRAILING_SUBJECT_VERB_RE = /\b(?:is|was|are|were|became|remains|wrote|made)\s+(?:(?:a|an|the)\s+)?(?:(?:seed|early|early-stage|growth|lead|venture|angel|major|key|first|initial|longtime)\s+)?$/i;
const SELF_AGENT_RE = /^\s+(?:us|me|our|my|this\s+(?:fund|firm|company)|the\s+(?:fund|firm))\b/i;
const SELF_PRONOUN_RE = /^\s+(?:her|him|herself|himself)\b/i;
const ORG_NAME_SUFFIX_RE = /\s+(?:capital|ventures|partners|fund|group|labs|inc|corp|llc|co)$/;

/** Nothing the verb could act on follows it. "invested in 2021": the year is a date, since the verb already holds its "in". */
function hasNoFollowingObject(matched: string, after: string): boolean {
  return NO_FOLLOWING_OBJECT_RE.test(after) || (/\bin$/i.test(matched) && /^\s*\d{4}\b/.test(after));
}

function stripTrailingAux(text: string): string {
  let cur = text;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(TRAILING_AUX_RE, '');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function stripTrailingSubjectTail(text: string): string {
  return stripTrailingAux(text.replace(TRAILING_SUBJECT_VERB_RE, ''));
}

/**
 * The agent after a passive "by" is the page itself: a first-person or "this fund" reference, "her"/"him" on a person
 * page, the page's full name, a person's first name, or an org's name without its suffix ("Alpha" for
 * alpha-capital). A short name followed by a different capitalised word ("Bob Jones" on bob-example) is someone else.
 */
function matchesSelfAgent(after: string, pageSlug?: string, pageType?: string | null): boolean {
  if (SELF_AGENT_RE.test(after)) return true;
  if ((pageType ? pageType === 'person' : !!pageSlug?.startsWith('people/')) && SELF_PRONOUN_RE.test(after)) return true;
  if (!pageSlug) return false;
  const base = (pageSlug.split('/').pop() ?? '').replace(/-/g, ' ').trim().toLowerCase();
  if (base.length < 2) return false;
  const agent = after.trimStart().replace(/^the\s+/i, '');
  const startsWithName = (name: string) => agent.toLowerCase().startsWith(name) && (agent.length === name.length || !/[\w]/.test(agent[name.length]!));
  if (startsWithName(base)) return true;
  let short = '';
  if (pageSlug.startsWith('people/')) {
    short = base.split(' ')[0] ?? '';
    if (short.length < 3) return false;
  } else if (/^(?:companies|funds)\//.test(pageSlug)) {
    short = base;
    while (ORG_NAME_SUFFIX_RE.test(short)) short = short.replace(ORG_NAME_SUFFIX_RE, '');
    if (short === base || short.length < 4) return false;
  }
  if (!short || !startsWithName(short)) return false;
  const nextName = /^\s+([A-Z][\w'’-]*)/.exec(agent.slice(short.length));
  return !nextName || base.slice(short.length).split(' ').includes(nextName[1]!.toLowerCase());
}

const SUBJECT_RELATIVE_BETWEEN_RE = /(?:,\s*|\(\s*)(?:(?:a|an|the)\s+[^,.;\n]{1,40}\s+)?(?:which|who|that|whose)\s+$|^\s*(?:which|who|that)\s+$/i;

export function isPostLinkObjectVerb(verb: string, matched: string, between: string, after: string, pageSlug?: string, pageType?: string | null): boolean {
  if ((verb === 'invested_in' && PASSIVE_INVESTED_RE.test(matched)) || (verb === 'advises' && PASSIVE_ADVISED_RE.test(matched))) {
    return !NO_AGENT_AFTER_BY_RE.test(after) && !matchesSelfAgent(after, pageSlug, pageType);
  }
  if ((verb === 'founded' || verb === 'advises') && PASSIVE_BY_AFTER_RE.test(after)) {
    const agent = after.replace(PASSIVE_BY_AFTER_RE, '');
    return !NO_AGENT_AFTER_BY_RE.test(agent) && !matchesSelfAgent(agent, pageSlug, pageType);
  }
  if (verb === 'invested_in' && LED_POSSESSIVE_OBJECT_RE.test(matched)) return true;
  if (verb === 'invested_in' && PORTFOLIO_COMPANY_RE.test(matched)) {
    if (/^['’]s\b/i.test(between)) return true;
    if (/^\s+of\b/i.test(after)) {
      const owner = after.replace(/^\s+of\b/i, '');
      return !NO_AGENT_AFTER_BY_RE.test(owner) && !matchesSelfAgent(owner, pageSlug, pageType);
    }
    return false;
  }
  if (verb === 'invested_in' && FIRST_CHECK_RE.test(matched)) {
    if (/^\s+(?:into|in)\b/i.test(after)) return !NO_FOLLOWING_OBJECT_RE.test(after.replace(/^\s+(?:into|in)\b/i, ''));
    return SUBJECT_RELATIVE_BETWEEN_RE.test(stripTrailingSubjectTail(between)) && !/^\s+investment\b/i.test(after);
  }
  const takesObjectAfter = verb === 'works_at' ? WORKS_AT_OBJECT_AFTER_RE.test(matched) : ACTIVE_OBJECT_AFTER_RE.test(matched);
  if (!takesObjectAfter) return false;
  if (SUBJECT_RELATIVE_BETWEEN_RE.test(stripTrailingSubjectTail(between))) return true;
  if (BACKREF_PRONOUN_RE.test(after)) return false;
  return !hasNoFollowingObject(matched, after);
}

const ORG_NOUN_WORDS = '(?:fund|firm|company|venture|vc|capital|investor|group|organization|org|startup|studio|incubator|accelerator|bank|partnership|team)';
/** Org nouns that are never the page's person: "an angel investor advising [X]" and "a team working at [X]" describe the person. */
const ORG_ONLY_NOUN_WORDS = '(?:fund|firm|company|venture|vc|capital|group|organization|org|startup|studio|incubator|accelerator|bank|partnership)';
const PERSON_WH_CLAUSE_RE = /(?:,\s*|\(\s*|(?:\]\]|\))\s*)which\s+$|(?:,\s*|\(\s*|(?:\]\]|\))\s*)whose\s+[\w\s-]{0,30}$/i;
/** "a fund [that] invested in", "an investor that backs": an org noun owns the verb (investor and team only with a relative pronoun). */
const PERSON_ORG_NOUN_CLAUSE_RE = new RegExp(
  '\\b(?:a|an|the)\\s+(?:[\\w-]+\\s){0,4}?(?:' + ORG_ONLY_NOUN_WORDS + '\\s+(?:(?:that|which)\\s+)?|' + ORG_NOUN_WORDS + '\\s+(?:that|which)\\s+)$',
  'i',
);
/** "works at a fund, an early investor in [X]": the appositive investor is the unlinked org before the comma. */
const ORG_NOUN_APPOSITIVE_BEFORE_RE = new RegExp(
  '\\b(?:a|an|the)\\s+(?:[\\w-]+\\s){0,4}?' + ORG_ONLY_NOUN_WORDS + '\\s*(?:,\\s*|\\(\\s*)(?:a|an|the)\\s+(?:(?:seed|early|early-stage|growth|lead|venture|angel|major|key|longtime)\\s)?$',
  'i',
);
const APPOSITIVE_INVESTOR_BEFORE_RE = /(?:\]\]|\))(?:(?:'s|’s)\s+|\s*(?:,\s*|\(\s*|\s+(?:is|was|are|were|became|remains)\s+)(?:a|an|the)\s+(?:(?:seed|early|early-stage|growth|lead|venture|angel|major|key|longtime)\s)?)$/i;
const APPOSITIVE_INVESTOR_NOUN_RE = /^(?:early\s+investor|investor\s+in|angel\s+investor|lead\s+investor|seed\s+investor|portfolio\s+compan(?:y|ies)|portfolio\s+includes)/i;
const COMPANY_LINK_SUBJECT_RE = /^(?:\[\[(?:companies|funds)\/[^\]|#\n]+(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]|\[[^\]\n]*\]\([^)\n]*(?:companies|funds)\/[^)\n]+\))\s+(?:(?:is|was|are|were|became|remains|wrote|made)\s+(?:(?:a|an|the)\s+)?)?$/i;
const LEADING_HEADING_RE = /^#{1,6}\s+(?:[\w-]+\s){1,4}/;
const LEADING_BULLET_RE = /^[-*•]\s+/;
const ORG_LINK_REL_RE = /(?:\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]|\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\))\s*(?:,\s*|\(\s*)(?:(?:a|an|the)\s+(?:[\w-]+\s){0,4})?(?:which|that|whose)\s+$/i;
const PAREN_DELEGATED_RE = /\(\s*(?:(?:a|an|the)\s+[^,.;)\n]{1,40}\s+)?(?:which|whose)\s+/gi;
const COMMA_DELEGATED_RE = /,\s*(?:(?:a|an|the)\s+[^,.;\n]{1,40}\s+)?(?:which|whose)\s+/gi;
const ORG_REL_DELEGATED_RE = new RegExp('\\b(?:a|an|the)\\s+(?:[\\w-]+\\s){0,4}?' + ORG_NOUN_WORDS + '\\s+(?:that|which)\\s+', 'gi');
/** "works at a fund, an early investor in [X]": an appositive after an unlinked org noun describes that org. */
const ORG_APPOSITIVE_DELEGATED_RE = new RegExp('\\b(?:a|an|the)\\s+(?:[\\w-]+\\s){0,4}?' + ORG_ONLY_NOUN_WORDS + '\\s*(?:,\\s*|\\(\\s*)(?:a|an|the)\\s+', 'gi');
const MAIN_CLAUSE_RESUME_RE = /\band\s+(?:is|was|are|were|became|now|later|currently|previously|subsequently)\b/i;
/** "founded a company that became [X]": the relative clause names the company itself, not something it did. */
const IDENTITY_TAIL_RE = /^(?:later\s+)?(?:became|is\s+now|grew\s+into)\s*$/i;

function stripLeadingMarkers(text: string): string {
  let s = text.trimStart();
  s = s.replace(LEADING_HEADING_RE, '').trimStart();
  s = s.replace(LEADING_BULLET_RE, '').trimStart();
  return s;
}

const INLINE_LINK_WRAP_RE = /\[\[([^\]|#\n]*)(?:#[^\]|\n]*)?(?:\|([^\]\n]*))?\]\]|\[([^\]\n]*)\]\(([^)#\n]*)(?:#[^)\n]*)?\)/g;

function hasOpenDelegatedClause(text: string, verb?: string): boolean {
  for (const m of text.matchAll(PAREN_DELEGATED_RE)) {
    if (!text.slice((m.index ?? 0) + m[0].length).replace(INLINE_LINK_WRAP_RE, ' ').includes(')')) return true;
  }
  for (const m of text.matchAll(COMMA_DELEGATED_RE)) {
    const tail = text.slice((m.index ?? 0) + m[0].length).replace(INLINE_LINK_WRAP_RE, ' ');
    if (!tail.includes(',') && !tail.includes(')')) return true;
  }
  if (verb !== 'works_at') {
    for (const m of [...text.matchAll(ORG_REL_DELEGATED_RE), ...text.matchAll(ORG_APPOSITIVE_DELEGATED_RE)]) {
      const tail = text.slice((m.index ?? 0) + m[0].length).replace(INLINE_LINK_WRAP_RE, ' ');
      if (!tail.includes(',') && !tail.includes(')') && !MAIN_CLAUSE_RESUME_RE.test(tail) && !IDENTITY_TAIL_RE.test(tail)) return true;
    }
  }
  return false;
}

export function crossesDelegatedClause(between: string): boolean {
  return hasOpenDelegatedClause(between);
}

export function isThirdPartyPostLinkSubject(verb: string, matched: string, between: string): boolean {
  if (hasSentenceBreak(between)) return false;
  if (verb === 'invested_in' && (PASSIVE_INVESTED_RE.test(matched) || PORTFOLIO_COMPANY_RE.test(matched))) return true;
  if (verb === 'advises' && PASSIVE_ADVISED_RE.test(matched)) return true;
  if (verb !== 'invested_in' || (!ACTIVE_OBJECT_AFTER_RE.test(matched) && !FIRST_CHECK_RE.test(matched))) return false;
  const tail = stripTrailingSubjectTail(between);
  return tail.trim() === '' || SUBJECT_RELATIVE_BETWEEN_RE.test(tail);
}

export function isDelegatedRelativeClause(pageType: string | null | undefined, clauseBeforeVerb: string, pageSlug?: string, matched?: string, verb?: string): boolean {
  const trimmed = stripTrailingAux(clauseBeforeVerb);
  if (pageType === 'person') {
    if (PERSON_WH_CLAUSE_RE.test(trimmed) || (verb !== 'works_at' && PERSON_ORG_NOUN_CLAUSE_RE.test(trimmed)) || hasOpenDelegatedClause(trimmed, verb)) return true;
    if (matched && APPOSITIVE_INVESTOR_NOUN_RE.test(matched) && (APPOSITIVE_INVESTOR_BEFORE_RE.test(trimmed) || ORG_NOUN_APPOSITIVE_BEFORE_RE.test(trimmed))) return true;
    return COMPANY_LINK_SUBJECT_RE.test(stripLeadingMarkers(trimmed));
  }
  if (pageType && ORG_SOURCE_TYPES.has(pageType)) {
    const m = ORG_LINK_REL_RE.exec(trimmed);
    if (!m) return false;
    const raw = (m[1] ?? m[2] ?? '').replace(/^(?:\.{1,2}\/)+/, '').replace(/\.md$/i, '').toLowerCase();
    return !pageSlug || (!!raw && raw !== pageSlug && !pageSlug.endsWith('/' + raw));
  }
  return false;
}

const LEADING_LINK_CLOSE_RE = /^(?:\]\([^)\n]*\)|\.md(?:#[^)\s]*)?\)|(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\])/;
const INSIDE_HREF_RE = /\]\([^)\s]*$/;
const PREV_ORG_APPOSITIVE_RE = /^\s*,\s*(?:a|an|the)\s+[^,.;\n]{1,40},\s*/i;

/** Length of the link markup that closes right after a mention matched in a link's label, wikilink slug or href. */
export function linkCloseLengthAfterMention(body: string, mentionStart: number, mentionEnd: number): number {
  const inHref = INSIDE_HREF_RE.test(body.slice(Math.max(0, mentionStart - 200), mentionStart));
  return (inHref ? /^[^)\s]*\)/ : LEADING_LINK_CLOSE_RE).exec(body.slice(mentionEnd, mentionEnd + 300))?.[0].length ?? 0;
}

export function isPrevOrgDirectlyBeforeVerb(beforeVerb: string): boolean {
  const cleaned = beforeVerb.replace(LEADING_LINK_CLOSE_RE, '').replace(PREV_ORG_APPOSITIVE_RE, '');
  return stripTrailingSubjectTail(cleaned).trim() === '';
}

const TRAILING_APPOSITIVE_RE = /\s*,\s*(?:a|an|the)\s+[^,.;\n]{1,40},\s*$/i;
const TRAILING_POSSESSIVE_ORG_RE = new RegExp("(?:'s|’s)\\s+(?:[\\w-]+\\s+){0,2}?" + ORG_NOUN_WORDS + 's?\\s*$', 'i');
const slugToName = (raw: string) => raw.replace(/\.md$/i, '').split('/').pop()!.replace(/-/g, ' ');

/**
 * The clause before a verb ends with an org the page already named (typed NER reports each org once, so a later
 * "Fund A invested in" is plain text). Sees through link markup (display text or target slug), a trailing appositive
 * ("Fund A, an early-stage fund,") and a possessive org noun ("Fund A's fund"). Person and org pages only.
 */
export function endsWithOtherOrgName(sourceType: string | null | undefined, clauseBeforeVerb: string, otherOrgNames?: readonly string[]): boolean {
  if (!otherOrgNames || otherOrgNames.length === 0) return false;
  if (sourceType !== 'person' && !(sourceType && ORG_SOURCE_TYPES.has(sourceType))) return false;
  const forms = new Set([
    clauseBeforeVerb.replace(INLINE_LINK_WRAP_RE, (_m, slug?: string, alias?: string, label?: string) => label ?? alias ?? slugToName(slug ?? '')),
    clauseBeforeVerb.replace(INLINE_LINK_WRAP_RE, (_m, slug?: string, _a?: string, _l?: string, href?: string) => slugToName(href ?? slug ?? '')),
  ]);
  for (const unwrapped of forms) {
    const trimmed = stripTrailingSubjectTail(unwrapped).replace(TRAILING_APPOSITIVE_RE, '').replace(TRAILING_POSSESSIVE_ORG_RE, '').trimEnd().toLowerCase();
    for (const name of otherOrgNames) {
      const lower = name.toLowerCase();
      if (!lower || !trimmed.endsWith(lower)) continue;
      const beforeIdx = trimmed.length - lower.length - 1;
      if (beforeIdx < 0 || !/[\w]/.test(trimmed[beforeIdx]!)) {
        const prefix = trimmed.slice(0, trimmed.length - lower.length).trimEnd();
        if (!/\band$/i.test(prefix)) return true;
      }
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

/** The rest of the mention's sentence, at most `windowChars`. */
export function nerClauseAfterMention(body: string, end: number, windowChars: number): string {
  const slice = body.slice(end, end + windowChars);
  const brk = SENTENCE_BREAK_RE.exec(slice);
  return brk ? slice.slice(0, brk.index) : slice;
}

const PASSIVE_NER_INVESTED_RE = new RegExp(String.raw`^(?:backed|funded|seeded)\s+${PASSIVE_MODIFIER}by\b`, 'i');
const PASSIVE_NER_ADVISED_RE = new RegExp(String.raw`^advised\s+${PASSIVE_MODIFIER}by\b`, 'i');
const PASSIVE_NER_FOUNDED_RE = new RegExp(String.raw`^(?:(?:co-?)?founded|started)\s+${PASSIVE_MODIFIER}by\b`, 'i');

export function isPassiveNerBefore(verb: string, fromMatch: string): boolean {
  return (verb === 'invested_in' && PASSIVE_NER_INVESTED_RE.test(fromMatch))
    || (verb === 'advises' && PASSIVE_NER_ADVISED_RE.test(fromMatch))
    || (verb === 'founded' && PASSIVE_NER_FOUNDED_RE.test(fromMatch));
}

const NER_CONNECTOR_RE = /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|&|as well as)\s+)(?:(?:in|at|of|to|for|with|on)\s+)?$/i;
const NER_LIST_CONTINUES_RE = /^\s*(?:and|or|&|as well as|together|too|jointly|respectively|directly|personally|early)\b/i;

/** "invested in A, B and C": only a list connector separates this mention from the previous one, and no verb of its own follows it. */
export function isCoordinatedNerMention(clauseBefore: string, sentenceAfter: string): boolean {
  return NER_CONNECTOR_RE.test(clauseBefore.replace(/\[+$/, ''))
    && (NO_FOLLOWING_OBJECT_RE.test(sentenceAfter) || NER_LIST_CONTINUES_RE.test(sentenceAfter));
}

/**
 * A verb written after a typed-NER mention types the page's edge to it. Pack verbs outside the role verbs always do
 * ("Alice is our champion"). A role verb does only when the mention is not the verb's subject and nothing else is its
 * object: a list entry ("Acme: invested in 2021"), an object relative ("Acme, which Alice founded"), or a passive
 * whose agent is the page ("Acme was backed by her"). "Fund A invested in Acme" and "Fund A, which backed Acme" never
 * type the page's edge to Fund A. `fromMatch` is the sentence from the verb match on.
 */
export function nerPostMentionTakesVerb(verb: string, between: string, fromMatch: string, matchLength: number, pageSlug?: string, pageType?: string | null): boolean {
  if (!ROLE_VERBS.has(verb)) return true;
  const matched = fromMatch.slice(0, matchLength);
  const after = fromMatch.slice(matchLength);
  if (isPostLinkObjectVerb(verb, matched, between, after, pageSlug, pageType)) return false;
  const by = /\bby$/i.test(matched) ? '' : PASSIVE_BY_AFTER_RE.exec(after)?.[0];
  if (by !== undefined) return verb !== 'works_at' && matchesSelfAgent(after.slice(by.length), pageSlug, pageType);
  const subjectTail = stripTrailingSubjectTail(between);
  if (subjectTail.trim() === '' || SUBJECT_RELATIVE_BETWEEN_RE.test(subjectTail)) return false;
  return hasNoFollowingObject(matched, after);
}
