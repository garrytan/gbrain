/**
 * The notes a hook shows in the owner's own session (own-session.ts) that other readers don't get: which ones they are,
 * so that the session is marked (private-notes-mark.ts), and which recent private facts fit what the session is about.
 */
import type { BrainEngine } from '../engine.ts';
import { remoteEntityFloorSql } from '../access/member-facts.ts';
import { appendRelationshipNotes } from '../link-relationship-notes.ts';
import { getTaggedRecordVisibility } from '../memory-moment/contract.ts';
import { remoteProvenanceFloorSql } from '../search/private-visibility.ts';
import { asOtherReader, hiddenPageSql } from '../trust/hidden-inputs.ts';
import { strictWorldReader } from './context-pack-bounded.ts';
import { extractCandidatesFromWindow, type EntityCandidate, type WindowTurn } from './entity-salience.ts';
import { PRIVATE_NOTES_MARK } from './turn-context-envelope.ts';

type PageRef = { source_id: string; slug: string };
type FactRef = { id: number };
const pageKey = (p: PageRef): string => `${p.source_id}\u0000${p.slug}`;

/** What a check found open to every reader. A record it wasn't asked about, or whose check failed, counts as private. */
export class OpenNotes {
  private readonly pages = new Set<string>();
  private readonly facts = new Set<number>();
  private readonly asked = new Set<number>();
  constructor(private readonly engine: BrainEngine) {}

  async check(pages: readonly PageRef[], facts: readonly FactRef[] = []): Promise<void> {
    if (!pages.length && !facts.length) return;
    for (const f of facts) this.asked.add(Number(f.id));
    try {
      const rows = await asOtherReader(this.engine, () => this.engine.executeRaw<{ source_id: string | null; slug: string | null; id: number | null }>(
        `SELECT p.source_id, p.slug, NULL::bigint AS id FROM pages p JOIN unnest($1::text[], $2::text[]) AS n(source_id, slug) ON n.source_id = p.source_id AND n.slug = p.slug
          WHERE p.deleted_at IS NULL AND NOT ${hiddenPageSql('p')}
         UNION ALL SELECT NULL, NULL, f.id FROM facts f WHERE f.id = ANY($3::bigint[]) AND f.visibility = 'world' AND ${remoteProvenanceFloorSql('f')} AND ${remoteEntityFloorSql('f')}`,
        [pages.map(p => p.source_id), pages.map(p => p.slug), facts.map(f => f.id)]));
      for (const row of rows) {
        if (row.id === null) this.pages.add(pageKey({ source_id: row.source_id!, slug: row.slug! }));
        else this.facts.add(Number(row.id));
      }
    // capability-refusal-ok: on every engine a record that couldn't be checked stays private
    } catch { /* silent-read-ok: a check that failed leaves its records private */ }
  }

  isOpen(page: PageRef): boolean { return this.pages.has(pageKey(page)); }
  /** A fact it was asked about that isn't open: marked private itself, or from or about a page others don't get. */
  isClosed(fact: FactRef): boolean { return this.asked.has(Number(fact.id)) && !this.facts.has(Number(fact.id)); }
  allOpen(pages: readonly PageRef[], facts: readonly FactRef[]): boolean {
    return pages.every(p => this.isOpen(p)) && facts.every(f => this.facts.has(Number(f.id)));
  }
}

/** The relationship notes of the pages of an own session: an open page's as every reader gets them, so that they hold no private page's name. */
export async function appendOwnRelationshipNotes(engine: BrainEngine, open: OpenNotes, pages: Array<PageRef & { synopsis: string }>): Promise<void> {
  await open.check(pages);
  await strictWorldReader(engine)(() => appendRelationshipNotes(engine, pages.filter(p => open.isOpen(p))));
  await appendRelationshipNotes(engine, pages.filter(p => !open.isOpen(p)));
}

/** `text` behind the mark, within `maxBytes`; '' when the mark doesn't fit beside it. */
export function markPrivate(text: string, maxBytes = Infinity): string {
  const marked = `${PRIVATE_NOTES_MARK}\n${text}`;
  return !text || Buffer.byteLength(marked, 'utf8') > maxBytes ? '' : marked;
}
export const PRIVATE_NOTES_MARK_BYTES = Buffer.byteLength(PRIVATE_NOTES_MARK, 'utf8') + 1;

const wordsOf = (text: string): string[] => text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const holds = (words: readonly string[], name: readonly string[]): boolean => name.length > 0 && words.some((_, i) => name.every((w, j) => words[i + j] === w));
/** Without spaces between its words a script gives no word to compare, so there the text itself is searched. */
const unspaced = (text: string): boolean => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u.test(text);

/**
 * Leaves a recent private fact out unless the session is about it. Recent facts come into any prompt, so without this
 * one private fact would make every session of its day private. It fits when a name stands in its text or in the name of
 * its entity, or a plain word in the entity's name, or two plain words in its text. Facts open to every reader stay.
 */
export function unfitPrivateFact(names: ReadonlyArray<Pick<EntityCandidate, 'query' | 'weak' | 'sentenceStart'>>, open: OpenNotes): (fact: { id: number; fact: string; entity_slug: string | null; entity_slugs?: string[] }) => boolean {
  const asked = names.map(n => ({ words: wordsOf(n.query), text: n.query.toLowerCase(), plain: n.weak === true || n.sentenceStart === true, unspaced: unspaced(n.query) })).filter(n => n.words.length);
  return fact => {
    if (getTaggedRecordVisibility(fact) !== 'private' && !open.isClosed(fact)) return false;
    const entities = [...new Set([fact.entity_slug, ...(fact.entity_slugs ?? [])])].filter((s): s is string => !!s).map(s => s.split('/').pop()!);
    const text = wordsOf(fact.fact);
    const plainWords = new Set<string>();
    for (const name of asked) {
      if (entities.some(e => (name.unspaced ? e.toLowerCase().includes(name.text) : holds(wordsOf(e), name.words)))) return false;
      if (name.unspaced ? !name.plain && fact.fact.toLowerCase().includes(name.text) : holds(text, name.words)) {
        if (!name.plain) return false;
        for (const word of name.words) plainWords.add(word);
      }
    }
    return plainWords.size < 2;
  };
}

/** The names of a prompt's turns, and those a session start looks up; there a name written without a capital, a space or a path is a plain word. */
export const namesInWindow = (window: WindowTurn[]): EntityCandidate[] => { try { return extractCandidatesFromWindow(window); } catch { return []; } };
export const namesOfEntities = (entities: readonly string[]) => entities.map(name => ({ query: name.split('/').pop()!, ...(/[\p{Lu}\s/]/u.test(name) ? {} : { weak: true as const }) }));
