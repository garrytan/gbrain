/** The unfenced fact rows that keep their page out of the `extract_facts` reconcile (cycle/extract-facts.ts). */
import { factOriginAllowedOnTargetSql } from '../access/member-facts.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import type { BrainEngine } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { connectorPages } from './connector-pages.ts';
import { keptOutOfGitSql } from './private-fact-pages.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { withoutCallerAccess } from '../search/private-visibility.ts';

/**
 * Empty-fence guard (Codex R2-#7; #2484; #2646; per page, #6278): the active
 * unfenced rows the fence step left on live pages of this source, per page.
 * A row counts only when `row_num IS NULL`, its `entity_slug` resolves to a
 * LIVE page in THIS run's source (#3526 source isolation), it is not
 * soft-expired (#2646: `forget_fact` drains rows by soft-expiring them), the
 * source has a `local_path` (#2763), and it is not an ontology observation
 * (`dimension IS NULL`, #6264: those are never fenced, so they must not gate
 * either). Rows without a page or checkout (#2484: the inline writer's
 * slugify-floor / stub-guard-blocked slugs) are structurally unfenceable and
 * never gate. Nor do `undecided` rows (#13121: saved before the page took
 * another page's old slug, never fenced here), unless they carry the page as
 * their provenance, which the reconcile would read as the page's own.
 */
export async function pendingLegacyRows(engine: BrainEngine, sourceId: string, undecided: number[]): Promise<Map<string, number>> {
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  const managed = await managedPersistenceEnabled(engine);
  const legacy = await withoutCallerAccess(() => withEngineScope(engine, () => engine.executeRaw<{ entity_slug: string; n: string; on_page: boolean }>(
    `SELECT f.entity_slug, COUNT(*) AS n, bool_or(f.source_markdown_slug IS NOT NULL) AS on_page
       FROM facts f
       JOIN pages p
         ON p.source_id = f.source_id
        AND p.slug = f.entity_slug
        AND p.deleted_at IS NULL
      WHERE f.source_id = $1
        AND f.row_num IS NULL
        AND f.dimension IS NULL
        AND f.entity_slug IS NOT NULL
        AND f.expired_at IS NULL
        AND NOT (f.id = ANY($2::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug)
        AND ${projectionEligibleSql('facts', 'f', undefined, managed ? { includeWithdrawn: true } : undefined)}
        AND ${factOriginAllowedOnTargetSql('f', 'p')}
        AND NOT ${keptOutOfGitSql('f')}
        AND EXISTS (
          SELECT 1 FROM sources s
           WHERE s.id = f.source_id
             AND s.local_path IS NOT NULL
        )
      GROUP BY f.entity_slug`,
    [sourceId, undecided],
  )));
  // A fact about a page a connector writes stays unfenced for good. A row with no page coordinate is out of the
  // reconciler's reach, so those pages reconcile like any other.
  const connector = await connectorPages(engine, sourceId, legacy.filter(row => !row.on_page).map(row => row.entity_slug));
  return new Map(legacy.filter(row => !connector.has(row.entity_slug)).map(row => [row.entity_slug, parseInt(row.n ?? '0', 10)]));
}
