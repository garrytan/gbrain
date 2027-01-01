/**
 * #9906: the free name-mention pass of `gbrain people candidates`. Conversation facts that name nobody the extractor could
 * key (`entity_slug` NULL: "Sam moved to Denver", "my sister starts college") are grouped by the people their claim text
 * mentions: capitalised name words (two or more make a full name, one a first name) and a small relationship lexicon
 * read only after an owner possessive ("my sister", "the user's mother"). Keyless, read-only and pure: no model, no
 * database. A first name or a relationship is listed as such and never becomes a page on its own (promote then needs a
 * slug and a name). Assistant product names are flagged, not hidden, since a real person can share one.
 */
import { createHash } from 'node:crypto';
import { slugify } from '../entities/resolve.ts';
import { unbackedEntityKey } from '../entities/resolve-on-save.ts';

export type CandidateKind = 'full_name' | 'first_name_only' | 'relationship';
export interface NameMention { key: string; name: string; kind: CandidateKind }

const RELATIONS: Readonly<Record<string, string>> = {
  mother: 'mother', mom: 'mother', mum: 'mother', father: 'father', dad: 'father', sister: 'sister', brother: 'brother',
  wife: 'wife', husband: 'husband', partner: 'partner', son: 'son', daughter: 'daughter', girlfriend: 'girlfriend',
  boyfriend: 'boyfriend', fiance: 'fiance', fiancee: 'fiancee', aunt: 'aunt', uncle: 'uncle', cousin: 'cousin',
  grandmother: 'grandmother', grandma: 'grandmother', grandfather: 'grandfather', grandpa: 'grandfather', niece: 'niece',
  nephew: 'nephew', stepmother: 'stepmother', stepfather: 'stepfather', stepson: 'stepson', stepdaughter: 'stepdaughter',
  boss: 'boss', manager: 'manager', cofounder: 'cofounder', 'co-founder': 'cofounder', roommate: 'roommate', therapist: 'therapist',
  'mother-in-law': 'mother-in-law', 'father-in-law': 'father-in-law', 'sister-in-law': 'sister-in-law', 'brother-in-law': 'brother-in-law',
};
const RELATION_RE = new RegExp(`\\b(?:my|our|the user'?s|user'?s|(?:the )?user (?:and|with) (?:their|his|her))\\s+(?:(?:older|younger|little|big|late|ex-)\\s*)?(${Object.keys(RELATIONS)
  .sort((a, b) => b.length - a.length).map(r => r.replace(/-/g, '\\-')).join('|')})\\b`, 'gi');

/** Capitalised words that open sentences or name no one: never a name on their own or inside one. */
const NOT_NAMES = new Set(`I I'm I've I'd I'll Me My Mine We Our Us You Your He His Him She Her Hers They Their Them It Its This That These Those
There Here When Where What Who Whom Whose Why How Which While After Before During Since Until Because Although Though If Then
Also And But Or Nor So Yet Not No Yes OK Okay In On At For From With Without Into Onto Over Under About Above Below Between
Through Across Around Near To Of By As An A The Some Any Every Each All Both Either Neither Most Many Much More Less Few
Today Tomorrow Yesterday Tonight Morning Evening Night Week Weekend Month Year Monday Tuesday Wednesday Thursday Friday
Saturday Sunday January February March April May June July August September October November December Spring Summer
Autumn Fall Winter User Users Assistant Mr Mrs Ms Miss Dr Prof Sir Madam Mom Dad Mum Grandma Grandpa Christmas Easter
Thanksgiving New Old Big Little Great Good Best First Last Next One Two Three Four Five Six Seven Eight Nine Ten`.split(/\s+/));

/** Assistant products: a candidate named like one is flagged, never hidden. */
export const ASSISTANT_NAMES: ReadonlySet<string> = new Set(['chatgpt', 'claude', 'gemini', 'grok', 'copilot', 'siri', 'alexa', 'cortana',
  'bard', 'perplexity', 'llama', 'mistral', 'codex', 'cursor', 'openclaw', 'pi']);

const WORD = /\p{Lu}[\p{L}\p{M}]*(?:['\u2019-]\p{L}[\p{L}\p{M}]*)*/uy;

/** The capitalised name runs of a claim: each a list of words, possessive endings dropped. */
function nameRuns(text: string): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  const close = () => { if (run.length) runs.push(run); run = []; };
  for (let i = 0; i < text.length;) {
    const prev = i ? text[i - 1]! : ' ';
    WORD.lastIndex = i;
    const m = /[\p{L}\p{N}]/u.test(prev) ? null : WORD.exec(text);
    if (!m) {
      if (!/\s/.test(text[i]!) || text.slice(i, i + 2) === '\n') close();
      i++;
      continue;
    }
    const word = m[0].replace(/['\u2019]s$/, '');
    if (NOT_NAMES.has(word) || (word.length > 1 && word === word.toUpperCase())) close();
    else { run.push(word); if (word !== m[0]) close(); }
    i += m[0].length;
  }
  close();
  return runs;
}

const relationshipMention = (rel: string): NameMention => ({ kind: 'relationship', name: 'my ' + rel, key: ['relationship', rel].join('/') });

/** The people a claim mentions, one entry per key (first mention wins the display name). */
export function nameMentions(claim: string): NameMention[] {
  const out = new Map<string, NameMention>();
  const add = (m: NameMention) => { if (m.key && !out.has(m.key)) out.set(m.key, m); };
  for (const run of nameRuns(claim)) {
    const name = run.slice(0, 3).join(' ');
    const key = slugify(name);
    if (run.length >= 2 && unbackedEntityKey(key)) add({ key, name, kind: 'full_name' });
    else if (run.length === 1 && key.length >= 2) add({ key: 'first-name/' + key, name, kind: 'first_name_only' });
  }
  for (const m of claim.matchAll(RELATION_RE)) {
    const rel = RELATIONS[m[1]!.toLowerCase()];
    if (rel) add(relationshipMention(rel));
  }
  return [...out.values()];
}

/** The relationship a name key the extractor made from one names (`user-s-sister`, `my-dad`), or null. */
export function relationshipOfKey(key: string): NameMention | null {
  const m = /^(?:my|our|users?|the-users?)(?:-s)?-(.+)$/.exec(key);
  const rel = m ? RELATIONS[m[1]!] : undefined;
  return rel ? relationshipMention(rel) : null;
}

/** The display name for a name key (`alice-example`): the capitalised spelling a claim uses, else the key in title case. */
export function displayName(key: string, claims: readonly string[]): string {
  for (const claim of claims) {
    for (const run of nameRuns(claim)) {
      for (let n = Math.min(3, run.length); n >= 2; n--) if (slugify(run.slice(0, n).join(' ')) === key) return run.slice(0, n).join(' ');
    }
  }
  return key.split('-').map(w => w ? w[0]!.toUpperCase() + w.slice(1) : w).join(' ');
}

/** Whether a key is flagged as an assistant product name (any of its words). */
export function isAssistantName(key: string): boolean {
  const base = key.split('/').pop() ?? key;
  return ASSISTANT_NAMES.has(base) || base.split('-').some(w => ASSISTANT_NAMES.has(w) && base.split('-').length <= 2);
}

/** The stable, name-free id of a candidate: 16 hex of sha256 over the source and its key. */
export function candidateId(sourceId: string, key: string): string {
  return createHash('sha256').update(`people-candidate-v1\u0000${sourceId}\u0000${key}`).digest('hex').slice(0, 16);
}

/** The candidates a fact counts for: its name key's, or those of the names its claim mentions. */
export const candidatesOfFact = (sourceId: string, row: { fact: string; entity_slug?: string | null }): string[] =>
  (row.entity_slug ? [relationshipOfKey(row.entity_slug)?.key ?? row.entity_slug] : nameMentions(row.fact).map(m => m.key)).map(key => candidateId(sourceId, key));
