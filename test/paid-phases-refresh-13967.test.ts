/**
 * #13967: `gbrain enrich`, extract_atoms and synthesize_concepts ask whether a checkout refresh holds the source before
 * they pay a model, because the refresh refuses every save.
 *   - a refresh that ends within the wait: the work is paid once and saved
 *   - a refresh that needs a person: nothing is paid, however often the work runs, and it is done after the refresh
 *   - an enrichment caught by a refresh during its call is saved once the refresh ends, unless the refresh took its evidence away
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEnrichCore } from '../src/commands/enrich.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { runPhaseSynthesizeConcepts } from '../src/core/cycle/synthesize-concepts.ts';
import { _setRepairRefreshWaitForTests } from '../src/core/persistence/admission-retry.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { refreshEnds, refreshStarts } from './helpers/checkout-refresh.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

interface Brain { sourceId: string; root: string; put(slug: string, content: string): Promise<void>; body(slug: string): Promise<string | undefined> }
type Pay = () => Promise<void>;
const usage = { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 };

for (const backend of testBackends()) describe(`#13967 (${backend}): paid work waits for a checkout refresh`, () => {
  let engine: BrainEngine;
  let closeEngine: () => Promise<void>;
  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    if (backend === 'postgres') {
      const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      engine = pg.engine; closeEngine = pg.close;
    } else {
      const pglite = new PGLiteEngine();
      await pglite.connect({}); await pglite.initSchema();
      engine = pglite; closeEngine = () => pglite.disconnect();
    }
  }, 120_000);
  afterEach(() => _setRepairRefreshWaitForTests(null));
  afterAll(async () => { await disposePersistenceConsumer(engine); await closeEngine(); resetGateway(); });

  async function brain(run: (brain: Brain) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-13967-'));
    const root = join(dir, 'brain'); mkdirSync(root);
    const sourceId = `paid-${randomUUID().slice(0, 8)}`;
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        await engine.setConfig('sync.write_through', 'true');
        await claimWorktree(engine, sourceId, root);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const ctx = { engine, sourceId, remote: false, config: { engine: engine.kind, embedding_disabled: true } as never, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
        await run({ sourceId, root,
          put: async (slug, content) => { await submitPageMutation(ctx, { operation: 'put_page', params: { slug, content, request_id: randomUUID() } }); },
          body: async slug => (await engine.getPage(slug, { sourceId }))?.compiled_truth });
      });
    } finally {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Each kind of paid work: what it needs, one run of it that calls `pay` for the model, and whether its result is saved. */
  const work: Record<string, { seed(b: Brain): Promise<void>; run(b: Brain, pay: Pay): Promise<unknown>; saved(b: Brain): Promise<boolean> }> = {
    enrich: {
      seed: async b => {
        await b.put('people/alice-example', '---\ntitle: Alice Example\ntype: person\n---\nStub page.');
        await b.put('meetings/m1', '---\ntitle: M1\ntype: note\n---\nNotes about [[people/alice-example]] and her widget design system work.');
      },
      run: (b, pay) => runEnrichCore(engine, { sourceId: b.sourceId, types: ['person'] as never[], order: 'inbound-links', thinThreshold: 400, model: 'test:model', workers: 1, minContextChars: 20,
        synthesizeFn: async () => { await pay(); return '## Overview\nAlice founded WidgetCo. [Source: meetings/m1]'; } }),
      saved: async b => (await b.body('people/alice-example'))!.includes('Alice founded WidgetCo.'),
    },
    'extract_atoms': {
      seed: b => b.put('notes/example', `---\ntitle: Example\ntype: source\n---\n${'A durable project record. '.repeat(40)}`),
      run: async (b, pay) => {
        const page = (await engine.getPage('notes/example', { sourceId: b.sourceId }))!;
        return runPhaseExtractAtoms(engine, { sourceId: b.sourceId, _transcripts: [], _pages: [{ slug: page.slug, content: page.compiled_truth, contentHash: page.content_hash! }],
          _chat: async () => { await pay(); return { text: '[{"title":"Measured progress","atom_type":"insight","body":"Measure progress against clear exit criteria."}]',
            blocks: [], stopReason: 'end', usage, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' }; } });
      },
      saved: async b => (await engine.executeRaw("SELECT 1 FROM pages WHERE source_id=$1 AND type='atom'", [b.sourceId])).length === 1,
    },
    'synthesize_concepts': {
      seed: async b => {
        for (const n of [1, 2, 3, 4, 5]) await b.put(`atoms/flywheel-${n}`, `---\ntitle: Flywheel ${n}\ntype: atom\nvisibility: world\nconcepts: [flywheels]\n---\nAtom ${n} about flywheels.`);
        await b.put('concepts/flywheels', '---\ntitle: flywheels\ntype: concept\nsynthesized_by: synthesize_concepts-v0.41\nsynthesis_mode: llm\nmember_hash: stale\n---\nOld narrative.');
      },
      run: (b, pay) => runPhaseSynthesizeConcepts(engine, { sourceId: b.sourceId, brainDir: b.root,
        _chat: (async () => { await pay(); return { text: 'Fresh narrative.', usage, model: 'anthropic:claude-sonnet-4-6' }; }) as never }),
      saved: async b => (await b.body('concepts/flywheels'))!.includes('Fresh narrative.'),
    },
  };

  for (const [name, { seed, run, saved }] of Object.entries(work)) {
    test(`${name}: a refresh that ends is waited for, then the work is paid once and saved`, () => brain(async b => {
      await seed(b);
      await refreshStarts(engine, b.sourceId);
      setTimeout(() => void refreshEnds(engine, b.sourceId), 600);
      let paid = 0;
      await run(b, async () => { paid++; });
      expect({ paid, saved: await saved(b) }).toEqual({ paid: 1, saved: true });
    }), 60_000);

    for (const state of ['syncing', 'recovery_required'] as const) test(`${name}: nothing is paid while a refresh stays ${state}, and the work is done after it`, () => brain(async b => {
      await seed(b);
      _setRepairRefreshWaitForTests(300);
      await refreshStarts(engine, b.sourceId, state);
      let paid = 0;
      for (let i = 0; i < 2; i++) await run(b, async () => { paid++; }).catch(() => {});
      expect({ paid, saved: await saved(b) }).toEqual({ paid: 0, saved: false });
      await refreshEnds(engine, b.sourceId);
      await run(b, async () => { paid++; });
      expect({ paid, saved: await saved(b) }).toEqual({ paid: 1, saved: true });
    }), 60_000);
  }

  test('enrich: a page paid for as a refresh begins is saved once the refresh ends', () => brain(async b => {
    await work.enrich!.seed(b);
    let paid = 0;
    await work.enrich!.run(b, async () => {
      paid++;
      await refreshStarts(engine, b.sourceId);
      setTimeout(() => void refreshEnds(engine, b.sourceId), 600);
    });
    expect({ paid, saved: await work.enrich!.saved(b) }).toEqual({ paid: 1, saved: true });
  }), 60_000);

  for (const state of ['syncing', 'recovery_required'] as const) test(`enrich: a page paid for as a refresh outlasts the wait (${state}) is not paid for again`, () => brain(async b => {
    await work.enrich!.seed(b);
    _setRepairRefreshWaitForTests(300);
    let paid = 0;
    await work.enrich!.run(b, async () => { paid++; await refreshStarts(engine, b.sourceId, state); }).catch(() => {});
    await refreshEnds(engine, b.sourceId);
    await work.enrich!.run(b, async () => { paid++; });
    expect({ paid, saved: await work.enrich!.saved(b) }).toEqual({ paid: 1, saved: false });
  }), 60_000);

  test('enrich: evidence the refresh took away is not written into the page by the save after it', () => brain(async b => {
    await work.enrich!.seed(b);
    let paid = 0;
    await work.enrich!.run(b, async () => {
      paid++;
      await refreshStarts(engine, b.sourceId);
      setTimeout(() => void (async () => {
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([b.sourceId])]);
          await tx.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug='meetings/m1'", [b.sourceId]);
        });
        await refreshEnds(engine, b.sourceId);
      })(), 600);
    });
    expect({ paid, saved: await work.enrich!.saved(b), evidence: await b.body('meetings/m1') }).toEqual({ paid: 1, saved: false, evidence: undefined });
  }), 60_000);
});
