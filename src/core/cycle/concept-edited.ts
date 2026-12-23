/**
 * #13355: a concept page somebody edited keeps their text. Synthesis owns only the narrative of a page, and only while it
 * is still the narrative it wrote.
 *
 * What counts as an edit: other words in the narrative. Frontmatter, spacing, fact, take and link rows, the timeline and the
 * curated `## Facets` / `## Merged` sections do not: republication carries them over.
 */
import type { BrainEngine } from '../engine.ts';
import { stripLinksSection } from '../links-fence.ts';
import { parseMarkdown, serializeMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { writtenTextHash } from '../persistence/content-author-schema.ts';
import type { Page } from '../types.ts';
import { stripFenceSections } from './concept-publication.ts';
import { stripPreservedConceptSections } from './concept-sections.ts';

/** DB-only config key: `{ "<source>:<concept slug>": <change already named> }`. */
export const CONCEPT_EDITED_NAMED_KEY = 'dream.concepts.edited_named';

/** Curated sections go first: each ends at the next heading or table, so without the tables it would take in the text below them. */
const narrativeHash = (body: string): string => writtenTextHash(stripLinksSection(stripFenceSections(stripPreservedConceptSections(body))));

/** The `narrative_hash` a publication records in the page's frontmatter, taken from the narrative as the page will hold it. */
export function publishedNarrativeHash(narrative: string): string {
  return narrativeHash(parseMarkdown(serializeMarkdown({}, narrative, '', { type: 'concept', title: 'x', tags: [] }), 'page').compiled_truth);
}

/**
 * Whose narrative a page synthesis wrote holds now: still its own, `edited` since, or `unknown`. A page published before
 * the hash was recorded is judged by the versions saved since its synthesis (same `synthesized_at`): the first of them
 * holds what synthesis wrote. With none saved, or when the text went away and came back, nothing tells.
 */
export async function conceptNarrativeState(engine: BrainEngine, page: Pick<Page, 'id' | 'compiled_truth' | 'frontmatter' | 'body_storage'>): Promise<'own' | 'edited' | 'unknown'> {
  if (isSegmentedPage(page)) return 'own'; // held before any spend (conceptPublicationHold)
  const live = narrativeHash(page.compiled_truth);
  const { narrative_hash: recorded, synthesized_at: synthesizedAt } = page.frontmatter ?? {};
  if (typeof recorded === 'string') return recorded === live ? 'own' : 'edited';
  const versions = await engine.executeRaw<{ body: string }>(
    `SELECT compiled_truth AS body FROM page_versions WHERE page_id = $1 AND compiled_truth IS NOT NULL AND frontmatter->>'synthesized_at' = $2 ORDER BY id`,
    [page.id, String(synthesizedAt ?? '')]);
  if (!versions.length) return 'unknown';
  const hashes = versions.map(version => narrativeHash(version.body));
  if (hashes[0] !== live) return 'edited';
  return hashes.every(hash => hash === live) ? 'own' : 'unknown';
}

/** The edited pages of one run: each is named once per change (new members or a new edit), not on every run. */
export class EditedConcepts {
  readonly skipped: string[] = [];
  readonly named: string[] = [];
  /** Updated although nothing tells whether somebody had edited them; the publication saves the earlier text as a version. */
  readonly unproven: string[] = [];
  private constructor(private readonly engine: BrainEngine, private readonly sourceId: string, private readonly seen: Record<string, string>) {}

  static async load(engine: BrainEngine, sourceId: string): Promise<EditedConcepts> {
    let seen: Record<string, string> = {};
    try {
      const parsed = JSON.parse((await engine.getConfig(CONCEPT_EDITED_NAMED_KEY)) ?? '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) seen = parsed as Record<string, string>;
    // silent-read-ok: an unreadable record only names an edited page again
    } catch { /* named again */ }
    return new EditedConcepts(engine, sourceId, seen);
  }

  skip(slug: string, memberHash: string, body: string): void {
    this.skipped.push(slug);
    const change = `${memberHash}:${narrativeHash(body)}`;
    if (this.seen[`${this.sourceId}:${slug}`] === change) return;
    this.seen[`${this.sourceId}:${slug}`] = change;
    this.named.push(slug);
  }

  async save(): Promise<void> {
    if (!this.named.length) return;
    await this.engine.setConfig(CONCEPT_EDITED_NAMED_KEY, JSON.stringify(this.seen)).catch((error: unknown) => {
      console.error(`[synthesize_concepts] could not record the edited concepts this run named: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** What accepts gbrain's version of a page over the edit. */
  replaceCommand(slug: string): string {
    return `gbrain dream --phase synthesize_concepts --source ${this.sourceId} --replace-edited ${slug}`;
  }

  /** The run summary's part about these pages. */
  summary(): string {
    const some = (slugs: readonly string[]) => slugs.slice(0, 5).join(', ') + (slugs.length > 5 ? ` and ${slugs.length - 5} more` : '');
    return (this.named.length ? ` (${this.named.length} page(s) kept because somebody edited them, new notes not added: ${some(this.named)}; to take gbrain's version instead, ask the user, then run ${this.replaceCommand(this.named[0]!)})` : '')
      + (this.unproven.length ? ` (${this.unproven.length} page(s) from before gbrain tracked edits updated: ${some(this.unproven)}; if one had your edits, gbrain history <slug> has the earlier text)` : '');
  }
}
