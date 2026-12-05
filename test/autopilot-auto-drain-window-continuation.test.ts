import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submitAutoDrains } from '../src/commands/autopilot-dispatch.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-drain-continue-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

test('a clean window stop lets the same UTC day continue a backlog above the threshold', async () => {
  await withEnv({ GBRAIN_HOME: root, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    const source = 'fixture';
    const queue = new MinionQueue(engine);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, root]);
    for (let i = 0; i < 40; i++) {
      await engine.putPage(`notes/fixture-${i}`, { type: 'note', title: `Example ${i}`,
        compiled_truth: `A synthetic project records decisions about example ${i}. `.repeat(10),
        timeline: '', frontmatter: {} }, { sourceId: source });
    }
    await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at)
      SELECT 'managed-atoms','fixture-'||p.id,jsonb_build_array(jsonb_build_object('sourceId',s.id,'incarnation',s.incarnation,
      'kind','page','pageId',p.id,'contentHash',p.content_hash)), '2000-01-01'::timestamptz
      FROM pages p JOIN sources s ON s.id=p.source_id WHERE s.id=$1`, [source]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
      VALUES($1,'world','*',gbrain_fact_fingerprint('Synthetic claim to withdraw.'),'2000-01-02')`, [source]);

    const tick = (iso: string) => submitAutoDrains(engine, queue, { timeoutMs: 600_000, jsonMode: true, now: () => Date.parse(iso) });
    const keys = async () => (await engine.executeRaw<{ key: string }>(
      `SELECT idempotency_key AS key FROM minion_jobs WHERE name='extract-atoms-drain' ORDER BY id`)).map(r => r.key);
    await tick('2026-01-01T12:00:00Z');
    await engine.executeRaw(`UPDATE minion_jobs SET status='completed', attempts_started=1,
      result='{"status":"ok","stopped":"window","failure_count":0,"remaining":34}'::jsonb, finished_at='2026-01-01T12:02:00Z'
      WHERE name='extract-atoms-drain'`);
    await tick('2026-01-01T12:10:00Z');
    expect(await keys()).toEqual(['autopilot-extract-atoms-drain:fixture:2026-01-01', 'autopilot-extract-atoms-drain:fixture:2026-01-01:1']);
    await tick('2026-01-01T12:20:00Z'); // the continuation is still waiting: no third job
    expect(await keys()).toHaveLength(2);
  });
}, 120_000);
