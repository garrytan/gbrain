/**
 * Regression suite for #12833 (PGLite + real Postgres when DATABASE_URL is set):
 * 1. Source-wide `fact_withdrawals` (`subject='*'`) ride snapshots as a compact
 *    count/latest marker instead of serializing the entire '*' ledger into every
 *    page, and `fingerprint_body` / `fingerprint_timeline` are skipped whenever a
 *    body section has no `gbrain:facts:begin` fence — while preserving 100% of
 *    withdrawal suppression on fenced/timeline/private/world pages.
 * 2. Soft-deleted pages without prior `derived_generations` converge in one pass
 *    (segmented pages read their segmented fence and expire cleanly; fenceless or
 *    unreadable pages record a `no_proof` hold without replaying `expired: []`
 *    no-ops forever), and `expireDeletedPagesManaged` / `expireDeleted` strictly
 *    honor `opts.signal` and budget deadlines.
 * 3. `synthesize_concepts` batch-prefetches lightweight frontmatter before calling
 *    `readPageSnapshot`, skipping full snapshot reads for human-owned and
 *    unchanged concepts while still restoring missing member provenance (#7548).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { runPhaseSynthesizeConcepts } from '../src/core/cycle/synthesize-concepts.ts';
import { normalizeLoweredClaim } from '../src/core/facts/withdrawal-schema.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { pageSnapshotKey, readPageSnapshotsBatch } from '../src/core/page-snapshot-batch.ts';
import { readPageSnapshot } from '../src/core/page-state/snapshot.ts';
import { importManagedFile } from '../src/core/persistence/import-mutations.ts';
import { fileMatchesSnapshot } from '../src/core/persistence/page-prepare.ts';
import { recordOwedPurge } from '../src/core/persistence/derived-origin-hold.ts';
import { DREAM_WRITE_DEFERRED_CODE, readDreamWriteDeferrals, reconcileDreamWriteDeferrals } from '../src/core/cycle/dream-write-deferral.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { materializedSnapshot as openclawMaterializedSnapshot } from '../scripts/lib/openclaw-slim-segmented.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { ReadQuery } from '../src/core/search/read-enrichment.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { FACTS_FENCE, managedSource, PERSON } from './pathological/managed-fixture.ts';

const claimHash = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim)).digest('hex');
const ROW = (n: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat |  |`;
const FENCE = (rows: string[]) =>
  `<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n${rows.join('\n')}\n<!--- gbrain:facts:end -->`;

const home = mkdtempSync(join(tmpdir(), 'gbrain-12833-'));
const env = { GBRAIN_HOME: home, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const arms: Array<{ name: string; engine: BrainEngine; databaseUrl?: string }> = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  arms.push({ name: 'pglite', engine: lite });
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    arms.push({ name: 'postgres', engine: pg.engine, databaseUrl: process.env.DATABASE_URL });
    closePostgres = pg.close;
  }
}, 180_000);

afterAll(async () => {
  await withEnv(env, async () => {
    for (const arm of arms) {
      await disposePersistenceConsumer(arm.engine);
      await arm.engine.disconnect();
    }
    await closePostgres?.();
  });
  rmSync(home, { recursive: true, force: true });
});

describe('#12833 egress, deleted-page convergence, and concept prefetch', () => {
  test('source-wide fact_withdrawals use a compact marker, skip double-body fingerprints on non-fenced sections, and enforce withdrawal suppression', async () => withEnv(env, async () => {
    for (const { engine } of arms) {
      const sourceId = `egress-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
      const plainBody = 'Plain engineering notes without any facts fence.';
      const plainTimeline = '- **2026-01-10** | sync — Reviewed latency metrics';
      await engine.putPage('notes/plain-example', { type: 'note', title: 'Plain', compiled_truth: plainBody, timeline: plainTimeline }, { sourceId });
      const fencedBody = `Summary for Alice.\n\n${FENCE([
        ROW(1, 'Ships weekly', 'world'),
        ROW(2, 'Prefers quiet mornings', 'private'),
        ROW(3, 'Works at acme-example', 'world'),
      ])}`;
      await engine.putPage('people/fenced-example', { type: 'person', title: 'Alice', compiled_truth: fencedBody, timeline: plainTimeline }, { sourceId });
      const timelineFenced = `- **2026-01-10** | note — Logged\n\n${FENCE([ROW(1, 'Ships weekly', 'world')])}`;
      await engine.putPage('people/timeline-fenced-example', { type: 'person', title: 'Bob', compiled_truth: plainBody, timeline: timelineFenced }, { sourceId });

      const UNRELATED_COUNT = 240;
      const values = Array.from({ length: UNRELATED_COUNT }, (_, i) => claimHash(`unrelated source-wide withdrawal ${i}`));
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
         SELECT $1, 'world', '*', h, '2026-03-01T00:00:00Z'::timestamptz FROM unnest($2::text[]) AS h`,
        [sourceId, values],
      );
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
         VALUES ($1,'world','*',$2,'2026-03-02T00:00:00Z'::timestamptz),
                ($1,'private','*',$3,'2026-03-03T00:00:00Z'::timestamptz)`,
        [sourceId, claimHash('ships weekly'), claimHash('prefers quiet mornings')],
      );

      // Capture raw SQL rows returned by readPageSnapshot to verify zero '*' ledger shipment and null fingerprints on non-fenced sections.
      const captured: Array<Record<string, unknown>> = [];
      const captureQuery: ReadQuery = async <T,>(sql: string, params?: unknown[]) => {
        const rows = await engine.executeRaw<Record<string, unknown>>(sql, params);
        if (sql.includes('snapshot_global_withdrawals')) captured.push(...rows);
        return rows as T[];
      };

      const plainSnap = (await readPageSnapshot(captureQuery, 'notes/plain-example', { sourceId }))!;
      const plainRow = captured.at(-1)!;
      expect(plainRow.snapshot_withdrawals).toEqual([]);
      expect(plainRow.fingerprint_body ?? null).toBeNull();
      expect(plainRow.fingerprint_timeline ?? null).toBeNull();
      expect(plainSnap.withdrawals).toEqual([]);
      expect(plainSnap.globalWithdrawals).toMatchObject({ count: UNRELATED_COUNT + 2, world_only: false });

      const fencedSnap = (await readPageSnapshot(captureQuery, 'people/fenced-example', { sourceId }))!;
      const fencedRow = captured.at(-1)!;
      expect(fencedRow.snapshot_withdrawals).toEqual([]);
      expect(typeof fencedRow.fingerprint_body).toBe('string');
      expect(fencedRow.fingerprint_timeline ?? null).toBeNull();
      expect(fencedSnap.globalWithdrawals).toMatchObject({ count: UNRELATED_COUNT + 2, world_only: false });
      expect(fencedSnap.withdrawals).toHaveLength(2);
      expect(fencedSnap.page.compiled_truth).toContain('~~Ships weekly~~');
      expect(fencedSnap.page.compiled_truth).toContain('~~Prefers quiet mornings~~');
      expect(fencedSnap.page.compiled_truth).toContain('| 3 | Works at acme-example |');

      // excludePrivate: world-only marker and world-only suppression preserved.
      const worldSnap = (await readPageSnapshot(captureQuery, 'people/fenced-example', { sourceId, excludePrivate: true }))!;
      expect(worldSnap.globalWithdrawals).toMatchObject({ count: UNRELATED_COUNT + 1, world_only: true });
      expect(worldSnap.withdrawals).toHaveLength(1);
      expect(worldSnap.page.compiled_truth).toContain('~~Ships weekly~~');
      expect(worldSnap.page.compiled_truth).not.toContain('~~Prefers quiet mornings~~');

      // Timeline-only fence: body fingerprint skipped, timeline fingerprint computed and struck.
      const timelineSnap = (await readPageSnapshot(captureQuery, 'people/timeline-fenced-example', { sourceId }))!;
      const timelineRow = captured.at(-1)!;
      expect(timelineRow.fingerprint_body ?? null).toBeNull();
      expect(typeof timelineRow.fingerprint_timeline).toBe('string');
      expect(timelineSnap.withdrawals).toHaveLength(1);
      expect(timelineSnap.page.timeline).toContain('~~Ships weekly~~');

      // Batch snapshot parity and zero '*' row shipment over the wire.
      const refs = [
        { slug: 'notes/plain-example', sourceId },
        { slug: 'people/fenced-example', sourceId },
        { slug: 'people/timeline-fenced-example', sourceId },
      ];
      const batchRows: Array<Record<string, unknown>> = [];
      const batchQuery: ReadQuery = async <T,>(sql: string, params?: unknown[]) => {
        const rows = await engine.executeRaw<Record<string, unknown>>(sql, params);
        if (sql.includes('batch_n')) batchRows.push(...rows);
        return rows as T[];
      };
      const { snapshots, covered } = await readPageSnapshotsBatch(batchQuery, refs);
      expect(covered).toBe(refs.length);
      for (const r of batchRows) expect(r.snapshot_withdrawals).toEqual([]);
      expect(snapshots.get(pageSnapshotKey(sourceId, 'notes/plain-example'))).toEqual(plainSnap);
      expect(snapshots.get(pageSnapshotKey(sourceId, 'people/fenced-example'))).toEqual(fencedSnap);
      expect(snapshots.get(pageSnapshotKey(sourceId, 'people/timeline-fenced-example'))).toEqual(timelineSnap);

      // Incoming stale file carrying the un-struck withdrawn claim still matches the overlaid snapshot (no false drift).
      const staleFile = `---\ntitle: Alice\ntype: person\n---\n${fencedBody}\n\n<!-- timeline -->\n\n${plainTimeline}\n`;
      expect(await fileMatchesSnapshot(engine, 'people/fenced-example', staleFile, fencedSnap, 'people/fenced-example.md')).toBe(true);
      expect(await fileMatchesSnapshot(engine, 'people/fenced-example', `${staleFile}\nExtra edit.\n`, fencedSnap, 'people/fenced-example.md')).toBe(false);
    }
  }), 120_000);

  test('soft-deleted pages without prior derived_generations converge in one pass without replaying expired: [] no-ops, and segmented deleted pages expire cleanly', async () => {
    const dbArms: Array<string | undefined> = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
    for (const databaseUrl of dbArms) {
      await managedSource(databaseUrl, async ({ engine, sourceId, root, put }) => {
        await engine.setConfig('pages.segmented_storage', 'on');
        await put('people/valid-del-example', PERSON('Valid Del', FACTS_FENCE(ROW(1, 'Valid claim on deleted page'))));
        await put('people/fenceless-del-example', PERSON('Fenceless Del', 'No facts section here.\n'));
        await put('people/unread-del-example', PERSON('Unread Del', 'Seed body.\n'));
        // Inject repeated facts fence markers directly into compiled_truth (simulating pre-normalization legacy storage with no live generation).
        await engine.executeRaw(
          'UPDATE pages SET compiled_truth=$1 WHERE source_id=$2 AND slug=$3',
          [`# Unread Del\n\n${FACTS_FENCE(ROW(1, 'First fence'))}\n${FACTS_FENCE(ROW(2, 'Second duplicate fence'))}`, sourceId, 'people/unread-del-example'],
        );
        await engine.insertFacts( // gbrain-allow-direct-insert: legacy positioned rows without prior derived_generations
          [
            { fact: 'Legacy fenceless claim', kind: 'fact', source: 'chat', row_num: 1, source_markdown_slug: 'people/fenceless-del-example', visibility: 'world' },
            { fact: 'Legacy unread claim', kind: 'fact', source: 'chat', row_num: 1, source_markdown_slug: 'people/unread-del-example', visibility: 'world' },
          ],
          { source_id: sourceId },
        );

        // Build a real segmented page with a facts fence, then strip derived_generations to simulate a pre-generations segmented page.
        const segSlug = 'notes/segmented-del-example';
        mkdirSync(join(root, 'notes'), { recursive: true });
        const filler = 'Durable architectural notes for segmented storage.\n\n'.repeat(48_000);
        const segBody = `---\ntitle: Segmented Del\ntype: note\n---\n# Segmented Del\n\n${FACTS_FENCE(ROW(1, 'Segmented fence claim'))}\n${filler}`;
        const segFile = join(root, `${segSlug}.md`);
        writeFileSync(segFile, segBody);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        expect((await importManagedFile(engine, segFile, `${segSlug}.md`, { sourceId, noEmbed: true })).status).toBe('imported');
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const [segRow] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, segSlug]);
        expect(segRow?.body_storage).toBe('segmented');
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id=$1 AND owner_key=$2', [sourceId, `page:${segSlug}`]);
        await engine.insertFacts( // gbrain-allow-direct-insert: active fence fact on segmented page prior to soft-delete
          [{ fact: 'Segmented fence claim', kind: 'fact', source: 'chat', row_num: 1, source_markdown_slug: segSlug, visibility: 'world' }],
          { source_id: sourceId },
        );

        for (const slug of ['people/valid-del-example', 'people/fenceless-del-example', 'people/unread-del-example', segSlug]) {
          await engine.softDeletePage(slug, { sourceId });
        }
      }, async ({ engine, sourceId }) => {
        // Pass 1: valid inline & segmented pages expire cleanly; fenceless & unread record no_proof holds.
        await runExtractFacts(engine, { sourceId, slugs: [] });

        const activeCount = async (slug: string) => {
          const [r] = await engine.executeRaw<{ n: number }>(
            'SELECT count(*)::int AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL',
            [sourceId, slug],
          );
          return Number(r!.n);
        };
        expect(await activeCount('people/valid-del-example')).toBe(0);
        expect(await activeCount('notes/segmented-del-example')).toBe(0);
        expect(await activeCount('people/fenceless-del-example')).toBe(1);
        expect(await activeCount('people/unread-del-example')).toBe(1);

        const holds = await engine.executeRaw<{ owner_key: string; held_reason: string; writer: string }>(
          `SELECT owner_key, held_reason, held_context->>'writer' AS writer
             FROM derived_generations WHERE source_id=$1 AND kind='fact_fence' AND state='held' ORDER BY owner_key`,
          [sourceId],
        );
        expect(holds).toEqual([
          { owner_key: 'page:people/fenceless-del-example', held_reason: 'no_proof', writer: 'deleted_page' },
          { owner_key: 'page:people/unread-del-example', held_reason: 'no_proof', writer: 'deleted_page' },
        ]);

        // Pass 2: ZERO deleted-page snapshot reads and ZERO persistence_requests replays.
        // Pass 1 started the background writer, which polls that table by itself on a slow machine; a replay would start it again.
        await disposePersistenceConsumer(engine);
        let deletedSnapshotReads = 0;
        let persistenceRequestReads = 0;
        const origSnap = engine.readPageSnapshot;
        const origRaw = engine.executeRaw;
        engine.readPageSnapshot = async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (opts?.includeDeleted) deletedSnapshotReads++;
          return origSnap.call(this, slug, opts);
        } as BrainEngine['readPageSnapshot'];
        engine.executeRaw = async function <T,>(this: BrainEngine, sql: string, params?: unknown[]) {
          if (sql.includes('persistence_requests') && sql.includes('request_id')) persistenceRequestReads++;
          return origRaw.call(this, sql, params) as Promise<T[]>;
        } as BrainEngine['executeRaw'];
        try {
          await runExtractFacts(engine, { sourceId, slugs: [] });
          expect(deletedSnapshotReads).toBe(0);
          expect(persistenceRequestReads).toBe(0);

          // Pre-fix upgrade simulation: strip page_revision from held_context (as v0.60.857 rows look) and confirm still zero replay.
          await origRaw.call(engine, `UPDATE derived_generations SET held_context = held_context - 'page_revision' WHERE source_id=$1 AND state='held'`, [sourceId]);
          await runExtractFacts(engine, { sourceId, slugs: [] });
          expect(deletedSnapshotReads).toBe(0);
          expect(persistenceRequestReads).toBe(0);
        } finally {
          engine.readPageSnapshot = origSnap;
          engine.executeRaw = origRaw;
        }
      });
    }
  }, 180_000);

  test('deleted-page fact expiry strictly honors opts.signal cancellation in both managed and unmanaged modes', async () => {
    const dbArms: Array<string | undefined> = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
    for (const databaseUrl of dbArms) {
      await managedSource(databaseUrl, async ({ engine, sourceId, put }) => {
        for (const n of [1, 2, 3]) {
          const slug = `people/abort-del-${n}-example`;
          await put(slug, PERSON(`Abort ${n}`, FACTS_FENCE(ROW(1, `Claim ${n}`))));
          await engine.softDeletePage(slug, { sourceId });
        }
      }, async ({ engine, sourceId }) => {
        // Already-aborted signal performs zero expiry work.
        const aborted = new AbortController();
        aborted.abort();
        const r0 = await runExtractFacts(engine, { sourceId, slugs: [], signal: aborted.signal });
        expect(r0.factsExpiredForDeletedPages).toBe(0);

        // Mid-pass abort stops immediately after the first deleted page without processing the remaining two.
        const controller = new AbortController();
        let seen = 0;
        const origSnap = engine.readPageSnapshot;
        engine.readPageSnapshot = async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          const res = await origSnap.call(this, slug, opts);
          if (opts?.includeDeleted && slug.startsWith('people/abort-del-')) {
            seen++;
            if (seen === 1) controller.abort();
          }
          return res;
        } as BrainEngine['readPageSnapshot'];
        try {
          await runExtractFacts(engine, { sourceId, slugs: [], signal: controller.signal });
        } finally {
          engine.readPageSnapshot = origSnap;
        }
        expect(seen).toBe(1);
        const [remaining] = await engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM facts WHERE source_id=$1 AND source_markdown_slug LIKE 'people/abort-del-%' AND expired_at IS NULL`,
          [sourceId],
        );
        expect(Number(remaining!.n)).toBeGreaterThanOrEqual(2);
      });
    }
  }, 180_000);

  test('synthesize_concepts skips readPageSnapshot for unchanged and human-owned concepts while still restoring missing provenance', async () => withEnv(env, async () => {
    for (const { engine } of arms) {
      const sourceId = `synth-pref-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
      const atoms = [
        { slug: 'atoms/a1', title: 'A1', body: 'Observation one.', concept_refs: ['unchanged-alpha', 'unchanged-prov', 'human-beta', 'changed-gamma'] },
        { slug: 'atoms/a2', title: 'A2', body: 'Observation two.', concept_refs: ['unchanged-alpha', 'unchanged-prov', 'human-beta', 'changed-gamma'] },
      ];
      for (const a of atoms) {
        await engine.putPage(a.slug, { type: 'atom', title: a.title, compiled_truth: a.body, timeline: '' }, { sourceId });
      }
      await importFromContent(engine, 'concepts/human-beta', '---\ntype: concept\ntitle: Human Beta\n---\n\nHand-written concept.\n', { noEmbed: true, sourceId });

      // First run synthesizes unchanged-alpha, unchanged-prov, and changed-gamma (T3 deterministic, zero LLM calls).
      const first = await runPhaseSynthesizeConcepts(engine, { _atoms: atoms, sourceId });
      expect((first.details as Record<string, unknown>).concepts_written).toBe(3);

      // Modify atom input only for changed-gamma so unchanged-alpha & unchanged-prov stay unchanged.
      const nextAtoms = [
        { slug: 'atoms/a1', title: 'A1', body: 'Observation one.', concept_refs: ['unchanged-alpha', 'unchanged-prov', 'human-beta'] },
        { slug: 'atoms/a2', title: 'A2', body: 'Observation two.', concept_refs: ['unchanged-alpha', 'unchanged-prov', 'human-beta'] },
        { slug: 'atoms/a3', title: 'A3', body: 'Observation three.', concept_refs: ['changed-gamma'] },
        { slug: 'atoms/a4', title: 'A4', body: 'Observation four.', concept_refs: ['changed-gamma'] },
      ];
      for (const a of nextAtoms.slice(2)) {
        await engine.putPage(a.slug, { type: 'atom', title: a.title, compiled_truth: a.body, timeline: '' }, { sourceId });
      }

      // Drop provenance links only on unchanged-prov to verify #7548 provenance restoration still runs while unchanged-alpha skips readPageSnapshot completely.
      await engine.executeRaw(`DELETE FROM links WHERE link_source='concept-provenance' AND link_type='synthesized_from' AND from_page_id IN (SELECT id FROM pages WHERE source_id=$1 AND slug='concepts/unchanged-prov')`, [sourceId]);

      const snapshotCalls: string[] = [];
      const origSnap = engine.readPageSnapshot;
      engine.readPageSnapshot = async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
        snapshotCalls.push(slug);
        return origSnap.call(this, slug, opts);
      } as BrainEngine['readPageSnapshot'];
      try {
        const second = await runPhaseSynthesizeConcepts(engine, { _atoms: nextAtoms, sourceId });
        const details = second.details as Record<string, unknown>;
        expect(details.skipped_unchanged).toEqual(['concepts/unchanged-alpha', 'concepts/unchanged-prov']);
        expect(details.skipped_human_owned).toEqual(['concepts/human-beta']);
        expect(details.provenance_restored).toEqual(['concepts/unchanged-prov']);
        expect(details.concepts_written).toBe(1);
        expect(snapshotCalls).not.toContain('concepts/unchanged-alpha');
        expect(snapshotCalls).not.toContain('concepts/human-beta');
        expect(snapshotCalls).toContain('concepts/changed-gamma');
      } finally {
        engine.readPageSnapshot = origSnap;
      }
    }
  }), 120_000);

  test('#12835: retention purge skips cross-page O(persistence_requests) claim scan while redacting own slug requests, and owed/explicit batch pipelining fires #6884 shared journal sweep', async () => {
    const dbArms: Array<string | undefined> = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
    const FILLER = 2500;
    for (const databaseUrl of dbArms) {
      await managedSource(databaseUrl, async ({ engine, sourceId, put }) => {
        // Keep enough live pages so the bulk-purge safety breaker stays closed.
        for (let i = 0; i < 10; i++) await put(`notes/live-keep-${i}`, PERSON(`Keep ${i}`, 'Live page.\n'));
        for (const kind of ['ret', 'owed'] as const) {
          for (let i = 1; i <= 4; i++) {
            const slug = `notes/purge-${kind}-${i}-example`;
            const claim = `Purge ${kind} claim ${i} token-${randomUUID().slice(0, 8)}`;
            await put(slug, PERSON(`Purge ${kind} ${i}`, FACTS_FENCE(ROW(1, claim))));
            await put(`notes/carrier-${kind}-${i}-example`, PERSON(`Carrier ${kind} ${i}`, `Mentions: ${claim}.\n`));
          }
        }
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await runExtractFacts(engine, { sourceId });
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');

        for (const kind of ['ret', 'owed'] as const) {
          for (let i = 1; i <= 4; i++) {
            const slug = `notes/purge-${kind}-${i}-example`;
            await engine.softDeletePage(slug, { sourceId });
          }
        }
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id=$1 AND deleted_at IS NOT NULL`, [sourceId]);
        // Seed terminal filler rows in persistence_requests to make full-journal scans clearly measurable.
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,state,intent_bytes,terminal_reservation,completed_at)
           SELECT 'local_cli','seed-12835',gen_random_uuid(),'put_page',$1,(SELECT incarnation FROM sources WHERE id=$1),'filler/row-'||g,'d',
             jsonb_build_object('content','filler body '||g),'{}'::jsonb,'committed',0,0,now()
           FROM generate_series(1,$2::int) g`,
          [sourceId, FILLER],
        );
      }, async ({ engine, sourceId }) => {
        // Phase A: Retention expiry (retention: true) on 4 claim-bearing pages skips cross-page claim scan (scanned = 0)
        // while still redacting each expired page's own slug-indexed persistence_requests rows.
        const retRes = await purgeDeletedPagesCoordinated(engine, 72, {
          allowBulkPurge: true,
          only: page => page.slug.startsWith('notes/purge-ret-'),
        });
        expect(retRes.count).toBe(4);
        expect(retRes.failed).toBe(0);
        const retPurgeRows = await engine.executeRaw<{ slug: string; outcome: { journal_sweep?: { scanned: number; complete: boolean }; retention?: boolean } }>(
          `SELECT slug, outcome FROM persistence_requests
             WHERE source_id=$1 AND operation='delete_page' AND intent->>'purge'='true' AND slug LIKE 'notes/purge-ret-%'
             ORDER BY sequence`,
          [sourceId],
        );
        expect(retPurgeRows).toHaveLength(4);
        for (const r of retPurgeRows) {
          expect(r.outcome.retention).toBe(true);
          expect(r.outcome.journal_sweep?.scanned).toBe(0);
          expect(r.outcome.journal_sweep?.complete).toBe(true);
        }
        // Own put_page intents of the retention-expired pages were redacted via slug-indexed cleanup.
        const unredactedOwn = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM persistence_requests
             WHERE source_id=$1 AND operation='put_page' AND slug LIKE 'notes/purge-ret-%' AND intent IS NOT NULL`,
          [sourceId],
        );
        expect(unredactedOwn).toEqual([]);

        // Phase B: Owed (non-retention) purges submitted through purgeDeletedPagesCoordinated pre-enqueue the wave
        // so #6884's shared journal sweep covers all 4 pages in one scan AND redacts every cross-page carrier.
        const owedPages = await engine.executeRaw<{ id: number; slug: string }>(
          `SELECT id, slug FROM pages WHERE source_id=$1 AND slug LIKE 'notes/purge-owed-%' ORDER BY slug`,
          [sourceId],
        );
        expect(owedPages).toHaveLength(4);
        for (const p of owedPages) await recordOwedPurge(engine, Number(p.id), randomUUID());

        const owedRes = await purgeDeletedPagesCoordinated(engine, 72, {
          allowBulkPurge: true,
          only: page => page.slug.startsWith('notes/purge-owed-'),
        });
        expect(owedRes.count).toBe(4);
        expect(owedRes.failed).toBe(0);
        const owedPurgeRows = await engine.executeRaw<{ slug: string; outcome: { journal_sweep?: { scanned: number; ceiling: string | null; watermark: string | null; batch: number; complete: boolean }; retention?: boolean } }>(
          `SELECT slug, outcome FROM persistence_requests
             WHERE source_id=$1 AND operation='delete_page' AND intent->>'purge'='true' AND slug LIKE 'notes/purge-owed-%'
             ORDER BY sequence`,
          [sourceId],
        );
        expect(owedPurgeRows).toHaveLength(4);
        const leader = owedPurgeRows[0]!.outcome.journal_sweep!;
        expect(leader.batch).toBe(4);
        expect(leader.watermark).toBeNull();
        expect(leader.scanned).toBeGreaterThanOrEqual(FILLER);
        expect(leader.complete).toBe(true);
        for (const member of owedPurgeRows.slice(1)) {
          const sweep = member.outcome.journal_sweep!;
          expect(sweep.batch).toBe(4);
          expect(sweep.watermark).toBe(leader.ceiling);
          expect(sweep.scanned).toBeLessThan(50);
          expect(sweep.complete).toBe(true);
        }
        // Every cross-page carrier request carrying an owed-purged claim was fully redacted.
        const unredactedCarriers = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM persistence_requests
             WHERE source_id=$1 AND operation='put_page' AND slug LIKE 'notes/carrier-owed-%' AND intent IS NOT NULL`,
          [sourceId],
        );
        expect(unredactedCarriers).toEqual([]);
      });
    }
  }, 240_000);

  test('unmanaged expireDeleted honors opts.signal and opts.drain.budgetMs, and managed honors drain.budgetMs', async () => withEnv(env, async () => {
    for (const { engine } of arms) {
      const sourceId = `unmanaged-abort-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
      const slugs = ['people/unmanaged-del-1', 'people/unmanaged-del-2', 'people/unmanaged-del-3'];
      for (const slug of slugs) {
        await importFromContent(engine, slug, PERSON(slug, FACTS_FENCE(ROW(1, `Claim for ${slug}`))), { noEmbed: true, sourceId });
      }
      await runExtractFacts(engine, { sourceId });
      for (const slug of slugs) await engine.softDeletePage(slug, { sourceId });

      // 1) Pre-aborted signal expires 0 facts in unmanaged mode.
      const preAborted = new AbortController();
      preAborted.abort();
      const r1 = await runExtractFacts(engine, { sourceId, signal: preAborted.signal });
      expect(r1.factsExpiredForDeletedPages).toBe(0);

      // 2) Exhausted drain budget expires 0 facts in unmanaged mode.
      const r2 = await runExtractFacts(engine, { sourceId, drain: { budgetMs: -1, pageLimit: 10 } });
      expect(r2.factsExpiredForDeletedPages).toBe(0);

      // 3) Mid-loop abort stops after the first deleted page expires.
      const midAbort = new AbortController();
      const origExpire = engine.expireFactsByIds;
      engine.expireFactsByIds = async function (this: BrainEngine, sid: string, ids: number[]) {
        const res = await origExpire.call(this, sid, ids);
        midAbort.abort();
        return res;
      } as BrainEngine['expireFactsByIds'];
      try {
        const r3 = await runExtractFacts(engine, { sourceId, signal: midAbort.signal });
        expect(r3.factsExpiredForDeletedPages).toBe(1);
      } finally {
        engine.expireFactsByIds = origExpire;
      }
      const remaining = await engine.executeRaw<{ count: number }>(
        `SELECT count(*)::int AS count FROM facts WHERE source_id=$1 AND row_num IS NOT NULL AND expired_at IS NULL`,
        [sourceId],
      );
      expect(Number(remaining[0]?.count ?? 0)).toBe(2);
    }
  }), 120_000);

  test('restore+re-delete clears page_revision no_proof hold, pre-fix segmented no_proof hold upgrades and converges, and live generation restore expires without revision bump', async () => {
    await managedSource(undefined, async ({ engine, sourceId, put }) => {
      await put('people/restore-del-example', PERSON('Restore Del', 'No facts fence initially.\n'));
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, notability, confidence, source)
         VALUES ($1, 'people/restore-del-example', 'people/restore-del-example', 1, 'Legacy unfenced claim', 'fact', 'world', 'medium', 0.9, 'test')`,
        [sourceId],
      );
      await engine.softDeletePage('people/restore-del-example', { sourceId });

      // Fenceless segmented deleted page with a pre-fix no_proof hold (held_context.read = 'segmented').
      const bigProse = 'segmented prose line without any facts fence\n'.repeat(60_000);
      await put('notes/seg-fenceless-example', PERSON('Seg Fenceless', bigProse));
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, notability, confidence, source)
         VALUES ($1, 'notes/seg-fenceless-example', 'notes/seg-fenceless-example', 1, 'Legacy segmented unfenced claim', 'fact', 'world', 'medium', 0.9, 'test')`,
        [sourceId],
      );
      await engine.softDeletePage('notes/seg-fenceless-example', { sourceId });
      const [segRow] = await engine.executeRaw<{ rev: string }>(
        `SELECT knowledge_revision::text AS rev FROM pages WHERE source_id=$1 AND slug='notes/seg-fenceless-example'`,
        [sourceId],
      );
      await engine.executeRaw(
        `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash, held_reason, held_context)
         VALUES ($1, 'fact_fence', 'page:notes/seg-fenceless-example', 1, 'held', 'test-seg-hold', 'test-hash', 'no_proof',
                 jsonb_build_object('writer', 'deleted_page', 'read', 'segmented', 'rows', 1, 'page_revision', $2::text))`,
        [sourceId, segRow!.rev],
      );

      // Page whose live fact_fence generation is restored without bumping knowledge_revision.
      await put('people/gen-restore-example', PERSON('Gen Restore', 'No facts fence.\n'));
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, notability, confidence, source)
         VALUES ($1, 'people/gen-restore-example', 'people/gen-restore-example', 1, 'Gen-restored claim', 'fact', 'world', 'medium', 0.9, 'test')`,
        [sourceId],
      );
      await engine.softDeletePage('people/gen-restore-example', { sourceId });
    }, async ({ engine, sourceId }) => {
      // Pass 1:
      // - people/restore-del-example records no_proof hold with page_revision.
      // - notes/seg-fenceless-example retries once (pre-fix read='segmented') and updates held_context.read -> 'absent'.
      // - people/gen-restore-example records no_proof hold and commits expired: [].
      await runExtractFacts(engine, { sourceId });

      const [segHold] = await engine.executeRaw<{ read: string }>(
        `SELECT held_context->>'read' AS read FROM derived_generations
           WHERE source_id=$1 AND kind='fact_fence' AND owner_key='page:notes/seg-fenceless-example' AND state='held'`,
        [sourceId],
      );
      expect(segHold?.read).toBe('absent');

      // Pass 2: all three held pages skip with 0 deleted snapshot reads.
      const readSlugs2: string[] = [];
      const origSnap = engine.readPageSnapshot;
      engine.readPageSnapshot = async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
        if (opts?.includeDeleted) readSlugs2.push(slug);
        return origSnap.call(this, slug, opts);
      } as BrainEngine['readPageSnapshot'];
      try {
        await runExtractFacts(engine, { sourceId });
      } finally {
        engine.readPageSnapshot = origSnap;
      }
      expect(readSlugs2).toEqual([]);

      // (a) Restore people/restore-del-example through the coordinator, add a facts fence (bumping knowledge_revision), and soft-delete again -> expires cleanly.
      const mCtx = { engine, config: { engine: engine.kind, embedding_disabled: true } as never, remote: false, sourceId, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
      const delSnap = (await engine.readPageSnapshot('people/restore-del-example', { sourceId, includeDeleted: true }))!;
      await submitPageMutation(mCtx, { operation: 'restore_page', params: { slug: 'people/restore-del-example', source_id: sourceId, expected_revision: delSnap.revision, request_id: randomUUID() } });
      const liveSnap = (await engine.readPageSnapshot('people/restore-del-example', { sourceId }))!;
      await submitPageMutation(mCtx, { operation: 'put_page', params: { slug: 'people/restore-del-example', source_id: sourceId, content: PERSON('Restore Del', FACTS_FENCE(ROW(1, 'Legacy unfenced claim'))), expected_revision: liveSnap.revision, request_id: randomUUID() } });
      const fencedSnap = (await engine.readPageSnapshot('people/restore-del-example', { sourceId }))!;
      await submitPageMutation(mCtx, { operation: 'delete_page', params: { slug: 'people/restore-del-example', source_id: sourceId, expected_revision: fencedSnap.revision, request_id: randomUUID() } });

      // (b) Insert a live fact_fence generation for people/gen-restore-example WITHOUT bumping knowledge_revision -> expires cleanly!
      await engine.executeRaw(
        `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
         VALUES ($1, 'fact_fence', 'page:people/gen-restore-example', 2, 'live', 'test-live-restore', 'test-hash')`,
        [sourceId],
      );

      const pass3 = await runExtractFacts(engine, { sourceId });
      expect(pass3.factsExpiredForDeletedPages).toBe(2);
      const stillActive = await engine.executeRaw<{ slug: string }>(
        `SELECT source_markdown_slug AS slug FROM facts
           WHERE source_id=$1 AND source_markdown_slug IN ('people/restore-del-example', 'people/gen-restore-example') AND expired_at IS NULL`,
        [sourceId],
      );
      expect(stillActive).toEqual([]);
    });
  }, 120_000);

  test('#12835 mid-wave owed deferral: terminal failure on a trailing wave member is reported as failed and deferral pins the wave tail', async () => {
    await managedSource(undefined, async ({ engine, sourceId, put }) => {
      for (let i = 0; i < 8; i++) await put(`notes/live-defer-${i}`, PERSON(`Live ${i}`, 'Live page.\n'));
      for (const s of ['notes/wave-a', 'notes/wave-b', 'notes/wave-c']) {
        await put(s, PERSON(s, FACTS_FENCE(ROW(1, `Claim for ${s}`))));
        await engine.softDeletePage(s, { sourceId });
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id=$1 AND deleted_at IS NOT NULL`, [sourceId]);
    }, async ({ engine, sourceId }) => {
      const owedPages = await engine.executeRaw<{ id: number; slug: string }>(
        `SELECT id, slug FROM pages WHERE source_id=$1 AND slug LIKE 'notes/wave-%' ORDER BY slug`,
        [sourceId],
      );
      expect(owedPages).toHaveLength(3);
      for (const p of owedPages) await recordOwedPurge(engine, Number(p.id), randomUUID());

      // Hold the source worktree lock so admitted wave requests stay queued, and mark wave-b terminally failed before wave-a times out.
      __setMaintenanceWriteWaitForTests(350);
      const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 10_000))!;
      const timer = setInterval(() => {
        void engine.executeRaw(
          `UPDATE persistence_requests SET state='failed', error_code='storage_error', error_message='injected trailing failure', completed_at=now()
             WHERE source_id=$1 AND operation='delete_page' AND slug='notes/wave-b' AND state IN ('queued', 'claimed')`,
          [sourceId],
        ).catch(() => {});
      }, 25);
      try {
        const res = await purgeDeletedPagesCoordinated(engine, 72, {
          allowBulkPurge: true,
          only: page => page.slug.startsWith('notes/wave-'),
        });
        expect(res.failed).toBe(1);
        expect(res.error?.code).toBe('managed_purge_failed');
        expect(res.write_deferred).toBe(2);
        expect(res.blocked.some(b => b.slug === 'notes/wave-b' && b.code === 'storage_error')).toBe(true);
        expect(res.blocked.some(b => b.slug === 'notes/wave-a' && b.code === DREAM_WRITE_DEFERRED_CODE)).toBe(true);
        expect(res.blocked.some(b => b.slug === 'notes/wave-c' && b.code === DREAM_WRITE_DEFERRED_CODE)).toBe(true);
        const deferrals = await readDreamWriteDeferrals(engine);
        expect(deferrals).toHaveLength(1);
        expect(deferrals[0]!.subject).toBe(`${sourceId}/notes/wave-c`);
        expect(deferrals[0]!.companions?.map(c => c.subject)).toEqual([`${sourceId}/notes/wave-a`]);
        // First: mark wave-c (tail) committed while wave-a (companion) is still queued -> reconcile must stay HELD and promote wave-a!
        await engine.executeRaw(
          `UPDATE persistence_requests SET state='committed', completed_at=now()
             WHERE source_id=$1 AND operation='delete_page' AND slug='notes/wave-c'`,
          [sourceId],
        );
        const midRec = await reconcileDreamWriteDeferrals(engine, 'purge');
        expect(midRec.held).toHaveLength(1);
        expect(midRec.committed).toHaveLength(0);
        expect(midRec.held[0]!.subject).toBe(`${sourceId}/notes/wave-a`);
        expect(midRec.held[0]!.replays).toBe(1);
        // Next: wave-a fails terminally -> next purge run must reconcile and surface wave-a's failure!
        await engine.executeRaw(
          `UPDATE persistence_requests SET state='failed', error_code='storage_error', error_message='companion late failure', completed_at=now()
             WHERE source_id=$1 AND operation='delete_page' AND slug='notes/wave-a'`,
          [sourceId],
        );
        clearInterval(timer);
        await lock.release();
        const res2 = await purgeDeletedPagesCoordinated(engine, 72, {
          allowBulkPurge: true,
          only: page => page.slug === 'notes/wave-a',
        });
        expect(res2.failed).toBe(1);
        expect(res2.error?.code).toBe('managed_purge_failed');
        expect(res2.blocked.some(b => b.slug === 'notes/wave-a' && b.code === 'storage_error')).toBe(true);
        expect(await readDreamWriteDeferrals(engine)).toEqual([]);
      } finally {
        clearInterval(timer);
        __setMaintenanceWriteWaitForTests(null);
        await lock.release().catch(() => {});
      }
    });
  }, 120_000);

  test('Addendum #2: explicit opts.slugs reconciles before deleted-page expiry, deletedPageBudgetMs bounds expiry, and slugs:[] still expires', async () => withEnv(env, async () => {
    for (const { engine } of arms) {
      const sourceId = `add2-order-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
      await importFromContent(engine, 'people/live-target', PERSON('Live Target', FACTS_FENCE(ROW(1, 'Live claim 1'))), { noEmbed: true, sourceId });
      await importFromContent(engine, 'people/deleted-backlog', PERSON('Deleted Backlog', FACTS_FENCE(ROW(1, 'Stale deleted claim'))), { noEmbed: true, sourceId });
      await runExtractFacts(engine, { sourceId, slugs: ['people/deleted-backlog'] });
      await engine.softDeletePage('people/deleted-backlog', { sourceId });

      // 1) deletedPageBudgetMs: 0 reconciles explicit live slug while skipping deleted-page expiry.
      const rZero = await runExtractFacts(engine, { sourceId, slugs: ['people/live-target'], deletedPageBudgetMs: 0 });
      expect(rZero.factsInserted).toBe(1);
      expect(rZero.factsExpiredForDeletedPages).toBe(0);

      // 2) With explicit non-empty slugs, live-page reconciliation runs BEFORE deleted-page expiry.
      const events: string[] = [];
      const origGet = engine.getPage;
      const origExpire = engine.expireFactsByIds;
      engine.getPage = async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['getPage']>[1]) {
        if (slug === 'people/live-target') events.push('reconcile-live');
        return origGet.call(this, slug, opts);
      } as BrainEngine['getPage'];
      engine.expireFactsByIds = async function (this: BrainEngine, sid: string, ids: number[]) {
        events.push('expire-deleted');
        return origExpire.call(this, sid, ids);
      } as BrainEngine['expireFactsByIds'];
      try {
        const rOrder = await runExtractFacts(engine, { sourceId, slugs: ['people/live-target'], deletedPageBudgetMs: 5_000 });
        expect(rOrder.factsExpiredForDeletedPages).toBe(1);
      } finally {
        engine.getPage = origGet;
        engine.expireFactsByIds = origExpire;
      }
      expect(events.indexOf('reconcile-live')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('expire-deleted')).toBeGreaterThan(events.indexOf('reconcile-live'));

      // 3) Empty explicit slugs: [] still expires deleted-page facts (preserving incremental no-op callers).
      await importFromContent(engine, 'people/deleted-empty-slugs', PERSON('Deleted Empty', FACTS_FENCE(ROW(1, 'Empty slugs claim'))), { noEmbed: true, sourceId });
      await runExtractFacts(engine, { sourceId, slugs: ['people/deleted-empty-slugs'] });
      await engine.softDeletePage('people/deleted-empty-slugs', { sourceId });
      const rEmpty = await runExtractFacts(engine, { sourceId, slugs: [] });
      expect(rEmpty.factsExpiredForDeletedPages).toBe(1);

      // 4) runMaintenanceSweep Pass 1 passes positive ms deletedPageBudgetMs (not [0,1] fraction) so deleted-page facts expire.
      await importFromContent(engine, 'people/sweep-deleted-target', PERSON('Sweep Deleted', FACTS_FENCE(ROW(1, 'Sweep deleted claim'))), { noEmbed: true, sourceId });
      await runExtractFacts(engine, { sourceId, slugs: ['people/sweep-deleted-target'] });
      await engine.softDeletePage('people/sweep-deleted-target', { sourceId });
      await runMaintenanceSweep(engine, { sourceId, budgetMs: 10_000, corpus: false });
      const activeSweepDel = await engine.executeRaw<{ count: number }>(
        `SELECT count(*)::int AS count FROM facts WHERE source_id=$1 AND source_markdown_slug='people/sweep-deleted-target' AND expired_at IS NULL`,
        [sourceId],
      );
      expect(Number(activeSweepDel[0]?.count ?? 0)).toBe(0);

      // 5) OpenClaw slim segmented materializer redacts subject='*' withdrawn claims carried on snapshot.globalWithdrawals.
      const bigText = 'openclaw segmented prose filler line\n'.repeat(60_000);
      const secretClaim = 'OpenClaw slim segmented globally withdrawn claim';
      await importFromContent(engine, 'notes/openclaw-seg-withdraw', PERSON('OpenClaw Seg', bigText + '\n' + FACTS_FENCE(ROW(1, secretClaim))), { noEmbed: true, sourceId });
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at) VALUES ($1, 'world', '*', $2, now())`,
        [sourceId, claimHash(secretClaim.toLowerCase())],
      );
      const rawSegSnap = (await readPageSnapshot(engine.executeRaw.bind(engine), 'notes/openclaw-seg-withdraw', { sourceId }))!;
      expect(rawSegSnap.page.body_storage).toBe('segmented');
      expect(rawSegSnap.globalWithdrawals?.count).toBe(1);
      const mat = await openclawMaterializedSnapshot(engine, rawSegSnap);
      expect(mat?.page.compiled_truth ?? '').toContain(`~~${secretClaim}~~`);
    }
  }), 120_000);

  test('Addendum #2: AbortSignal and deletedPageBudgetMs propagate into waitForWrite and wake stalled managed expiry promptly without poisoning live waits', async () => {
    await managedSource(undefined, async ({ engine, sourceId, put }) => {
      await put('people/stalled-del', PERSON('Stalled Del', FACTS_FENCE(ROW(1, 'Stalled claim'))));
      await put('people/stalled-del-2', PERSON('Stalled Del 2', FACTS_FENCE(ROW(1, 'Stalled claim 2'))));
      await put('people/live-after-abort', PERSON('Live After Abort', FACTS_FENCE(ROW(1, 'Live claim survives deleted budget abort'))));
      await runExtractFacts(engine, { sourceId, slugs: ['people/stalled-del', 'people/stalled-del-2'] });
      await engine.softDeletePage('people/stalled-del', { sourceId });
      await engine.softDeletePage('people/stalled-del-2', { sourceId });
      // Ensure people/live-after-abort needs a real managed publishFenceReconcile write in the same full walk.
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug = 'people/live-after-abort'`, [sourceId]);
    }, async ({ engine, sourceId }) => {
      const insertBlocker = async (id: string) => {
        await engine.executeRaw(
          `INSERT INTO persistence_requests
             (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, intent, authority, intent_bytes, terminal_reservation, state, claim_expires_at)
           SELECT 'local_cli', 'test-lane-blocker', $1::uuid, 'put_page', $2, s.incarnation, 'people/stalled-del', 'blocker-digest', '{}'::jsonb, '{}'::jsonb, 2, 0,
                  'running', now() + interval '5 minutes'
           FROM sources s WHERE s.id = $2`,
          [id, sourceId],
        );
      };
      const blockerId = randomUUID();
      await insertBlocker(blockerId);
      __setMaintenanceWriteWaitForTests(15_000);
      try {
        // (a) Direct caller AbortSignal wakes the inner waitForWrite promptly (well under the 15s wait).
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 200);
        const startedSignal = Date.now();
        try {
          const rSignal = await runExtractFacts(engine, { sourceId, signal: ac.signal });
          expect(rSignal.factsExpiredForDeletedPages).toBe(0);
          expect(Date.now() - startedSignal).toBeLessThan(8_000);
        } finally {
          clearTimeout(timer);
        }

        // (b) deletedPageBudgetMs wakes the inner waitForWrite promptly AND does NOT poison authority.wait
        // for subsequent live-page reconciles in the same full walk.
        // Release the synthetic blocker once live-page reconciliation starts (outside any tx on engine).
        let cleared = false;
        const origGetPage = engine.getPage;
        engine.getPage = async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['getPage']>[1]) {
          if (!cleared && this === engine && slug === 'people/live-after-abort') {
            cleared = true;
            await engine.executeRaw(`DELETE FROM persistence_requests WHERE request_id = $1::uuid`, [blockerId]);
          }
          return origGetPage.call(this, slug, opts);
        } as BrainEngine['getPage'];
        const startedBudget = Date.now();
        try {
          const rBudget = await runExtractFacts(engine, { sourceId, deletedPageBudgetMs: 250 });
          expect(rBudget.factsExpiredForDeletedPages).toBe(0);
          expect(rBudget.factsInserted).toBe(1);
          expect(Date.now() - startedBudget).toBeLessThan(8_000);
        } finally {
          engine.getPage = origGetPage;
        }
      } finally {
        __setMaintenanceWriteWaitForTests(null);
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE request_id = $1::uuid`, [blockerId]);
      }
    });
  }, 120_000);
});
