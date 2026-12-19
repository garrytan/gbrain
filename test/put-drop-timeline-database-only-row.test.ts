import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-drop-timeline-'));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(dataDir, { recursive: true, force: true });
});

const page = (body: string) => `---\ntype: note\ntitle: Example project\n---\n${body}\n`;
const slug = 'projects/example';

describe('put_page drop_timeline and a database-only timeline row', () => {
  test('drop_timeline deletes a stored row that has no bullet in the page body', async () => {
    const root = join(dataDir, 'brain'); mkdirSync(root);
    const sourceId = `drop-${randomUUID().slice(0, 8)}`;
    const ctx = { engine, sourceId, remote: false as const, config: { engine: engine.kind, embedding_disabled: true },
      dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const put = (content: string, extra: Record<string, unknown> = {}) =>
      submitPageMutation(ctx, { operation: 'put_page', params: { slug, content, request_id: randomUUID(), ...extra } });
    const rows = () => engine.executeRaw<{ summary: string }>(`SELECT t.summary FROM timeline_entries t
      JOIN pages p ON p.id=t.page_id WHERE p.source_id=$1 AND p.slug=$2`, [sourceId, slug]);
    await withEnv({ GBRAIN_HOME: join(dataDir, 'home') }, async () => {
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
      await claimWorktree(engine, sourceId, root);
      await put(page('Draft.'));
      await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.executeRaw(
        `INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-07-01','legacy','Private kickoff','' FROM pages WHERE source_id=$1 AND slug=$2`,
        [sourceId, slug]), TEST_WRITE_ATTRIBUTION));
      expect((await rows()).length).toBe(1);
      const revision = (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
      await put(page('Draft, revised.'), { expected_revision: revision, drop_timeline: true });
      expect(await rows()).toEqual([]);
    });
  });
});
