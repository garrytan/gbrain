import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { installPageEmbeddings, installPageProjection, readProjectionSnapshot } from '../src/core/page-state/projections.ts';
import { withEnv } from './helpers/with-env.ts';

const model = 'openai:text-embedding-3-small';
const config = { engine: 'pglite' as const, embedding_model: model, embedding_dimensions: 1536 };
let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'effect-count-'));
  mkdirSync(join(home, '.gbrain'));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  engine = new PGLiteEngine();
  await engine.connect({ ...config, database_path: join(home, 'brain') });
  await engine.initSchema();
});
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('preview counts re-embedding pages only while vectors are missing', async () => {
  await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_EMBEDDING_MODEL: undefined,
    GBRAIN_EMBEDDING_DIMENSIONS: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const sourceId = 'orchard';
    const slug = 'page';
    const body = 'One apple seed.';
    await registerLocalWriter(engine, 'cli');
    const [source] = await engine.executeRaw<{ incarnation: string }>(
      'INSERT INTO sources(id,name) VALUES($1,$1) RETURNING incarnation', [sourceId]);
    const authority = await submissionAuthority({ engine, config, remote: false, sourceId } as OperationContext,
      'put_page', sourceId, source.incarnation, slug);
    await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId,
      sourceIncarnation: source.incarnation, slug, pageId: null, requestId: randomUUID(), callerIntent: { body }, intent: { body } });
    const row = (await claimNextWrite(engine, localHostId()))!;
    await publishMutation(engine, row, { observedRevision: null, apply: async tx => {
      await tx.putPage(slug, { type: 'note', title: 'Seed', compiled_truth: body }, { sourceId });
      return {};
    } }, localHostId());
    const chunk = { chunk_index: 0, chunk_source: 'compiled_truth' as const, chunk_text: body };
    const snapshot = (await readProjectionSnapshot(engine, slug, sourceId, { allowUnsealed: true }))!;
    await installPageProjection(engine, snapshot, [chunk], { seal: true });
    await engine.executeRaw(`UPDATE persistence_effects SET state='failed', attempts=5,
      error_code='embedding_attempts_exhausted' WHERE request_id=$1::uuid AND kind='embedding'`, [row.id]);
    const preview = async () => (await repairRunner(engine, { apply: false })).run('embedding-effects',
      { brain_id: 'host', source_ids: [sourceId] }, { sourceFlag: sourceId });
    const before = await preview();
    expect([before.affected, before.cost.embedding_pages]).toEqual([1, 1]);
    const sealed = (await readProjectionSnapshot(engine, slug, sourceId))!;
    await installPageEmbeddings(engine, sealed, [{ ...chunk, model, embedding: new Float32Array(1536).fill(0.5) }],
      `${model}:1536`);
    const after = await preview();
    expect([after.affected, after.cost.embedding_pages]).toEqual([1, 0]);
  });
}, 120_000);
