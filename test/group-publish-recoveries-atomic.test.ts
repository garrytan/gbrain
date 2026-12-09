/**
 * Direct groupPublishStore recovery reservation must not commit a matching prefix
 * when a later member's execution token is stale.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { admitWrite } from '../src/core/persistence/journal.ts';
import { admission, fixtures, initializeFixtures, selectFixtureHost, type HarnessConfig } from '../scripts/persistence/harness.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-group-recoveries-'));
const config: HarnessConfig = {
  kind: 'pglite', root: home, dataDir: join(home, 'data'), hostId: randomUUID(), seed: 6006, schedules: 0, operations: 0,
  sourceIds: ['group-recoveries'], principalIds: [randomUUID()],
};
let engine: BrainEngine;

beforeAll(async () => withEnv({ GBRAIN_HOME: home, GBRAIN_PERSISTENCE_FIXTURE_HOME: home }, async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_path: config.dataDir });
  await engine.initSchema();
  selectFixtureHost(config.hostId);
  await initializeFixtures(engine, config);
}), 120_000);

afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

test('a stale later recovery claim leaves every member and counter unchanged', async () => withEnv({ GBRAIN_HOME: home, GBRAIN_PERSISTENCE_FIXTURE_HOME: home }, async () => {
  const [source] = await fixtures(engine, config);
  const first = await admitWrite(engine, admission(config, source!, 'notes/first', 'first'));
  const second = await admitWrite(engine, admission(config, source!, 'notes/second', 'second'));
  const firstToken = randomUUID();
  const secondToken = randomUUID();
  await engine.executeRaw(`UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
    claim_expires_at=now()+interval '1 minute' WHERE id=$1::uuid`, [first.id, firstToken]);
  await engine.executeRaw(`UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
    claim_expires_at=now()+interval '1 minute' WHERE id=$1::uuid`, [second.id, secondToken]);
  const keys = ['brain', `worktree:${source!.binding.worktree_id}`];
  await engine.executeRaw('INSERT INTO persistence_counters(key) SELECT key FROM unnest($1::text[]) AS key ON CONFLICT DO NOTHING', [keys]);

  const store = await engine.groupPublishStore();
  expect(await store.recordRecoveries([
    { id: first.id, token: firstToken, record: { phase: 'first' }, bytes: 7 },
    { id: second.id, token: randomUUID(), record: { phase: 'second' }, bytes: 7 },
  ], 14, keys)).toEqual([]);

  expect(await engine.executeRaw(`SELECT id::text AS id,recovery,recovery_bytes FROM persistence_requests
    WHERE id=ANY($1::uuid[]) ORDER BY id`, [[first.id, second.id]])).toEqual([
    { id: first.id, recovery: null, recovery_bytes: 0 },
    { id: second.id, recovery: null, recovery_bytes: 0 },
  ].sort((a, b) => a.id.localeCompare(b.id)));
  expect(await engine.executeRaw(`SELECT key,recovery_bytes FROM persistence_counters
    WHERE key=ANY($1::text[]) ORDER BY key`, [keys])).toEqual([
    { key: 'brain', recovery_bytes: 0 },
    { key: `worktree:${source!.binding.worktree_id}`, recovery_bytes: 0 },
  ]);
}), 120_000);

test('a valid recovery group records every member and reserves its total', async () => withEnv({ GBRAIN_HOME: home, GBRAIN_PERSISTENCE_FIXTURE_HOME: home }, async () => {
  const [source] = await fixtures(engine, config);
  const first = await admitWrite(engine, admission(config, source!, 'notes/valid-first', 'first'));
  const second = await admitWrite(engine, admission(config, source!, 'notes/valid-second', 'second'));
  const firstToken = randomUUID();
  const secondToken = randomUUID();
  for (const [id, token] of [[first.id, firstToken], [second.id, secondToken]]) {
    await engine.executeRaw(`UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
      claim_expires_at=now()+interval '1 minute' WHERE id=$1::uuid`, [id, token]);
  }
  const keys = ['brain', `worktree:${source!.binding.worktree_id}`];
  const store = await engine.groupPublishStore();
  expect((await store.recordRecoveries([
    { id: first.id, token: firstToken, record: { phase: 'first' }, bytes: 7 },
    { id: second.id, token: secondToken, record: { phase: 'second' }, bytes: 7 },
  ], 14, keys)).sort()).toEqual([first.id, second.id].sort());
  expect(await engine.executeRaw(`SELECT id::text AS id,recovery_bytes FROM persistence_requests
    WHERE id=ANY($1::uuid[]) ORDER BY id`, [[first.id, second.id]])).toEqual([
    { id: first.id, recovery_bytes: 7 },
    { id: second.id, recovery_bytes: 7 },
  ].sort((a, b) => a.id.localeCompare(b.id)));
  expect(await engine.executeRaw(`SELECT key,recovery_bytes FROM persistence_counters
    WHERE key=ANY($1::text[]) ORDER BY key`, [keys])).toEqual([
    { key: 'brain', recovery_bytes: 14 },
    { key: `worktree:${source!.binding.worktree_id}`, recovery_bytes: 14 },
  ]);
}), 120_000);

test('a missing requested counter leaves the recovery unrecorded', async () => withEnv({ GBRAIN_HOME: home, GBRAIN_PERSISTENCE_FIXTURE_HOME: home }, async () => {
  const [source] = await fixtures(engine, config);
  const row = await admitWrite(engine, admission(config, source!, 'notes/missing-counter', 'missing counter'));
  const token = randomUUID();
  await engine.executeRaw(`UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
    claim_expires_at=now()+interval '1 minute' WHERE id=$1::uuid`, [row.id, token]);

  const store = await engine.groupPublishStore();
  const before = await engine.executeRaw(`SELECT recovery_bytes FROM persistence_counters WHERE key='brain'`);
  expect(await store.recordRecoveries([
    { id: row.id, token, record: { phase: 'missing-counter' }, bytes: 7 },
  ], 7, ['brain', 'missing-counter'])).toEqual([]);
  expect(await engine.executeRaw(`SELECT recovery,recovery_bytes FROM persistence_requests WHERE id=$1::uuid`, [row.id])).toEqual([
    { recovery: null, recovery_bytes: 0 },
  ]);
  expect(await engine.executeRaw(`SELECT recovery_bytes FROM persistence_counters WHERE key='brain'`)).toEqual(before);
}), 120_000);

test('an empty counter set leaves the recovery unrecorded', async () => withEnv({ GBRAIN_HOME: home, GBRAIN_PERSISTENCE_FIXTURE_HOME: home }, async () => {
  const [source] = await fixtures(engine, config);
  const row = await admitWrite(engine, admission(config, source!, 'notes/empty-counter-set', 'empty counter set'));
  const token = randomUUID();
  await engine.executeRaw(`UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
    claim_expires_at=now()+interval '1 minute' WHERE id=$1::uuid`, [row.id, token]);

  const store = await engine.groupPublishStore();
  expect(await store.recordRecoveries([
    { id: row.id, token, record: { phase: 'empty-counter-set' }, bytes: 7 },
  ], 7, [])).toEqual([]);
  expect(await engine.executeRaw(`SELECT recovery,recovery_bytes FROM persistence_requests WHERE id=$1::uuid`, [row.id])).toEqual([
    { recovery: null, recovery_bytes: 0 },
  ]);
}), 120_000);
