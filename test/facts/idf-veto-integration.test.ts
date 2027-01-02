/**
 * sb2-02 Step 1 (GST-5459) integration tests across PGLite, Postgres
 * (`testBackends()`), and managed persistence:
 *   - Unmanaged `backstop.ts` drop protection, switch modes, and defensive visibility filter.
 *   - Managed `facts-prepare.ts` drop protection + OCC `validate(tx)`.
 *   - Capture-lane `writeback_dedup` heartbeat `dedup_vetoed` + `excludeMemberPages`.
 *   - Untouched boundaries: manual `remember` same-kind supersession (B1),
 *     different-kind silent drop protection (B1), entity dedupe (`near-name.ts`),
 *     and post-`forget` recall (`similar-active.ts`).
 *
 * Zero real provider calls (stubbed chat/embed transports); generic placeholders only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import {
  __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway, type ChatResult,
} from '../../src/core/ai/gateway.ts';
import { runFactsBackstop, type FactsBackstopCtx } from '../../src/core/facts/backstop.ts';
import { applyCaptureDedup, findNearDuplicate } from '../../src/core/facts/capture-dedup.ts';
import { samePageRewording } from '../../src/core/facts/same-page-shadow.ts';
import { writeSingleFact } from '../../src/core/facts/write-single.ts';
import { decideSingleFact } from '../../src/core/facts/single-prepare.ts';
import { similarActiveAfterForget } from '../../src/core/facts/similar-active.ts';
import { classifyNearName } from '../../src/core/entities/near-name.ts';
import { readHeartbeatTail } from '../../src/core/context/hook-heartbeat.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';

const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-large';
const THRESHOLDS = JSON.stringify({ [`${MODEL}@${DIMS}`]: 0.95 });
const ENTITY = 'companies/acme-example';
const BODY = 'Synthetic meeting note longer than eighty characters to pass backstop eligibility checks. '.repeat(2);

function unitVec(cos: number, baseAxis = 0, orthoAxis = baseAxis + 1): number[] {
  const v = new Array<number>(DIMS).fill(0);
  v[baseAxis] = cos;
  v[orthoAxis] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return v;
}

function stubChatAndEmbed(fact: string, vec: number[], entity = ENTITY) {
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({ facts: [{ fact, kind: 'fact', entity, confidence: 1, notability: 'high' }] }),
    blocks: [],
    stopReason: 'end',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'test:stub',
    providerId: 'test',
  }));
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
    embeddings: values.map(() => vec),
  })) as never);
}

for (const backend of testBackends()) {
  describe(`${backend}: sb2-02 Step 1 unmanaged extraction, capture heartbeat, and untouched boundaries`, () => {
    let engine: BrainEngine;

    beforeAll(async () => {
      configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
    }, 180_000);

    afterAll(async () => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      await engine.executeRaw("DELETE FROM config WHERE key IN ('facts.dedup_veto', 'facts.supersession_thresholds')").catch(() => {});
      resetGateway();
      await engine.disconnect();
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw("DELETE FROM config WHERE key = 'facts.dedup_veto'");
      await engine.setConfig('facts.supersession_thresholds', THRESHOLDS);
      await engine.putPage(ENTITY, {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: 'Acme Example builds harbor tools.',
        timeline: '',
        frontmatter: {},
      });
    });

    afterEach(() => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
    });

    async function extract(slug: string, fact: string, vec: number[], visibility: 'world' | 'private' = 'world') {
      stubChatAndEmbed(fact, vec);
      const ctx: FactsBackstopCtx = {
        engine,
        sourceId: 'default',
        sessionId: `sync:${slug}`,
        source: 'sync:import',
        mode: 'inline',
        visibility,
      };
      const res = await runFactsBackstop({ slug, type: 'meeting', compiled_truth: BODY, frontmatter: {} }, ctx);
      if (res.mode !== 'inline') throw new Error(`expected inline backstop result, got ${res.mode}`);
      return res;
    }

    test('unmanaged backstop preserves diverging identifiers, versions, signed numbers, operators, and proper nouns and rewordings at cosine 0.96 while still deduplicating the same text', async () => {
      const pairs: Array<[string, string, string]> = [
        ['identifier', 'Service calls acme-api', 'Service calls acme-plugin'],
        ['case-path', 'Build reads src/App/Config.ts at boot', 'Build loads src/app/config.ts at boot'],
        ['version', 'Runtime uses v7.1', 'Runtime uses v6.1'],
        ['signed-number', 'Temp dropped to -5 C', 'Temp reached 5 C'],
        // Differently worded so it enters cosine similarity (identical wording differing only in >/< is C1 post-Part-9).
        ['operator', 'Policy requires retries > 0', 'Config enforces retries < 0'],
        ['proper-noun', 'The office moved to Lisbon', 'The office moved to Porto'],
      ];
      let base = 0;
      for (const [name, first, second] of pairs) {
        await engine.executeRaw('DELETE FROM facts');
        const r1 = await extract(`meetings/${name}-1`, first, unitVec(1, base, base + 1));
        const r2 = await extract(`meetings/${name}-2`, second, unitVec(0.96, base, base + 1));
        base += 2;
        expect({ name, r1: [r1.inserted, r1.duplicate, r1.dedup_vetoed ?? 0], r2: [r2.inserted, r2.duplicate, r2.dedup_vetoed ?? 0] })
          .toEqual({ name, r1: [1, 0, 0], r2: [1, 0, 1] });
      }

      // The same text still deduplicates cleanly at cosine 0.96 with zero vetoes; a rewording is kept and counted (#13216).
      await engine.executeRaw('DELETE FROM facts');
      const p1 = await extract('meetings/para-1', 'acme ships on Fridays', unitVec(1, 20, 21));
      // The same text with a space at the end, which the exact-text lookup does not strip.
      await engine.executeRaw('DELETE FROM facts');
      await engine.insertFact({ fact: 'acme ships on Fridays\u00a0', kind: 'fact', entity_slug: ENTITY, visibility: 'world', source: 'sync:import',
        embedding: Float32Array.from(unitVec(1, 20, 21)), embedding_model: MODEL }, { source_id: 'default' });
      const p2 = await extract('meetings/para-2', 'acme ships on Fridays', unitVec(0.96, 20, 21));
      const p3 = await extract('meetings/para-3', 'acme releases every Friday', unitVec(0.96, 20, 21));
      expect([p1.inserted, p1.duplicate, p1.dedup_vetoed ?? 0]).toEqual([1, 0, 0]);
      expect([p2.inserted, p2.duplicate, p2.dedup_vetoed ?? 0]).toEqual([0, 1, 0]);
      expect([p3.inserted, p3.duplicate, p3.dedup_vetoed ?? 0]).toEqual([1, 0, 1]);

      // Setting facts.dedup_veto=shadow drops like legacy while reporting dedup_vetoed=1.
      await engine.executeRaw('DELETE FROM facts');
      await engine.setConfig('facts.dedup_veto', 'shadow');
      await extract('meetings/shadow-1', 'Temp dropped to -5 C', unitVec(1, 22, 23));
      const shadow2 = await extract('meetings/shadow-2', 'Temp reached 5 C', unitVec(0.96, 22, 23));
      expect([shadow2.inserted, shadow2.duplicate, shadow2.dedup_vetoed]).toEqual([0, 1, 1]);

      // Setting facts.dedup_veto=off restores pre-Step-1 drop behavior with zero veto count.
      await engine.executeRaw('DELETE FROM facts');
      await engine.setConfig('facts.dedup_veto', 'off');
      await extract('meetings/off-1', 'Service calls acme-api', unitVec(1, 24, 25));
      const off2 = await extract('meetings/off-2', 'Service calls acme-plugin', unitVec(0.96, 24, 25));
      expect([off2.inserted, off2.duplicate, off2.dedup_vetoed]).toEqual([0, 1, undefined]);
    });

    test('descending candidate walk: veto on top-1 (0.99) still matches genuine lower-ranked duplicate (0.98) in both decideSingleFact and backstop', async () => {
      const apiRow = await engine.insertFact({
        fact: 'Service calls acme-api every hour\u00a0', // the same text, past the exact-text lookup
        kind: 'fact',
        entity_slug: ENTITY,
        visibility: 'world',
        source: 'sync:import',
        embedding: Float32Array.from(unitVec(0.98, 40, 41)),
        embedding_model: MODEL,
      }, { source_id: 'default' });
      await engine.insertFact({
        fact: 'Service calls acme-plugin every hour',
        kind: 'fact',
        entity_slug: ENTITY,
        visibility: 'world',
        source: 'sync:import',
        embedding: Float32Array.from(unitVec(0.99, 40, 41)),
        embedding_model: MODEL,
      }, { source_id: 'default' });

      // decideSingleFact with dropOnly=true skips vetoed 0.99 acme-plugin and matches 0.98 acme-api.
      const vetoCalls: string[] = [];
      const single = await decideSingleFact(
        engine,
        'default',
        { fact: 'Service calls acme-api every hour', kind: 'fact', visibility: 'world', entity_slug: ENTITY },
        Float32Array.from(unitVec(1, 40, 41)),
        MODEL,
        'sync:import',
        { dropOnly: true, onVeto: v => vetoCalls.push(v.reason ?? '') },
      );
      expect(single.status).toBe('superseded');
      expect(single.candidate?.id).toBe(apiRow.id);
      expect(vetoCalls).toEqual([]);

      // Unmanaged backstop also skips vetoed 0.99 acme-plugin and deduplicates against 0.98 acme-api.
      const bs = await extract('meetings/walk-k', 'Service calls acme-api every hour', unitVec(1, 40, 41));
      expect(bs.inserted).toBe(0);
      expect(bs.duplicate).toBe(1);
      expect(bs.fact_ids).toEqual([apiRow.id]);
      expect(bs.dedup_vetoed).toBeUndefined();

      // Manual remember (dropOnly omitted): veto on different-kind top-1 must NOT supersede a runner-up same-kind row,
      // and capture lanes (hook:writeback) must never drop or fire spurious explicit-lane veto callbacks.
      await engine.executeRaw('DELETE FROM facts');
      await engine.insertFact({
        fact: 'Service calls acme-cli',
        kind: 'preference',
        entity_slug: ENTITY,
        visibility: 'world',
        source: 'user-manual',
        embedding: Float32Array.from(unitVec(0.99, 44, 45)),
        embedding_model: MODEL,
      }, { source_id: 'default' });
      await engine.insertFact({
        fact: 'Service calls acme-sdk',
        kind: 'fact',
        entity_slug: ENTITY,
        visibility: 'world',
        source: 'user-manual',
        embedding: Float32Array.from(unitVec(0.98, 44, 45)),
        embedding_model: MODEL,
      }, { source_id: 'default' });
      const manual = await decideSingleFact(
        engine,
        'default',
        { fact: 'Service calls acme-api', kind: 'fact', visibility: 'world', entity_slug: ENTITY },
        Float32Array.from(unitVec(1, 44, 45)),
        MODEL,
        'user-manual',
      );
      expect(manual.status).toBe('inserted');

      const capVetos: string[] = [];
      const capDec = await decideSingleFact(
        engine,
        'default',
        { fact: 'Service calls acme-api', kind: 'fact', visibility: 'world', entity_slug: ENTITY },
        Float32Array.from(unitVec(1, 44, 45)),
        MODEL,
        'hook:writeback',
        { dropOnly: true, onVeto: v => capVetos.push(v.reason ?? '') },
      );
      expect(capDec.status).toBe('inserted');
      expect(capVetos).toEqual([]);
    });

    test('unmanaged backstop defensive visibility filter: private candidate never drops a world fact', async () => {
      await engine.insertFact({
        fact: 'acme ships weekly',
        kind: 'fact',
        entity_slug: ENTITY,
        visibility: 'private',
        source: 'sync:import',
        embedding: Float32Array.from(unitVec(1, 0, 1)),
        embedding_model: MODEL,
      }, { source_id: 'default' });
      const worldRes = await extract('meetings/vis-world', 'acme releases every week', unitVec(0.98, 0, 1), 'world');
      expect(worldRes.inserted).toBe(1);
      expect(worldRes.duplicate).toBe(0);
    });

    test('capture-lane writeback_dedup heartbeat emits dedup_vetoed on veto-only batches and honors shadow/off modes + excludeMemberPages', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-idf-veto-hb-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await engine.insertFact({
            fact: 'The office moved to Lisbon',
            kind: 'fact',
            entity_slug: ENTITY,
            visibility: 'world',
            source: 'hook:writeback',
            embedding: Float32Array.from(unitVec(1, 0, 1)),
            embedding_model: MODEL,
          }, { source_id: 'default' });
          const candidate = {
            fact: 'The office moved to Porto',
            entity_slug: ENTITY,
            embedding: Float32Array.from(unitVec(0.96, 0, 1)),
            embedding_model: MODEL,
          };
          const scope = { engine, sourceId: 'default', lane: 'hook:writeback', sessionId: 'sess-veto', anchor: new Date() };
          const resolve = async (s: string | null | undefined) => s ?? null;

          // Default on: veto-only batch emits writeback_dedup with dedup_vetoed: 1, near_duplicate: 0.
          const onRes = await applyCaptureDedup(scope, [candidate], 'world', resolve);
          expect(onRes.nearDuplicates).toBe(0);
          expect(onRes.dedupVetoed).toBe(1);

          // Shadow mode: preserves pre-veto near_duplicate: 1 alongside dedup_vetoed: 1.
          await engine.setConfig('facts.dedup_veto', 'shadow');
          const shadowRes = await applyCaptureDedup(scope, [candidate], 'world', resolve);
          expect(shadowRes.nearDuplicates).toBe(1);
          expect(shadowRes.dedupVetoed).toBe(1);

          // Off mode: counts near_duplicate: 1 with dedupVetoed: 0.
          await engine.setConfig('facts.dedup_veto', 'off');
          const offRes = await applyCaptureDedup(scope, [candidate], 'world', resolve);
          expect(offRes.nearDuplicates).toBe(1);
          expect(offRes.dedupVetoed).toBe(0);

          const events = (await readHeartbeatTail(20)).filter(e => e.event === 'writeback_dedup');
          expect(events.map(e => [e.near_duplicate, e.dedup_vetoed ?? 0])).toEqual([
            [0, 1],
            [1, 1],
            [1, 0],
          ]);

          // Defensive excludeMemberPages on findNearDuplicate and samePageRewording.
          await engine.executeRaw('DELETE FROM facts');
          await engine.setConfig('facts.dedup_veto', 'on');
          await engine.putPage('memory/members/alice-example', {
            type: 'note',
            title: 'Memory of alice-example',
            compiled_truth: 'Private member page.',
            timeline: '',
            frontmatter: { readers: ['alice-example'] },
          });
          const memberPageSlug = 'notes/m1';
          const memberSession = `put_page:${memberPageSlug}`;
          const memberFact = await engine.insertFact({
            fact: 'acme ships weekly',
            kind: 'fact',
            entity_slug: ENTITY,
            visibility: 'world',
            source: 'mcp:put_page',
            source_session: memberSession,
            embedding: Float32Array.from(unitVec(1, 50, 51)),
            embedding_model: MODEL,
          }, { source_id: 'default' });
          await engine.executeRaw(
            'UPDATE facts SET source_markdown_slug=$1 WHERE id=$2',
            ['memory/members/alice-example', memberFact.id],
          );
          const near = await findNearDuplicate(scope, {
            fact: 'acme releases every week',
            entitySlug: ENTITY,
            visibility: 'world',
            embedding: Float32Array.from(unitVec(0.96, 50, 51)),
            embeddingModel: MODEL,
          });
          expect(near).toBeNull();
          const reword = await samePageRewording(engine, 'default', {
            entity_slug: ENTITY,
            fact: 'acme releases every week',
            visibility: 'world',
            source: 'mcp:put_page',
            source_session: memberSession,
            embedding_model: MODEL,
          }, Float32Array.from(unitVec(0.96, 50, 51)));
          expect(reword).toBeNull();
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    test('untouched boundaries (B1/D1): manual remember same-kind supersedes; different-kind silent drop is guarded; entity dedupe and post-forget recall stay untouched', async () => {
      // 1. Manual remember (writeSingleFact) same-kind supersession stays UNTOUCHED under B1.
      const embedMap = new Map<string, number[]>([
        ['Alice Example lives in Lisbon', unitVec(1, 0, 1)],
        ['Alice Example lives in Porto', unitVec(0.96, 0, 1)],
        ['Service calls acme-api', unitVec(1, 4, 5)],
        ['Service calls acme-plugin', unitVec(0.96, 4, 5)],
      ]);
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map(v => embedMap.get(v) ?? unitVec(0, 9, 10)),
      })) as never);

      const r1 = await writeSingleFact(engine, 'default', {
        fact: 'Alice Example lives in Lisbon',
        provenance: 'user-manual',
        entity: ENTITY,
        visibility: 'world',
      });
      expect(r1.status).toBe('inserted');
      const r2 = await writeSingleFact(engine, 'default', {
        fact: 'Alice Example lives in Porto',
        provenance: 'user-manual',
        entity: ENTITY,
        visibility: 'world',
      });
      expect(r2.status).toBe('superseded');

      // 2. Different-kind silent drop on decideSingleFact IS protected under B1.
      const s1 = await writeSingleFact(engine, 'default', {
        fact: 'Service calls acme-api',
        kind: 'fact',
        provenance: 'user-manual',
        entity: ENTITY,
        visibility: 'world',
      });
      expect(s1.status).toBe('inserted');
      const diffKind = await decideSingleFact(
        engine,
        'default',
        { fact: 'Service calls acme-plugin', kind: 'preference', visibility: 'world', entity_slug: ENTITY },
        Float32Array.from(unitVec(0.96, 4, 5)),
        MODEL,
        'user-manual',
      );
      expect(diffKind.status).toBe('inserted');

      // 3. Entity dedupe (near-name.ts) stays untouched: Damerau-1 typo still flags.
      expect(classifyNearName('ACMX', 'ACME')).toBe('typo');

      // 4. Post-forget similarActiveAfterForget stays untouched (recall-first): returns close candidate even when identifier differs.
      const fApi = await engine.insertFact({
        fact: 'Deploy calls acme-api',
        kind: 'fact',
        entity_slug: ENTITY,
        visibility: 'world',
        source: 'test',
        embedding: Float32Array.from(unitVec(1, 30, 31)),
        embedding_model: MODEL,
      }, { source_id: 'default' });
      const fPlugin = await engine.insertFact({
        fact: 'Deploy calls acme-plugin',
        kind: 'fact',
        entity_slug: ENTITY,
        visibility: 'world',
        source: 'test',
        embedding: Float32Array.from(unitVec(0.96, 30, 31)),
        embedding_model: MODEL,
      }, { source_id: 'default' });
      const sim = await similarActiveAfterForget(engine, {
        sourceId: 'default',
        factId: fApi.id,
        remote: false,
        committed: true,
        semanticReview: false,
      });
      expect(sim.state).toBe('checked');
      expect(sim.candidates.map(c => c.fact_id)).toContain(String(fPlugin.id));
    });
  });
}

describe('sb2-02 Step 1 managed extraction (facts-prepare + OCC validate)', () => {
  const engines: BrainEngine[] = [];
  const dbDir = mkdtempSync(join(tmpdir(), 'gbrain-idf-veto-managed-'));
  let closePostgres: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
    for (const backend of testBackends()) {
      if (backend === 'pglite') {
        const engine = new PGLiteEngine();
        await engine.connect({ database_path: dbDir });
        await engine.initSchema();
        engines.push(engine);
      } else {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engines.push(isolated.engine);
        closePostgres = isolated.close;
      }
    }
  }, 120_000);

  afterEach(() => {
    __setChatTransportForTests(null);
    __setEmbedTransportForTests(null);
  });

  afterAll(async () => {
    for (const engine of engines) {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
    }
    await closePostgres?.();
    resetGateway();
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('managed extract_facts preserves acme-plugin and a rewording at cosine 0.96 and still deduplicates the same text', async () => {
    for (const engine of engines) {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-idf-veto-managed-home-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          const sourceId = `sb2-${Math.random().toString(36).slice(2, 10)}`;
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw("DELETE FROM config WHERE key = 'facts.dedup_veto'");
          await engine.setConfig('facts.supersession_thresholds', THRESHOLDS);
          await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
          await engine.putPage(ENTITY, {
            type: 'company',
            title: 'Acme Example',
            compiled_truth: 'Acme Example builds harbor tools.',
            timeline: '',
            frontmatter: {},
          }, { sourceId });
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const ctx = {
            engine,
            config: { engine: engine.kind },
            remote: false as const,
            sourceId,
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          const runExtract = async (fact: string, vec: number[]) => {
            stubChatAndEmbed(fact, vec);
            return operationsByName.extract_facts.handler(ctx, {
              turn_text: `Synthetic meeting note. ${fact}`,
              visibility: 'world',
              session_id: `sync:${sourceId}`,
            }) as Promise<{ inserted: number; duplicate: number; dedup_vetoed?: number }>;
          };

          const first = await runExtract('Service calls acme-api', unitVec(1, 0, 1));
          const second = await runExtract('Service calls acme-plugin', unitVec(0.96, 0, 1));
          expect(first).toMatchObject({ inserted: 1, duplicate: 0 });
          expect(first.dedup_vetoed).toBeUndefined();
          // Counted once during prepare, never double-counted by OCC validate(tx).
          expect(second).toMatchObject({ inserted: 1, duplicate: 0, dedup_vetoed: 1 });

          const p1 = await runExtract('acme ships on Fridays', unitVec(1, 10, 11));
          // The same text with a space at the end, which the exact-text lookup does not strip.
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw("UPDATE facts SET fact = fact || chr(160), embedded_text_hash = md5(fact || chr(160)) WHERE fact = 'acme ships on Fridays'");
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const p2 = await runExtract('acme ships on Fridays', unitVec(0.96, 10, 11));
          const p3 = await runExtract('acme releases every Friday', unitVec(0.96, 10, 11));
          expect(p1).toMatchObject({ inserted: 1, duplicate: 0 });
          expect(p2).toMatchObject({ inserted: 0, duplicate: 1 });
          expect(p2.dedup_vetoed).toBeUndefined();
          expect(p3).toMatchObject({ inserted: 1, duplicate: 0, dedup_vetoed: 1 });

          // Shadow mode on managed extraction drops like legacy while emitting dedup_vetoed: 1 (not 2 from validate(tx)).
          await engine.setConfig('facts.dedup_veto', 'shadow');
          const s1 = await runExtract('Temp dropped to -5 C', unitVec(1, 20, 21));
          const s2 = await runExtract('Temp reached 5 C', unitVec(0.96, 20, 21));
          expect(s1).toMatchObject({ inserted: 1, duplicate: 0 });
          expect(s2).toMatchObject({ inserted: 0, duplicate: 1, dedup_vetoed: 1 });

          // Off mode restores legacy drop with no dedup_vetoed key.
          await engine.setConfig('facts.dedup_veto', 'off');
          const o1 = await runExtract('Runtime uses v7.1', unitVec(1, 30, 31));
          const o2 = await runExtract('Runtime uses v6.1', unitVec(0.96, 30, 31));
          expect(o1).toMatchObject({ inserted: 1, duplicate: 0 });
          expect(o2).toMatchObject({ inserted: 0, duplicate: 1 });
          expect(o2.dedup_vetoed).toBeUndefined();
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        rmSync(home, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
