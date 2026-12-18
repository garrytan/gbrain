/**
 * #11979: on a git-backed brain, `privacy_label_ignored` scans pages that carry `readable_by` (or a folder rule) with
 * an ignored label in a second, restricted query. That query returns at most CLASSIFY_ROWS values plus a window count
 * of every distinct value, but the check's `value_count` took the window count of the ordinary query only, so past
 * CLASSIFY_ROWS distinct restricted values it reported the number of values returned (1000) instead of the number
 * found. Values are invented; slugs are placeholders.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { CLASSIFY_ROWS, privacyLabelIgnoredCheck } from '../src/commands/doctor/checks/privacy-label-ignored.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({ database_url: '' }); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); __resetPrivateVisibilityCacheForTests(); });

/** `count` pages naming a reader, each with its own access value `team-<n>`. */
async function restrictedPages(count: number): Promise<void> {
  await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
    SELECT 'notes/r-' || g, 'default', 'note', 'notes/r-' || g, '', jsonb_build_object('readable_by', jsonb_build_array('alice-example'), 'access', 'team-' || g), 'h' || g, now(), now()
    FROM generate_series(1, $1::int) AS g`, [count]);
}

test('distinct restricted values past CLASSIFY_ROWS are all counted, and a reused value is counted once', async () => {
  await engine.setConfig('sync.repo_path', '/tmp/brain-example');
  await restrictedPages(CLASSIFY_ROWS + 1);
  const check = await privacyLabelIgnoredCheck(engine);
  expect(check.details).toMatchObject({ restricted_git_pages: CLASSIFY_ROWS + 1, count: 'exact', values_truncated: true });
  // On master: CLASSIFY_ROWS, the number of values the restricted query returned.
  expect(check.details?.value_count).toBe(CLASSIFY_ROWS + 1);

  await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{access}', '"team-1"') WHERE slug = $1`, [`notes/r-${CLASSIFY_ROWS + 1}`]);
  const reused = await privacyLabelIgnoredCheck(engine);
  expect(reused.details).toMatchObject({ restricted_git_pages: CLASSIFY_ROWS + 1, value_count: CLASSIFY_ROWS });
});
