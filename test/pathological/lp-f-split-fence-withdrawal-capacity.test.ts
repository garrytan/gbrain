/**
 * Large-pages hardening (f) & #11003: a withdrawal or purge from a facts fence a forced
 * segment cut splits with >16,384 rows succeeds via bounded batched discovery instead of
 * refusing `split_fence_rows` and instructing a destructive same-page fence split.
 *
 * 1. Protects: withdrawal discovery (`facts/withdrawal-discovery.ts`) chunks `claim_matches`
 *    in bounded batches of at most `WITHDRAWAL_LIMITS.matchRows` (16,384 rows) and
 *    `WITHDRAWAL_LIMITS.matchBytes` (8 MiB), so a single facts fence over 16,384 rows
 *    (up to `FENCE_MAX_BYTES`, 24 MiB) is planned and purged cleanly whether the target
 *    claim sits in batch 1 or batch 2 (including private rows absent from chunks).
 *    Fences exceeding `FENCE_MAX_BYTES` (`fenceTooLargeError`) advise moving older rows
 *    onto a separate page rather than splitting into multiple fences on the same page.
 * 2. Fails when: `planFactPurge` throws `withdrawal_capacity` (`split_fence_rows`), fails
 *    to discover a claim past row 16,384, or advises splitting a fence on the same page.
 * 3. Runs a purge plan (`planFactPurge`) of both a mid-fence world claim and a late-batch
 *    private claim in a 17,001-row split fence on a segmented page. Runs on PGLite, and on
 *    Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromFile } from '../../src/core/import-file.ts';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { fenceTooLargeError } from '../../src/core/page-body/read-range.ts';
import { planFactPurge, type PurgeTarget } from '../../src/core/facts/purge.ts';
import { WITHDRAWAL_LIMITS } from '../../src/core/facts/withdrawal-discovery.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { pathologicalArms } from './harness.ts';

const ROWS = 17_000;
const CLAIM = 'Fence Example vault code is 6201';
const LATE_PRIVATE_CLAIM = 'Fence Example secondary vault code is 9942';
const HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
  + '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n';
const row = (n: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat |  |`;
function page(): string {
  const rows = Array.from({ length: ROWS - 1 }, (_, i) => row(i + 1, `Routine note number ${i + 1} about the weekly planning meeting`));
  rows.splice(Math.floor(ROWS / 2), 0, row(ROWS, CLAIM, 'world'));
  // Place a private row past WITHDRAWAL_LIMITS.matchRows (16,384) to exercise batch #2 discovery without chunk fallback.
  rows.push(row(ROWS + 1, LATE_PRIVATE_CLAIM, 'private'));
  return `---\ntitle: Fence Example\ntype: person\n---\n\n# Fence Example\n\n<!--- gbrain:facts:begin -->\n${HEADER}${rows.join('\n')}\n<!--- gbrain:facts:end -->\n\nAfter the fence.\n`;
}

const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

for (const { backend, databaseUrl } of pathologicalArms()) describe(`a purge from a >16,384-row split fence succeeds via chunked discovery (${backend})`, () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-lp-f-'));
  homes.push(home);
  const env = () => ({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => withEnv(env(), async () => {
    if (databaseUrl) ({ engine, close } = await isolatedPersistencePostgres(databaseUrl));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }), 120_000);
  afterAll(async () => withEnv(env(), async () => { await disposePersistenceConsumer(engine); await close?.(); }), 120_000);

  test('planFactPurge discovers both mid-fence world and late-batch private claims across >16,384 rows without split_fence_rows', async () => {
    await withEnv(env(), async () => {
      await registerLocalWriter(engine, 'cli');
      await engine.setConfig('pages.segmented_storage', 'on');
      const slug = 'people/fence-example';
      const file = join(home, 'fence-example.md');
      writeFileSync(file, page());
      expect(await importFromFile(engine, file, `${slug}.md`, { noEmbed: true, bodyPolicy: await readPageBodyPolicy(engine) })).toMatchObject({ status: 'imported' });
      const [split] = await engine.executeRaw<{ storage: string; split: number }>(`SELECT p.body_storage AS storage,
          (SELECT count(*)::int FROM page_body_manifest m CROSS JOIN LATERAL jsonb_array_elements(m.facts_slots) s
            WHERE m.page_id=p.id AND m.gen_to IS NULL AND m.staging_id IS NULL AND s ? 'open_start') AS split
        FROM pages p WHERE p.source_id='default' AND p.slug=$1`, [slug]);
      expect(split).toEqual({ storage: 'segmented', split: expect.any(Number) });
      expect(split!.split).toBeGreaterThan(1);
      expect(ROWS + 1).toBeGreaterThan(WITHDRAWAL_LIMITS.matchRows);

      for (const [id, visibility, claim] of [
        [1, 'world', CLAIM],
        [2, 'private', LATE_PRIVATE_CLAIM],
      ] as const) {
        const [{ hash }] = await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [claim]);
        const target: PurgeTarget = {
          id,
          source_id: 'default',
          visibility,
          fact: claim,
          entity_slug: slug,
          source_markdown_slug: slug,
          fact_hash: hash,
          marks: '',
          embedding: null,
          embedding_model: null,
        };
        const plan = await planFactPurge(engine, target, false);
        expect(plan.pages.map(p => p.slug)).toContain(slug);
      }

      const overBound = fenceTooLargeError(slug, 'default', 25 * 1024 * 1024);
      expect(overBound.code).toBe('page_body_segmented');
      expect(overBound.suggestion).toMatch(/separate page/i);
      expect(overBound.suggestion).not.toMatch(/split.*fence into fences/i);
    });
  }, 600_000);
});
