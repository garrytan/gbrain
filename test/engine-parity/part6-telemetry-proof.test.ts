/**
 * Populated telemetry parity proof for the 6a capability batch.
 *
 * Volunteer writes are admitted only for an existing page and their usage remains source-scoped. Retrieval-use
 * counting is deferred to its later public-API part. Retention first keeps a fresh admitted record at the ordinary
 * cutoff, then deletes it at a bounded future cutoff.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });

/** One fixture timestamp keeps sequential PGLite, PostgreSQL, and Rust arms byte-identical. */
const TELEMETRY_FIXTURE_NOW = Date.now();

const daysAgo = (days: number, fraction = '000000') => new Date(TELEMETRY_FIXTURE_NOW - days * 86_400_000)
  .toISOString().replace(/\.\d{3}Z$/, `.${fraction}Z`);

/** Advance the real clock between sequential parity arms without mocking global runtime time. */
const tickFixtureClock = () => new Promise<void>((resolve) => setTimeout(resolve, 1_100));

function usageContext(engine: BrainEngine): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: { info() {}, warn() {}, error() {}, debug() {} } as OperationContext['logger'],
    dryRun: false,
    remote: true,
    sourceId: 'default',
  };
}

function usage(rows: Awaited<ReturnType<BrainEngine['readVolunteerUsage']>>) {
  return rows.map(row => ({
    match_arm: row.match_arm,
    channel: row.channel,
    volunteered: Number(row.volunteered),
    used: Number(row.used),
  }));
}

parityTest('volunteer telemetry admits existing pages only, retains a deleted event as unused, and scopes use counts to its source', {
  methods: ['insertVolunteerEvents', 'softDeletePage', 'getPage', 'readVolunteerUsage'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'telemetry-other');
  await engine.putPage('notes/live', page('Live volunteer'));
  await engine.putPage('notes/deleted', page('Deleted volunteer'));
  await engine.putPage('notes/other', page('Other source volunteer'), { sourceId: 'telemetry-other' });
  await engine.insertVolunteerEvents([
    { source_id: 'default', slug: 'notes/live', confidence: 0.9, match_arm: 'live', rationale: 'fixture', channel: 'op' },
    { source_id: 'default', slug: 'notes/deleted', confidence: 0.8, match_arm: 'deleted', rationale: 'fixture', channel: 'op' },
    { source_id: 'default', slug: 'notes/missing', confidence: 0.7, match_arm: 'missing', rationale: 'fixture', channel: 'op' },
    { source_id: 'telemetry-other', slug: 'notes/other', confidence: 0.6, match_arm: 'other', rationale: 'fixture', channel: 'watch' },
  ]);
  // Retrieval-use coverage waits for the TS bumpPageRetrievals wrapper, assigned to manifest 5.1i but omitted by real part 5 under its Rule409 absence guard; owner: a later part Ember assigns.
  await engine.softDeletePage('notes/deleted');
  expect(await engine.getPage('notes/deleted')).toBeNull();

  const defaultRows = usage(await engine.readVolunteerUsage(['default'], 30));
  const bothRows = usage(await engine.readVolunteerUsage(['default', 'telemetry-other'], 30));
  expect(defaultRows).toEqual([
    { match_arm: 'deleted', channel: 'op', volunteered: 1, used: 0 },
    { match_arm: 'live', channel: 'op', volunteered: 1, used: 0 },
  ]);
  expect(bothRows).toEqual([
    { match_arm: 'deleted', channel: 'op', volunteered: 1, used: 0 },
    { match_arm: 'live', channel: 'op', volunteered: 1, used: 0 },
    { match_arm: 'other', channel: 'watch', volunteered: 1, used: 0 },
  ]);
  return { defaultRows, bothRows };
});

parityTest('volunteer retention keeps a fresh admitted record at the ordinary cutoff then deletes it at a bounded future cutoff', {
  methods: ['readVolunteerUsage', 'deleteVolunteerEventsOlderThan'],
}, async engine => {
  await engine.putPage('notes/retained', page('Retention volunteer'));
  await engine.insertVolunteerEvents([
    { source_id: 'default', slug: 'notes/retained', confidence: 0.9, match_arm: 'retention', rationale: 'fixture', channel: 'op' },
  ]);
  expect(usage(await engine.readVolunteerUsage(['default'], 10_000))).toEqual([
    { match_arm: 'retention', channel: 'op', volunteered: 1, used: 0 },
  ]);
  expect(await engine.deleteVolunteerEventsOlderThan(30)).toBe(0);
  const deleted = await engine.deleteVolunteerEventsOlderThan(-1);
  const left = usage(await engine.readVolunteerUsage(['default'], 10_000));
  expect({ deleted, left }).toEqual({ deleted: 1, left: [] });
  return { deleted, left };
});

parityTest('chat usage typed writes aggregate priced and unpriced calls exactly while excluding an old row from the window', {
  methods: ['logChatUsage', 'readChatUsage'],
}, async engine => {
  await engine.logChatUsage({
    model: 'fixture:old', provider: 'fixture', phase: null, input_tokens: 99, output_tokens: 98,
    cache_read_tokens: 97, cache_write_tokens: 96, cost_usd: 9, created_at: daysAgo(31, '123456'),
  });
  await engine.logChatUsage({
    model: 'fixture:alpha', provider: 'fixture', phase: null, input_tokens: 2, output_tokens: 3,
    cache_read_tokens: 5, cache_write_tokens: 7, cost_usd: 0.5, created_at: daysAgo(0),
  });
  await engine.logChatUsage({
    model: 'fixture:alpha', provider: 'fixture', phase: null, input_tokens: 11, output_tokens: 13,
    cache_read_tokens: 17, cache_write_tokens: 19, cost_usd: null, created_at: daysAgo(0),
  });
  await engine.logChatUsage({
    model: 'fixture:beta', provider: null, phase: 'job:proof', input_tokens: 23, output_tokens: 29,
    cache_read_tokens: 31, cache_write_tokens: 37, cost_usd: 0.75, created_at: daysAgo(0),
  });

  const result = await engine.readChatUsage(30);
  expect(result.rows).toEqual([
    { model: 'fixture:beta', phase: 'job:proof', calls: 1, input_tokens: 23, output_tokens: 29, cache_read_tokens: 31, cache_write_tokens: 37, cost_usd: 0.75, unpriced_calls: 0 },
    { model: 'fixture:alpha', phase: null, calls: 2, input_tokens: 13, output_tokens: 16, cache_read_tokens: 22, cache_write_tokens: 26, cost_usd: 0.5, unpriced_calls: 1 },
  ]);
  expect(result.logged_since).toMatch(/\.123456\+00$/);
  await tickFixtureClock();
  return { rows: result.rows, logged_since: result.logged_since };
});

parityTest('get_usage returns the established aggregate JSON contract from populated typed ledger reads', {
  methods: ['logChatUsage', 'readChatUsage'],
}, async engine => {
  await engine.logChatUsage({
    model: 'fixture:old', provider: 'fixture', phase: null, input_tokens: 99, output_tokens: 98,
    cache_read_tokens: 97, cache_write_tokens: 96, cost_usd: 9, created_at: '2000-01-01T00:00:00.000Z',
  });
  await engine.logChatUsage({
    model: 'fixture:priced', provider: 'fixture', phase: 'job:proof', input_tokens: 2, output_tokens: 3,
    cache_read_tokens: 5, cache_write_tokens: 7, cost_usd: 0.5, created_at: daysAgo(0),
  });
  await engine.logChatUsage({
    model: 'fixture:unpriced', provider: 'fixture', phase: null, input_tokens: 11, output_tokens: 13,
    cache_read_tokens: 17, cache_write_tokens: 19, cost_usd: null, created_at: daysAgo(0),
  });

  const output = await operationsByName.get_usage!.handler(usageContext(engine), { days: 30 });
  expect(output).toEqual({
    window_days: 30,
    totals: {
      calls: 2,
      input_tokens: 13,
      output_tokens: 16,
      cache_read_tokens: 22,
      cache_write_tokens: 26,
      cost_usd: 0.5,
    },
    by_model: [
      { model: 'fixture:priced', calls: 1, input_tokens: 2, output_tokens: 3, cache_read_tokens: 5, cache_write_tokens: 7, cost_usd: 0.5, unpriced_calls: 0 },
      { model: 'fixture:unpriced', calls: 1, input_tokens: 11, output_tokens: 13, cache_read_tokens: 17, cache_write_tokens: 19, cost_usd: null, unpriced_calls: 1 },
    ],
    by_phase: [
      { phase: 'job:proof', calls: 1, cost_usd: 0.5 },
      { phase: 'direct', calls: 1, cost_usd: 0 },
    ],
    coverage: {
      source: 'gateway.chat',
      logged_since: expect.any(String),
      table_present: true,
      priced_calls: 1,
      unpriced_calls: 1,
      not_covered: [
        'failed chat calls (budget-tracker owns pessimistic in-flight spend)',
        'subagent raw-SDK calls',
        'embeddings (embedding-pricing.ts unit)',
        'calls made before migration v140 / sink registration',
      ],
    },
  });
  return output;
});

parityTest('get_usage orders equal-cost aggregate groups deterministically across engines', {
  methods: ['logChatUsage', 'readChatUsage'],
}, async engine => {
  await engine.logChatUsage({
    model: 'fixture:bravo', provider: 'fixture', phase: 'job:tie', input_tokens: 2, output_tokens: 3,
    cache_read_tokens: 5, cache_write_tokens: 7, cost_usd: 0.5, created_at: daysAgo(0),
  });
  await engine.logChatUsage({
    model: 'fixture:alpha', provider: 'fixture', phase: null, input_tokens: 11, output_tokens: 13,
    cache_read_tokens: 17, cache_write_tokens: 19, cost_usd: 0.5, created_at: daysAgo(0),
  });
  await engine.logChatUsage({
    model: 'fixture:unpriced', provider: 'fixture', phase: null, input_tokens: 23, output_tokens: 29,
    cache_read_tokens: 31, cache_write_tokens: 37, cost_usd: null, created_at: daysAgo(0),
  });

  const output = await operationsByName.get_usage!.handler(usageContext(engine), { days: 30 });
  expect(output).toMatchObject({
    by_model: [
      { model: 'fixture:alpha', cost_usd: 0.5 },
      { model: 'fixture:bravo', cost_usd: 0.5 },
      { model: 'fixture:unpriced', cost_usd: null },
    ],
    by_phase: [
      { phase: 'direct', calls: 2, cost_usd: 0.5 },
      { phase: 'job:tie', calls: 1, cost_usd: 0.5 },
    ],
  });
  return output;
});
