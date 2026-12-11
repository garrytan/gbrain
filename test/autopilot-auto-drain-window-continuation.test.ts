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
  root = mkdtempSync(join(tmpdir(), 'gbrain-drain-window-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

async function seedSourceWithBacklog(source: string) {
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, root]);
  for (let i = 0; i < 35; i++) {
    await engine.putPage(`notes/${source}-${i}`, {
      type: 'note',
      title: `Example ${source} ${i}`,
      compiled_truth: `A synthetic project records decisions about example ${i}. `.repeat(15),
      timeline: '',
      frontmatter: {},
    }, { sourceId: source });
  }
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at)
    SELECT 'managed-atoms', $1 || '-' || p.id, jsonb_build_array(jsonb_build_object('sourceId', s.id, 'incarnation', s.incarnation,
    'kind', 'page', 'pageId', p.id, 'contentHash', p.content_hash)), '2000-01-01'::timestamptz
    FROM pages p JOIN sources s ON s.id = p.source_id WHERE s.id = $1`, [source]);
  await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
    VALUES($1, 'world', '*', gbrain_fact_fingerprint('Synthetic claim withdrawn.'), '2000-01-02')`, [source]);
}

test('clean window stop continues same UTC day; waiting, failed, or non-window stops do not (#10674)', async () => {
  await withEnv({ GBRAIN_HOME: root, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    const source = 'source-window';
    const queue = new MinionQueue(engine);
    await seedSourceWithBacklog(source);

    const tick = (iso: string) => submitAutoDrains(engine, queue, { timeoutMs: 600_000, jsonMode: true, now: () => Date.parse(iso) });
    const keys = async () => (await engine.executeRaw<{ key: string }>(
      `SELECT idempotency_key AS key FROM minion_jobs WHERE name = 'extract-atoms-drain' ORDER BY id`,
    )).map(r => r.key);

    await tick('2026-02-01T10:00:00Z');
    expect(await keys()).toEqual(['autopilot-extract-atoms-drain:source-window:2026-02-01']);

    // While first job is still waiting, no continuation is queued.
    await tick('2026-02-01T10:05:00Z');
    expect(await keys()).toHaveLength(1);

    // Clean window stop with 0 failures opens continuation :1 on the same UTC day.
    await engine.executeRaw(`UPDATE minion_jobs SET status='completed', attempts_started=1,
      result='{"status":"ok","stopped":"window","failure_count":0,"remaining":30}'::jsonb,
      finished_at='2026-02-01T10:06:00Z'
      WHERE idempotency_key='autopilot-extract-atoms-drain:source-window:2026-02-01'`);
    await tick('2026-02-01T10:10:00Z');
    expect(await keys()).toEqual([
      'autopilot-extract-atoms-drain:source-window:2026-02-01',
      'autopilot-extract-atoms-drain:source-window:2026-02-01:1',
    ]);

    // While :1 is waiting, no :2 is queued.
    await tick('2026-02-01T10:15:00Z');
    expect(await keys()).toHaveLength(2);

    // A window stop with failure_count > 0 does NOT reopen the source today.
    await engine.executeRaw(`UPDATE minion_jobs SET status='completed', attempts_started=1,
      result='{"status":"ok","stopped":"window","failure_count":1,"remaining":28}'::jsonb,
      finished_at='2026-02-01T10:16:00Z'
      WHERE idempotency_key='autopilot-extract-atoms-drain:source-window:2026-02-01:1'`);
    await tick('2026-02-01T10:20:00Z');
    expect(await keys()).toHaveLength(2);

    // A non-window stop (e.g. budget) also does NOT reopen the source today.
    await engine.executeRaw(`UPDATE minion_jobs SET
      result='{"status":"ok","stopped":"budget","failure_count":0,"remaining":28}'::jsonb
      WHERE idempotency_key='autopilot-extract-atoms-drain:source-window:2026-02-01:1'`);
    await tick('2026-02-01T10:25:00Z');
    expect(await keys()).toHaveLength(2);
  });
}, 120_000);

test('very large max_usd_per_day queries latest same-day job directly without enumerating key arrays', async () => {
  await withEnv({ GBRAIN_HOME: root, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    const source = 'source-huge-cap';
    const queue = new MinionQueue(engine);
    await seedSourceWithBacklog(source);
    await engine.setConfig('autopilot.auto_drain.max_usd_per_day', '1000000000');
    try {
      const tick = (iso: string) => submitAutoDrains(engine, queue, { timeoutMs: 600_000, jsonMode: true, now: () => Date.parse(iso) });
      await tick('2026-02-02T10:00:00Z');
      await engine.executeRaw(
        `UPDATE minion_jobs SET status='completed', attempts_started=1, result='{"status":"ok","stopped":"window","failure_count":0,"remaining":30}'::jsonb, finished_at='2026-02-02T10:06:00Z' WHERE idempotency_key='autopilot-extract-atoms-drain:source-huge-cap:2026-02-02'`,
      );
      await tick('2026-02-02T10:10:00Z');
      const rows = await engine.executeRaw<{ key: string }>(
        "SELECT idempotency_key AS key FROM minion_jobs WHERE name = 'extract-atoms-drain' AND idempotency_key LIKE 'autopilot-extract-atoms-drain:source-huge-cap:2026-02-02%' ORDER BY id",
      );
      expect(rows.map(r => r.key)).toEqual([
        'autopilot-extract-atoms-drain:source-huge-cap:2026-02-02',
        'autopilot-extract-atoms-drain:source-huge-cap:2026-02-02:1',
      ]);
    } finally {
      await engine.setConfig('autopilot.auto_drain.max_usd_per_day', '5');
    }
  });
}, 120_000);
