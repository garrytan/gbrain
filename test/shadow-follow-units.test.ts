/**
 * Shadow follow without the Rust addon: the follow child against a fake store, the status builder and its state
 * words, the lag histogram, the supervisor's request channel, and the `status --json` shape.
 *
 * Protects: apply counting and lag samples, fingerprint mismatch counting (a fake store answering wrong), the
 * coverage watermark rules (first reason wins; a restore must postdate the last invalidation; a client child writes
 * nothing), epoch totals, the supervisor's resp routing and its rejection of pending calls when the child dies.
 * Regression it catches: a watermark that claims coverage after a lost write, a status that calls a dead follower
 * "following", an rpc that hangs when the child exits. Real-store scenarios: test/shadow-follow.test.ts.
 */
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { countFingerprintMismatches, differingCodePoints, probeRecord, PROBE_CORPUS, type CharRow } from '../src/shadow/fingerprints.ts';
import { appendCallRecord } from '../src/shadow/call-log.ts';
import { displacedClosure, FollowChild, type FollowStore } from '../src/shadow/follow-child.ts';
import { appendPass, buildFollowStatus, lagBucket, lagP99, NOT_RUN_PROBE, readFollowerFile, type FollowStatus } from '../src/shadow/follow-status.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { FOLLOW_QUEUE_BOUND, PEND_TIMEOUT_MS, ShadowFollower } from '../src/shadow/follower.ts';
import { nextSeq, type Invalidation } from '../src/shadow/invalidations.ts';
import { Reconciler } from '../src/shadow/reconcile.ts';
import * as reconcileModule from '../src/shadow/reconcile.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { ShadowSupervisor } from '../src/shadow/supervisor.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-follow-units-')); dirs.push(d); return d; };

const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'x', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState;
const RESULT = { upserted: 1, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };

function fakeStore(over: Partial<FollowStore> = {}): FollowStore {
  return {
    replaceRelationRows: async () => RESULT, replaceInterval: async () => RESULT, relationDigest: async () => ({ rows: 0, digest: '' }),
    relationEntries: async () => [], allocatorCheck: async () => [], holdOwnerOnly: async () => false, factFingerprints: async (texts) => texts.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })),
    seedPlan: async () => ({ relations: [], carried: [], not_copied: [], gap_columns: [] }) as never, ...over,
  };
}

function childOn(dir: string, over: Partial<FollowStore> = {}, owner = true, now = () => Date.now()) {
  const lines: Array<Record<string, unknown>> = [];
  const child = new FollowChild({ dir, store: async () => fakeStore(over), owner: () => owner, writeControl: (l) => lines.push(JSON.parse(l)), now });
  return { child, lines };
}
const apply = (committed_at: number, extra: Record<string, unknown> = {}) => ({ t: 'apply' as const, seq: 1, committed_at, relation: 'pages', generation: 1, keys: [], rows: [{ fact: 'x' }], digests: [], ...extra });
const rpc = (id: number, method: string, args: Record<string, unknown> = {}) => ({ t: 'rpc' as const, id, method, args });

describe('lag histogram', () => {
  test('buckets are powers of two and p99 is the upper bound of its bucket', () => {
    expect([0, 0.5, 1, 3, 4, 1000].map(lagBucket)).toEqual([0, 0, 1, 2, 3, 10]);
    expect(lagP99([])).toBeNull();
    const counts: number[] = [];
    counts[lagBucket(3)] = 99;
    counts[lagBucket(1000)] = 1;
    expect(lagP99(counts)).toBe(4);
    counts[lagBucket(1000)] = 2;
    expect(lagP99(counts)).toBe(1024);
  });
});

describe('follow child', () => {
  test('applies rows, counts them and samples lag; the watermark advances only while valid', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const { child, lines } = childOn(dir, {}, true, () => 10_000);
    child.handle(rpc(1, 'watermark', { valid: true, since: 9_500 })); // a pass that started before this session: refused
    child.handle(rpc(2, 'watermark', { valid: true, since: 10_500 }));
    child.handle(apply(9_000));
    await child.close();
    const file = readFollowerFile(dir)!;
    // The pass restored coverage through 10_500; a write that committed earlier, applied after it, never moves the watermark back.
    expect(file).toMatchObject({ epoch_id: 'seed-1', seed_id: 'seed-1', applied_rows: 1, last_seq: 1, watermark: { valid: true, through: new Date(10_500).toISOString() } });
    expect(file.lag.epoch[lagBucket(1000)]).toBe(1);
    expect(lines[1]).toMatchObject({ t: 'resp', id: 2, ok: true });
  });

  test('two writes that commit out of call order: the watermark never claims the one still queued, and never moves back', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 10_000;
    const during: Array<string | null> = [];
    let calls = 0;
    // Each apply moves the clock past the flush interval, so follower.json shows the watermark after every apply.
    const { child } = childOn(dir, {
      replaceRelationRows: async () => { if (calls++ > 0) during.push(readFollowerFile(dir)!.watermark.through); clock += 5_000; return RESULT; },
    }, true, () => clock);
    child.handle(rpc(1, 'watermark', { valid: true, since: 10_500 }));
    child.handle(apply(12_000, { seq: 1 })); // called first, committed later
    child.handle(apply(11_951, { seq: 2 })); // called second, committed 49 ms earlier
    await child.close();
    // While the second write waited, the watermark stayed before its commit time: the store did not hold its row yet.
    expect(during).toHaveLength(1);
    expect(Date.parse(during[0]!)).toBeLessThan(11_951);
    // Once both are applied, every write up to the later commit time is in the store, and the watermark says so.
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: true, through: new Date(12_000).toISOString() });
  });

  test('an evidence epoch that differs from the seed id still follows, digests and replaces intervals under the real seed id', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeFileSync(join(dir, 'follower.json'), JSON.stringify({
      version: 1, epoch_id: 'manifest-epoch', seed_id: 'seed-1', epoch_started_at: 't', updated_at: new Date().toISOString(), applied_rows: 3, queue_depth: 0, lag_ms: 0,
      last_seq: 1, watermark: { valid: true, through: null, invalidated_reason: null }, lag: { epoch: [], hours: {} }, fingerprints: { checked_rows: 0, mismatches: 0 },
      probe: { state: 'not_run', checked_at: null, server_version: null, collation: null, mismatches: 0 }, allocators: { verified: false, checked_at: null },
    }));
    const seen: string[] = [];
    const named = (name: string) => async (id: string) => { seen.push(`${name}:${id}`); return name === 'relationDigest' ? { rows: 0, digest: '' } : RESULT; };
    const { child, lines } = childOn(dir, {
      replaceRelationRows: named('replace') as never, relationDigest: named('relationDigest') as never, replaceInterval: named('interval') as never,
    });
    child.handle(apply(1));
    child.handle(rpc(1, 'relationDigest', { relation: 'pages' }));
    child.handle(rpc(2, 'replaceInterval', { relation: 'pages', generation: 1, rows: [], digests: [] }));
    await child.close();
    expect(seen).toEqual(['replace:seed-1', 'relationDigest:seed-1', 'interval:seed-1']);
    expect(lines.map((l) => l.ok)).toEqual([true, true]);
    expect(readFollowerFile(dir)).toMatchObject({ applied_rows: 5, seed_id: 'seed-1' }); // the 3 rows it kept, plus the apply and the interval
    expect(buildFollowStatus(dir, STATE).follower).toMatchObject({ applied_rows: 5 });
    expect(buildFollowStatus(dir, STATE).follower.state).not.toBe('stopped'); // a new owner session is `invalid` until a pass settles it; `stopped` would mean the file was ignored
  });

  test('a follower.json from before the seed id was written still counts as the same seed', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeFileSync(join(dir, 'follower.json'), JSON.stringify({
      version: 1, epoch_id: 'seed-1', epoch_started_at: 't', updated_at: new Date().toISOString(), applied_rows: 7, queue_depth: 0, lag_ms: 0, last_seq: 1,
      watermark: { valid: true, through: null, invalidated_reason: null }, lag: { epoch: [], hours: {} }, fingerprints: { checked_rows: 0, mismatches: 0 },
      probe: { state: 'not_run', checked_at: null, server_version: null, collation: null, mismatches: 0 }, allocators: { verified: false, checked_at: null },
    }));
    const { child } = childOn(dir);
    await child.close();
    expect(readFollowerFile(dir)).toMatchObject({ applied_rows: 7, seed_id: 'seed-1' });
  });

  test('a fingerprint the store computes differently is counted, per row, in the epoch totals', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const { child } = childOn(dir);
    child.handle(apply(1, { rows: [{ fact: 'a' }, { fact: 'b' }], fp: [['a', 'b'], ['x', 'y']] }));
    await child.close();
    expect(readFollowerFile(dir)!.fingerprints).toEqual({ checked_rows: 2, mismatches: 1 });
    expect(countFingerprintMismatches([['a', 'b']], [{ fingerprint: 'a', fingerprint_v1: 'c' }])).toBe(1);
    expect(countFingerprintMismatches([['a', 'b']], [])).toBe(1);
  });

  test('a new session is invalid until a pass starts after it; a later invalidation needs a later pass; the first reason stays', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 5_000;
    const { child, lines } = childOn(dir, { replaceRelationRows: async () => { throw Object.assign(new Error('x'), { code: 'invalid_state' }); } }, true, () => clock);
    child.handle(rpc(1, 'watermark', { valid: true, since: 4_000 })); // older than the session start
    await child.close(); // events run in order but later than the call: settle between clock changes
    clock = 6_000;
    child.handle(apply(1)); // fails: a full obligation at 6000
    child.handle(rpc(2, 'watermark', { valid: true, since: 5_500 }));
    child.handle(rpc(3, 'watermark', { valid: true, since: 6_500 }));
    child.handle({ t: 'watermark', valid: false, reason: 'later_reason' });
    child.handle(rpc(4, 'state'));
    await child.close();
    const state = (id: number) => lines.find((l) => l.id === id);
    expect(state(1)).toMatchObject({ ok: true, value: { valid: false, invalidated_reason: 'not_reconciled' } });
    expect(state(2)).toMatchObject({ value: { valid: false, invalidated_reason: 'not_reconciled' } });
    expect(state(3)).toMatchObject({ value: { valid: true, invalidated_reason: null } });
    expect(state(4)).toMatchObject({ value: { valid: false, invalidated_reason: 'later_reason' } });
  });

  test('a dirty relation is settled by a pass for it that started after it; a full pass settles everything older', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const { child, lines } = childOn(dir, {}, true, () => clock);
    child.handle(rpc(1, 'watermark', { valid: true, since: 1_500 })); // the session start
    clock = 2_000;
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages' });
    await child.close();
    clock = 3_000;
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags' });
    child.handle(rpc(2, 'watermark', { valid: true, since: 2_500, relations: ['pages', 'tags'] })); // tags was marked after it started
    child.handle(rpc(3, 'watermark', { valid: true, since: 3_500, relations: ['tags'] }));
    child.handle(rpc(4, 'watermark', { valid: true, since: 3_600 }));
    await child.close();
    const state = (id: number) => (lines.find((l) => l.id === id) as { value: { valid: boolean; invalidated_reason: string | null } }).value;
    expect(state(2)).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
    expect(state(3)).toMatchObject({ valid: true });
    expect(state(4)).toMatchObject({ valid: true });
  });

  test('every owner session starts invalid, even after a clean stop', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const first = childOn(dir);
    first.child.handle(rpc(1, 'watermark', { valid: true, since: Date.now() + 10 }));
    await first.child.close();
    expect(readFollowerFile(dir)!.watermark.valid).toBe(true);
    const second = childOn(dir);
    second.child.tick();
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'follower_session_start' });
  });

  test('another process\'s child leaves lines; the owner reads them before it advances the watermark and holds a lease past them', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 10_000;
    const owner = childOn(dir, {}, true, () => clock);
    const client = childOn(dir, {}, false, () => clock);
    owner.child.handle(rpc(1, 'watermark', { valid: true, since: 10_500 }));
    await owner.child.close();
    clock = 20_000;
    client.child.handle(apply(1)); // a client child cannot apply: it tells the owner
    await client.child.close();
    expect(readFileSync(join(dir, 'follower-invalidations.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    owner.child.handle(rpc(2, 'watermark', { valid: true, since: 20_500 })); // inside the one-second lease after the line
    await owner.child.close();
    clock = 22_000;
    owner.child.handle(rpc(3, 'watermark', { valid: true, since: 21_500 }));
    await owner.child.close();
    const state = (id: number) => (owner.lines.find((l) => l.id === id) as { value: { valid: boolean; invalidated_reason: string | null } }).value;
    expect(state(2)).toMatchObject({ valid: false });
    expect(state(3)).toMatchObject({ valid: true });
  });

  test('a malformed line or an unreadable invalidations file leaves the watermark waiting for a full pass', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const file = join(dir, 'follower-invalidations.jsonl');
    let clock = 10_000;
    const { child, lines } = childOn(dir, {}, true, () => clock);
    const state = (id: number) => (lines.find((l) => l.id === id) as { value: { valid: boolean; invalidated_reason: string | null } }).value;
    child.handle(rpc(1, 'watermark', { valid: true, since: 10_500 })); // no file yet: nothing to read
    await child.close();
    expect(state(1)).toMatchObject({ valid: true });
    clock = 20_000;
    writeFileSync(file, 'not json\n');
    child.handle(rpc(2, 'watermark', { valid: true, since: 15_000 }));
    await child.close();
    expect(state(2)).toMatchObject({ valid: false, invalidated_reason: 'full_required' });
    child.handle(rpc(3, 'watermark', { valid: true, since: 20_500 }));
    await child.close();
    expect(state(3)).toMatchObject({ valid: true });
    clock = 30_000;
    rmSync(file);
    mkdirSync(file); // present but not readable as a file
    child.handle(rpc(4, 'watermark', { valid: true, since: 25_000 }));
    await child.close();
    expect(state(4)).toMatchObject({ valid: false, invalidated_reason: 'full_required' });
  });

  test('rows the store displaced make the relation dirty, and the parent is told', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const { child, lines } = childOn(dir, { replaceRelationRows: async () => ({ ...RESULT, displaced: 1 }) }, true, () => clock);
    child.handle(rpc(1, 'watermark', { valid: true, since: 1_500 }));
    await child.close();
    clock = 2_000;
    child.handle(apply(1_900, { relation: 'content_chunks' }));
    child.handle(rpc(2, 'watermark', { valid: true, since: 2_500, relations: ['tags'] }));
    child.handle(rpc(3, 'watermark', { valid: true, since: 2_600, relations: ['content_chunks'] }));
    child.handle(rpc(4, 'watermark', { valid: true, since: 2_600, relations: ['code_edges_chunk', 'code_edges_symbol'] }));
    await child.close();
    // A displaced chunk keeps its code edges, which the primary may have removed with it: they are rechecked too.
    expect(lines.filter((l) => l.t === 'dirty')).toEqual(['content_chunks', 'code_edges_chunk', 'code_edges_symbol'].map((relation) => ({ t: 'dirty', relation })));
    expect(lines.find((l) => l.id === 2)).toMatchObject({ value: { valid: false, invalidated_reason: 'relation_dirty' } });
    expect(lines.find((l) => l.id === 3)).toMatchObject({ value: { valid: false, invalidated_reason: 'relation_dirty' } });
    expect(lines.find((l) => l.id === 4)).toMatchObject({ value: { valid: true } });
  });

  test('a displaced page makes every relation that hangs off a page dirty, not only tags', () => {
    expect(displacedClosure('pages')).toEqual(['pages', 'tags', 'content_chunks', 'links', 'timeline_entries', 'page_versions', 'raw_data',
      'wanted_links', 'takes', 'synthesis_evidence', 'page_facts_reconcile', 'entity_identities', 'link_relationships', 'link_transitions',
      'files', 'code_edges_chunk', 'code_edges_symbol']);
    expect(displacedClosure('links')).toEqual(['links']);
  });

  test('a displacement also rechecks every copied relation whose column the primary sets to NULL when the displaced row goes (a page\'s files)', () => {
    // test-reads-source-ok[structural]: the SET NULL references are DDL text (src/schema.sql); a new one must join the displaced set, and no runtime call lists them
    const schema = readFileSync(join(import.meta.dir, '..', 'src', 'schema.sql'), 'utf8');
    const seedDir = join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src', 'seed');
    // test-reads-source-ok[structural]: which relations the Rust seed copies is its table list (rust seed sources); the TS follower has no runtime view of it
    const seed = ['history.rs', 'follow.rs', 'core.rs'].map((f) => readFileSync(join(seedDir, f), 'utf8')).join('\n');
    const copied = (table: string): boolean => seed.includes(`("${table}",`) || seed.includes(`"${table}" =>`);
    let checked = 0;
    for (const parent of ['pages', 'content_chunks', 'takes', 'derived_generations']) {
      let table = '';
      for (const line of schema.split('\n')) {
        const created = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(line);
        if (created) table = created[1]!;
        if (!line.includes(`REFERENCES ${parent}(id) ON DELETE SET NULL`) || table === parent || !copied(table)) continue;
        checked++;
        expect(displacedClosure(parent)).toContain(table);
      }
    }
    expect(checked).toBeGreaterThan(0); // files.page_id at least
  });

  test("the dependents a displacement rechecks are the store's DEPENDENTS (rust/crates/gbrain-store/src/seed/follow.rs)", () => {
    // test-reads-source-ok[structural]: the store's DEPENDENTS is a Rust constant the addon does not export; the TS copy must match it row for row
    const rust = readFileSync(join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src', 'seed', 'follow.rs'), 'utf8');
    const block = rust.slice(rust.indexOf('const DEPENDENTS'), rust.indexOf('];', rust.indexOf('const DEPENDENTS')));
    const parents = new Map<string, string[]>();
    let depth = 0;
    let named = true; // the first string after a '(' that opens depth 2 names a parent, at depth 4 a dependent
    let parent = '';
    for (const token of block.slice(block.indexOf('=') + 1).matchAll(/[([]|[)\]]|"([a-z_]+)"/g)) {
      if (token[0] === '(' || token[0] === '[') { depth++; named = token[0] !== '(' || (depth !== 2 && depth !== 4); continue; }
      if (token[0] === ')' || token[0] === ']') { depth--; continue; }
      if (named) continue;
      named = true;
      if (depth === 2) parents.set(parent = token[1]!, []);
      else if (depth === 4) parents.get(parent)!.push(token[1]!);
    }
    expect(parents.size).toBeGreaterThan(0);
    for (const [name, deps] of parents) expect(displacedClosure(name).slice(1, 1 + deps.length)).toEqual(deps);
  });

  test('a child that does not own the store answers not_owner and writes nothing', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const { child, lines } = childOn(dir, {}, false);
    child.handle(apply(1));
    child.handle(rpc(1, 'relationDigest', { relation: 'pages' }));
    await child.close();
    expect(lines[0]).toMatchObject({ ok: false, error: { code: 'not_owner' } });
    expect(readFollowerFile(dir)).toBeNull();
  });
});

describe('reconciler schedule', () => {
  // A full pass starts with 'state' again (its barrier) and stops at seedPlan here.
  async function firstCheck(o: { valid: boolean; lastFullAgoMs?: number; lastFullAt?: string; progress?: boolean; ready?: () => Promise<void> }) {
    const dir = tmp();
    if (o.lastFullAgoMs !== undefined || o.lastFullAt !== undefined) {
      const at = o.lastFullAt ?? new Date(Date.now() - o.lastFullAgoMs!).toISOString();
      appendPass(dir, { id: 'p', kind: 'full', started_at: at, finished_at: at, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0 });
    }
    if (o.progress) { mkdirSync(join(dir, 'reconcile'), { recursive: true }); writeFileSync(join(dir, 'reconcile', 'progress.json'), JSON.stringify({ version: 1 })); }
    const calls: string[] = [];
    const rpc = (async (method: string) => {
      calls.push(method);
      if (method === 'state') return { valid: o.valid, through: null, invalidated_reason: null };
      throw Object.assign(new Error('stop here'), { code: 'stopped' });
    }) as never;
    const reconciler = new Reconciler({ dir, rpc, ready: o.ready, reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => undefined } });
    reconciler.startNightly();
    return { calls, reconciler };
  }
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

  test('a process that stays up checks the watermark five seconds after start (a short serve session lasts 10-20 s) and runs a full pass if it is invalid', async () => {
    jest.useFakeTimers();
    try {
      for (const valid of [false, true]) {
        const { calls, reconciler } = await firstCheck({ valid, lastFullAgoMs: 60_000 });
        jest.advanceTimersByTime(4_000);
        await flush();
        expect(calls).toEqual([]);
        jest.advanceTimersByTime(2_000);
        await flush();
        expect(calls.includes('seedPlan')).toBe(!valid);
        reconciler.stop();
      }
    } finally { jest.useRealTimers(); }
  });

  test('a valid watermark still gets a full pass at the first check when none ran, the last is 24 h old, or one was left half done', async () => {
    jest.useFakeTimers();
    try {
      for (const o of [{ valid: true }, { valid: true, lastFullAgoMs: 25 * 3_600_000 }, { valid: true, lastFullAgoMs: 60_000, progress: true }]) {
        const { calls, reconciler } = await firstCheck(o);
        jest.advanceTimersByTime(6_000);
        await flush();
        expect(calls.includes('seedPlan')).toBe(true);
        reconciler.stop();
      }
    } finally { jest.useRealTimers(); }
  });

  test('a last full pass that finished in the future (a clock set back) or at an unreadable time makes a full pass due, at the first check and at the 15-minute tick', async () => {
    jest.useFakeTimers();
    try {
      const times = [new Date(Date.now() + 3_600_000).toISOString(), new Date(Date.now() + 30 * 86_400_000).toISOString(), 'not-a-time'];
      for (const lastFullAt of times) {
        const first = await firstCheck({ valid: true, lastFullAt });
        jest.advanceTimersByTime(6_000);
        await flush();
        expect({ lastFullAt, at: 'first check', ran: first.calls.includes('seedPlan') }).toEqual({ lastFullAt, at: 'first check', ran: true });
        first.reconciler.stop();
        // The tick on its own: the first check never gets past its wait.
        const tick = await firstCheck({ valid: true, lastFullAt, ready: () => new Promise<void>(() => undefined) });
        jest.advanceTimersByTime(15 * 60_000 + 1_000);
        await flush();
        expect({ lastFullAt, at: 'tick', ran: tick.calls.includes('seedPlan') }).toEqual({ lastFullAt, at: 'tick', ran: true });
        tick.reconciler.stop();
      }
    } finally { jest.useRealTimers(); }
  });

  test('the first check waits for the seal confirmation, and a process stopped before it runs nothing', async () => {
    jest.useFakeTimers();
    try {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { release = resolve; });
      const { calls, reconciler } = await firstCheck({ valid: false, ready: () => ready });
      jest.advanceTimersByTime(6_000);
      await flush();
      expect(calls).toEqual([]);
      release();
      await flush();
      expect(calls.includes('seedPlan')).toBe(true);
      reconciler.stop();
      const second = await firstCheck({ valid: false, ready: () => ready });
      second.reconciler.stop();
      jest.advanceTimersByTime(6_000);
      await flush();
      expect(second.calls).toEqual([]);
    } finally { jest.useRealTimers(); }
  });
  describe('a failed full pass', () => {
    // A pass that fails (the primary or the store refused a call) leaves the watermark invalid. The hourly check
    // (`INVALID_RETRY_MS`) is too slow for a failure that is usually a one-off, so the next full pass comes sooner.
    async function failing() {
      const dir = tmp();
      const seedPlans: number[] = [];
      const rpc = (async (method: string) => {
        if (method === 'state') return { valid: false, through: null, invalidated_reason: 'not_reconciled' };
        seedPlans.push(Date.now());
        throw Object.assign(new Error('the store refused'), { code: 'test_refused' });
      }) as never;
      const reconciler = new Reconciler({ dir, rpc, reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => undefined } });
      reconciler.startNightly();
      return { seedPlans, reconciler, dir };
    }
    const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
    const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };

    test('is tried again after a minute, then after two, four and eight, and never less often than every 15 minutes', async () => {
      jest.useFakeTimers();
      try {
        const { seedPlans, reconciler } = await failing();
        // The first check at five seconds runs a full pass (the watermark is invalid) and it fails: that is attempt 1.
        await advance(6_000);
        expect(seedPlans.length).toBe(1);
        for (const [attempt, delayMs] of [[2, 60_000], [3, 120_000], [4, 240_000], [5, 480_000], [6, 900_000], [7, 900_000]] as const) {
          await advance(delayMs - 2_000); // the test clock is 1 s past the end of the last attempt, so this stops 1 s before the retry
          expect({ attempt, tooSoon: seedPlans.length }).toEqual({ attempt, tooSoon: attempt - 1 });
          await advance(2_000);
          expect({ attempt, tried: seedPlans.length }).toEqual({ attempt, tried: attempt });
        }
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });

    test('is not tried again once the reconciler is stopped', async () => {
      jest.useFakeTimers();
      try {
        const { seedPlans, reconciler } = await failing();
        await advance(6_000);
        expect(seedPlans.length).toBe(1);
        reconciler.stop();
        await advance(30 * 60_000);
        expect(seedPlans.length).toBe(1);
      } finally { jest.useRealTimers(); }
    });
  });

  // Which full passes are tried again: decided from the pass's outcome (retry eligibility), through the real reconciler
  // with a store and a primary that answer for a pass with no relations.
  describe('which full passes are tried again', () => {
    type Mode = { allocator?: 'throws'; probe?: 'throws'; watermark?: 'valid' | 'invalid' | 'throws' };
    async function walking(mode: Mode, opts: { startNightly?: boolean } = {}) {
      const dir = tmp();
      const starts: number[] = [];
      const m: Mode = { ...mode };
      const rpc = (async (method: string) => {
        if (method === 'state') return { valid: false, through: null, invalidated_reason: 'not_reconciled', continuity: null };
        if (method === 'seedPlan') { starts.push(Date.now()); return { relations: [], carried: [], not_copied: [], gap_columns: [] }; }
        if (method === 'allocatorCheck') { if (m.allocator === 'throws') throw Object.assign(new Error('x'), { code: 'allocator_down' }); return []; }
        if (method === 'watermark') {
          if (m.watermark === 'throws') throw Object.assign(new Error('timed out'), { code: 'rpc_timeout' });
          return { valid: m.watermark !== 'invalid', through: null, invalidated_reason: m.watermark === 'invalid' ? 'relation_dirty' : null };
        }
        return null;
      }) as never;
      const reads = {
        pauseMs: 0, close: async () => undefined,
        // The primary has no tables, and its probe query fails when asked to.
        read: async (fn: (tx: unknown, query: unknown) => Promise<unknown>) => fn({ executeRaw: async () => { if (m.probe === 'throws') throw new Error('primary down'); return [{ n: '0' }]; } }, async () => []),
      } as never;
      const reconciler = new Reconciler({ dir, rpc, reads });
      if (opts.startNightly !== false) reconciler.startNightly();
      return { starts, reconciler, mode: m, dir };
    }
    const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
    const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
    const cases: Array<[string, Mode, boolean]> = [
      ['an allocator check that fails', { allocator: 'throws' }, true],
      ['a probe that fails', { probe: 'throws' }, true],
      ['a restore the child acknowledged as invalid', { watermark: 'invalid' }, true],
      ['a restore that timed out', { watermark: 'throws' }, true],
      ['a pass that ended clean and restored the watermark', {}, false],
    ];
    for (const [what, mode, retried] of cases) {
      test(`${what} ${retried ? 'is tried again after a minute' : 'is not tried again'}`, async () => {
        jest.useFakeTimers();
        try {
          const { starts, reconciler } = await walking(mode);
          await advance(6_000);
          expect(starts.length).toBe(1);
          await advance(58_000); // 64 s: the pass ended at 5 s, its retry is due at 65 s
          expect(starts.length).toBe(1);
          await advance(2_000);
          expect(starts.length).toBe(retried ? 2 : 1);
          if (!retried) { await advance(14 * 60_000); expect(starts.length).toBe(1); }
          reconciler.stop();
        } finally { jest.useRealTimers(); }
      });
    }

    test('a pass that then ends clean ends the run: the delay starts again at a minute, not where the doubling had reached', async () => {
      jest.useFakeTimers();
      try {
        const { starts, reconciler, mode } = await walking({ allocator: 'throws' });
        await advance(6_000); // attempt 1 fails at 5 s; attempt 2 at 65 s fails; attempt 3 at 185 s will be clean
        await advance(60_000);
        expect(starts.length).toBe(2);
        mode.allocator = undefined;
        await advance(120_000);
        expect(starts.length).toBe(3);
        await advance(30 * 60_000); // clean: nothing more is scheduled
        expect(starts.length).toBe(3);
        // A later failure (the nightly full pass, 24 h on) starts over at one minute, not at four.
        mode.allocator = 'throws';
        await advance(24 * 3_600_000);
        const before = starts.length;
        expect(before).toBeGreaterThan(3);
        await advance(59_000);
        expect(starts.length).toBe(before);
        await advance(2_000 + 14 * 60_000); // the 15-minute tick can also start one: count only that a retry follows within the minute
        expect(starts.length).toBeGreaterThan(before);
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });

    test('a full pass started by anyone else takes the pending retry over: the old timer does not start another pass, and a new one is set from the new pass\'s own outcome', async () => {
      jest.useFakeTimers();
      try {
        const { starts, reconciler } = await walking({ allocator: 'throws' });
        await advance(6_000); // attempt 1 failed at 5 s; its retry was due at 65 s
        expect(starts.length).toBe(1);
        const manual = await reconciler.run('full', undefined, { resume: false }); // at 6 s: fails too, so the next delay is two minutes
        expect(manual.error).toContain('allocator_check');
        expect(starts.length).toBe(2);
        await advance(94_000); // 100 s: past the old retry time, short of the new one (6 s + 120 s)
        expect(starts.length).toBe(2);
        await advance(27_000); // 127 s
        expect(starts.length).toBe(3);
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });

    test('stop() while a retry is pending cancels it, and a reconciler that never started its timers sets none', async () => {
      jest.useFakeTimers();
      try {
        const { starts, reconciler } = await walking({ allocator: 'throws' });
        await advance(6_000);
        expect(starts.length).toBe(1);
        reconciler.stop();
        await advance(30 * 60_000);
        expect(starts.length).toBe(1);
        const oneShot = await walking({ allocator: 'throws' }, { startNightly: false });
        const pass = await oneShot.reconciler.run('full');
        expect(pass.error).toContain('allocator_check:allocator_down');
        await advance(30 * 60_000);
        expect(oneShot.starts.length).toBe(1);
      } finally { jest.useRealTimers(); }
    });
  });

  // Which full passes get a retry is one rule (`retryEligible`). It is read as a table, through a namespace import so this file
  // still loads on a tree that does not export it.
  describe('the retry eligibility rule', () => {
    const eligible = (kind: 'full' | 'dirty', error: string | undefined, restored: string): boolean =>
      (reconcileModule as unknown as { retryEligible: (rec: unknown, restored: string) => boolean }).retryEligible({ kind, error }, restored);
    const table: Array<[string, 'full' | 'dirty', string | undefined, string, boolean]> = [
      ['a clean full pass whose restore was acknowledged valid', 'full', undefined, 'valid', false],
      ['a full pass whose restore the child acknowledged as invalid', 'full', undefined, 'invalid', true],
      ['a full pass whose restore call failed', 'full', undefined, 'failed', true],
      ['a full pass that was invalidated while it ran, so its restore was not asked for', 'full', undefined, 'invalidated', true],
      ['a full pass whose restore was not asked for, with no other reason', 'full', undefined, 'skipped', false],
      ['a full pass with a failed repair', 'full', 'page_not_found: x', 'skipped', true],
      ['a full pass with a failed allocator check', 'full', 'allocator_check:down', 'valid', true],
      ['a full pass with a failed probe', 'full', 'probe:failed', 'valid', true],
      ['a full pass stopped by a close', 'full', 'stopped', 'skipped', false],
      ['a full pass stopped by a close, whatever the restore', 'full', 'stopped', 'failed', false],
      ['a dirty pass that failed', 'dirty', 'page_not_found: x', 'skipped', false],
      ['a dirty pass whose restore the child refused', 'dirty', undefined, 'invalid', false],
    ];
    for (const [what, kind, error, restored, expected] of table) {
      test(`${what} is ${expected ? '' : 'not '}tried again`, () => { expect(eligible(kind, error, restored)).toBe(expected); });
    }
  });

  // Full passes that overlap: one queued behind another (the 15-minute tick, a first check, a retry) is a successor, and it
  // takes the retry over. A retry that the earlier pass sets after the successor was queued must not outlive it.
  describe('a full pass queued behind another', () => {
    type Step = { gate?: Promise<void>; fail?: boolean };
    async function scripted(steps: Step[]) {
      const dir = tmp();
      const starts: number[] = [];
      const rpc = (async (method: string) => {
        if (method === 'state') return { valid: false, through: null, invalidated_reason: 'not_reconciled', continuity: null };
        if (method === 'seedPlan') {
          const step = steps[starts.length] ?? {};
          starts.push(Date.now());
          if (step.gate) await step.gate;
          if (step.fail) throw Object.assign(new Error('the store refused'), { code: 'test_refused' });
          return { relations: [], carried: [], not_copied: [], gap_columns: [] };
        }
        if (method === 'watermark') return { valid: true, through: null, invalidated_reason: null };
        return method === 'allocatorCheck' ? [] : null;
      }) as never;
      const reads = { pauseMs: 0, close: async () => undefined, read: async (fn: (tx: unknown, query: unknown) => Promise<unknown>) => fn({ executeRaw: async () => [{ n: '0' }] }, async () => []) } as never;
      const reconciler = new Reconciler({ dir, rpc, reads });
      reconciler.startNightly();
      return { starts, reconciler };
    }
    const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
    const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
    const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; };

    // The first full pass is slow (held at its start). The 15-minute tick finds no full pass on record and queues a second.
    // The first then fails, and the second ends clean: the first's failure must not leave a retry behind.
    test('a successor that ends clean leaves no retry behind from the pass it waited for', async () => {
      jest.useFakeTimers();
      try {
        const first = gate();
        const { starts, reconciler } = await scripted([{ gate: first.wait, fail: true }, {}]);
        await advance(6_000);
        expect(starts.length).toBe(1);
        await advance(15 * 60_000); // the tick queues the second pass behind the first
        expect(starts.length).toBe(1);
        first.open();
        await settle();
        expect(starts.length).toBe(2); // the second ran and restored the watermark
        await advance(2 * 60_000); // past the first pass's would-be retry
        expect(starts.length).toBe(2);
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });

    // The same, but the successor is still running when the stale retry would fire: it must not queue a third pass behind it.
    test('a successor still running past the failed pass\'s retry deadline has no third pass queued behind it', async () => {
      jest.useFakeTimers();
      try {
        const first = gate();
        const second = gate();
        const { starts, reconciler } = await scripted([{ gate: first.wait, fail: true }, { gate: second.wait }, {}]);
        await advance(6_000);
        await advance(15 * 60_000);
        first.open();
        await settle();
        expect(starts.length).toBe(2); // the second is running, held
        await advance(2 * 60_000); // the stale retry's moment passes while the second runs
        second.open();
        await settle();
        await advance(2 * 60_000);
        expect(starts.length).toBe(2); // nothing ran after the second ended clean
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });

    // A pass queued over a pending retry takes it over, and while it is held the old deadline passes with nothing started.
    test('a full pass held over a pending retry takes it over: the old deadline passes and no second pass starts', async () => {
      jest.useFakeTimers();
      try {
        const held = gate();
        const { starts, reconciler } = await scripted([{ fail: true }, { gate: held.wait, fail: true }, {}]);
        await advance(6_000); // fails at 5 s: its retry is due at 65 s
        expect(starts.length).toBe(1);
        const manual = reconciler.run('full', undefined, { resume: false }); // queued at 6 s, held at its start
        await settle();
        expect(starts.length).toBe(2);
        await advance(10 * 60_000); // far past 65 s
        expect(starts.length).toBe(2);
        held.open();
        expect((await manual).error).toContain('test_refused'); // the second failure in a row: its own retry is two minutes on, nothing is left over from before
        await advance(118_000);
        expect(starts.length).toBe(2);
        await advance(3_000);
        expect(starts.length).toBe(3);
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });
  });

  // Readiness asks for three consecutive clean full passes. A pass whose coverage restore was refused restored nothing, so it
  // is not a clean pass, and the retries that follow it must not make it look like one.
  describe('the clean streak after refused restores', () => {
    const settle = async () => { for (let i = 0; i < 300; i++) await Promise.resolve(); };
    function refusing(answers: Array<'invalid' | 'valid'>) {
      const dir = tmp();
      const starts: number[] = [];
      const rpc = (async (method: string) => {
        if (method === 'state') return { valid: false, through: null, invalidated_reason: 'not_reconciled', continuity: null };
        if (method === 'seedPlan') { starts.push(Date.now()); return { relations: [], carried: [], not_copied: [], gap_columns: [] }; }
        if (method === 'watermark') { const a = answers[starts.length - 1]!; return { valid: a === 'valid', through: null, invalidated_reason: a === 'valid' ? null : 'relation_dirty' }; }
        return method === 'allocatorCheck' ? [] : null;
      }) as never;
      const reads = { pauseMs: 0, close: async () => undefined, read: async (fn: (tx: unknown, query: unknown) => Promise<unknown>) => fn({ executeRaw: async () => [{ n: '0' }] }, async () => []) } as never;
      const reconciler = new Reconciler({ dir, rpc, reads });
      reconciler.startNightly();
      return { dir, starts, reconciler };
    }
    const reconcile = (dir: string) => buildFollowStatus(dir, null).reconcile;

    test('two refused restores and one good retry, through the real timers, leave one clean full pass and not three', async () => {
      jest.useFakeTimers();
      try {
        const { dir, starts, reconciler } = refusing(['invalid', 'invalid', 'valid']);
        const t0 = Date.now();
        for (let second = 0; second < 600 && starts.length < 3; second++) { jest.advanceTimersByTime(1_000); await settle(); }
        await settle();
        expect(starts.length).toBe(3);
        expect(Math.round((Date.now() - t0) / 1_000)).toBe(185); // the first check at 5 s, retries a minute and two minutes on
        expect(reconcile(dir).consecutive_clean_full_passes).toBe(1);
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });

    test('a pass whose restore was refused shows reconcile state error and no clean pass; the next good one shows ok and one', async () => {
      jest.useFakeTimers();
      try {
        const { dir, starts, reconciler } = refusing(['invalid', 'valid']);
        jest.advanceTimersByTime(6_000);
        await settle();
        expect(starts.length).toBe(1);
        expect(reconcile(dir)).toMatchObject({ state: 'error', consecutive_clean_full_passes: 0 });
        jest.advanceTimersByTime(60_000);
        await settle();
        expect(starts.length).toBe(2);
        expect(reconcile(dir)).toMatchObject({ state: 'ok', consecutive_clean_full_passes: 1 });
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });
  });

  // A retry's delay starts again at a minute after a clean pass: exactly a minute, so a delay that kept doubling would fail.
  describe('the retry delay after a clean pass', () => {
    test('is a minute again, not where the doubling had reached', async () => {
      jest.useFakeTimers();
      try {
        const dir = tmp();
        const starts: number[] = [];
        let refuse = true;
        const rpc = (async (method: string) => {
          if (method === 'state') return { valid: false, through: null, invalidated_reason: 'not_reconciled', continuity: null };
          if (method === 'seedPlan') { starts.push(Date.now()); if (refuse) throw Object.assign(new Error('refused'), { code: 'test_refused' }); return { relations: [], carried: [], not_copied: [], gap_columns: [] }; }
          if (method === 'watermark') return { valid: true, through: null, invalidated_reason: null };
          return method === 'allocatorCheck' ? [] : null;
        }) as never;
        const reads = { pauseMs: 0, close: async () => undefined, read: async (fn: (tx: unknown, query: unknown) => Promise<unknown>) => fn({ executeRaw: async () => [{ n: '0' }] }, async () => []) } as never;
        const reconciler = new Reconciler({ dir, rpc, reads });
        reconciler.startNightly();
        const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
        const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
        await advance(6_000); // fails at 5 s; again at 65 s (delay 2 min), again at 185 s (delay 4 min)
        await advance(60_000 + 120_000);
        expect(starts.length).toBe(3);
        refuse = false;
        await advance(240_000); // the fourth is clean: the run of failures ends
        expect(starts.length).toBe(4);
        refuse = true;
        const failed = await reconciler.run('full'); // a fresh failure, 1 s past the clean pass: the delay is a minute, not 8
        expect(failed.error).toContain('test_refused');
        expect(starts.length).toBe(5);
        await advance(59_000);
        expect(starts.length).toBe(5);
        await advance(2_000);
        expect(starts.length).toBe(6);
        reconciler.stop();
      } finally { jest.useRealTimers(); }
    });
  });
});

describe('reconciler exit step (drainDirty)', () => {
  const noReads = { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => undefined };
  const passesOf = (dir: string): Array<Record<string, unknown>> => {
    try { return readFileSync(join(dir, 'reconcile', 'passes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };

  test('with nothing dirty it calls nothing, writes nothing and returns at once', async () => {
    const calls: string[] = [];
    const dir = tmp();
    const reconciler = new Reconciler({ dir, rpc: (async (m: string) => { calls.push(m); return {}; }) as never, reads: noReads });
    const t0 = Date.now();
    expect(await reconciler.drainDirty(5_000)).toEqual({ relations: [], capped: false });
    expect(Date.now() - t0).toBeLessThan(100);
    expect(calls).toEqual([]);
    expect(passesOf(dir)).toEqual([]);
    reconciler.stop();
  });

  test('a relation marked dirty is passed for now, not after the debounce, and the debounce does not run it again', async () => {
    jest.useFakeTimers();
    try {
      const calls: Array<[string, unknown]> = [];
      const rpc = (async (method: string, args: unknown) => {
        calls.push([method, args]);
        if (method === 'state') return { valid: false, through: null, invalidated_reason: 'follower_session_start' };
        throw Object.assign(new Error('stop here'), { code: 'stopped' });
      }) as never;
      const reconciler = new Reconciler({ dir: tmp(), rpc, reads: noReads });
      reconciler.markDirty('links');
      expect(await reconciler.drainDirty(5_000)).toEqual({ relations: ['links'], capped: false });
      expect(calls.map(([m]) => m)).toEqual(['state', 'seedPlan']);
      jest.advanceTimersByTime(10_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(calls.map(([m]) => m)).toEqual(['state', 'seedPlan']); // the cleared debounce never fires a second pass
      expect(calls.some(([m]) => m === 'watermark')).toBe(false); // a failed pass restores nothing
      reconciler.stop();
    } finally { jest.useRealTimers(); }
  });

  test('at the cap the relations stay dirty: no coverage restore, an exit_cap record names them, the reconciler is stopped', async () => {
    const calls: string[] = [];
    const dir = tmp();
    const rpc = ((method: string) => {
      calls.push(method);
      if (method === 'state') return Promise.resolve({ valid: false, through: null, invalidated_reason: 'follower_session_start' });
      return new Promise(() => undefined); // seedPlan never answers: the pass outlives the cap
    }) as never;
    const reconciler = new Reconciler({ dir, rpc, reads: noReads });
    reconciler.markDirty('pages');
    reconciler.markDirty('tags');
    const t0 = Date.now();
    expect(await reconciler.drainDirty(50)).toEqual({ relations: ['pages', 'tags'], capped: true });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(45);
    expect(took).toBeLessThan(1_000);
    expect(calls).not.toContain('watermark');
    const [rec, ...rest] = passesOf(dir);
    expect(rest).toEqual([]);
    expect(rec).toMatchObject({ kind: 'dirty', error: 'exit_cap', unreconciled: ['pages', 'tags'], repaired_rows: 0 });
    // Stopped: a later exit step or mark runs nothing.
    reconciler.markDirty('links');
    expect(await reconciler.drainDirty(5_000)).toEqual({ relations: ['links'], capped: false });
    expect(calls).toEqual(['state', 'seedPlan']);
  });
});

describe('probe record', () => {
  test('passes when both sides agree and fails with the mismatch count', () => {
    const sql = PROBE_CORPUS.map((): [string, string] => ['a', 'b']);
    const same = PROBE_CORPUS.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' }));
    const meta = { server_version: '17.0', collation: 'C' };
    expect(probeRecord(sql, same, meta, new Date(0))).toMatchObject({ state: 'pass', mismatches: 0, server_version: '17.0' });
    expect(probeRecord(sql, [{ fingerprint: 'z', fingerprint_v1: 'b' }, ...same.slice(1)], meta, new Date(0))).toMatchObject({ state: 'fail', mismatches: 1 });
  });
});

describe('fingerprint probe v2: per-code-point answers', () => {
  const ref = { lower: [[65, 97], [0x130, 0x69]] as Array<[number, number]>, space: [32, 0x85] };
  const same: CharRow[] = [{ cp: 65, l: 97, n: 1, sp: false }, { cp: 0x130, l: 0x69, n: 1, sp: false }, { cp: 32, l: 32, n: 1, sp: true }, { cp: 0x85, l: 0x85, n: 1, sp: true }];
  const record = (meta: Parameters<typeof probeRecord>[2]) => probeRecord(
    PROBE_CORPUS.map((): [string, string] => ['a', 'b']), PROBE_CORPUS.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })), meta, new Date(0));

  test('a host that answers like PGLite has no differing code points', () => {
    expect(differingCodePoints(same, ref)).toEqual([]);
  });

  test('names a changed lower() answer, a missing one, a multi-character one, the sigma rule and both space differences', () => {
    const rows = same.filter((r) => r.cp !== 0x85).map((r) => (r.cp === 65 ? { ...r, l: 98 } : r)); // U+0085 gone from the class
    expect(differingCodePoints(rows, ref)).toEqual([65, 0x85]);
    expect(differingCodePoints(same.slice(1), ref)).toEqual([65]); // the host does not lower A at all
    expect(differingCodePoints([...same, { cp: 0x130, l: 0x69, n: 2, sp: false }], ref)).toEqual([0x130]); // ICU: two code points
    expect(differingCodePoints([...same, { cp: 0x3a3, l: 0, n: -1, sp: false }], ref)).toEqual([0x3a3]); // word-final sigma
    expect(differingCodePoints([...same, { cp: 0x1680, l: 0x1680, n: 1, sp: true }], ref)).toEqual([0x1680]); // extra space (glibc)
  });

  test('a stored fact holding a differing code point fails the probe; without one the probe passes and names the code points', () => {
    const meta = { differing_code_points: ['U+1680'], differing_code_points_total: 1 };
    expect(record({ ...meta, facts_with_differing_code_points: 1 })).toMatchObject({ state: 'fail', facts_with_differing_code_points: 1 });
    expect(record({ ...meta, facts_with_differing_code_points: 0 })).toMatchObject({ state: 'pass', differing_code_points: ['U+1680'], differing_code_points_total: 1 });
    expect(record({})).toMatchObject({ state: 'pass', differing_code_points: [], differing_code_points_total: 0 });
  });

  test('purge tombstones fail the probe while code points differ: they keep only a hash, so a purged claim could be saved again', () => {
    const meta = { differing_code_points: ['U+1680'], differing_code_points_total: 1, facts_with_differing_code_points: 0 };
    expect(record({ ...meta, fact_purges_unverifiable: 3 })).toMatchObject({ state: 'fail', fact_purges_unverifiable: 3 });
    expect(record({ ...meta, fact_purges_unverifiable: 0 })).toMatchObject({ state: 'pass' });
    // No differing code point: every claim hashes alike, so tombstones are checkable and do not matter.
    expect(record({ fact_purges_unverifiable: 3 })).toMatchObject({ state: 'pass' });
  });

  test('a corpus row that differs with no differing code point to explain it still fails', () => {
    expect(record({ corpus_mismatches: 2, corpus_mismatch_rows: ['seeded 0001'] })).toMatchObject({ state: 'fail', corpus_mismatches: 2 });
    expect(record({ corpus_mismatches: 2, differing_code_points_total: 3, facts_with_differing_code_points: 0 })).toMatchObject({ state: 'pass' });
  });
});

describe('follow status', () => {
  const NOW = new Date('2026-01-02T00:00:00.000Z');
  function withFile(dir: string, over: Record<string, unknown>) {
    writeSeedRecord(dir, SEED);
    const file = {
      version: 1, epoch_id: 'seed-1', epoch_started_at: SEED.finished_at, updated_at: NOW.toISOString(), applied_rows: 3, queue_depth: 0, lag_ms: 0, last_seq: 1,
      watermark: { valid: true, through: NOW.toISOString(), invalidated_reason: null }, lag: { epoch: [], hours: {} },
      fingerprints: { checked_rows: 0, mismatches: 0 }, probe: NOT_RUN_PROBE,
      allocators: { verified: false, checked_at: null }, ...over,
    };
    writeFileSync(join(dir, 'follower.json'), JSON.stringify(file));
  }

  test('the 24 hour p99 counts every hour in full, whatever the length of its histogram', () => {
    const dir = tmp();
    const hour = Math.floor(NOW.getTime() / 3_600_000);
    const slow: number[] = [];
    slow[lagBucket(1000)] = 100;
    const fast = [5]; // the current hour has only the first bucket
    for (const hours of [{ [hour - 3]: slow, [hour]: fast }, { [hour]: fast, [hour - 3]: slow }]) {
      withFile(dir, { lag: { epoch: [], hours } });
      expect(buildFollowStatus(dir, STATE, NOW).follower.lag_ms_p99_24h).toBe(1024);
    }
  });

  test('each follower state word', () => {
    const none = tmp();
    expect(buildFollowStatus(none, STATE, NOW).follower.state).toBe('not_seeded');
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    expect(buildFollowStatus(dir, STATE, NOW).follower).toMatchObject({ state: 'stopped', lag_ms: null });
    withFile(dir, {});
    expect(buildFollowStatus(dir, STATE, NOW).follower.state).toBe('following');
    expect(buildFollowStatus(dir, { ...STATE, enabled: false }, NOW).follower.state).toBe('stopped');
    expect(buildFollowStatus(dir, STATE, new Date(NOW.getTime() + 61_000)).follower.state).toBe('stopped');
    withFile(dir, { queue_depth: 2 });
    expect(buildFollowStatus(dir, STATE, NOW).follower.state).toBe('behind');
    withFile(dir, { lag_ms: 40 });
    expect(buildFollowStatus(dir, STATE, NOW).follower.state).toBe('behind');
    withFile(dir, { watermark: { valid: false, through: null, invalidated_reason: 'seq_gap' }, queue_depth: 2 });
    expect(buildFollowStatus(dir, STATE, NOW).follower.state).toBe('invalid');
    withFile(dir, { epoch_id: 'another-seed', seed_id: 'another-seed' });
    expect(buildFollowStatus(dir, STATE, NOW).follower.applied_rows).toBe(0);
  });

  test('a pass is recorded once: a second record with the same pass id is not appended, so it cannot count as another clean pass', () => {
    const dir = tmp();
    withFile(dir, {});
    const at = '2026-01-01T01:00:00.000Z';
    const rec = { id: 'pass-once', kind: 'full' as const, started_at: at, finished_at: at, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0 };
    appendPass(dir, rec);
    appendPass(dir, { ...rec, finished_at: '2026-01-01T02:00:00.000Z' });
    appendPass(dir, rec);
    expect(readFileSync(join(dir, 'reconcile', 'passes.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(buildFollowStatus(dir, STATE, NOW).reconcile).toMatchObject({ consecutive_clean_full_passes: 1, last_clean_full_pass_at: at });
  });

  test('reconcile fields: state, trailing clean full passes, the newest clean full pass, next full pass due', () => {
    const dir = tmp();
    withFile(dir, {});
    expect(buildFollowStatus(dir, STATE, NOW).reconcile).toEqual({ state: 'never_run', last_pass: null, consecutive_clean_full_passes: 0, last_clean_full_pass_at: null, next_full_pass_due: null });
    const pass = (kind: 'full' | 'dirty', repaired: number, at: string, error?: string) => appendPass(dir, {
      id: `p-${at}`, kind, started_at: at, finished_at: at, repaired_rows: repaired, repaired_by_relation: repaired ? { pages: repaired } : {}, follower_misses: repaired, ...(error ? { error } : {}),
    });
    pass('full', 1, '2026-01-01T01:00:00.000Z');
    pass('full', 0, '2026-01-01T02:00:00.000Z');
    pass('dirty', 4, '2026-01-01T03:00:00.000Z');
    pass('full', 0, '2026-01-01T04:00:00.000Z');
    const s = buildFollowStatus(dir, STATE, NOW).reconcile;
    expect(s).toMatchObject({ state: 'ok', consecutive_clean_full_passes: 2, next_full_pass_due: '2026-01-02T04:00:00.000Z' });
    // The finish time of the newest full pass, because it is clean; the dirty pass after a full one does not change it.
    expect(s.last_clean_full_pass_at).toBe('2026-01-01T04:00:00.000Z');
    pass('dirty', 0, '2026-01-01T04:30:00.000Z');
    expect(buildFollowStatus(dir, STATE, NOW).reconcile.last_clean_full_pass_at).toBe('2026-01-01T04:00:00.000Z');
    expect(s.last_pass).toMatchObject({ kind: 'full', repaired_rows: 0 });
    pass('full', 0, '2026-01-01T05:00:00.000Z', 'allocator_check:x');
    // A newest full pass that errored (or repaired rows) is not clean: no clean time, even though an older one was clean.
    expect(buildFollowStatus(dir, STATE, NOW).reconcile).toMatchObject({ state: 'error', consecutive_clean_full_passes: 0, last_clean_full_pass_at: null });
    pass('full', 2, '2026-01-01T06:00:00.000Z');
    expect(buildFollowStatus(dir, STATE, NOW).reconcile).toMatchObject({ state: 'repaired', consecutive_clean_full_passes: 0, last_clean_full_pass_at: null });
  });

  test('a piece seed is not converged by a zero-error pass alone: the coverage watermark must be valid too', () => {
    const dir = tmp();
    // A piece seed: its record says catch-up is required, and convergence is claimed only at a valid watermark.
    const pieceSeed = { ...SEED, convergence: { point: 'coverage_valid_no_obligations', catch_up: 'required', not_caught_up: [] } } as unknown as SeedRecord;
    withFile(dir, { watermark: { valid: false, through: null, invalidated_reason: 'seq_gap' } });
    writeSeedRecord(dir, pieceSeed);
    appendPass(dir, { id: 'p-1', kind: 'full', started_at: '2026-01-01T06:00:00.000Z', finished_at: '2026-01-01T06:00:00.000Z', repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0 });
    const s = buildFollowStatus(dir, STATE, NOW);
    expect(s.reconcile).toMatchObject({ state: 'ok', consecutive_clean_full_passes: 1 });
    expect(s.follower.state).toBe('invalid');
    expect(s.follower.coverage_watermark).toEqual({ valid: false, through: null, invalidated_reason: 'seq_gap' });
    withFile(dir, {});
    writeSeedRecord(dir, pieceSeed);
    expect(buildFollowStatus(dir, STATE, NOW).follower.state).toBe('following');
  });
});

describe('status --json', () => {
  test('carries every final field, with honest empty values before anything ran', async () => {
    const home = tmp();
    const out: string[] = [];
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      mkdirSync(dir, { recursive: true });
      writeShadowState(dir, STATE);
      writeSeedRecord(dir, SEED);
      expect(await runEngineShadow(['status', '--json'], { config: () => config, out: (l) => out.push(l) })).toBe(0);
    });
    const json = JSON.parse(out.join('\n')) as FollowStatus & Record<string, unknown>;
    expect(Object.keys(json)).toEqual(expect.arrayContaining([
      'schema_version', 'brain', 'enabled', 'state', 'directory', 'totals', 'by_op', 'serving', 'child_shed', 'children', 'recent_faults',
      'epoch_id', 'epoch_started_at', 'follower', 'reconcile', 'write_comparisons', 'fingerprints', 'seed', 'allocators', 'primary_refreshes',
    ]));
    expect(json.epoch_id).toBeNull(); // the epoch is the evidence epoch a child opens, not the seed
    expect(json.epoch_started_at).toBeNull();
    expect(json.seed).toMatchObject({ seed_id: 'seed-1' });
    expect(json.follower).toEqual({
      state: 'stopped', action: null, lag_ms: null, lag_ms_p99_24h: null, lag_ms_p99_epoch: null, queue_depth: 0, applied_rows: 0,
      coverage_watermark: { valid: false, through: null, invalidated_reason: 'not_started' },
    });
    expect(json.reconcile.state).toBe('never_run');
    expect(json.write_comparisons).toEqual({ state: 'capability_missing', sample_rate: 0.05, comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 });
    expect(json.fingerprints).toEqual({ checked_rows: 0, mismatches: 0, relation_level_fact_writes: 0, probe: {
      state: 'not_run', checked_at: null, server_version: null, collation: null, mismatches: 0, ctype: null, locale_provider: null, locale: null,
      differing_code_points: [], differing_code_points_total: 0, corpus_mismatches: 0, corpus_mismatch_rows: [], facts_with_differing_code_points: 0,
    } });
    expect((json as { seed: unknown }).seed).toEqual({ seed_id: 'seed-1', finished_at: SEED.finished_at, unseeded_gap_rows_total: 0, storage: null, partial: null });
    expect(json.allocators).toEqual({ verified: false, checked_at: null });
    expect(json.primary_refreshes).toEqual({ nonterminal_rows: null, checked_at: null });
  });
});

/**
 * The S5a reading rules, pinned as a function so a consumer of `status --json` cannot read the fields loosely:
 * a missing field or a capability_missing write comparison is not ready, the follower must be caught up with a valid
 * watermark, no unseeded gap rows may remain, and the fingerprint probe must have run and passed.
 */
function shadowReadiness(s: Partial<FollowStatus>): 'ready' | 'not_ready' | 'follower_behind' | 'fingerprint_semantics_differ' {
  if (!s.follower || !s.write_comparisons || !s.fingerprints || !s.seed || !s.reconcile || !s.allocators || !s.primary_refreshes) return 'not_ready';
  if (s.write_comparisons.state === 'capability_missing') return 'not_ready';
  const f = s.follower;
  if ((f.lag_ms ?? 1) > 0 || f.queue_depth > 0 || !f.coverage_watermark.valid) return 'follower_behind';
  if ((s.seed.unseeded_gap_rows_total ?? 1) > 0) return 'not_ready';
  if ((s.primary_refreshes.nonterminal_rows ?? 1) > 0) return 'not_ready'; // drain refreshes first; unknown counts as open
  if (s.fingerprints.probe.state === 'fail') return 'fingerprint_semantics_differ';
  if (s.fingerprints.probe.state === 'not_run') return 'not_ready';
  return 'ready';
}

describe('shadowReadiness (the S5a reading rules)', () => {
  const good = (): FollowStatus => ({
    epoch_id: 'e', epoch_started_at: 't',
    follower: { state: 'following', action: null, lag_ms: 0, lag_ms_p99_24h: 4, lag_ms_p99_epoch: 4, queue_depth: 0, applied_rows: 1, coverage_watermark: { valid: true, through: 't', invalidated_reason: null } },
    reconcile: { state: 'ok', last_pass: null, consecutive_clean_full_passes: 1, last_clean_full_pass_at: 't', next_full_pass_due: null },
    write_comparisons: { state: 'capability_missing', sample_rate: 1, comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 },
    fingerprints: { checked_rows: 1, mismatches: 0, probe: { ...NOT_RUN_PROBE, state: 'pass', checked_at: 't', server_version: '17', collation: 'C' } },
    seed: { seed_id: 'e', finished_at: 't', unseeded_gap_rows_total: 0 }, allocators: { verified: true, checked_at: 't' },
    primary_refreshes: { nonterminal_rows: 0, checked_at: 't' },
  });
  test('each rule', () => {
    expect(shadowReadiness(good())).toBe('not_ready'); // the write-comparison half is not built
    const ready = (s: FollowStatus) => { (s.write_comparisons as { state: string }).state = 'ok'; return s; };
    expect(shadowReadiness(ready(good()))).toBe('ready');
    expect(shadowReadiness({ ...ready(good()), seed: undefined })).toBe('not_ready');
    const behind = ready(good()); behind.follower.lag_ms = 5;
    expect(shadowReadiness(behind)).toBe('follower_behind');
    const invalid = ready(good()); invalid.follower.coverage_watermark.valid = false;
    expect(shadowReadiness(invalid)).toBe('follower_behind');
    const gap = ready(good()); gap.seed.unseeded_gap_rows_total = 2;
    expect(shadowReadiness(gap)).toBe('not_ready');
    const fail = ready(good()); fail.fingerprints.probe.state = 'fail';
    expect(shadowReadiness(fail)).toBe('fingerprint_semantics_differ');
    const notRun = ready(good()); notRun.fingerprints.probe.state = 'not_run';
    expect(shadowReadiness(notRun)).toBe('not_ready');
    const refreshing = ready(good()); refreshing.primary_refreshes.nonterminal_rows = 1;
    expect(shadowReadiness(refreshing)).toBe('not_ready');
    const unknown = ready(good()); unknown.primary_refreshes.nonterminal_rows = null;
    expect(shadowReadiness(unknown)).toBe('not_ready');
  });
});

class FakeChild extends EventEmitter {
  stdin = Object.assign(new PassThrough(), { unref() {} });
  stdout = Object.assign(new PassThrough(), { unref() {} });
  pid = 1;
  unref() {}
  kill() { return true; }
}

describe('supervisor request channel', () => {
  function harness() {
    const children: FakeChild[] = [];
    const dir = tmp();
    const sup = new ShadowSupervisor({ dir, argv: ['g'], spawn: (() => { const c = new FakeChild(); children.push(c); return c; }) as never, recordFault: () => {}, stillEnabled: () => true });
    return { sup, children };
  }
  test('a resp resolves its call, an error resp carries the code, and a large resp line is not dropped', async () => {
    const { sup, children } = harness();
    const ok = sup.request<{ n: number }>('m', { a: 1 });
    const sent = JSON.parse(String(children[0]!.stdin.read()));
    expect(sent).toMatchObject({ t: 'rpc', id: 1, method: 'm', args: { a: 1 } });
    children[0]!.stdout.write(JSON.stringify({ t: 'resp', id: 1, ok: true, value: { n: 1, pad: 'x'.repeat(200_000) } }) + '\n');
    expect((await ok).n).toBe(1);
    const bad = sup.request('m');
    children[0]!.stdout.write(JSON.stringify({ t: 'resp', id: 2, ok: false, error: { code: 'not_owner', message: 'no' } }) + '\n');
    await expect(bad).rejects.toMatchObject({ code: 'not_owner' });
  });
  test('pending calls reject when the child exits, and a call with no child rejects', async () => {
    const { sup, children } = harness();
    const pending = sup.request('m');
    children[0]!.emit('exit', 1, null);
    await expect(pending).rejects.toThrow('child_unavailable');
    sup.stop();
    await expect(sup.request('m')).rejects.toThrow('child_unavailable');
  });
});

describe('shadow read source', () => {
  test('a failed first connection disconnects what it half opened, and a closed source never connects again', async () => {
    const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
    const connect = spyOn(PostgresEngine.prototype, 'connect').mockRejectedValue(new Error('refused'));
    const disconnect = spyOn(PostgresEngine.prototype, 'disconnect').mockResolvedValue(undefined);
    try {
      const reads = openReadSource({ capabilities: new Set(['postgres_admin']), connectedDatabaseUrl: 'postgresql://x@127.0.0.1:1/none' } as never, { pauseMs: 0 });
      await expect(reads.read(async () => 1)).rejects.toThrow('refused');
      expect(disconnect).toHaveBeenCalledTimes(1);
      await expect(reads.read(async () => 1)).rejects.toThrow('refused'); // not stuck on the failed attempt
      expect(connect).toHaveBeenCalledTimes(2);
      await reads.close();
      await expect(reads.read(async () => 1)).rejects.toThrow(/closed/);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally { connect.mockRestore(); disconnect.mockRestore(); }
  });
});

describe('the follower\'s two write counts', () => {
  const follower = () => new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); } });
  const batch = (seq: number, items: Invalidation[]) => ({ seq, committed_at: 0, items });
  const rows = (relation: string): Invalidation => ({ kind: 'rows', relation, selector: { id: '1' }, before_keys: null });

  test('`published` counts every batch (the stable rerun and the mirror read it); `pageLinkWrites` counts only a batch that can change a row a write comparison reads, so the process\'s own bookkeeping never moves it', async () => {
    const f = follower();
    f.publish(batch(1, [rows('persistence_effects'), { kind: 'relation', relation: 'persistence_requests', reason: 'raw_sql' }])); // journal rows
    f.publish(batch(2, [rows('link_transitions'), rows('config'), { kind: 'relation', relation: 'memory_proposals', reason: 'raw_sql' }]));
    expect([f.published, f.pageLinkWrites]).toEqual([2, 0]);
    f.publish(batch(3, [rows('pages')]));
    f.publish(batch(4, [rows('persistence_effects'), rows('links')]));
    f.publish(batch(5, [{ kind: 'relation', relation: 'pages', reason: 'raw_sql' }]));
    f.publish(batch(6, [{ kind: 'relation', relation: 'links', reason: 'raw_sql' }]));
    f.publish(batch(7, [{ kind: 'invalid', reason: 'unmapped_write:somethingNew' }])); // a write nothing can describe may have changed them: it counts
    expect([f.published, f.pageLinkWrites]).toEqual([7, 5]);
    await f.settle();
  });

  test('`inFlight` is true from a publish until everything published was read and sent, so a read sampled meanwhile is marked behind', async () => {
    const f = follower();
    expect(f.inFlight()).toBe(false);
    f.publish(batch(1, [rows('pages')]));
    expect(f.inFlight()).toBe(true);
    await f.settle();
    expect(f.inFlight()).toBe(false);
  });

  test('`inFlight` ignores a batch naming only relations outside the seed plan, so a read sampled across a lock or lease write is not marked behind (outside-voice p14 finding 4, fix-check p13 finding 11)', async () => {
    const planned = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true,
      rpc: async () => ({ relations: [{ relation: 'pages' }], carried: [], not_copied: [], gap_columns: [] }) as never });
    planned.publish(batch(1, [{ kind: 'relation', relation: 'gbrain_cycle_locks', reason: 'raw_sql' }]));
    expect(planned.inFlight()).toBe(true); // the plan is not read yet: every batch counts
    await planned.settle();
    planned.publish(batch(2, [{ kind: 'relation', relation: 'gbrain_cycle_locks', reason: 'raw_sql' }, rows('minion_jobs')]));
    expect(planned.inFlight()).toBe(false); // master: true, so a real mismatch read now was booked stale
    await planned.settle();
    planned.publish(batch(3, [rows('minion_jobs')]));
    planned.publish(batch(4, [{ kind: 'relation', relation: 'pages', reason: 'raw_sql' }]));
    expect(planned.inFlight()).toBe(true); // a followed relation behind an unfollowed one still counts
    await planned.settle();
    planned.publish(batch(5, [{ kind: 'invalid', reason: 'unmapped_write:somethingNew' }]));
    expect(planned.inFlight()).toBe(true);
    await planned.settle();
    expect(planned.inFlight()).toBe(false);
  });

  test('a batch whose only unmapped writes are journal members that write nothing a comparison reads (the protocol declaration, the counter lock, an effect\'s locks and completion) does not move `pageLinkWrites`; any other unmapped write, or a page or link row beside them, still does', async () => {
    const f = follower();
    const unmapped = (member: string): Invalidation => ({ kind: 'invalid', reason: `unmapped_write:${member}` });
    f.publish(batch(1, [unmapped('declarePersistence')])); // the effect worker looking for its next effect and finding none
    f.publish(batch(2, [unmapped('declarePersistence'), unmapped('lockPersistenceCounters'), { kind: 'relation', relation: 'persistence_requests', reason: 'raw_sql' }, { kind: 'relation', relation: 'persistence_counters', reason: 'raw_sql' }])); // a receipt true-up
    f.publish(batch(3, [unmapped('setEffectTransactionLimits'), unmapped('lockEffectGuard'), unmapped('lockEffectClaimRow'), unmapped('completeEffectRow'), rows('persistence_effects')])); // an effect that skipped
    expect([f.published, f.pageLinkWrites]).toEqual([3, 0]); // master: 3, so a link write sampled across any of them was marked moved
    f.publish(batch(4, [unmapped('declarePersistence'), unmapped('lockEffectGuard'), rows('links'), unmapped('completeEffectRow')])); // the links effect's own transaction
    f.publish(batch(5, [unmapped('declarePersistence'), unmapped('upsertWriteGateReceipt')])); // an unmapped write the sampler does not judge bookkeeping rides along
    f.publish(batch(6, [unmapped('takePageEmbeddingLease')]));
    f.publish(batch(7, [unmapped('declarePersistence'), { kind: 'invalid', reason: 'unparsable:error' }]));
    expect([f.published, f.pageLinkWrites]).toEqual([7, 4]);
    await f.settle();
  });

  test('after `close()` both publish rules hold: a bookkeeping-only batch does not move `pageLinkWrites` but is still booked lost (no seed plan read, so every write counts), and a page row moves both', async () => {
    const lost: string[] = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); }, onLost: (reason: string) => lost.push(reason) } as never);
    f.close();
    f.publish(batch(1, [{ kind: 'invalid', reason: 'unmapped_write:declarePersistence' }]));
    expect([f.published, f.pageLinkWrites]).toEqual([1, 0]);
    expect(lost).toEqual(['published_after_close']); // no plan read yet, so the closed follower cannot tell it is not followed
    f.publish(batch(2, [rows('pages')]));
    expect([f.published, f.pageLinkWrites]).toEqual([2, 1]);
    expect(lost).toEqual(['published_after_close', 'published_after_close']);
  });
});

/**
 * A transaction the follower takes relation-level has no row apply, so before this its delay never reached the lag
 * histogram and criterion 1 read only the row applies. Each relation-level write now adds one sample, from its commit to
 * the pass that settles its relation; a fact write taken that way is counted, because no fingerprint checks its rows.
 */
describe('relation-level writes in the readiness evidence', () => {
  test('each relation-level write adds a lag sample from its commit to the pass that settles it, and only then', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const { child } = childOn(dir, {}, true, () => clock);
    child.handle(rpc(1, 'watermark', { valid: true, since: 1_500 })); // the session start
    clock = 2_000;
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: 1_900 });
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: 1_950 });
    await child.close();
    expect(readFollowerFile(dir)!.lag.epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(0); // not settled yet
    clock = 92_000;
    child.handle(rpc(2, 'watermark', { valid: true, since: 2_500, relations: ['pages'] }));
    await child.close();
    const file = readFollowerFile(dir)!;
    expect(file.lag.epoch[lagBucket(90_100)]).toBe(2); // both, from the earlier commit
    expect(lagP99(file.lag.epoch)!).toBeGreaterThanOrEqual(60_000);
  });

  test('a fact write taken relation-level is counted, and the status carries the count', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const { child } = childOn(dir);
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'facts', committed_at: 1 });
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: 1 });
    await child.close();
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 0, relation_level_fact_writes: 1 });
    expect(buildFollowStatus(dir, STATE).fingerprints).toMatchObject({ checked_rows: 0, relation_level_fact_writes: 1 });
  });

  test('the follower sends a relation-level item with its commit time', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const plan = { relations: [{ relation: 'pages', key: ['id'] }], carried: [], not_copied: [], gap_columns: [] };
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { sent.push(JSON.parse(l)); return true; }, rpc: async () => plan as never });
    f.publish({ seq: 1, committed_at: 4_242, items: [{ kind: 'relation', relation: 'pages', reason: 'pre_read_busy' }] });
    await f.settle();
    expect(sent.find((l) => l.t === 'watermark')).toEqual({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: 4_242 });
  });

  /**
   * A bulk delete by a selector that is not the key (deletePages by slug) sends one rows item per page. The follower takes
   * each relation-level, and the child adds one lag sample per relation mark it gets, so one write must send one mark per
   * relation: a mark per selector would add a hundred fast samples for one write and pull the lag p99 under criterion 1's
   * limit while a slow tail is still there.
   */
  const PAGES_PLAN = { relations: [{ relation: 'pages', key: ['id'] }, { relation: 'links', key: ['id'] }], carried: [], not_copied: [], gap_columns: [] };
  const bulkDelete = (n: number, relation = 'pages'): Invalidation[] => Array.from({ length: n }, (_, i) => ({ kind: 'rows', relation, selector: { source_id: 'default', slug: `p/${i}` }, before_keys: null, deletes: true }) as Invalidation);
  const follower = (send: (line: string) => void) => new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { send(l); return true; }, rpc: async () => PAGES_PLAN as never });

  test('a bulk delete by a selector that is not the key sends one relation mark per relation, not one per selector', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const dirtied: string[] = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { sent.push(JSON.parse(l)); return true; }, rpc: async () => PAGES_PLAN as never, onDirty: (r) => dirtied.push(r) });
    const level: Invalidation = { kind: 'relation', relation: 'links', reason: 'pre_read_busy' };
    f.publish({ seq: 1, committed_at: 7_000, items: [...bulkDelete(100), level, ...bulkDelete(3, 'links'), level] });
    await f.settle();
    expect(sent.filter((l) => l.reason === 'relation_dirty')).toEqual([
      { t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: 7_000 },
      { t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'links', committed_at: 7_000 },
    ]);
    expect(dirtied).toEqual(['pages', 'links']);
    // The next write is its own batch, so it marks again.
    f.publish({ seq: 2, committed_at: 8_000, items: bulkDelete(2) });
    await f.settle();
    expect(sent.filter((l) => l.reason === 'relation_dirty').map((l) => l.committed_at)).toEqual([7_000, 7_000, 8_000]);
  });

  test('with a lag tail over the limit, criterion 1 still fails after a bulk delete by a selector that is not the key', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const { child } = childOn(dir, {}, true, () => clock);
    let id = 0;
    child.handle(rpc(++id, 'watermark', { valid: true, since: 1_500 })); // the session start
    await child.close(); // the child runs each event in turn and reads the clock then: wait for each before the clock moves
    const write = async (committed: number, settled: number) => {
      clock = committed;
      child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: committed });
      await child.close();
      clock = settled;
      child.handle(rpc(++id, 'watermark', { valid: true, since: committed + 1, relations: ['pages'] }));
      await child.close();
    };
    let t = 10_000;
    for (let i = 0; i < 98; i++, t += 10_000) await write(t, t + 1_000); // 98 writes settled in a second
    for (let i = 0; i < 2; i++, t += 200_000) await write(t, t + 90_000); // and a tail of 2 over the 60 s limit: p99 is over it
    const f = follower((l) => child.handle(JSON.parse(l)));
    clock = t;
    f.publish({ seq: 1, committed_at: t, items: bulkDelete(100) }); // one deletePages of 100 pages by slug
    await f.settle();
    await child.close();
    clock = t + 5_000;
    child.handle(rpc(++id, 'watermark', { valid: true, since: t + 1, relations: ['pages'] }));
    await child.close();
    const epoch = readFollowerFile(dir)!.lag.epoch;
    const NOW = new Date('2026-12-01T00:00:00Z');
    const criterion1 = (p99: number) => evaluateReadiness({
      epoch_started_at: '2026-10-01T00:00:00Z',
      follower: { state: 'following', lag_ms: 0, lag_ms_p99_epoch: p99, queue_depth: 0, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
      reconcile: { consecutive_clean_full_passes: 3, last_clean_full_pass_at: '2026-11-30T23:00:00Z' },
      seed: { seed_id: 's', finished_at: '2026-10-01T01:00:00Z', unseeded_gap_rows_total: 0 },
    } as unknown as ShadowStatus, NOW).criteria.find((c) => c.n === 1)!;
    // Everything else in the document passes criterion 1, so the lag tail alone decides it.
    expect(criterion1(1_024)).toMatchObject({ state: 'pass' });
    expect(criterion1(lagP99(epoch)!)).toMatchObject({ state: 'fail', detail: `follower lag p99 ${2 ** lagBucket(90_000)} ms (needs under 60000)` });
    expect(epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(101); // the bulk delete is one write: one sample
  });

  /**
   * The store displaced a page to make room for a write: the page and every relation below it (17 of them) are dirty until a pass
   * repairs them. That is one event, so it adds one lag sample, not one per relation: 17 samples timed from the displacement would
   * pull the lag p99 under criterion 1's limit while a slow tail is still there.
   */
  test('with a lag tail over the limit, criterion 1 still fails after a write that displaced a page', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    let displaced = 0;
    const { child, lines } = childOn(dir, { replaceRelationRows: async () => ({ ...RESULT, displaced }) }, true, () => clock);
    let id = 0;
    child.handle(rpc(++id, 'watermark', { valid: true, since: 1_500 })); // the session start
    await child.close();
    const write = async (committed: number, settled: number) => {
      clock = committed;
      child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: committed });
      await child.close();
      clock = settled;
      child.handle(rpc(++id, 'watermark', { valid: true, since: committed + 1, relations: ['pages'] }));
      await child.close();
    };
    let t = 10_000;
    for (let i = 0; i < 188; i++, t += 10_000) await write(t, t + 1_000); // 188 writes settled in a second
    for (let i = 0; i < 2; i++, t += 200_000) await write(t, t + 90_000); // and a tail of 2 over the 60 s limit: p99 is over it
    displaced = 1;
    clock = t + 100;
    child.handle(apply(t)); // one write applied fast, and the store displaced a page for it
    await child.close();
    clock = t + 5_000;
    child.handle(rpc(++id, 'watermark', { valid: true, since: t + 200 })); // a full pass repairs every displaced relation
    await child.close();
    expect(lines.filter((l) => l.t === 'dirty')).toHaveLength(displacedClosure('pages').length); // every relation is still rechecked
    expect(displacedClosure('pages')).toHaveLength(17);
    const epoch = readFollowerFile(dir)!.lag.epoch;
    expect(lagP99(epoch)).toBe(2 ** lagBucket(90_000)); // the tail still decides p99, so criterion 1 still fails
    expect(epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(192); // 190 writes, the apply, and one sample for the displacement
  });

  /**
   * The displacement's one sample waits for the page AND every relation below it: a pass that repairs only the page (its relations were chosen before the
   * displacement) must not settle it while the page's chunks, links and timeline rows still differ, or a slow repair of those never reaches the lag p99.
   */
  test('a displacement repaired in two passes is sampled when its last dependent relation is repaired', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const { child } = childOn(dir, { replaceRelationRows: async () => ({ ...RESULT, displaced: 1 }) }, true, () => clock);
    let id = 0;
    child.handle(rpc(++id, 'watermark', { valid: true, since: 1_500 })); // the session start
    await child.close();
    const t = 10_000;
    clock = t + 100;
    child.handle(apply(t)); // one write applied fast, and the store displaced a page for it
    await child.close();
    clock = t + 5_000;
    child.handle(rpc(++id, 'watermark', { valid: true, since: t + 200, relations: ['pages'] })); // a pass for the page alone, 5 s later
    await child.close();
    expect(readFollowerFile(dir)!.watermark.valid).toBe(false); // the relations below the page still differ
    expect(readFollowerFile(dir)!.lag.epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(1); // only the apply: the displacement is not repaired yet
    clock = t + 200_000;
    child.handle(rpc(++id, 'watermark', { valid: true, since: t + 300, relations: displacedClosure('pages').slice(1) })); // the rest, 200 s later
    await child.close();
    const file = readFollowerFile(dir)!;
    expect(file.watermark.valid).toBe(true);
    expect(file.lag.epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(2); // the apply and one sample for the displacement
    expect(lagP99(file.lag.epoch)).toBe(2 ** lagBucket(200_000 - 100)); // timed to the last repair, so the slow tail decides p99
  });
});

/**
 * A write that reads its page ids after its call (follow.ts) takes a seat in the follower as it is sent (`pend`). Its batch number and its
 * page/link count are taken then; every batch published behind it waits, so the child never certifies a time past a write it has not seen.
 */
describe('a seat taken by a write that reads after its call', () => {
  const PLAN = { relations: [{ relation: 'pages', key: ['id'] }, { relation: 'config', key: ['key'] }], carried: [], not_copied: [], gap_columns: [] };
  const rig = () => {
    const sent: Array<Record<string, unknown>> = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { sent.push(JSON.parse(l)); return true; }, rpc: async () => PLAN as never });
    return { f, dirtyAt: () => sent.filter((l) => l.reason === 'relation_dirty').map((l) => l.committed_at) };
  };
  const level = (relation: string): Invalidation => ({ kind: 'relation', relation, reason: 'pre_read_busy' });

  test('a batch published while an earlier write\'s seat is open waits behind it, and both reach the child in the order their writes were sent', async () => {
    const { f, dirtyAt } = rig();
    const fill = f.pend([]);
    f.publish({ seq: nextSeq(), committed_at: 200, items: [level('config')] });
    await new Promise((r) => setTimeout(r, 20));
    expect(dirtyAt()).toEqual([]);
    expect(f.idle()).toBe(false);
    fill([level('pages')], 100);
    await f.settle();
    expect(dirtyAt()).toEqual([100, 200]);
    expect(f.idle()).toBe(true);
  });

  test('a seat filled with nothing keeps the batch numbers whole and sends nothing', async () => {
    const { f, dirtyAt } = rig();
    f.pend([])([], 1);
    f.publish({ seq: nextSeq(), committed_at: 2, items: [level('pages')] });
    await f.settle();
    expect(dirtyAt()).toEqual([2]);
    expect(f.blocked()).toBeNull();
  });

  test('`published` moves when the write is sent; `pageLinkWrites` moves once, when its call commits, so a write comparison that starts before the commit, or while the write runs, sees it, and a sampled write moves it by one (its own)', () => {
    const { f } = rig();
    const links: Invalidation = { kind: 'relation', relation: 'links', reason: 'planned' };
    const fill = f.pend([links]);
    expect([f.published, f.pageLinkWrites]).toEqual([1, 0]);
    const sampled = f.pageLinkWrites; // a comparison that starts while the write is still running
    fill.committed!(); // the call commits during the comparison's read-back
    expect(f.pageLinkWrites).toBe(sampled + 1);
    fill([{ kind: 'rows', relation: 'links', selector: { from_page_id: '1' }, before_keys: null }], 1);
    expect([f.published, f.pageLinkWrites]).toEqual([1, 1]); // the fill after the commit does not count it again
    // A write planned to touch only tags that turns out to name a page row counts, once, when it fills.
    const tags = f.pend([{ kind: 'relation', relation: 'tags', reason: 'planned' }]);
    tags.committed!();
    expect(f.pageLinkWrites).toBe(1);
    tags([{ kind: 'rows', relation: 'pages', selector: { id: '1' }, before_keys: null }], 2);
    tags([{ kind: 'rows', relation: 'pages', selector: { id: '1' }, before_keys: null }], 3);
    expect([f.published, f.pageLinkWrites]).toEqual([2, 2]);
    // A write whose call never reported its commit (it rejected) counts at its fill.
    const rejected = f.pend([links]);
    expect(f.pageLinkWrites).toBe(2);
    rejected([{ kind: 'relation', relation: 'links', reason: 'write_rejected' }], 4);
    expect([f.published, f.pageLinkWrites]).toEqual([3, 3]);
  });

  test('while a seat is open the child is told the follower is behind (`depth`), and told again once it has published', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { sent.push(JSON.parse(l)); return true; }, rpc: async () => PLAN as never });
    const fill = f.pend([]);
    f.pend([])([], 1); // a second seat behind it does not repeat the line
    expect(sent).toEqual([{ t: 'depth', queued: 1, held_from: null }]); // once, as the first seat opens (its call has not committed)
    fill([], 2);
    await f.settle();
    expect(sent.at(-1)).toEqual({ t: 'depth', queued: 0, held_from: null });
  });

  test('after `close()` a seated write is recorded as lost as its call commits, before its read, once; a batch published behind an open seat is recorded at once', async () => {
    const lost: string[] = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => PLAN as never, onLost: (r: string) => lost.push(r) } as never);
    const open = f.pend([level('pages')]); // sent before the close, still running
    f.close();
    open.committed!();
    expect(lost).toEqual(['published_after_close']);
    open([level('pages')], 1);
    await f.settle();
    expect(lost).toEqual(['published_after_close']);
    const held = f.pend([level('pages')]); // a later write keeps a seat open
    f.publish({ seq: nextSeq(), committed_at: 2, items: [level('pages')] });
    expect(lost).toEqual(['published_after_close', 'published_after_close']);
    held([level('pages')], 3);
  });

  test('a seat counts as in flight only once its call committed: a write still waiting on a lock, which may roll back, marks no read behind', () => {
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => PLAN as never });
    const fill = f.pend([level('pages')]);
    expect(f.inFlight()).toBe(false); // sent, not committed: it has changed nothing a read can see
    fill.committed!(5);
    expect(f.inFlight()).toBe(true); // committed, rows not read yet: the child may not have it
  });

  test('`close()` records every committed write still held: batches behind an open seat and a committed seat not read yet, each once', async () => {
    const lost: string[] = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => PLAN as never, onLost: (r: string) => lost.push(r) } as never);
    const open = f.pend([level('pages')]); // still running when the serving process gives up on the settle
    const read = f.pend([level('pages')]); // committed, its read not done
    read.committed!(1);
    f.publish({ seq: nextSeq(), committed_at: 2, items: [level('pages')] }); // two committed writes behind the open seat
    f.publish({ seq: nextSeq(), committed_at: 3, items: [level('pages')] });
    f.close();
    expect(lost).toEqual(['held_at_close', 'held_at_close', 'held_at_close']); // the committed seat and both batches: the owner gets a line for each
    read([level('pages')], 1); // the read ends after the close: already recorded
    open.committed!();
    expect(lost).toEqual(['held_at_close', 'held_at_close', 'held_at_close', 'published_after_close']); // the open write commits after the close: recorded once, then
    open([level('pages')], 4);
    await f.settle();
    expect(lost).toHaveLength(4);
  });

  test('a batch of several relations holds its own commit time until its last apply line: the child cannot certify it after its first relation', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const col = { name: 'id', type: 'integer' };
    const f = new ShadowFollower({
      reads: { pauseMs: 0, read: async (fn: (q: unknown) => unknown) => fn({ executeRaw: async (_sql: string, params: string[][]) => [{ c0: params[0]![0], k0: params[0]![0] }] }), close: async () => {} } as never,
      rpc: async () => ({ relations: [{ relation: 'pages', key: ['id'] }, { relation: 'links', key: ['id'] }] }) as never,
      send: (line) => { sent.push(JSON.parse(line)); return true; },
    });
    for (const relation of ['pages', 'links']) (f as unknown as { reads: Map<string, Promise<unknown>> }).reads.set(relation, Promise.resolve({ columns: [col], key: [col], select: 'test' }));
    f.publish({ seq: nextSeq(), committed_at: 50, items: ['pages', 'links'].map((relation) => ({ kind: 'rows' as const, relation, selector: { id: '1' }, before_keys: null })) });
    await f.settle();
    expect(sent.filter((l) => l.t === 'apply').map((l) => [l.relation, l.held_from])).toEqual([['pages', 50], ['links', null]]);
  });

  test('a write that commits after its seat timed out still publishes: a full pass between the timeout and the commit cannot hide it', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { sent.push(JSON.parse(l)); return true; }, rpc: async () => PLAN as never });
    jest.useFakeTimers();
    let fill: ReturnType<ShadowFollower['pend']>;
    try {
      fill = f.pend([]);
      jest.advanceTimersByTime(PEND_TIMEOUT_MS + 1);
      jest.runOnlyPendingTimers();
    } finally { jest.useRealTimers(); }
    await f.settle();
    expect(sent.filter((l) => l.t === 'watermark').map((l) => l.reason)).toEqual(['invalid:pend_timeout']);
    expect(f.idle()).toBe(true);
    // A full pass may run and restore coverage here; the write commits later, and its items must still reach the child.
    fill!([{ kind: 'relation', relation: 'pages', reason: 'pre_read_busy' }], 300);
    await f.settle();
    expect(sent.filter((l) => l.reason === 'relation_dirty').map((l) => [l.relation, l.committed_at])).toEqual([['pages', 300]]);
    expect(f.idle()).toBe(true);
    // A second fill of the same seat is still ignored.
    fill!([{ kind: 'relation', relation: 'config', reason: 'pre_read_busy' }], 400);
    await f.settle();
    expect(sent.filter((l) => l.reason === 'relation_dirty').length).toBe(1);
  });

  test('past FOLLOW_QUEUE_BOUND open seats a write gets no seat: the watermark goes invalid at once, and its items still publish when it completes', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: (l) => { sent.push(JSON.parse(l)); return true; }, rpc: async () => PLAN as never });
    const seats = Array.from({ length: FOLLOW_QUEUE_BOUND }, () => f.pend([]));
    const notDepth = () => sent.filter((l) => l.t !== 'depth');
    expect(notDepth()).toEqual([]);
    const over = f.pend([]);
    expect(notDepth().map((l) => l.reason)).toEqual(['queue_overflow']);
    expect(f.quietMark()).toBe(-1);
    for (const fill of seats) fill([], 1);
    await f.settle();
    over([{ kind: 'relation', relation: 'pages', reason: 'pre_read_busy' }], 500);
    over([{ kind: 'relation', relation: 'config', reason: 'pre_read_busy' }], 600);
    await f.settle();
    expect(sent.filter((l) => l.reason === 'relation_dirty').map((l) => [l.relation, l.committed_at])).toEqual([['pages', 500]]);
    expect(f.idle()).toBe(true);
  });

  test('the quiet mark: no mark while a seat is open, and a mark is broken by any seat taken after it', () => {
    const { f } = rig();
    expect(f.quietMark()).toBe(0);
    expect(f.quietSince(f.quietMark())).toBe(true);
    const fill = f.pend([]);
    expect(f.quietMark()).toBe(-1);
    expect(f.quietSince(-1)).toBe(false);
    fill([], 1);
    const mark = f.quietMark();
    expect(f.quietSince(mark)).toBe(true);
    f.pend([])([], 2); // taken and filled between the mark and the check
    expect(f.quietSince(mark)).toBe(false);
  });
});

describe('dirty passes', () => {
  test('relations marked while a pass runs join one queued dirty pass, never one pass per debounce', async () => {
    jest.useFakeTimers();
    try {
      const dir = tmp();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let states = 0;
      const rpc = (async (method: string) => {
        if (method === 'state') { states++; if (states === 1) await gate; }
        throw Object.assign(new Error('stop here'), { code: 'stopped' });
      }) as never;
      const reconciler = new Reconciler({ dir, rpc, reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => undefined } });
      const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
      const running = reconciler.run('full');
      await flush();
      expect(states).toBe(1);
      for (const relation of ['pages', 'links', 'link_relationships']) {
        reconciler.markDirty(relation);
        jest.advanceTimersByTime(2_100);
        await flush();
      }
      release();
      await running;
      await flush();
      expect(states).toBe(2); // the full pass, then one dirty pass for all three
      reconciler.markDirty('tags');
      jest.advanceTimersByTime(2_100);
      await flush();
      expect(states).toBe(3); // a mark after the queued pass started gets its own
      reconciler.stop();
    } finally { jest.useRealTimers(); }
  });
});

/**
 * Seats queue batches in the order their writes were sent, not the order they committed: a seated write that committed late can reach the child before a
 * batch that committed earlier and waited behind its seat. The child must not certify a time past a commit the serving process still holds.
 */
describe('the coverage watermark and commits still on the serving side', () => {
  test('a seated write applied first does not carry the watermark past an earlier commit still queued behind it', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const { child } = childOn(dir, {}, true, () => clock);
    clock = 1_002;
    child.handle(rpc(1, 'watermark', { valid: true, since: 1_001 }));
    await child.close();
    let reached!: () => void;
    let go!: () => void;
    const at = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { go = resolve; });
    let reads = 0;
    const f = new ShadowFollower({
      reads: { pauseMs: 0, read: async (fn: (q: unknown) => unknown) => { if (++reads === 2) { reached(); await gate; } return fn({ executeRaw: async (_sql: string, params: string[][]) => [{ c0: params[0]![0], k0: params[0]![0] }] }); }, close: async () => {} } as never,
      rpc: async () => ({ relations: [{ relation: 'timeline_entries', key: ['id'] }, { relation: 'pages', key: ['id'] }] }) as never,
      send: (line) => { child.handle(JSON.parse(line)); return true; },
    });
    const col = { name: 'id', type: 'integer' };
    for (const relation of ['pages', 'timeline_entries']) (f as unknown as { reads: Map<string, Promise<unknown>> }).reads.set(relation, Promise.resolve({ columns: [col], key: [col], select: 'test' }));
    const seated: Invalidation = { kind: 'rows', relation: 'timeline_entries', selector: { id: '8' }, before_keys: null };
    const fill = f.pend([seated]);
    f.publish({ seq: nextSeq(), committed_at: 2_000, items: [{ kind: 'rows', relation: 'pages', selector: { id: '7' }, before_keys: null }] }); // waits behind the seat
    clock = 3_000;
    fill([seated], 3_000); // the seated write committed later, at 3000, and goes first
    await at; // its rows are applied; the write that committed at 2000 is still being read on the serving side
    await child.close();
    const held = readFollowerFile(dir)!.watermark;
    expect(held.valid).toBe(true);
    expect(Date.parse(held.through!)).toBeLessThan(2_000);
    go();
    await f.settle();
    await child.close();
    expect(Date.parse(readFollowerFile(dir)!.watermark.through!)).toBe(3_000); // both applied: the watermark moves on
  });
});

describe('a committed write with no seat to wait in', () => {
  const PLAN = { relations: [{ relation: 'pages', key: ['id'] }, { relation: 'config', key: ['key'] }], carried: [], not_copied: [], gap_columns: [] };
  const rig = () => {
    const lost: string[] = [];
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => PLAN as never, onLost: (r) => lost.push(r) });
    return { f, lost };
  };
  const pages: Invalidation[] = [{ kind: 'relation', relation: 'pages', reason: 'pre_read_busy' }];
  /** The serving process's clean close (attach.ts): a bounded settle, `close()`, and a seal only when it settled and the follower is idle. */
  const closeLikeAttach = async (f: ShadowFollower): Promise<boolean> => {
    const settled = await Promise.race([f.settle().then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 100))]);
    f.close();
    return settled && f.idle();
  };
  const planRead = async (f: ShadowFollower): Promise<void> => { f.pend([])([], 1); await f.settle(); };
  const expectHeldAtClose = async (f: ShadowFollower, lost: string[], fill: (items: readonly Invalidation[], at: number) => void, at: number): Promise<void> => {
    expect(f.inFlight()).toBe(true);
    expect(f.idle()).toBe(false);
    expect(await closeLikeAttach(f)).toBe(false); // no seal while a committed write is unread
    expect(lost).toEqual(['held_at_close']);
    fill(pages, at); // its read ends after the close: recorded once, already
    await f.settle();
    expect(f.idle()).toBe(true);
    expect(lost).toEqual(['held_at_close']);
  };

  test('a write that got no seat (every seat open) and committed is held until its read publishes: a clean close does not seal, and records it as held at close', async () => {
    const { f, lost } = rig();
    await planRead(f);
    const seats = Array.from({ length: FOLLOW_QUEUE_BOUND }, () => f.pend([]));
    const over = f.pend(pages);
    for (const s of seats) s([], 2);
    await f.settle();
    over.committed!(3_000);
    await expectHeldAtClose(f, lost, over, 3_000);
  });

  test('a write that committed after its seat timed out is held until its read publishes', async () => {
    const { f, lost } = rig();
    await planRead(f);
    jest.useFakeTimers();
    let fill!: ReturnType<ShadowFollower['pend']>;
    try { fill = f.pend(pages); jest.advanceTimersByTime(PEND_TIMEOUT_MS + 1); } finally { jest.useRealTimers(); }
    await f.settle();
    fill.committed!(5_000);
    await expectHeldAtClose(f, lost, fill, 5_000);
  });

  test('a write that committed and whose seat then timed out is held until its read publishes', async () => {
    const { f, lost } = rig();
    await planRead(f);
    jest.useFakeTimers();
    let fill!: ReturnType<ShadowFollower['pend']>;
    try { fill = f.pend(pages); fill.committed!(4_000); jest.advanceTimersByTime(PEND_TIMEOUT_MS + 1); } finally { jest.useRealTimers(); }
    await expectHeldAtClose(f, lost, fill, 4_000);
  });
});

describe('a hold release that arrives while an invalidation is still queued', () => {
  /** Lines in the order the serving process sends them: a write that committed at 13_000 applied while one at 12_000 still held, then that write's mark. */
  const start = async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const { child, lines } = childOn(dir, {}, true, () => 10_000);
    child.handle(rpc(1, 'watermark', { since: 10_500 }));
    child.handle(apply(13_000, { queued: 1, held_from: 12_000 }));
    child.handle(rpc(2, 'state'));
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'links', committed_at: 12_000 });
    return { child, lines };
  };
  const through = (lines: Array<Record<string, unknown>>, id: number): number => Date.parse((lines.find((l) => l.id === id)!.value as { through: string }).through);

  test('a depth line that releases the hold does not let a state asked before the mark ran claim coverage past the write it marks', async () => {
    const { child, lines } = await start();
    child.handle({ t: 'depth', queued: 0, held_from: null });
    await child.pending();
    expect(through(lines, 2)).toBeLessThan(12_000);
  });

  test('an apply line with nothing held does the same', async () => {
    const { child, lines } = await start();
    child.handle(apply(14_000, { seq: 3, generation: 2, queued: 0, held_from: null }));
    await child.pending();
    expect(through(lines, 2)).toBeLessThan(12_000);
  });

  test('merge of the hold release with the cancel tracking: a read queued behind a slow apply is cancelled while a queued mark still keeps the watermark short of the write it names', async () => {
    // Drop the cancel tracking and the timed-out read still reaches the store and answers; drop marksQueued/servingFrom and
    // the state asked before the mark claims coverage past the write still held on the serving side.
    let open = (): void => {};
    const hold = new Promise<void>((r) => { open = r; });
    const digests: string[] = [];
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const { child, lines } = childOn(dir, {
      replaceRelationRows: async () => { await hold; return RESULT; },
      relationDigest: async (_s, relation) => { digests.push(relation); return { rows: 0, digest: '' }; },
    }, true, () => 10_000);
    child.handle(rpc(1, 'watermark', { since: 10_500 }));
    child.handle(apply(13_000, { queued: 1, held_from: 12_000 })); // holds the queue until the gate opens
    child.handle(rpc(2, 'state'));
    child.handle(rpc(3, 'relationDigest', { relation: 'tags' })); // a read queued behind the apply
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'links', committed_at: 12_000 });
    child.handle({ t: 'depth', queued: 0, held_from: null }); // the hold releases while the mark is still queued
    expect(child.queuedRpcCount()).toBe(3);
    child.cancel(3);
    child.cancel(3); // a duplicate changes nothing
    open();
    await child.close();
    expect(digests).toEqual([]); // the cancelled read never reached the store
    expect(lines.filter((l) => l.t === 'resp' && l.id === 3)).toEqual([]);
    expect(lines.filter((l) => l.t === 'resp' && l.id === 2)).toHaveLength(1);
    expect(child.queuedRpcCount()).toBe(0); // the bookkeeping drained
    expect(through(lines, 2)).toBeLessThan(12_000); // the queued mark ran first: no coverage past the held write
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
  });
});

describe('a timed-out call that is still queued is cancelled, and every call leaves a content-free record', () => {
  /** A monotonic clock the test moves by hand, and the wall clock the records are dated by. */
  function clocks(wall = Date.parse('2026-11-30T12:00:00Z')) {
    let mono = 0; let at = wall;
    return { mono: () => mono, now: () => at, advance: (ms: number) => { mono += ms; at += ms; } };
  }
  const gate = (): { wait: Promise<void>; open: () => void } => { let open = (): void => {}; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };
  const records = (dir: string): Array<Record<string, unknown>> => {
    try {
      return readdirSync(join(dir, 'calls')).sort().flatMap((n) => readFileSync(join(dir, 'calls', n), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>));
    } catch { return []; }
  };
  function make(over: Partial<FollowStore> = {}, opts: { pid?: number; dir?: string; clock?: ReturnType<typeof clocks> } = {}) {
    const dir = opts.dir ?? tmp();
    writeSeedRecord(dir, SEED);
    const clock = opts.clock ?? clocks();
    const lines: Array<Record<string, unknown>> = [];
    const child = new FollowChild({ dir, store: async () => fakeStore(over), owner: () => true, writeControl: (l) => lines.push(JSON.parse(l)), now: clock.now, mono: clock.mono, pid: opts.pid });
    return { dir, child, lines, clock };
  }
  const resp = (lines: Array<Record<string, unknown>>, id: number) => lines.filter((l) => l.t === 'resp' && l.id === id);

  test('cancel before the call starts: it never reaches the store, writes no response, and leaves one cancelled record', async () => {
    const hold = gate();
    const digests: string[] = [];
    const { child, lines, dir, clock } = make({
      replaceRelationRows: async () => { await hold.wait; return RESULT; },
      relationDigest: async (_s, relation) => { digests.push(relation); return { rows: 0, digest: '' }; },
    });
    child.handle(apply(1));
    child.handle(rpc(7, 'relationDigest', { relation: 'pages' }));
    child.handle(rpc(8, 'relationDigest', { relation: 'tags' }));
    expect(child.queuedRpcCount()).toBe(2);
    clock.advance(300);
    child.cancel(7);
    child.cancel(7); // a duplicate changes nothing
    hold.open();
    await child.close();
    expect(digests).toEqual(['tags']); // 8 ran, 7 did not
    expect(resp(lines, 7)).toEqual([]);
    expect(resp(lines, 8)).toHaveLength(1);
    expect(child.queuedRpcCount()).toBe(0); // the bookkeeping drained
    expect(records(dir).filter((r) => r.kind === 'rpc').map((r) => [r.id, r.outcome])).toEqual([[7, 'cancelled'], [8, 'ok']]);
  });

  test('a relationDirty sent behind a slow apply runs at once, and the queued/cancel accounting around it still holds: a read queued behind the same apply is cancelled, the veto is not', async () => {
    // Merge of #10771 (relationDirty skips the queue) with the cancel tracking: drop the skip and the veto waits for the
    // apply; drop the tracking and the timed-out read still runs and answers.
    const hold = gate();
    const digests: string[] = [];
    const { child, lines, dir, clock } = make({
      replaceRelationRows: async () => { await hold.wait; return RESULT; },
      relationDigest: async (_s, relation) => { digests.push(relation); return { rows: 0, digest: '' }; },
    });
    child.handle(rpc(1, 'watermark', { since: clock.now() + 500 })); // a pass that started after this session restores coverage
    await child.close();
    expect(resp(lines, 1)[0]).toMatchObject({ ok: true, value: { valid: true } }); // coverage is valid before the veto
    child.handle(apply(1)); // holds the queue until the gate opens
    child.handle(rpc(10, 'relationDigest', { relation: 'tags' })); // a read queued behind it
    child.handle(rpc(9, 'relationDirty', { relation: 'pages', reason: 'owner_only_marks_unreadable', at: clock.now() - 1 }));
    expect(child.queuedRpcCount()).toBe(1); // only the read waits: the veto never entered the queue, so it leaves nothing to drain
    for (let i = 0; i < 200 && resp(lines, 9).length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(resp(lines, 9)).toHaveLength(1); // answered while the apply still holds the queue
    clock.advance(40_000); // the callers' 30 s deadline passes while the apply runs
    child.cancel(10);
    child.cancel(9); // already ran: ignored
    hold.open();
    await child.close();
    expect(digests).toEqual([]); // the cancelled read never reached the store
    expect(resp(lines, 10)).toEqual([]);
    expect(resp(lines, 9)).toHaveLength(1);
    expect(child.queuedRpcCount()).toBe(0);
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'owner_only_marks_unreadable' });
    const rpcs = records(dir).filter((r) => r.kind === 'rpc');
    expect(rpcs.map((r) => [r.id, r.outcome])).toEqual([[1, 'ok'], [9, 'ok'], [10, 'cancelled']]);
    expect(rpcs.find((r) => r.id === 9)!.wait_ms).toBe(0); // it did not wait behind the apply
    expect(rpcs.find((r) => r.id === 10)!.wait_ms).toBe(40_000);
  });

  test('a monotonic veto or a recorded check is never cancelled in the queue, while a read is (a probe replaces the recorded probe, so it is not a read)', async () => {
    const hold = gate();
    const ran: string[] = [];
    const { child, lines } = make({
      replaceRelationRows: async () => { await hold.wait; return RESULT; },
      holdOwnerOnly: async () => { ran.push('holdOwnerOnly'); return false; },
      allocatorCheck: async () => { ran.push('allocatorCheck'); return []; },
      relationDigest: async () => { ran.push('relationDigest'); return { rows: 0, digest: '' }; },
      factFingerprints: async (texts) => { ran.push('factFingerprints'); return texts.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })); },
    });
    child.handle(apply(1));
    const calls: Array<[string, Record<string, unknown>]> = [
      ['revokeSeal', { reason: 'x' }], ['probeReset', {}], ['holdOwnerOnly', {}], ['allocatorCheck', { primaryMax: {} }],
      ['factCheck', { texts: ['a'], sql: [{ fingerprint: 'a', fingerprint_v1: 'b' }] }], ['relationDigest', { relation: 'pages' }], ['probe', { sql: [] }],
    ];
    calls.forEach(([method, args], i) => { child.handle(rpc(i + 1, method, args)); child.cancel(i + 1); });
    hold.open();
    await child.close();
    expect(calls.map((_, i) => resp(lines, i + 1).length)).toEqual([1, 1, 1, 1, 1, 0, 1]);
    expect(ran).toEqual(['holdOwnerOnly', 'allocatorCheck', 'factFingerprints', 'factFingerprints']); // the factCheck's and the probe's own store calls
  });

  test('A3: a probe is never cancelled in the queue: a cancelled failing probe cannot leave an earlier passing probe standing as criterion 7 evidence', async () => {
    const hold = gate();
    const sql = PROBE_CORPUS.map((): [string, string] => ['a', 'b']);
    const { child, lines, dir } = make({ replaceRelationRows: async () => { await hold.wait; return RESULT; } });
    child.handle(rpc(1, 'probe', { sql }));
    await child.close();
    expect(resp(lines, 1)).toHaveLength(1);
    expect(readFollowerFile(dir)!.probe.state).toBe('pass'); // an earlier probe passed and is on disk
    child.handle(apply(1)); // a slow apply holds the queue
    child.handle(rpc(2, 'probe', { sql, differing_code_points: ['U+1680'], differing_code_points_total: 1, facts_with_differing_code_points: 1 })); // a probe the primary's own metadata fails
    child.cancel(2); // the caller timed out waiting behind the apply
    hold.open();
    await child.close();
    expect(readFollowerFile(dir)!.probe.state).toBe('fail'); // never the earlier pass
  });

  test('A4: a queued replaceInterval whose caller timed out is dropped, so the pass fails and the next pass repairs and counts the row again', async () => {
    const hold = gate();
    let intervals = 0;
    const { child, lines, dir } = make({
      replaceRelationRows: async () => { await hold.wait; return RESULT; },
      replaceInterval: async () => { intervals += 1; return RESULT; },
    });
    child.handle(apply(1)); // a slow apply holds the queue
    child.handle(rpc(2, 'replaceInterval', { relation: 'pages', generation: 1, rows: [], digests: [] }));
    expect(child.queuedRpcCount()).toBe(1);
    child.cancel(2); // the caller timed out waiting behind the apply, so its pass already failed and counted nothing
    hold.open();
    await child.close();
    expect(intervals).toBe(0); // the rewrite did not run behind the failed pass's back
    expect(resp(lines, 2)).toEqual([]);
    expect(records(dir).filter((r) => r.kind === 'rpc').map((r) => [r.id, r.outcome])).toEqual([[2, 'cancelled']]);
  });

  test('cancel of a call that is running, one that finished, an unknown id and a non-number: all ignored, and nothing is kept', async () => {
    const hold = gate();
    let started = false;
    const { child, lines } = make({ relationDigest: async () => { started = true; await hold.wait; return { rows: 3, digest: 'd' }; } });
    child.handle(rpc(1, 'relationDigest', { relation: 'pages' }));
    while (!started) await new Promise((r) => setImmediate(r));
    child.cancel(1); // running: it cannot be stopped, and it answers
    child.cancel(999); child.cancel('1'); child.cancel(undefined); child.cancel(null);
    expect(child.queuedRpcCount()).toBe(0);
    hold.open();
    await child.close();
    expect(resp(lines, 1)).toEqual([{ t: 'resp', id: 1, ok: true, value: { rows: 3, digest: 'd' } }]);
    child.cancel(1); // finished
    child.handle(rpc(1, 'relationDigest', { relation: 'pages' })); // the same id again (a new serving process) is not poisoned by the old cancel
    await child.close();
    expect(resp(lines, 1)).toHaveLength(2);
    expect(child.queuedRpcCount()).toBe(0);
  });

  test('a cancelled call does not void a seal, a child replacement starts with no cancel state, and a cancelled call leaves the follower file alone', async () => {
    const hold = gate();
    const first = make({ replaceRelationRows: async () => { await hold.wait; return RESULT; } });
    first.child.handle(apply(1));
    first.child.handle(rpc(5, 'state'));
    first.child.cancel(5);
    hold.open();
    await first.child.close();
    expect(resp(first.lines, 5)).toEqual([]);
    const second = make({}, { dir: first.dir }); // the replacement child (a new process in production)
    second.child.cancel(5); // a cancel meant for the old child finds nothing here
    second.child.handle(rpc(5, 'state'));
    await second.child.close();
    expect(resp(second.lines, 5)).toHaveLength(1);
  });

  test('every rpc call leaves one record: method from the allowlist, id, pid, wait and run in monotonic ms, the day it was queued, outcome ok or error:<code>', async () => {
    const clock = clocks(Date.parse('2026-11-30T23:59:59.500Z'));
    const { child, dir } = make({
      relationDigest: async () => { clock.advance(40); return { rows: 0, digest: '' }; },
      seedPlan: async () => { throw Object.assign(new Error('SECRET row text'), { code: 'store_io' }); },
    }, { pid: 4242, clock });
    child.handle(rpc(1, 'relationDigest', { relation: 'pages', lo: 'SECRET-LO', hi: 'SECRET-HI' }));
    child.handle(rpc(2, 'seedPlan'));
    child.handle(rpc(3, 'drop table SECRET'));
    await child.close();
    const recs = records(dir);
    expect(recs).toHaveLength(3);
    expect(recs[0]).toEqual({ ts: '2026-11-30T23:59:59.500Z', kind: 'rpc', method: 'relationDigest', id: 1, pid: 4242, wait_ms: 0, run_ms: 40, outcome: 'ok' });
    expect(recs[1]).toMatchObject({ method: 'seedPlan', id: 2, outcome: 'error:store_io' });
    expect(recs[2]).toMatchObject({ method: 'other', id: 3, outcome: 'error:unknown_method' });
    expect(JSON.stringify(recs)).not.toContain('SECRET');
    expect(readdirSync(join(dir, 'calls'))).toEqual(['2026-11-30.jsonl']); // the UTC day of the start, not of the end
  });

  test('a slow page delete, a slow page upsert and a slow mixed apply are told apart by relation and kind; a fast apply writes nothing; no key or value is kept', async () => {
    const clock = clocks();
    const takes = [1_500, 1_500, 1_500];
    const { child, dir } = make({ replaceRelationRows: async () => { clock.advance(takes.shift()!); return RESULT; } }, { clock });
    const key = (n: number) => ({ sort: `0${n}`, key: { slug: `SECRET-SLUG-${n}` } });
    child.handle(apply(1, { relation: 'pages', keys: [key(1), key(2)], rows: [] })); // two deletes
    child.handle(apply(2, { relation: 'pages', keys: [key(3)], rows: [{ slug: 'SECRET-ROW' }] })); // one upsert
    child.handle(apply(3, { relation: 'links', keys: [key(4), key(5)], rows: [{ slug: 'SECRET-ROW' }] })); // one delete and one upsert
    await child.close();
    const recs = records(dir);
    expect(recs.map((r) => [r.kind, r.relation, r.op, r.n, r.outcome])).toEqual([['apply', 'pages', 'delete', 2, 'ok'], ['apply', 'pages', 'upsert', 1, 'ok'], ['apply', 'links', 'mixed', 2, 'ok']]);
    expect(recs[0]).toMatchObject({ wait_ms: 0, run_ms: 1_500 });
    expect(recs[1]).toMatchObject({ wait_ms: 1_500, run_ms: 1_500 }); // queued behind the first
    expect(recs[2]).toMatchObject({ wait_ms: 3_000, run_ms: 1_500 });
    expect(JSON.stringify(recs)).not.toContain('SECRET');
    // A fast apply writes nothing.
    const fast = make({ replaceRelationRows: async () => { clock.advance(10); return RESULT; } }, { clock });
    fast.child.handle(apply(1, { relation: 'pages', keys: [key(6)], rows: [] }));
    await fast.child.close();
    expect(records(fast.dir)).toEqual([]);
  });

  test('an apply is recorded when its wait and run reach one second together, even when each is shorter, and a failed apply says error:<code>', async () => {
    const clock = clocks();
    let n = 0;
    const { child, dir } = make({ replaceRelationRows: async () => { clock.advance(600); if (++n === 2) throw Object.assign(new Error('x'), { code: 'store_io' }); return RESULT; } }, { clock });
    child.handle(apply(1)); child.handle(apply(2)); // the first runs 600 ms; the second waited 600 and ran 600
    await child.close();
    expect(records(dir).map((r) => [r.wait_ms, r.run_ms, r.outcome])).toEqual([[600, 600, 'error:store_io']]);
  });

  test('an exclusive read leaves a record: ok, error:unstable when the barrier moved, cancelled when the caller gave up, error:<code> when it threw', async () => {
    const clock = clocks();
    const { child, dir } = make({}, { clock });
    child.handle(rpc(1, 'watermark', { valid: true, since: clock.now() + 1 })); // a valid watermark: exclusive reads may run
    await child.close();
    const fresh = (child as unknown as { changes: number }).changes;
    expect(await child.exclusive(fresh, async () => { clock.advance(25); return 'v'; })).toBe('v');
    expect(await child.exclusive(fresh - 1, async () => 'never')).toBeNull();
    await expect(child.exclusive(fresh, async () => { throw Object.assign(new Error('SECRET'), { code: 'store_io' }); })).rejects.toThrow('SECRET');
    const hold = gate();
    child.handle(apply(1));
    (child as unknown as { chain: Promise<void> }).chain = (child as unknown as { chain: Promise<void> }).chain.then(() => hold.wait);
    const gaveUp = await child.exclusive(fresh, async () => 'late', { ms: 5, onTimeout: 'timed_out' });
    expect(gaveUp).toBe('timed_out');
    hold.open();
    await child.close();
    const outcomes = records(dir).filter((r) => r.kind === 'exclusive').map((r) => r.outcome);
    expect(outcomes).toEqual(expect.arrayContaining(['ok', 'error:unstable', 'error:store_io', 'cancelled']));
    expect(JSON.stringify(records(dir))).not.toContain('SECRET');
  });

  test('two children of one brain append to one day file; their records stay distinct by pid and start time', async () => {
    const dir = tmp();
    const a = make({}, { dir, pid: 111 });
    const b = make({}, { dir, pid: 222 });
    a.child.handle(rpc(1, 'state')); b.child.handle(rpc(1, 'state'));
    await a.child.close(); await b.child.close();
    const recs = records(dir);
    expect(recs.map((r) => [r.id, r.pid]).sort()).toEqual([[1, 111], [1, 222]]);
    expect(readdirSync(join(dir, 'calls'))).toHaveLength(1);
  });

  test('the file is private, the directory is private, and a record never recreates a deleted shadow directory', async () => {
    const { child, dir } = make();
    child.handle(rpc(1, 'state'));
    await child.close();
    expect(statSync(join(dir, 'calls')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'calls', '2026-11-30.jsonl')).mode & 0o777).toBe(0o600);
    rmSync(dir, { recursive: true, force: true });
    appendCallRecord(dir, { ts: '2026-11-30T12:00:00.000Z', kind: 'rpc', method: 'state', id: 2, pid: 1, wait_ms: 0, run_ms: 0, outcome: 'ok' });
    expect(existsSync(dir)).toBe(false);
  });

  test('a logger that cannot write is ignored: the call still runs and answers', async () => {
    const { child, dir, lines } = make();
    writeFileSync(join(dir, 'calls'), 'a file where the directory should be');
    child.handle(rpc(1, 'state'));
    child.handle(apply(1));
    await child.close();
    expect(resp(lines, 1)).toHaveLength(1);
    expect(readFollowerFile(dir)!.applied_rows).toBe(1);
  });
});

describe('an exclusive read whose own wrapper timed out', () => {
  test('the read says so through its callback, the record is error:timeout, the value still comes back, and an unchanged watermark does not hide it', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    const child = new FollowChild({ dir, store: async () => fakeStore(), owner: () => true, writeControl: () => {} });
    child.handle(rpc(1, 'watermark', { valid: true, since: Date.now() + 60_000 }));
    await child.close();
    const stamp = (child as unknown as { changes: number }).changes;
    const held = new Promise<{ timedOut: true }>((resolve) => setTimeout(() => resolve({ timedOut: true }), 20)); // a native read that outlives the wrapper's deadline resolves like this
    expect(await child.exclusive(stamp, async (timedOut) => { const out = await held; if (out.timedOut) timedOut(); return out; })).toEqual({ timedOut: true });
    expect(await child.exclusive(stamp, async () => 'quick')).toBe('quick');
    const recs = readdirSync(join(dir, 'calls')).flatMap((n) => readFileSync(join(dir, 'calls', n), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>));
    expect(recs.filter((r) => r.kind === 'exclusive').map((r) => r.outcome)).toEqual(['error:timeout', 'ok']);
  });
});

/**
 * A fact check that fails must not leave coverage valid. A full pass can start with a valid watermark, find a facts
 * interval that differs from the primary, and lose the fingerprint check of the facts it would repair. The interval is
 * left unrewritten (reconcile.ts `interval`), so the store still holds the stale facts, and a watermark that stays valid
 * over them lets watermark-gated reads accept those facts until some later pass repairs them.
 *
 * Protects: the user-visible outcome that reads gated on the coverage watermark stop trusting the store as soon as a
 * fact check fails, and trust it again only after a pass that starts later settles the facts.
 * Regression it catches: the factCheck error path that answers the failure but leaves `coverage_watermark.valid` true.
 * Needs no production seam: it drives the follow child through its request channel against a fake store.
 * Why the existing scenarios do not: their watermark is already invalid when the check fails (a table-level write
 * dirtied it first), so they cannot tell an invalidation from one that was already there.
 */
describe('a failed fact fingerprint check', () => {
  /** A child whose session started at 1_000, whose watermark a pass starting at 1_500 made valid, at clock 2_000. */
  function coveredChild(dir: string, over: Partial<FollowStore>) {
    writeSeedRecord(dir, SEED);
    let clock = 1_000;
    const made = childOn(dir, over, true, () => clock);
    made.child.handle(rpc(1, 'watermark', { valid: true, since: 1_500 }));
    clock = 2_000;
    return { ...made, advance: (to: number) => { clock = to; } };
  }
  const watermarkOf = (dir: string) => buildFollowStatus(dir, STATE).follower.coverage_watermark;

  test('invalidates coverage, so reads gated on the watermark stop accepting the stale facts, until a later pass settles them', async () => {
    const dir = tmp();
    const { child, lines, advance } = coveredChild(dir, { factFingerprints: async () => { throw Object.assign(new Error('refused'), { code: 'store_refused' }); } });
    await child.close();
    expect(watermarkOf(dir)).toMatchObject({ valid: true, invalidated_reason: null }); // the starting point: covered
    child.handle(rpc(2, 'factCheck', { texts: ['Dana reviews budgets monthly.'], sql: [['a', 'b']] }));
    await child.close();
    expect(lines.at(-1)).toMatchObject({ t: 'resp', id: 2, ok: false, error: { code: 'store_refused' } }); // the check was lost, not answered
    expect(watermarkOf(dir)).toMatchObject({ valid: false, invalidated_reason: 'fact_fingerprint_failed' });
    // A pass that starts after the failed check repairs and checks the facts again: coverage returns only then.
    advance(3_000);
    child.handle(rpc(3, 'watermark', { valid: true, since: 1_800 })); // started before the failure: refused
    await child.close();
    expect(watermarkOf(dir).valid).toBe(false);
    child.handle(rpc(4, 'watermark', { valid: true, since: 3_500 }));
    await child.close();
    expect(watermarkOf(dir)).toMatchObject({ valid: true, invalidated_reason: null });
  });

  test('leaves coverage valid when the check succeeds', async () => {
    const dir = tmp();
    const { child, lines } = coveredChild(dir, {});
    child.handle(rpc(2, 'factCheck', { texts: ['Dana reviews budgets monthly.'], sql: [['a', 'b']] }));
    await child.close();
    expect(lines.at(-1)).toMatchObject({ t: 'resp', id: 2, ok: true, value: { checked: 1 } });
    expect(watermarkOf(dir)).toMatchObject({ valid: true, invalidated_reason: null });
  });
});
