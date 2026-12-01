/**
 * The replay seed's resume records and what the replay command prints when its seed stops or fails.
 *
 * Protects:
 * - `ReplaySeedSidecar.load` refuses a missing, damaged, short or other-generation sidecar with a named reason, and cuts
 *   a torn append back to the committed length (the ids it returns are the committed ones).
 * - `inspectBase` starts fresh only on a missing or empty base, and resets on leftovers, unreadable progress or a
 *   generation marker without progress.
 * - `replayOutcome`: `seed_partial` exits 1 with the replay resume step; a seed stop the replay cannot resume keeps its
 *   prerequisite and names the replay re-seed step (never the seed command); an unexpected failure prints a code and
 *   stack frames, never its message or a path.
 * Synthetic data only; no addon or brain needed.
 */
import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayOutcome } from '../src/commands/engine-shadow-replay.ts';
import { REPLAY_SEED_IDS_FILE, REPLAY_SEED_STATE_FILE, ReplaySeedSidecar } from '../src/shadow/replay-copy.ts';
import { inspectBase, REPLAY_RESEED_STEP, seedFailure, seedStopView } from '../src/shadow/replay-seed.ts';
import type { NightlyResult } from '../src/shadow/replay-run.ts';
import { SeedStop } from '../src/shadow/seed-stop.ts';
import { SEED_INCOMPLETE_FILE, SEED_PROGRESS_FILE } from '../src/shadow/seed-progress.ts';

const ID_A = '00000000-0000-4000-8000-00000000000a';
const ID_B = '00000000-0000-4000-8000-00000000000b';
const ARM = { rows: 2, imported: 2, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} };

function inDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-replay-seed-'));
    try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

describe('ReplaySeedSidecar', () => {
  test('commit then load returns the committed ids and arm counts', inDir(dir => {
    const side = ReplaySeedSidecar.start(dir, 'seed-1', 1000);
    side.commit([ID_B, ID_A], arms => { arms.rust = { ...ARM }; });
    side.commit([ID_A], arms => { arms.rust!.rows += 1; });
    const back = ReplaySeedSidecar.load(dir, 'seed-1');
    expect(typeof back).toBe('object');
    const s = back as ReplaySeedSidecar;
    expect(s.sortedIds()).toEqual([ID_A, ID_B]);
    expect(s.state.arms.rust!.rows).toBe(3);
    expect(s.state.cut_before).toBe(1000);
  }));

  test('a torn append past the committed length is cut back', inDir(dir => {
    const side = ReplaySeedSidecar.start(dir, 'seed-1', 1000);
    side.commit([ID_A], () => undefined);
    const committed = readFileSync(join(dir, REPLAY_SEED_IDS_FILE), 'utf8');
    appendFileSync(join(dir, REPLAY_SEED_IDS_FILE), `${ID_B}\n00000000-0000`);
    const s = ReplaySeedSidecar.load(dir, 'seed-1') as ReplaySeedSidecar;
    expect(s.sortedIds()).toEqual([ID_A]);
    expect(readFileSync(join(dir, REPLAY_SEED_IDS_FILE), 'utf8')).toBe(committed);
  }));

  test('a crash before the state write leaves the ids uncommitted', inDir(dir => {
    const side = ReplaySeedSidecar.start(dir, 'seed-1', 1000, { beforeState: () => { throw new Error('crash'); } });
    expect(() => side.commit([ID_A], () => undefined)).toThrow('crash');
    expect((ReplaySeedSidecar.load(dir, 'seed-1') as ReplaySeedSidecar).sortedIds()).toEqual([]);
  }));

  test('each unusable sidecar has a named reason', inDir(dir => {
    expect(ReplaySeedSidecar.load(dir, 'seed-1')).toBe('sidecar_missing');
    const side = ReplaySeedSidecar.start(dir, 'seed-1', 1000);
    side.commit([ID_A, ID_B], () => undefined);
    expect(ReplaySeedSidecar.load(dir, 'seed-2')).toBe('sidecar_other_generation');
    const ids = join(dir, REPLAY_SEED_IDS_FILE);
    truncateSync(ids, 10);
    expect(ReplaySeedSidecar.load(dir, 'seed-1')).toBe('sidecar_short');
    rmSync(ids);
    expect(ReplaySeedSidecar.load(dir, 'seed-1')).toBe('sidecar_missing');
    writeFileSync(ids, `${ID_A}\nnot-an-id\n`);
    const state = JSON.parse(readFileSync(join(dir, REPLAY_SEED_STATE_FILE), 'utf8'));
    writeFileSync(join(dir, REPLAY_SEED_STATE_FILE), JSON.stringify({ ...state, ids_bytes: Buffer.byteLength(`${ID_A}\nnot-an-id\n`) }));
    expect(ReplaySeedSidecar.load(dir, 'seed-1')).toBe('sidecar_damaged');
    writeFileSync(join(dir, REPLAY_SEED_STATE_FILE), '{"version":1,');
    expect(ReplaySeedSidecar.load(dir, 'seed-1')).toBe('sidecar_damaged');
    writeFileSync(join(dir, REPLAY_SEED_STATE_FILE), JSON.stringify({ ...state, arms: { rust: { rows: 'x' } } }));
    expect(ReplaySeedSidecar.load(dir, 'seed-1')).toBe('sidecar_damaged');
  }));
});

describe('inspectBase', () => {
  test('fresh only on a missing or empty base; leftovers, unreadable progress and a lone marker reset', inDir(dir => {
    const base = join(dir, 'base');
    expect(inspectBase(base)).toEqual({ kind: 'fresh' });
    mkdirSync(base);
    expect(inspectBase(base)).toEqual({ kind: 'fresh' });
    writeFileSync(join(base, 'manifest.json'), '{}');
    expect(inspectBase(base)).toEqual({ kind: 'reset', reason: 'leftovers' });
    rmSync(join(base, 'manifest.json'));
    writeFileSync(join(base, SEED_INCOMPLETE_FILE), '{}');
    expect(inspectBase(base)).toEqual({ kind: 'reset', reason: 'marker_without_progress' });
    writeFileSync(join(base, SEED_PROGRESS_FILE), '{"version":');
    expect(inspectBase(base)).toEqual({ kind: 'reset', reason: 'progress_unreadable' });
  }));
});

describe('replayOutcome', () => {
  const capture = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (l: string) => { out.push(l); }, err: (l: string) => { err.push(l); } } }; };
  const stop = (code: SeedStop['code'], fix: string, reason?: string) => new SeedStop(code, `stopped while copying pages`, fix, { relation: 'pages', phase: 'copying' }, reason);

  for (const code of ['seed_interrupted', 'seed_connection_lost'] as const) {
    test(`${code}: seed_partial, exit 1, the replay resume step`, async () => {
      const c = capture();
      const result: NightlyResult = { schema_version: 1, status: 'seed_partial', started_epoch: 'e1', seed: { mode: 'fresh' },
        seed_stop: seedStopView(stop(code, 'Nothing is lost: run gbrain engine shadow seed again: it resumes from the last checkpoint.'), 'kept'),
        fix: 'Run gbrain engine shadow replay again: it resumes the seed from its last checkpoint.' };
      expect(await replayOutcome(async () => result, true, c.io)).toBe(1);
      const json = JSON.parse(c.out.join('\n'));
      expect(json.code).toBe('shadow_replay_seed_partial');
      expect(json.status).toBe('seed_partial');
      expect(json.seed_stop.code).toBe(code);
      expect(json.seed_stop.copies).toBe('kept');
      expect(c.err.join('\n')).toContain(`shadow_replay_seed_partial`);
      expect(c.err.join('\n')).toContain(`(${code}: stopped while copying pages)`);
      expect(c.err.join('\n')).toContain('Fix: Run gbrain engine shadow replay again: it resumes the seed from its last checkpoint.');
      expect(c.err.join('\n')).not.toContain('shadow seed');
    });
  }

  test('cancel_unconfirmed: retired copies, the pg_stat_activity prerequisite kept, the replay re-seed step', async () => {
    const c = capture();
    const s = stop('seed_piece_timeout', "Ask the database owner to check that the seed's last backend for pages has ended (pg_stat_activity), then run gbrain engine shadow seed again: it resumes from the last checkpoint.", 'cancel_unconfirmed');
    expect(await replayOutcome(async () => { throw seedFailure(s); }, true, c.io)).toBe(1);
    const json = JSON.parse(c.out.join('\n'));
    expect(json.code).toBe('shadow_replay_seed_failed');
    expect(json.seed.reason).toBe('cancel_unconfirmed');
    expect(json.seed.copies).toBe('retired');
    expect(json.fix).toBe(`Ask the database owner to check that the seed's last backend for pages has ended (pg_stat_activity), then ${REPLAY_RESEED_STEP}.`);
    expect(c.err.join('\n')).toContain('pg_stat_activity');
    expect(c.out.join('\n') + c.err.join('\n')).not.toContain('shadow seed');
  });

  test('a stop whose seed fix names a seed-command step gets the generic replay fix', async () => {
    const s = stop('seed_import_failed', 'Check the shadow store\'s disk and health (gbrain engine shadow status), then run gbrain engine shadow seed again: it resumes from the last checkpoint.', 'store_error');
    expect(seedFailure(s).json().fix).toBe(`Read the cause above and fix it, then ${REPLAY_RESEED_STEP}.`);
  });

  test('an unexpected failure prints its code and stack frames, never its message or a path', async () => {
    const c = capture();
    const secret = '/home/alice-example/private/brain.pglite';
    const e = Object.assign(new Error(`EIO: i/o error, open '${secret}'`), { code: 'EIO' });
    expect(await replayOutcome(async () => { throw seedFailure(e); }, true, c.io)).toBe(1);
    const all = c.out.join('\n') + c.err.join('\n');
    expect(all).not.toContain(secret);
    expect(all).not.toContain('alice-example');
    expect(all).not.toContain('i/o error');
    const json = JSON.parse(c.out.join('\n'));
    expect(json.code).toBe('shadow_replay_seed_failed');
    expect(json.detail).toBe('error code EIO');
    expect(json.trace.length).toBeGreaterThan(0);
    for (const f of json.trace as string[]) expect(f).toMatch(/^[\w$.<>]+ [^/\s]+:\d+$|^frame$/);
    expect(c.err.some(l => l.startsWith('  at '))).toBe(true);
  });
});
