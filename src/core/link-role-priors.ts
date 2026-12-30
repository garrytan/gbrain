/** What a page says about its subject's role, which types the page's company links when their own text does not (link-extraction.ts). */

// Page-role detection: if the source page describes a partner/investor at
// page level, that's a strong prior for outbound company refs being
// invested_in even when per-edge context lacks explicit investment verbs.
// #14749: `portfolio` alone is a topic or someone else's; it takes a phrase about
// the subject's own ("her portfolio includes"), and "our portfolio companies" are the writer's.
const PARTNER_ROLE_RE = /\b(?:partner at|partner of|venture partner|VC partner|invested early|investor at|investor in|(?:her|his|their) (?:[\w-]+ )?portfolio (?:includes?|spans|contains|consists of|companies)|(?<!(?:['’]s|\b(?:our|my|your|other)) )portfolio companies|(?<!['’]s )portfolio of (?:[\w-]+ ){0,3}(?:companies|startups)|venture capital|early-stage investor|seed investor|fund [A-Z]|invests across|backs companies)\b|\b(?:her|his|their) (?:[\w-]+ )?portfolio:/i;

// Advisor role prior: fires when the page-level description indicates the
// person IS an advisor (not just mentions advising). Broadened in v0.10.5
// from "full-time/professional/advises multiple" to catch any page that
// self-identifies the subject as an advisor.
const ADVISOR_ROLE_RE = /\b(?:full-time advisor|professional advisor|advises (?:multiple|several|various)|is an? (?:advisor|security advisor|technical advisor|strategic advisor|industry advisor|product advisor|senior advisor)|took on advisory roles|(?:her|his|their) advisory (?:work|role|engagement|portfolio)|serves as (?:an )?advisor)\b/i;

// Employee role prior (new in v0.10.5): fires when the page-level description
// indicates the person IS an employee (senior/staff/lead engineer, director,
// head, etc.) at some company. Biases outbound company refs on that page
// toward works_at when per-edge verbs are absent (e.g. possessive phrasings
// "her work on Delta's pipeline..." where the verb "works" doesn't appear
// near the slug).
//
// Scope: only fires for person-page → company-page links. Companies' own
// pages mentioning their employees use the page-role layer differently.
const EMPLOYEE_ROLE_RE = /\b(?:is an? (?:senior|staff|principal|lead|backend|frontend|full-?stack|ML|data|security|DevOps|platform)? ?engineer at|is an? (?:senior|staff|principal|lead)? ?(?:developer|designer|product manager|engineering manager|director|VP) (?:at|of)|holds? the (?:CTO|CEO|CFO|COO|CMO|CRO|VP) (?:role|position|seat|title) at|is the (?:CTO|CEO|CFO|COO|CMO|CRO) of|employee at|on the team at|works on .{0,30} at)\b/i;

const NAMED_LINK_RE = /\[\[([^[\]|\n]*)(?:\|([^[\]\n]*))?\]\]|\[([^[\]\n]*)\]\(([^()\n]*)\)/g;
const words = (text: string) => text.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [];
const blank = (text: string) => text.replace(/[^\s]/g, '·');

/**
 * `text` with every link's target blanked out, and its label too where the label only repeats words of the target
 * (the page's title): naming a page says nothing about the subject (#14749). A label with words of its own
 * ("[invested in](companies/acme)") stays. Offsets, whitespace and link brackets are kept.
 */
export function maskLinkNames(text: string): string {
  return text.replace(NAMED_LINK_RE, (_all, wiki: string | undefined, alias: string | undefined, label: string | undefined, href: string | undefined) => {
    const target = wiki ?? href ?? '';
    let read = target;
    try { read = decodeURIComponent(target); } catch { /* not percent-encoded */ }
    const named = new Set(words(read));
    const shown = (l: string) => words(l).every(w => named.has(w)) ? blank(l) : l;
    return wiki === undefined ? `[${shown(label ?? '')}](${blank(target)})` : `[[${blank(target)}${alias === undefined ? '' : `|${shown(alias)}`}]]`;
  });
}

/** The first match of each page-role prior in `text`: joined with newlines, they decide every prior exactly as the whole text does (no prior crosses a line). */
export function rolePriorPhrases(text: string): Array<string | null> {
  return [PARTNER_ROLE_RE, ADVISOR_ROLE_RE, EMPLOYEE_ROLE_RE].map(re => re.exec(text)?.[0] ?? null);
}

const ROLE_RES = { investor: PARTNER_ROLE_RE, advisor: ADVISOR_ROLE_RE, employee: EMPLOYEE_ROLE_RE };
let lastRoles: { text: string; stated: Partial<Record<keyof typeof ROLE_RES, boolean>> } = { text: '', stated: {} };

/** Whether `text` states the role. Every link of a page asks about the same text, so the answers for the last one are kept. */
export function statesRole(role: keyof typeof ROLE_RES, text: string): boolean {
  if (lastRoles.text !== text) lastRoles = { text, stated: {} };
  return lastRoles.stated[role] ??= ROLE_RES[role].test(text);
}
