/**
 * #11105: a fence repair's request id digested the file bytes before and after, not the page revision it wrote over. After a
 * repair committed, the same bytes broken again on a newer revision got the committed id back, and admission refused the
 * different write (a new expected_revision) as idempotency_conflict. The id now binds the revision the write expects.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { pageSha, writeFenceRepair, type FenceSource, type FenceTarget } from '../src/core/fence-repair/repair-io.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-fence-id-'));
const quiet = { info() {}, warn() {}, error() {} };

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(dataDir, { recursive: true, force: true }); });

const makeCtx = () => ({ engine, sourceId: 'default', remote: false as const, config: { engine: 'pglite', embedding_disabled: true }, dryRun: false, logger: quiet }) as never;
const page = (body: string) => `---\ntype: note\ntitle: Example\n---\n${body}\n`;

describe('#11105: fence repair request id binds the page revision', () => {
  test('a second repair of the same bytes on a newer revision is not an idempotency_conflict', async () => {
    const outcomes = await withEnv({ GBRAIN_HOME: join(dataDir, 'home') }, async () => {
      const ctx = makeCtx();
      const slug = 'notes/fence-example';
      const put = async (body: string) => {
        const current = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        return submitPageMutation(ctx, { operation: 'put_page', params: { slug, content: page(body), request_id: randomUUID(), ...(current ? { expected_revision: current.revision } : {}) } });
      };
      const src = { id: 'default', incarnation: 'i', managed: false, mirror: false, root: null, owner: null, busy: {} } as unknown as FenceSource;
      const after = { compiled_truth: 'Repaired.', timeline: '' };
      const repairOnce = async (pinned?: Awaited<ReturnType<typeof engine.readPageSnapshot>>) => {
        const snapshot = pinned ?? (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        const before = { compiled_truth: snapshot.page.compiled_truth, timeline: snapshot.page.timeline ?? '' };
        const target = { mode: 'db', sourceId: 'default', key: slug, slug, path: null, sourcePath: null, page: before, content: null, before: pageSha(before),
          snapshot, hold: null, ctx: { pageVisibility: 'world' } } as unknown as FenceTarget;
        const parts = { actor: 'fence-repair', tier: 'deterministic', classes: ['renumber'], rows: [], columns: [], model: null, cost_usd: 0 } as never;
        try { return await writeFenceRepair(ctx, src, target, after, parts, { embed: false }); } catch (error) { return { ok: false, thrown: (error as { code?: string }).code ?? String(error) }; }
      };
      await put('Broken fence.');
      const first = await repairOnce();
      // The same broken bytes come back on a newer revision (an older sync or an edit restored them).
      await put('Broken fence.');
      await put('Broken fence. ');
      await put('Broken fence.');
      const pinned = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      const second = await repairOnce(pinned);
      // The same revision and hashes again: the committed repair is reported as already applied, not a conflict.
      const third = await repairOnce(pinned);
      return { first, second, third };
    });
    expect(outcomes.first).toMatchObject({ ok: true });
    expect((outcomes.second as { thrown?: string }).thrown).toBeUndefined();
    expect(outcomes.second).toMatchObject({ ok: true });
    expect(outcomes.third).toMatchObject({ ok: true, detail: { status: 'already_applied' } });
  }, 120_000);
});
