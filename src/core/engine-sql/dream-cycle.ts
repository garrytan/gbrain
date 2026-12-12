/**
 * Dream-cycle statements: the retriage pre-cancel job status re-check, the config map the dream breaker and the
 * write deferrals share, and the synthesize family's page reads. Each function runs the statement its caller runs
 * through `executeRaw` on master, with the same text and parameters (commands/dream-retriage.ts,
 * cycle/dream-breaker.ts, cycle/dream-write-deferral.ts, cycle/synthesize-concepts.ts, cycle/synthesize-generations.ts),
 * on the engine's own `executeRaw`; only its home moved. SQL once for both engines, so a store that is not SQL serves
 * the same members.
 */
import { privatePagesFilterFragment } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';

export type { EngineRawRead } from './cli-reads-ops.ts';

export async function readDreamJobStatus(raw: EngineRawRead, id: number): Promise<{ status: string } | null> {
  const [row] = await raw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [id]);
  return row ?? null;
}

export async function ensureDreamMapConfigRow(raw: EngineRawRead, key: string): Promise<void> {
  await raw("INSERT INTO config (key, value) VALUES ($1, '{}') ON CONFLICT (key) DO NOTHING", [key]);
}

export interface DreamMapConfigRow { value: string; now: string }

export async function lockDreamMapConfigRow(raw: EngineRawRead, key: string): Promise<DreamMapConfigRow | null> {
  const [row] = await raw<DreamMapConfigRow>(
    `SELECT value, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now FROM config WHERE key=$1 FOR UPDATE`,
    [key]);
  return row ?? null;
}

export async function writeDreamMapConfigRow(raw: EngineRawRead, key: string, value: string): Promise<void> {
  await raw('UPDATE config SET value=$2 WHERE key=$1', [key, value]);
}

export interface DreamAtomPage {
  slug: string;
  title: string;
  compiled_truth: string;
  /** #9653: the page's knowledge_revision when it was read (a held concept's rebuild refuses if it moved). */
  revision: string;
  frontmatter: { concepts?: string[]; imported_from?: string };
  private: boolean;
}

/** The live atom pages of `sourceId` that were not imported, with whether each is private (src/core/cycle/synthesize-concepts.ts). */
export async function listDreamAtomPages(raw: EngineRawRead, sourceId: string): Promise<DreamAtomPage[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, compiled_truth, knowledge_revision::text AS revision, frontmatter, NOT (${trustedSql(privatePagesFilterFragment('pages'))}) AS private
           FROM pages
          WHERE type = 'atom'
            AND source_id = ${sourceId}
            AND deleted_at IS NULL
            AND (frontmatter->>'imported_from') IS NULL`);
  return raw<DreamAtomPage>(text, params);
}

/** The slug, title and body (compiled truth, a newline, the timeline) of each live inline page of `slugs` in `sourceId`, by slug (src/core/cycle/synthesize-generations.ts). */
export async function listSynthesisPageBodies(raw: EngineRawRead, sourceId: string, slugs: string[]): Promise<Array<{ slug: string; title: string | null; body: string | null }>> {
  return raw<{ slug: string; title: string | null; body: string | null }>(
    `SELECT slug, title, COALESCE(compiled_truth, '') || E'\\n' || COALESCE(timeline, '') AS body FROM pages
      WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL AND body_storage <> 'segmented' ORDER BY slug`, [sourceId, slugs]);
}
