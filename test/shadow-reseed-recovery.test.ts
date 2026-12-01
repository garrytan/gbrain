/**
 * `gbrain engine shadow reseed` recovery and exclusion (src/commands/engine-shadow-reseed.ts, src/shadow/reseed-state.ts).
 *
 * Protects: (1) one reseed at a time per brain: the shadow directory's drill lock is taken after the plan is confirmed, the
 * plan is read again under it, and the Rust store stays open (its own lock held) while it moves; (2) a run that stops after
 * any rename finishes into the SAME retirement directory, and the disk floor never falls to zero because the old store
 * already moved; (3) a run that stops after the new seed and before shadow mode starts again is finished by the same
 * command, same hash; (4) a store that is, or holds, a symbolic link is refused before any change; (5) a seed's typed
 * failure (seed_reads_limited) reaches the one `--json` document of the reseed.
 * Regression it catches: two reseeds moving the store and sharing one journal; a second retirement directory after a crash;
 * a hash that changes once seed.json is new, so the documented retry is refused and shadow mode stays off; a link that
 * moves with a relative target broken or measures as a few bytes; a `--json` failure with no code, tables or next step.
 * These use fake steps and real files and the real drill lock; the process-level and Postgres runs: test/shadow-reseed-process.test.ts,
 * test/e2e/shadow-reseed.test.ts.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESEED_WRITE_MARGIN_BYTES, runShadowReseedCommand, type ReseedContext, type ReseedStep, type ReseedSteps } from '../src/commands/engine-shadow-reseed.ts';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import { takeDrillLockForDelete } from '../src/shadow/drill.ts';
import { admitStoreOpen, storeAdmissionPath, takeStoreAdmission } from '../src/shadow/store-admission.ts';
import { SEED_RECORD_VERSION, readSeedRecord, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { seedIncompletePath, seedProgressPath } from '../src/shadow/seed-progress.ts';
import { estimateSeedBytes, requiredBytes } from '../src/shadow/seed-disk.ts';
import { SHADOW_STATE_VERSION, readShadowState, shadowBrainKey, shadowDirFor, writeShadowState } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

const MIB = 1024 * 1024;

function seedRecord(id: string): SeedRecord {
  return {
    version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
    relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
  };
}

class Crash extends Error {}

interface Rig {
  dir: string;
  home: string;
  out: string[];
  err: string[];
  events: string[];
  /** The next run throws from `afterStep(step)`, like a crash right after it. */
  crashAfter: ReseedStep | null;
  held: boolean;
  /** From this holdStore call on (1 is the precheck's), the store opens as `unreadable`: a format this build does not read. */
  unreadableFrom: number | null;
  seedFails: { out: string[]; err: string[]; code: number } | null;
  startFails: boolean;
  /** The seed throws this (a dropped connection, a native write error) instead of returning an exit code. */
  seedThrows: Error | null;
  /** The short code `openBrain` returns (the brain does not open); null: it opens. */
  brainOpen: string | null;
  free: number;
  now: Date;
  /** Runs inside `afterStep(step)` before a crash is thrown: the test acts while the run is paused there. */
  between: ((step: ReseedStep) => void | Promise<void>) | null;
  /** The rename that finalizes the progress file; null is the real one. */
  rename: ((from: string, to: string) => void) | null;
  /** Runs inside the restart step, after the run read state.json and before the start writes it. */
  duringStart: (() => Promise<void>) | null;
  run(args: string[]): Promise<number>;
  hash(): Promise<string>;
}

const names = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

async function inRig(fn: (r: Rig) => Promise<void>, o: { on?: boolean } = {}): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-recovery-'));
  homes.push(home);
  await withEnv({ GBRAIN_HOME: home }, async () => {
    const dir = shadowDirFor(shadowBrainKey({ engine: 'pglite', database_path: join(home, 'brain.pglite') })!);
    mkdirSync(join(dir, 'store'), { recursive: true });
    writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(MIB, 7));
    writeSeedRecord(dir, seedRecord('old-seed'));
    writeShadowState(dir, {
      version: SHADOW_STATE_VERSION, enabled: o.on ?? false, started_at: '2026-11-01T00:06:00.000Z', stopped_at: '2026-11-02T00:00:00.000Z', sample_rate: 0.3, write_sample_rate: 0.02,
      queue_bound: 64, plan_hash: 'old', brain: 'b', primary_engine: 'pglite',
    });
    const r: Rig = {
      dir, home, out: [], err: [], events: [], crashAfter: null, held: false, unreadableFrom: null, seedFails: null, startFails: false, seedThrows: null, brainOpen: null, free: 10_000_000 * 4096, now: new Date('2026-11-29T10:20:30.000Z'), between: null, rename: null, duringStart: null,
      async run(args) {
        const brain = { key: shadowBrainKey({ engine: 'pglite', database_path: join(home, 'brain.pglite') })!, dir, engine: 'pglite' };
        let holds = 0;
        const steps: ReseedSteps = {
          lock: () => { const done = takeDrillLockForDelete(dir); r.events.push(done ? 'lock' : 'lock_refused'); return done ? () => { done(false); r.events.push('unlock'); } : null; },
          holdStore: async () => {
            if (!existsSync(join(dir, 'store'))) return { probe: { kind: 'absent' }, release: async () => undefined };
            if (r.held) return { probe: { kind: 'held' }, release: async () => undefined };
            if (r.unreadableFrom !== null && ++holds >= r.unreadableFrom) return { probe: { kind: 'unreadable' }, release: async () => undefined };
            r.events.push('hold');
            return { probe: { kind: 'free' }, release: async () => { r.events.push('release'); } };
          },
          openBrain: async () => { r.events.push('open_brain'); return r.brainOpen; },
          schema: async () => ({ ok: true, schema: null }),
          stop: async () => { const s = readShadowState(dir)!; writeShadowState(dir, { ...s, enabled: false }); r.events.push('stop'); return 0; },
          clearPartialStore: async () => { rmSync(join(dir, 'store'), { recursive: true, force: true }); r.events.push('clear'); return true; },
          seedSize: async () => ({ ok: true, estimate: estimateSeedBytes({ relations: [], embeddingDimensions: 0 }) }),
          seed: async (_o, io) => {
            r.events.push('seed');
            // As engine-shadow.ts `seed` does: a shadow mode that is on refuses the seed, and nothing is written.
            if (readShadowState(dir)?.enabled) { io.err('engine shadow: stop shadow mode first (gbrain engine shadow stop): its child holds the Rust store. Nothing was written.'); return 1; }
            if (r.seedThrows) throw r.seedThrows;
            if (r.seedFails) { r.seedFails.out.forEach(io.out); r.seedFails.err.forEach(io.err); return r.seedFails.code; }
            // As the real seed does: a progress file or marker left by another generation is read as this seed's own, and refused.
            if (existsSync(seedProgressPath(dir))) { io.err('engine shadow: seed_progress_mismatch: seed-progress.json names another store.'); return 1; }
            if (existsSync(seedIncompletePath(dir))) { io.err('engine shadow: seed_progress_orphan: seed-incomplete.json has no progress file.'); return 1; }
            mkdirSync(join(dir, 'store'), { recursive: true });
            writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(1024, 1));
            writeSeedRecord(dir, seedRecord('new-seed'));
            return 0;
          },
          start: async s => {
            r.events.push('start');
            await r.duringStart?.();
            if (r.startFails) return 1;
            writeShadowState(dir, { ...readShadowState(dir)!, enabled: true, sample_rate: s.sample_rate, write_sample_rate: s.write_sample_rate, queue_bound: s.queue_bound, writer_evidence_seed: readSeedRecord(dir)?.seed_id ?? null });
            return 0;
          },
        };
        const ctx: ReseedContext = {
          out: l => r.out.push(l), err: l => r.err.push(l), now: () => r.now, engine: () => 'pglite', resolveBrain: async () => brain,
          parseSeedFlags: a => ({ json: a.includes('--json'), budgetMs: null, batchRows: 1000 }), usage: m => new Error(m), steps: () => steps,
          statfs: () => ({ bavail: r.free / 4096, bsize: 4096 }), sleep: async () => undefined, storeWaitMs: 3000, admissionWaitMs: 500,
          ...(r.rename ? { rename: r.rename } : {}),
          afterStep: async step => {
            r.events.push(`after:${step}`);
            await r.between?.(step);
            if (r.crashAfter === step) { r.crashAfter = null; throw new Crash(`crash after ${step}`); }
          },
        };
        return await runShadowReseedCommand(args, ctx);
      },
      async hash() {
        r.out.length = 0;
        expect(await r.run(['--plan', '--json'])).toBe(0);
        return (JSON.parse(r.out.join('\n')) as { plan_hash: string }).plan_hash;
      },
    };
    await fn(r);
  });
}

const retired = (r: Rig): string[] => names(join(r.dir, 'retired'));
const journalOf = (r: Rig): { retired: string; phase: string; old_store_bytes: number } => JSON.parse(readFileSync(join(r.dir, 'reseed.json'), 'utf8'));

describe('reseed exclusion: the lock and the held store (finding 2)', () => {
  test('a store this build cannot open when the move begins (another build may hold it) is not moved: store_unreadable', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.unreadableFrom = 1; // the check under the lock is the first open of the store, and it finds a format this build does not read
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('store_unreadable');
      expect(existsSync(join(r.dir, 'store', 'records.redb'))).toBe(true);
      expect(existsSync(join(r.dir, 'seed.json'))).toBe(true);
      for (const d of retired(r)) expect(names(join(r.dir, 'retired', d))).toEqual([]);
      expect(r.events).not.toContain('seed');
    });
  });

  test('the store handle is open at both renames, taken after the drill lock, and the lock is let go at the end', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.events.length = 0;
      const open: boolean[] = [];
      const events = r.events;
      const opened = (): boolean => events.lastIndexOf('hold') > events.lastIndexOf('release');
      Object.defineProperty(events, 'push', {
        value: (...items: string[]) => {
          for (const i of items) if (i === 'after:store_moved' || i === 'after:seed_json_moved') open.push(opened());
          return Array.prototype.push.apply(events, items);
        },
      });
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(open).toEqual([true, true]);
      expect(r.events.indexOf('lock')).toBeGreaterThanOrEqual(0);
      expect(r.events.lastIndexOf('hold')).toBeGreaterThan(r.events.indexOf('lock'));
      expect(r.events.at(-1)).toBe('unlock');
      const again = takeDrillLockForDelete(r.dir); // not left behind
      expect(again).not.toBeNull();
      again!(false);
    });
  });

  test('a drill lock held by a live process refuses with store_held and changes nothing', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const done = takeDrillLockForDelete(r.dir)!;
      expect(done).not.toBeNull();
      const before = names(r.dir).filter(n => n !== 'drills');
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('store_held');
      expect(r.err.join('\n')).toContain('drills/drill.lock');
      expect(names(r.dir).filter(n => n !== 'drills')).toEqual(before);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
      expect(r.events).not.toContain('seed');
      done(false);
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
    });
  });

  test('a confirmed reseed refused for the drill lock never opens the old store, so it cannot upgrade it in place', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const done = takeDrillLockForDelete(r.dir)!;
      expect(done).not.toBeNull();
      r.events.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('store_held');
      expect(r.events).toContain('open_brain'); // the brain is still checked first
      expect(r.events).not.toContain('hold'); // the store is not opened
      done(false);
    });
  });

  test('a lock left by a dead process is taken over', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      mkdirSync(join(r.dir, 'drills'), { recursive: true });
      writeFileSync(join(r.dir, 'drills', 'drill.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, started_at: '2026-11-01T00:00:00.000Z' }));
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
    });
  });

  test('a second reseed started while the first is between its two renames is refused; the first finishes alone', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const second: { code: number | null; err: string; events: string[] } = { code: null, err: '', events: [] };
      r.between = async step => {
        if (step !== 'store_moved' || second.code !== null) return;
        second.code = -1; // the second run starts here, once, while the first holds the lock with the store path vacant
        const errAt = r.err.length; const eventsAt = r.events.length;
        second.code = await r.run(['--yes', '--expect', hash]);
        second.err = r.err.slice(errAt).join('\n');
        second.events = r.events.slice(eventsAt);
      };
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(second.code).toBe(1);
      expect(second.err).toContain('store_held');
      expect(second.events).toContain('lock_refused');
      expect(second.events.filter(e => ['lock', 'hold', 'stop', 'clear', 'seed', 'start'].includes(e))).toEqual([]); // the second run touched nothing
      expect(r.events.filter(e => e === 'lock')).toHaveLength(1);
      expect(retired(r)).toHaveLength(1);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
    });
  });

  test('the plan is read again under the lock: a seed that changed after the hash was confirmed gives plan_changed', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const realRun = r.run;
      r.run = async args => realRun(args);
      // Change the old seed between the first read and the lock: the hash then differs under the lock.
      let swapped = false;
      const events = r.events;
      Object.defineProperty(events, 'push', {
        value: (...items: string[]) => {
          if (items.includes('lock') && !swapped) { swapped = true; writeSeedRecord(r.dir, seedRecord('someone-else')); }
          return Array.prototype.push.apply(events, items);
        },
      });
      r.err.length = 0;
      expect(await realRun(['--yes', '--expect', hash])).toBe(3);
      expect(r.err.join('\n')).toContain('plan_changed');
      expect(existsSync(join(r.dir, 'retired'))).toBe(false);
      expect(existsSync(join(r.dir, 'store'))).toBe(true);
      expect(r.events.at(-1)).toBe('unlock');
    });
  });
});

describe('reseed recovery after each rename (finding 3)', () => {
  for (const step of ['store_moved', 'seed_json_moved'] as const) {
    test(`a stop after ${step} is finished by the same command into the same retirement directory`, async () => {
      await inRig(async r => {
        const hash = await r.hash();
        r.crashAfter = step;
        await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
        const first = retired(r);
        expect(first).toHaveLength(1);
        const kept = journalOf(r);
        expect(kept.retired).toBe(first[0]!);
        expect(kept.old_store_bytes).toBeGreaterThan(0);
        // The plan is the same one the operator confirmed, though the store has moved.
        expect(await r.hash()).toBe(hash);
        r.now = new Date('2026-11-29T10:25:00.000Z'); // a later clock must not allocate a second entry
        r.out.length = 0; r.err.length = 0;
        expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
        expect(retired(r)).toEqual(first);
        const aside = join(r.dir, 'retired', first[0]!);
        expect(names(aside)).toEqual(['reseed.json', 'seed.json', 'store']);
        expect(readSeedRecord(aside)?.seed_id).toBe('old-seed');
        expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
        expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
      });
    });
  }

  test('after the store moved, the disk floor still counts twice the OLD store, not zero', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seed_json_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      const old = journalOf(r).old_store_bytes;
      expect(old).toBeGreaterThanOrEqual(MIB);
      // The floor is the larger of the seed's own floor (the rig's seed is sized at 0 bytes: 1 GiB, plus the 16 MiB margin for the reseed's own writes) and twice the old store.
      const need = Math.max(2 * old, requiredBytes(0) + RESEED_WRITE_MARGIN_BYTES);
      r.free = need - 4096;
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('disk_space');
      expect(r.err.join('\n')).toContain(`twice the old store's ${old} bytes`); // read from the journal: the moved store is not taken as 0 bytes
      expect(r.events.filter(e => e === 'seed')).toHaveLength(0);
      r.free = need;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
    });
  });

  test('a stop after the journal and before any rename also finishes, and shadow mode on is stopped first', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'stopped';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      expect(readShadowState(r.dir)?.enabled).toBe(false);
      expect(await r.hash()).toBe(hash);
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(retired(r)).toHaveLength(1);
      expect(readShadowState(r.dir)?.enabled).toBe(true);
    }, { on: true });
  });

  test('a store and a retired store that both exist are never overwritten', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'journal';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      const aside = join(r.dir, 'retired', journalOf(r).retired);
      mkdirSync(join(aside, 'store'), { recursive: true });
      writeFileSync(join(aside, 'store', 'keep'), 'x');
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('nothing was overwritten');
      expect(readFileSync(join(aside, 'store', 'keep'), 'utf8')).toBe('x');
      expect(existsSync(join(r.dir, 'store', 'records.redb'))).toBe(true);
    });
  });
});

describe('reseed recovery after the new seed, before the restart (finding 4)', () => {
  test('shadow mode was on: the same command, same hash, only starts it again with the old settings', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seeded';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      expect(readShadowState(r.dir)?.enabled).toBe(false);
      // seed.json is new, and the plan hash is still the confirmed one.
      expect(await r.hash()).toBe(hash);
      r.out.length = 0;
      expect(await r.run(['--plan'])).toBe(0);
      expect(r.out.join('\n')).toContain(`plan_hash: ${hash}`);
      expect(r.out.join('\n')).toMatch(/only finishes that/);
      r.events.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).not.toContain('seed');
      expect(r.events).not.toContain('stop');
      expect(r.events).toContain('start');
      expect(readShadowState(r.dir)?.enabled).toBe(true);
      expect(readShadowState(r.dir)?.sample_rate).toBe(0.3);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
      expect(names(join(r.dir, 'retired', retired(r)[0]!))).toEqual(['reseed.json', 'seed.json', 'store']);
    }, { on: true });
  });

  test('a new seed.json with the retirement directory but no store beside it is refused: seed_store_missing, journal kept, nothing reported as reseeded', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seeded';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      rmSync(join(r.dir, 'store'), { recursive: true, force: true });
      const before = names(r.dir);
      r.out.length = 0; r.err.length = 0; r.events.length = 0;
      const code = await r.run(['--yes', '--expect', hash, '--json']);
      expect(code).toBe(1);
      expect(r.err.join('\n')).toContain('seed_store_missing');
      expect(r.out.join('\n')).not.toContain('"reseeded": true');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      expect(names(r.dir)).toEqual(before);
      expect(r.events).not.toContain('start');
      // The plan refuses the same way and names the user's step.
      r.err.length = 0;
      expect(await r.run(['--plan'])).toBe(1);
      expect(r.err.join('\n')).toMatch(/move seed\.json aside/i);
      // Once the user moves seed.json aside, the same command seeds again from the start and finishes.
      renameSync(join(r.dir, 'seed.json'), join(r.home, 'seed.aside.json'));
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).toContain('seed');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      expect(existsSync(join(r.dir, 'store'))).toBe(true);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    });
  });

  test('a start with other rates during the seed step is not taken for the restart: shadow_started_elsewhere, journal kept; after a stop the rerun finishes with the recorded settings', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      let started = false;
      r.between = step => {
        if (step !== 'seeded' || started) return;
        started = true;
        writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: true, sample_rate: 0.9, write_sample_rate: 0.5, queue_bound: 8, writer_evidence_seed: null });
      };
      r.out.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('shadow_started_elsewhere');
      expect(String(doc.message)).toContain('gbrain engine shadow stop');
      expect(r.err.join('\n')).toContain('gbrain engine shadow stop');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      expect(r.events).not.toContain('start');
      expect(readShadowState(r.dir)?.sample_rate).toBe(0.9); // the other start is left as it is
      // The user stops it, and the same command starts shadow mode with the recorded settings and finishes.
      writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: false });
      r.out.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json']), r.err.join('\n')).toBe(0);
      const done = JSON.parse(r.out.join('\n')) as { reseeded: boolean; shadow: { started_again: boolean } };
      expect(done.reseeded).toBe(true);
      expect(done.shadow.started_again).toBe(true);
      expect(r.events).toContain('start');
      const state = readShadowState(r.dir)!;
      expect([state.enabled, state.sample_rate, state.write_sample_rate, state.queue_bound]).toEqual([true, 0.3, 0.02, 64]);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    }, { on: true });
  });

  test('shadow mode that was off and is found on after the seed is another command\'s start: shadow_started_elsewhere, and started_again is not claimed', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      let started = false;
      r.between = step => {
        if (step !== 'seeded' || started) return;
        started = true;
        writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: true, writer_evidence_seed: 'new-seed' });
      };
      r.out.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.code).toBe('shadow_started_elsewhere');
      expect(doc.reseeded).toBe(false);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      // After a stop the same command finishes and leaves shadow mode off.
      writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: false });
      r.out.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json']), r.err.join('\n')).toBe(0);
      const done = JSON.parse(r.out.join('\n')) as { reseeded: boolean; shadow: { started_again: boolean } };
      expect([done.reseeded, done.shadow.started_again]).toEqual([true, false]);
      expect(readShadowState(r.dir)?.enabled).toBe(false);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    });
  });

  test('a shadow mode an earlier run of this reseed started, then died before finalizing, still finishes and reports the start', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seeded';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      // What the restart writes: the recorded settings and the new seed as the writer-evidence seed.
      writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: true, sample_rate: 0.3, write_sample_rate: 0.02, queue_bound: 64, writer_evidence_seed: 'new-seed' });
      r.out.length = 0; r.err.length = 0; r.events.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json']), r.err.join('\n')).toBe(0);
      const doc = JSON.parse(r.out.join('\n')) as { reseeded: boolean; shadow: { started_again: boolean } };
      expect(doc.reseeded).toBe(true);
      expect(doc.shadow.started_again).toBe(true);
      expect(r.events).not.toContain('start');
      expect(r.events).not.toContain('stop');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    }, { on: true });
  });

  test('a failed restart keeps the journal, and the rerun starts it again', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.startFails = true;
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      r.startFails = false;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(readShadowState(r.dir)?.enabled).toBe(true);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    }, { on: true });
  });

  test('shadow mode was off: the finished seed leaves it off, and the rerun after a stop here only finishes the record', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seeded';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      expect(await r.hash()).toBe(hash);
      r.events.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).not.toContain('seed');
      expect(r.events).not.toContain('start');
      expect(readShadowState(r.dir)?.enabled).toBe(false);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    });
  });

  test('a stale journal (its retirement directory never existed, seed unrelated) is ignored', async () => {
    await inRig(async r => {
      writeFileSync(join(r.dir, 'reseed.json'), JSON.stringify({
        version: 1, phase: 'started', plan_hash: 'x', brain: 'other', old_seed_id: 'zzz', new_seed_id: null, shadow_was_on: false, settings: null, retired: '2026-01-01T00-00-00Z', old_store_bytes: 1, started_at: '2026-01-01T00:00:00.000Z',
      }));
      const hash = await r.hash();
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
    });
  });
});

describe('reseed refuses a seed.json it cannot read, and a new store that is not one', () => {
  test('a journal, a retirement directory and a seed.json that exists but cannot be read: seed_record_unreadable, before a phase is chosen and before shadow mode is stopped', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seed_json_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      // A plain `start` turned shadow mode on again after the crash; a directory named seed.json cannot be read as the record.
      writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: true });
      mkdirSync(join(r.dir, 'seed.json'));
      const state = readFileSync(join(r.dir, 'state.json'), 'utf8');
      for (const args of [['--plan'], ['--yes', '--expect', hash]]) {
        r.err.length = 0; r.events.length = 0;
        expect(await r.run(args)).toBe(1);
        expect(r.err.join('\n')).toContain('seed_record_unreadable');
        expect(r.events).not.toContain('stop');
        expect(r.events).not.toContain('clear');
        expect(r.events).not.toContain('seed');
        expect(readFileSync(join(r.dir, 'state.json'), 'utf8')).toBe(state);
        expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      }
    });
  });

  test('a seed.json that is truly absent beside a journal and a retirement directory is still read as moved', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seed_json_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      r.out.length = 0;
      expect(await r.run(['--plan', '--json'])).toBe(0);
      expect((JSON.parse(r.out.join('\n')) as { phase: string }).phase).toBe('moved');
    });
  });

  for (const [label, make] of [
    ['a regular file', (store: string) => writeFileSync(store, 'not a store')],
    ['an empty directory', (store: string) => mkdirSync(store)],
  ] as const) {
    test(`${label} named store in the seeded phase with shadow mode off: seed_store_missing, the progress file stays, nothing is reported as reseeded`, async () => {
      await inRig(async r => {
        const hash = await r.hash();
        r.crashAfter = 'seeded';
        await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
        rmSync(join(r.dir, 'store'), { recursive: true, force: true });
        make(join(r.dir, 'store'));
        r.out.length = 0; r.err.length = 0; r.events.length = 0;
        expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
        expect(r.err.join('\n')).toContain('seed_store_missing');
        expect(r.out.join('\n')).not.toContain('"reseeded": true');
        expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
        expect(r.events).not.toContain('start');
      });
    });
  }
});

describe('a store that is a symbolic link is refused before any change (finding 5)', () => {
  const targets = (r: Rig): string => join(r.home, 'elsewhere');
  const cases: { label: string; apply: (r: Rig) => void }[] = [
    { label: 'store is an absolute link', apply: r => { mkdirSync(targets(r)); writeFileSync(join(targets(r), 'records.redb'), Buffer.alloc(MIB)); rmSync(join(r.dir, 'store'), { recursive: true }); symlinkSync(targets(r), join(r.dir, 'store')); } },
    { label: 'store is a relative link', apply: r => { mkdirSync(join(r.dir, 'real')); writeFileSync(join(r.dir, 'real', 'records.redb'), Buffer.alloc(MIB)); rmSync(join(r.dir, 'store'), { recursive: true }); symlinkSync('real', join(r.dir, 'store')); } },
    { label: 'seed.json is an absolute link', apply: r => { const real = join(r.home, 'seed-real.json'); writeFileSync(real, readFileSync(join(r.dir, 'seed.json'))); rmSync(join(r.dir, 'seed.json')); symlinkSync(real, join(r.dir, 'seed.json')); } },
    { label: 'a top-level entry of store is a relative link', apply: r => { writeFileSync(join(r.dir, 'store', 'real.redb'), Buffer.alloc(MIB)); symlinkSync('real.redb', join(r.dir, 'store', 'link.redb')); } },
    { label: 'a top-level entry of store is an absolute link', apply: r => { writeFileSync(join(r.home, 'big'), Buffer.alloc(MIB)); symlinkSync(join(r.home, 'big'), join(r.dir, 'store', 'link.redb')); } },
  ];
  for (const c of cases) {
    test(`${c.label}: --plan and --yes refuse with store_symlink and change nothing`, async () => {
      await inRig(async r => {
        const hash = await r.hash();
        c.apply(r);
        const listing = names(r.dir);
        for (const args of [['--plan'], ['--yes', '--expect', hash]]) {
          r.err.length = 0;
          expect(await r.run(args)).toBe(1);
          expect(r.err.join('\n')).toContain('shadow_reseed_refused');
          expect(r.err.join('\n')).toContain('store_symlink');
          expect(names(r.dir)).toEqual(listing);
          expect(existsSync(join(r.dir, 'retired'))).toBe(false);
        }
        expect(r.events).not.toContain('lock');
        expect(lstatSync(join(r.dir, 'store')).isDirectory() || lstatSync(join(r.dir, 'store')).isSymbolicLink()).toBe(true);
      });
    });
  }
});

describe('a seed that stops with a typed refusal gives one reseed --json document (finding 6)', () => {
  const seedDoc = {
    code: 'seed_reads_limited', schema: 'public', tables: ['public.derivation_inputs'], role: 'reader', outcome: 'none',
    requirement: 'every mark table must be readable', doc: 'docs/ENGINES.md#shadow-seed', fix: 'Grant select on the tables, then run the same command again.',
    message: 'the login cannot read every mark',
  };

  test('code, tables, role, outcome and the seed fix, plus the retirement directory and the retry command, in one document', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.seedFails = { out: [JSON.stringify(seedDoc)], err: ['engine shadow: the login cannot read every mark'], code: 1 };
      r.out.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const docs = r.out.join('\n').trim().split(/\n(?=\{)/);
      expect(docs).toHaveLength(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('seed_reads_limited');
      expect(doc.tables).toEqual(['public.derivation_inputs']);
      expect(doc.role).toBe('reader');
      expect(doc.outcome).toBe('none');
      expect(doc.fix).toBe(seedDoc.fix);
      expect(String(doc.retired_to)).toMatch(/^\$GBRAIN_HOME\/\.gbrain\/shadow\/.+\/retired\/.+/);
      expect(doc.retry).toBe(`gbrain engine shadow reseed --yes --expect ${hash}`);
      expect(doc.plan_hash).toBe(hash);
      expect(doc.old_seed_id).toBe('old-seed');
      expect(JSON.stringify(doc)).not.toContain(r.home);
      // The human text still goes to stderr.
      expect(r.err.join('\n')).toContain('the login cannot read every mark');
    });
  });

  // The seed command's own failure document (engine-shadow-seed.ts `fail`) nests the code under `error` and the full
  // envelope under `seed`: reseed --json carries that typed failure, not `seed_stopped`.
  test('a seed that fails with its own failure document keeps its typed code and checkpoint in the one reseed document', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const seed = { code: 'seed_budget', reason: null, message: 'the seed ran past its 5-minute budget', fix: 'run it again with a larger budget', last_checkpoint: '2026-11-30T19:00:00.000Z', progress: { tables_done: 3, tables: 9 } };
      const failure = { ok: false, error: { code: seed.code, reason: null, message: seed.message, suggestion: seed.fix }, seed };
      r.seedFails = { out: JSON.stringify(failure, null, 2).split('\n'), err: ['engine shadow: seed_budget: the seed ran past its 5-minute budget.'], code: 1 };
      r.out.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('seed_budget');
      expect(doc.message).toBe(seed.message);
      expect(doc.fix).toBe(seed.fix);
      expect(doc.last_checkpoint).toBe(seed.last_checkpoint);
      expect(doc.progress).toEqual(seed.progress);
      expect(doc.plan_hash).toBe(hash);
      expect(doc.retry).toBe(`gbrain engine shadow reseed --yes --expect ${hash}`);
    });
  });

  test('a seed that fails with no document still gives one document with its message', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.seedFails = { out: [], err: ['engine shadow: the seed ran past its budget'], code: 1 };
      r.out.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('seed_stopped');
      expect(String(doc.message)).toContain('ran past its budget');
      expect(doc.retry).toBe(`gbrain engine shadow reseed --yes --expect ${hash}`);
    });
  });

  test('a failed restart under --json is one document too', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.startFails = true;
      r.out.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('shadow_start_failed');
      expect(doc.retry).toBe(`gbrain engine shadow reseed --yes --expect ${hash}`);
    }, { on: true });
  });
});

describe('plain seed shares the lock (finding 2)', () => {
  test('seed refuses while the drill lock is held, and writes nothing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-seedlock-'));
    homes.push(home);
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      mkdirSync(dir, { recursive: true });
      const done = takeDrillLockForDelete(dir)!;
      const err: string[] = [];
      const deps: EngineShadowDeps = { config: () => config, out: () => undefined, err: l => err.push(l), now: () => new Date('2026-11-29T10:20:30.000Z') };
      expect(await runEngineShadow(['seed'], deps)).toBe(1);
      expect(err.join('\n')).toContain('drills/drill.lock');
      expect(err.join('\n')).toContain('Nothing was written');
      done(false);
    });
  });
});

describe('reseed: the store path is closed to other openers between the renames, a stray store is kept, and a failed finalize is not success', () => {
  test('paused between the two renames, a shadow child opening the store is refused and creates nothing at the vacant path', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const seen: Array<{ step: string; code: string; storeMade: boolean }> = [];
      r.between = step => {
        if (step !== 'store_moved' && step !== 'seed_json_moved') return;
        let code = 'admitted';
        try { admitStoreOpen(r.dir).release(); } catch (e) { code = (e as { code?: string }).code ?? 'unknown'; }
        seen.push({ step, code, storeMade: existsSync(join(r.dir, 'store')) });
      };
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(seen).toEqual([{ step: 'store_moved', code: 'store_admission_busy', storeMade: false }, { step: 'seed_json_moved', code: 'store_admission_busy', storeMade: false }]);
      expect(existsSync(storeAdmissionPath(r.dir))).toBe(false); // let go at the end, and the new seed is admitted
      expect(retired(r)).toHaveLength(1);
      admitStoreOpen(r.dir).release();
    });
  });

  test('the admission lock is let go when the retire stops, and a lock held by a live process refuses with store_admission_busy before anything moves', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      const holder = takeStoreAdmissionForTest(r.dir);
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('store-admission.lock');
      expect(existsSync(join(r.dir, 'store', 'records.redb'))).toBe(true); // the old store never moved
      expect(existsSync(join(r.dir, 'seed.json'))).toBe(true);
      holder();
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
    });
  });

  test('a store made at the vacant path after the old one moved is kept beside it, never overwritten or deleted, and the rerun finishes', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'store_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      const aside = join(r.dir, 'retired', journalOf(r).retired);
      expect(existsSync(join(r.dir, 'store'))).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 20)); // the stray is made after the progress file, as a child's open would
      mkdirSync(join(r.dir, 'store'));
      writeFileSync(join(r.dir, 'store', 'FORMAT'), 'new');
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(readFileSync(join(aside, 'stray-store-1', 'FORMAT'), 'utf8')).toBe('new');
      expect(statSync(join(aside, 'store', 'records.redb')).size).toBe(MIB); // the old store is the one retired
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      expect(r.out.join('\n')).toContain('stray-store-1');
    });
  });

  test('finalize: a failing rename of the progress file stops with one --json document, keeps the file, and the same command finishes it', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.rename = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
      r.out.length = 0;
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>; // one document: this throws on two
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('journal_finalize_failed');
      expect(String(doc.message)).toContain('EACCES');
      expect(doc.retry).toContain(hash);
      expect(r.err.join('\n')).toContain('not marked finished');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      expect(existsSync(join(r.dir, 'retired', journalOf(r).retired, 'reseed.json'))).toBe(false);
      r.rename = null;
      r.out.length = 0;
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
      expect(retired(r)).toHaveLength(1);
      expect(existsSync(join(r.dir, 'retired', retired(r)[0]!, 'reseed.json'))).toBe(true);
    });
  });

  test('finalize: ENOENT counts as finished only when the record is already next to the old store and the progress file is gone', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      // The run died after the rename: the record is in place, the progress file is gone.
      r.rename = (from, to) => { renameSync(from, to); throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
    });
    await inRig(async r => {
      const hash = await r.hash();
      // ENOENT with nothing in place is a failure: the record was never written.
      r.rename = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('not marked finished');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
    });
  });
});

function takeStoreAdmissionForTest(dir: string): () => void {
  const held = takeStoreAdmission(dir);
  expect(held).not.toBeNull();
  return held!;
}

describe('reseed retries and failures after the first change (second-model review)', () => {
  test('a shadow mode turned on by a plain start after the moves is stopped by the retry, so the same command finishes', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.crashAfter = 'seed_json_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      // A plain `start` takes no reseed lock: it turns shadow mode on while the old store is retired and no seed exists.
      writeShadowState(r.dir, { ...readShadowState(r.dir)!, enabled: true });
      expect(await r.hash()).toBe(hash);
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).toContain('stop');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    });
  });

  test('the partial store a stopped seed left counts as space the retry gets back: it is cleared, not refused with disk_space', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.seedFails = { out: [], err: ['engine shadow: the seed ran past its budget'], code: 1 };
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      // The stopped seed left a partial store that uses most of the room the floor asks for.
      mkdirSync(join(r.dir, 'store'), { recursive: true });
      writeFileSync(join(r.dir, 'store', 'records.redb'), Buffer.alloc(MIB + MIB / 2, 3));
      const partial = statSync(join(r.dir, 'store', 'records.redb')).blocks * 512;
      const need = Math.max(journalOf(r).old_store_bytes * 2, requiredBytes(0) + RESEED_WRITE_MARGIN_BYTES); // the rig's seed is sized at 0 bytes
      r.free = need - partial + 4096; // under the floor now, over it once the partial store is cleared
      expect(r.free).toBeLessThan(need);
      r.seedFails = null;
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).toContain('clear');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
    });
  });

  test('a seed that throws (a dropped connection) still gives one --json document with the retirement directory and the retry', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.seedThrows = Object.assign(new Error('write CONNECTION_CLOSED db.internal:5432'), { code: 'CONNECTION_CLOSED' });
      r.out.length = 0; r.err.length = 0;
      const code = await r.run(['--yes', '--expect', hash, '--json']).catch((e: unknown) => e);
      expect(code).toBe(1);
      const docs = r.out.join('\n').trim().split(/\n(?=\{)/);
      expect(docs).toHaveLength(1);
      const doc = JSON.parse(r.out.join('\n')) as Record<string, unknown>;
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('seed_failed');
      expect(doc.error_code).toBe('CONNECTION_CLOSED');
      expect(doc.plan_hash).toBe(hash);
      expect(doc.retry).toBe(`gbrain engine shadow reseed --yes --expect ${hash}`);
      expect(String(doc.retired_to)).toMatch(/^\$GBRAIN_HOME\/\.gbrain\/shadow\/.+\/retired\/.+/);
      expect(JSON.stringify(doc)).not.toContain(r.home);
      expect(JSON.stringify(doc)).not.toContain('db.internal');
      // The same command then finishes.
      r.seedThrows = null;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
    });
  });

  test('a brain that does not open is refused before the old store is opened', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.brainOpen = 'pglite_busy';
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('brain_unopenable');
      expect(r.events).toContain('open_brain');
      expect(r.events).not.toContain('hold');
      expect(existsSync(join(r.dir, 'retired'))).toBe(false);
    });
  });

  test('a brain that stops resolving to the planned schema once the run began is refused as brain_changed, not as an unopenable brain', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      r.brainOpen = 'brain_changed';
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('shadow_reseed_refused');
      expect(r.err.join('\n')).toContain('brain_changed');
      expect(r.err.join('\n')).not.toContain('brain_unopenable');
      expect(r.events).not.toContain('hold');
      expect(existsSync(join(r.dir, 'retired'))).toBe(false);
    });
  });

  test('the progress file and every move are flushed to disk before the next step', async () => {
    const durable = await import('../src/core/fs-durable.ts');
    const files: string[] = [];
    const dirs: string[] = [];
    const flushFile = spyOn(durable, 'flushFile').mockImplementation((p: string) => { files.push(p); });
    const flushDirectory = spyOn(durable, 'flushDirectory').mockImplementation((p: string) => { dirs.push(p); });
    try {
      await inRig(async r => {
        const hash = await r.hash();
        r.crashAfter = 'seed_json_moved';
        await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
        const aside = join(r.dir, 'retired', retired(r)[0]!);
        expect(files.some(p => p.startsWith(join(r.dir, 'reseed.json.')))).toBe(true);
        expect(dirs).toContain(r.dir);
        expect(dirs).toContain(join(r.dir, 'retired'));
        expect(dirs).toContain(aside);
      });
    } finally {
      flushFile.mockRestore();
      flushDirectory.mockRestore();
    }
  });
});

describe('reseed and a plain `start` never run at the same time', () => {
  /** A real `gbrain engine shadow start --yes` on the rig's brain, with sample rate 0.9 and the addon check as the caller's `loadAddon`. */
  async function plainStart(r: Rig, loadAddon: NonNullable<EngineShadowDeps['loadAddon']> = async () => ({ ok: true as const, addon: {} as never })): Promise<{ code: number; err: string }> {
    const config = { engine: 'pglite' as const, database_path: join(r.home, 'brain.pglite') };
    const err: string[] = [];
    const out: string[] = [];
    const deps: EngineShadowDeps = {
      config: () => config, loadAddon, openPrimary: async () => { throw Object.assign(new Error('no brain'), { code: 'open_failed' }); },
      out: l => out.push(l), err: l => err.push(l), now: () => r.now,
    };
    expect(await runEngineShadow(['start', '--plan', '--sample-rate', '0.9'], deps)).toBe(0);
    const hash = /plan_hash: ([0-9a-f]+)/.exec(out.join('\n'))![1]!;
    const code = await runEngineShadow(['start', '--yes', '--expect', hash, '--sample-rate', '0.9'], deps);
    return { code, err: err.join('\n') };
  }

  test('a start with other settings that lands while the reseed restarts shadow mode is refused, and the settings are the reseed\'s', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      let other: { code: number; err: string } | null = null;
      r.duringStart = async () => { other = await plainStart(r); };
      r.out.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(other).not.toBeNull();
      expect(other!.code).toBe(1);
      expect(other!.err).toContain('drills/drill.lock');
      expect(other!.err).toContain('Nothing was written');
      const state = readShadowState(r.dir)!;
      expect([state.enabled, state.sample_rate, state.write_sample_rate, state.queue_bound]).toEqual([true, 0.3, 0.02, 64]);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
      // Once the reseed has let go of the lock, the same start goes through.
      expect((await plainStart(r)).code).toBe(0);
      expect(readShadowState(r.dir)?.sample_rate).toBe(0.9);
    }, { on: true });
  });

  test('a reseed that arrives while a start is publishing its settings is refused with store_held, and the start\'s settings stay', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      let reached!: () => void;
      let proceed!: () => void;
      const inside = new Promise<void>(resolve => { reached = resolve; });
      const gate = new Promise<void>(resolve => { proceed = resolve; });
      const start = plainStart(r, async () => { reached(); await gate; return { ok: true as const, addon: {} as never }; });
      await inside;
      r.out.length = 0; r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('store_held');
      expect(r.err.join('\n')).toContain('start');
      expect(r.events).not.toContain('seed');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
      expect(retired(r)).toEqual([]);
      proceed();
      expect((await start).code).toBe(0);
      expect(readShadowState(r.dir)?.sample_rate).toBe(0.9);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('old-seed');
    });
  });
});

describe('reseed recovery adopts only the seed it made', () => {
  const crashAt = async (r: Rig, step: ReseedStep): Promise<string> => {
    const hash = await r.hash();
    r.crashAfter = step;
    await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
    return hash;
  };
  /** What a standalone `seed` leaves: a populated store and a seed.json of another seed. */
  const foreignSeed = (r: Rig): void => {
    rmSync(join(r.dir, 'store'), { recursive: true, force: true });
    mkdirSync(join(r.dir, 'store'), { recursive: true });
    writeFileSync(join(r.dir, 'store', 'records.redb'), Buffer.alloc(2048, 9));
    writeSeedRecord(r.dir, seedRecord('foreign-seed'));
  };

  test('the progress file names the new seed and seed.json now names another: refused, nothing copied, nothing started, progress file kept', async () => {
    await inRig(async r => {
      const hash = await crashAt(r, 'seeded');
      expect(journalOf(r)).toMatchObject({ phase: 'seeded', new_seed_id: 'new-seed' });
      foreignSeed(r);
      r.out.length = 0; r.err.length = 0; r.events.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      expect(r.err.join('\n')).toContain('seed_store_missing');
      expect(r.err.join('\n')).toContain('foreign-seed');
      expect(r.out.join('\n')).not.toContain('"reseeded": true');
      expect(r.events).not.toContain('start');
      expect(r.events).not.toContain('seed');
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('foreign-seed');
      expect(existsSync(join(r.dir, 'store', 'records.redb'))).toBe(true);
      // The plan refuses the same way: nothing is changed by asking.
      r.err.length = 0;
      expect(await r.run(['--plan'])).toBe(1);
      expect(r.err.join('\n')).toContain('seed_store_missing');
    }, { on: true });
  });

  test('the progress file names no new seed yet and a seed.json of another seed appears: the run cannot prove it made it, so it refuses and keeps the store', async () => {
    await inRig(async r => {
      const hash = await crashAt(r, 'seed_json_moved');
      expect(journalOf(r)).toMatchObject({ phase: 'started', new_seed_id: null });
      foreignSeed(r);
      r.out.length = 0; r.err.length = 0; r.events.length = 0;
      expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
      expect(r.err.join('\n')).toContain('seed_store_missing');
      expect(r.out.join('\n')).not.toContain('"reseeded": true');
      for (const event of ['seed', 'clear', 'start', 'stop']) expect(r.events).not.toContain(event);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('foreign-seed');
      expect(existsSync(join(r.dir, 'store', 'records.redb'))).toBe(true);
      // Once the user moves the foreign seed aside, the same command seeds again and finishes.
      mkdirSync(join(r.home, 'kept'));
      renameSync(join(r.dir, 'store'), join(r.home, 'kept', 'store'));
      renameSync(join(r.dir, 'seed.json'), join(r.home, 'kept', 'seed.json'));
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).toContain('seed');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
    });
  });

  test('the progress file names the new seed and seed.json still names it: the rerun finishes', async () => {
    await inRig(async r => {
      const hash = await crashAt(r, 'seeded');
      r.err.length = 0; r.events.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).not.toContain('seed');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
    }, { on: true });
  });
});

describe('reseed recovery deletes a live store only when the old store is kept in the retirement directory', () => {
  /** A run that moved both files and stopped, then a partial file-system restore: the retirement directory is as `damage` leaves it and a live store is back. */
  async function restored(r: Rig, damage: (aside: string) => void): Promise<string> {
    const hash = await r.hash();
    r.crashAfter = 'seed_json_moved';
    await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
    damage(join(r.dir, 'retired', retired(r)[0]!));
    mkdirSync(join(r.dir, 'store'), { recursive: true });
    writeFileSync(join(r.dir, 'store', 'records.redb'), Buffer.alloc(MIB, 5));
    r.out.length = 0; r.err.length = 0; r.events.length = 0;
    return hash;
  }

  for (const [label, damage] of [
    ['it is empty', (aside: string) => { for (const n of readdirSync(aside)) rmSync(join(aside, n), { recursive: true, force: true }); }],
    ['it holds the store and no seed.json', (aside: string) => rmSync(join(aside, 'seed.json'))],
    ['it holds the seed.json and no store', (aside: string) => rmSync(join(aside, 'store'), { recursive: true, force: true })],
    ['its store is an empty directory', (aside: string) => { rmSync(join(aside, 'store'), { recursive: true, force: true }); mkdirSync(join(aside, 'store')); }],
    ['its seed.json is another seed\'s', (aside: string) => writeSeedRecord(aside, seedRecord('someone-else'))],
  ] as const) {
    test(`a live store beside a retirement directory where ${label} is refused, and nothing is deleted`, async () => {
      await inRig(async r => {
        const hash = await restored(r, damage);
        const before = readFileSync(join(r.dir, 'store', 'records.redb'));
        expect(await r.run(['--yes', '--expect', hash, '--json'])).toBe(1);
        expect(r.err.join('\n')).toContain('shadow_reseed_refused');
        expect(r.err.join('\n')).toContain('retired_store_missing');
        expect(r.out.join('\n')).not.toContain('"reseeded": true');
        for (const event of ['clear', 'seed', 'start', 'stop']) expect(r.events).not.toContain(event);
        expect(readFileSync(join(r.dir, 'store', 'records.redb')).equals(before)).toBe(true);
        expect(existsSync(join(r.dir, 'reseed.json'))).toBe(true);
        r.err.length = 0;
        expect(await r.run(['--plan'])).toBe(1);
        expect(r.err.join('\n')).toContain('retired_store_missing');
      });
    });
  }

  test('a partial new store beside a retirement directory that holds the old seed.json and store is cleared, and the rerun finishes', async () => {
    await inRig(async r => {
      const hash = await restored(r, () => undefined);
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(r.events).toContain('clear');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      expect(readSeedRecord(join(r.dir, 'retired', retired(r)[0]!))?.seed_id).toBe('old-seed');
    });
  });
});

describe('reseed and a plain `stop` never run at the same time', () => {
  /** A real `gbrain engine shadow stop` on the rig's brain. */
  async function plainStop(r: Rig): Promise<{ code: number; err: string; out: string }> {
    const config = { engine: 'pglite' as const, database_path: join(r.home, 'brain.pglite') };
    const err: string[] = [];
    const out: string[] = [];
    const deps: EngineShadowDeps = { config: () => config, out: l => out.push(l), err: l => err.push(l), now: () => r.now };
    const code = await runEngineShadow(['stop'], deps);
    return { code, err: err.join('\n'), out: out.join('\n') };
  }

  test('a stop that lands while the reseed restarts shadow mode is refused with shadow_directory_busy, and shadow mode stays on', async () => {
    await inRig(async r => {
      const hash = await r.hash();
      let other: { code: number; err: string; out: string } | null = null;
      let stateDuring = '';
      r.duringStart = async () => { other = await plainStop(r); stateDuring = readFileSync(join(r.dir, 'state.json'), 'utf8'); };
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(other).not.toBeNull();
      expect(other!.code).toBe(1);
      expect(other!.err).toContain('shadow_directory_busy');
      expect(other!.err).toContain('drills/drill.lock');
      expect(other!.out).not.toContain('Shadow mode is off');
      expect(JSON.parse(stateDuring)).toMatchObject({ enabled: false });
      expect(readShadowState(r.dir)?.enabled).toBe(true);
      expect(existsSync(join(r.dir, 'reseed.json'))).toBe(false);
    }, { on: true });
  });

  test('a stop refuses while any other command holds the shadow directory lock, and changes nothing', async () => {
    await inRig(async r => {
      const done = takeDrillLockForDelete(r.dir)!;
      expect(done).not.toBeNull();
      const state = readFileSync(join(r.dir, 'state.json'), 'utf8');
      const stopped = await plainStop(r);
      expect(stopped.code).toBe(1);
      expect(stopped.err).toContain('shadow_directory_busy');
      expect(readFileSync(join(r.dir, 'state.json'), 'utf8')).toBe(state);
      done(false);
    }, { on: true });
  });

  test('a stop with nothing holding the lock turns shadow mode off and leaves the lock free', async () => {
    await inRig(async r => {
      const stopped = await plainStop(r);
      expect(stopped.code, stopped.err).toBe(0);
      expect(stopped.out).toContain('Shadow mode is off');
      expect(readShadowState(r.dir)?.enabled).toBe(false);
      const again = takeDrillLockForDelete(r.dir);
      expect(again).not.toBeNull();
      again!(false);
    }, { on: true });
  });

  test('a stop on a brain that has no shadow directory still works and leaves no directory behind', async () => {
    await inRig(async r => {
      rmSync(r.dir, { recursive: true, force: true });
      const stopped = await plainStop(r);
      expect(stopped.code, stopped.err).toBe(0);
      expect(stopped.out).toContain('already off');
      expect(existsSync(r.dir)).toBe(false);
    });
  });
});

describe('reseed: the finished generation takes its leftover progress file and marker with it', () => {
  // A crash after seed.json became durable, before the seed removed them, leaves seed-progress.json and seed-incomplete.json
  // beside a finished seed. They belong to the generation being retired; left behind, the new seed reads them as its own.
  const leave = (r: Rig): void => {
    writeFileSync(seedProgressPath(r.dir), '{"version":1,"seed_id":"old-seed"}\n');
    writeFileSync(seedIncompletePath(r.dir), '{"seed_id":"old-seed"}\n');
  };

  test('a finished seed with a leftover progress file and marker reseeds on the first run, and both move with the old store', async () => {
    await inRig(async r => {
      leave(r);
      const hash = await r.hash();
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
      const aside = join(r.dir, 'retired', retired(r)[0]!);
      expect(names(aside)).toEqual(['reseed.json', 'seed-incomplete.json', 'seed-progress.json', 'seed.json', 'store']);
      expect(readFileSync(join(aside, 'seed-progress.json'), 'utf8')).toContain('old-seed');
      expect(existsSync(seedProgressPath(r.dir))).toBe(false);
      expect(existsSync(seedIncompletePath(r.dir))).toBe(false);
    });
  });

  test('a run that stops right after the store moved takes the leftovers on the rerun, into the same directory', async () => {
    await inRig(async r => {
      leave(r);
      const hash = await r.hash();
      r.crashAfter = 'store_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      r.crashAfter = null;
      r.err.length = 0;
      expect(await r.run(['--yes', '--expect', hash]), r.err.join('\n')).toBe(0);
      expect(retired(r)).toHaveLength(1);
      expect(names(join(r.dir, 'retired', retired(r)[0]!))).toContain('seed-progress.json');
      expect(readSeedRecord(r.dir)?.seed_id).toBe('new-seed');
    });
  });

  test('a leftover that already exists in the retirement directory is never overwritten: the run refuses with retire_blocked', async () => {
    await inRig(async r => {
      leave(r);
      const hash = await r.hash();
      r.crashAfter = 'store_moved';
      await expect(r.run(['--yes', '--expect', hash])).rejects.toBeInstanceOf(Crash);
      const aside = join(r.dir, 'retired', journalOf(r).retired);
      writeFileSync(join(aside, 'seed-progress.json'), 'kept\n');
      r.crashAfter = null;
      r.err.length = 0;
      r.events.length = 0;
      expect(await r.run(['--yes', '--expect', hash])).toBe(1);
      expect(r.err.join('\n')).toContain('seed-progress.json exists both in');
      expect(r.events).not.toContain('seed'); // refused before any new seed began
      expect(readFileSync(join(aside, 'seed-progress.json'), 'utf8')).toBe('kept\n');
      expect(existsSync(seedProgressPath(r.dir))).toBe(true);
    });
  });
});
