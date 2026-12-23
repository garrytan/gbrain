/**
 * `gbrain facts leftovers`: facts automatic extraction saved before it stopped saving their kind. Read-only.
 *   - `ideas` (#14208): every active fact read from a page `gbrain brainstorm` or `gbrain lsd` saved, by its derivation
 *     edge or, for a row without one, by the page its context names. A page that is gone counts by its generated name.
 *   - `own_page`: how many active facts are filed on the page they were read from. Counted only.
 */
import { shellQuote } from '../agent-output.ts';
import { brainRoutingArgs } from '../brain-resolver.ts';
import type { BrainEngine } from '../engine.ts';
import { contextHeadSql, PAGE_EXTRACTION_SOURCE_LIST } from './gone-page-facts.ts';
import { savedIdeaNameSql, savedIdeaPageSql } from './idea-pages.ts';

export interface IdeaFact { id: number; source_id: string; page: string; entity_slug: string | null; fact: string }
export interface LeftoverFacts { ideas: IdeaFact[]; own_page: number }

const HEAD = contextHeadSql('f');
const ACTIVE = `f.expired_at IS NULL AND ($1::text IS NULL OR f.source_id = $1) AND f.source IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})`;
const readFromPageSql = (page: string) => `EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table = 'facts' AND d.derived_id = f.id::text AND d.input_table = 'pages' AND d.input_id = ${page}.id::text)`;

export async function findLeftoverFacts(engine: BrainEngine, sourceId: string | null = null): Promise<LeftoverFacts> {
  const ideas = await engine.executeRaw<IdeaFact & { id: number | string }>(`
    WITH ideas AS MATERIALIZED (SELECT p.id, p.source_id, p.slug FROM pages p WHERE ($1::text IS NULL OR p.source_id = $1) AND ${savedIdeaPageSql('p')})
    SELECT f.id, f.source_id, COALESCE((SELECT min(i.slug) FROM ideas i WHERE i.source_id = f.source_id AND (i.slug = ${HEAD} OR ${readFromPageSql('i')})), ${HEAD}) AS page, f.entity_slug, f.fact
      FROM facts f
     WHERE ${ACTIVE} AND (${savedIdeaNameSql(HEAD)} OR EXISTS (SELECT 1 FROM ideas i WHERE i.source_id = f.source_id AND (i.slug = ${HEAD} OR ${readFromPageSql('i')})))
     ORDER BY f.source_id, page, f.id`, [sourceId]);
  const [own] = await engine.executeRaw<{ n: number | string }>(`
    SELECT count(*) AS n FROM facts f
     WHERE ${ACTIVE} AND (${HEAD} = f.entity_slug OR EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND ${readFromPageSql('p')}))`, [sourceId]);
  return { ideas: ideas.map(row => ({ ...row, id: Number(row.id) })), own_page: Number(own?.n ?? 0) };
}

/**
 * The withdrawal of one fact: it leaves active memory and stays in history. Never a purge. It names this brain and the
 * fact's source, because the same id in another brain is another fact.
 */
export function forgetCommand(fact: Pick<IdeaFact, 'id' | 'source_id'>): string {
  return shellQuote(['gbrain', 'forget', String(fact.id), ...brainRoutingArgs(), '--source', fact.source_id]);
}
