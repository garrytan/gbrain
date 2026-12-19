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
});
