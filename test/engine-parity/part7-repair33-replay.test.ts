/**
 * Track 2 repair writes parity.
 *
 * Each case names exactly one migrated member. The `served` boundary is
 * intentional: a native capability refusal is turned into an ordinary test
 * failure before the harness can classify it as a harmless stopped case.
 */
import { afterAll, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { archiveSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

// The completion checks below expect exactly the arms this file registered (the census lane has no Postgres arm,
// a Postgres-only selection no PGLite arm); every registered arm must still reach every named member.
const { parityTest, selected } = parityArms(testBackends());
const request = '00000000-0000-4000-8000-000000000001';
const reached = new Set<string>();

async function served<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

async function strict<T>(backend: string, name: string, body: () => Promise<T>): Promise<T> {
  const result = await served(name, body);
  reached.add(`${backend}:${name}`);
  return result;
}

afterAll(() => { for (const backend of selected()) expect(reached.has(`${backend}:replayPagePurges`), `${backend}:replayPagePurges not reached`).toBe(true); });
const nativeFixtureBrain = (engine: BrainEngine) =>
  (engine as unknown as RustEngine).openStore('part7Repair33Fixture').brain;

type PagePurgeRow = {
  source_id: string;
  content_hash: string;
  slug: string;
  request_id: string | null;
  purged_at: string;
};

const REPLAY_PURGED_AT = '2020-02-03T04:05:06.123456Z';

async function seedReplayTombstone(engine: BrainEngine, backend: string): Promise<void> {
  const row = {
    source_id: 'default', content_hash: 'repair-hash', slug: 'notes/repair-before',
    request_id: '00000000-0000-4000-8000-000000000010', purged_at: '2020-02-03 04:05:06.123456+00',
  };
  if (backend === 'rust') {
    const store = (engine as RustEngine).openStore('part7Repair33ReplayFixture');
    // Seed imports are deliberately bound to explicit source fingerprint semantics.
    // This fixture imports no claim data, so the standard native fold is sufficient.
    await store.configureSeedFingerprintContext('part7-repair33-replay', 'native-v1');
    await store.importRelation('part7-repair33-replay', 'page_purges', [row]);
    return;
  }
  // Harness-only fixture setup: no typed page-purge writer accepts a fixed timestamp.
  // postgres.js serializes a parameter inferred as timestamptz through Date, which
  // drops microseconds. Keep this fixture value text until PostgreSQL parses it.
  await engine.executeRaw(
    'INSERT INTO page_purges(source_id,content_hash,slug,request_id,purged_at) VALUES($1,$2,$3,$4::uuid,$5::text::timestamptz)',
    [row.source_id, row.content_hash, row.slug, row.request_id, row.purged_at],
  );
}

async function replayRow(engine: BrainEngine, backend: string): Promise<PagePurgeRow> {
  if (backend === 'rust') {
    const rows = await nativeFixtureBrain(engine).listPagePurgeRows('default', 10) as PagePurgeRow[];
    return rows.find(row => row.content_hash === 'repair-hash')!;
  }
  // SQL engines have no typed page-purge row reader; keep this observer scoped to the fixture.
  return (await engine.executeRaw<PagePurgeRow>(
    `SELECT source_id,content_hash,slug,request_id::text,
       to_char(purged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS purged_at
     FROM page_purges WHERE source_id=$1 AND content_hash=$2`,
    ['default', 'repair-hash'],
  ))[0]!;
}

parityTest('replayPagePurges preserves purged_at while replacing slug and request', {
  methods: ['replayPagePurges'],
}, async (engine, backend) => strict(backend, 'replayPagePurges', async () => {
  await seedReplayTombstone(engine, backend);
  // Assert the value replay must retain rather than silently accepting a
  // driver-normalized fixture timestamp.
  expect(await replayRow(engine, backend)).toMatchObject({ purged_at: REPLAY_PURGED_AT });
  await engine.replayPagePurges({ source_id: 'default', content_hashes: ['repair-hash'], slug: 'notes/renamed', request });
  const count = backend === 'rust'
    ? await nativeFixtureBrain(engine).countPagePurgeTombstones('default', 'notes/renamed')
    : await engine.countPagePurgeTombstones('default', 'notes/renamed');
  expect(count).toBe(1);
  const row = await replayRow(engine, backend);
  expect(row).toEqual({
    source_id: 'default', content_hash: 'repair-hash', slug: 'notes/renamed', request_id: request, purged_at: REPLAY_PURGED_AT,
  });
  return row;
}));

