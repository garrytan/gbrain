/**
 * The nightly replay's piece seed stops at a checkpoint and resumes; a live-brain race defers the same rows on both copies.
 *
 * Protects:
 * - Ctrl-C mid-seed ends the run `seed_partial` (kept copies, recording epoch kept); the next run resumes from the
 *   checkpoint and leaves the same copies, seeded ids and Rust digests as a seed that never stopped.
 * - A connection lost past its retries is also `seed_partial`, and the next run resumes.
 * - A page created on the brain after the pages piece: its tag is deferred on both copies (neither copy holds it), the
 *   manifest records the deferral, and the replay reports seed losses.
 * - A resume the seed refuses (another addon build) or a missing sidecar re-seeds that night's copies from empty.
 * - A hard crash inside an import call (SIGKILL, the import intent left pending): the next run refuses on the lock
 *   left behind; once the lock is removed it resets that night's copies and seeds both from empty, in pieces.
 * - A seed failure the run cannot resume (a statement timeout here): the run fails with shadow_replay_seed_failed,
 *   keeps the recording epoch and its recorded files, deletes only the copies, and the next run seeds them from empty.
 * - A hard crash inside the copy reset (the base renamed aside, or already deleted and not yet recreated): the next
 *   run keeps the recording epoch and its recorded files and seeds that night's copies from empty.
 * - A copy reset that itself fails (EACCES here) after a seed failure: the run still fails with the seed's own replay
 *   error and fix text, and names the reset failure; the raw filesystem error never replaces them.
 * Every import call runs outside a primary transaction (`underTx` is 0) and `replaceInterval` is never called.
 * Serial because it sets GBRAIN_HOME. Synthetic data only. Needs the Rust addon (`bun run rust:build`); without it the
 * file skips (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error).
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { basesDir, epochDir, readEpoch } from '../src/shadow/capture.ts';
import { runNightlyReplay, seedLosses, type BaseManifest } from '../src/shadow/replay-run.ts';
import { ReplayError } from '../src/shadow/replay-errors.ts';
import { makeReplayBrain, newWatch, primaryRows, replayDeps, restartCapture, snapshotSeed, type ReplayBrain } from './helpers/shadow-replay-pieces-kit.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);

/** Small calls, so the seed makes many import calls and checkpoints on a small brain. */
const SMALL = { batchRows: 4 };

async function inBrain(fn: (b: ReplayBrain) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-replay-resume-'));
  try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_SHADOW_CHILD: undefined, GBRAIN_SHADOW_CAPTURE: undefined, GBRAIN_SHADOW_REPLAY_POSTGRES_URL: undefined }, async () => {
      await fn(await makeReplayBrain(home));
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const manifestOf = (b: ReplayBrain) => JSON.parse(readFileSync(join(basesDir(b.cap, readEpoch(b.cap)!.id), 'manifest.json'), 'utf8')) as BaseManifest;

describe('shadow replay piece seed: stop and resume', () => {
  test.skipIf(!HAVE_ADDON)('Ctrl-C mid-seed is seed_partial; the next run resumes to the copies a seed that never stopped leaves', async () => {
    await inBrain(async b => {
      const ac = new AbortController();
      const w = newWatch();
      const stopped = await runNightlyReplay(replayDeps(b, w, { signal: ac.signal, seedOptions: SMALL, seedFaults: { afterImport: (_r, call) => { if (w.calls.n >= 3 && call >= 1) ac.abort(); } } }));
      expect(stopped.status).toBe('seed_partial');
      expect(stopped.seed_stop?.code).toBe('seed_interrupted');
      expect(stopped.seed_stop?.copies).toBe('kept');
      expect(stopped.fix).toBe('Run gbrain engine shadow replay again: it resumes the seed from its last checkpoint.');
      const epoch = readEpoch(b.cap)!;
      expect(epoch.state).toBe('recording');
      expect(existsSync(join(basesDir(b.cap, epoch.id), 'manifest.json'))).toBe(false);
      expect(existsSync(join(basesDir(b.cap, epoch.id), 'replay-seed.json'))).toBe(true);
      const firstCalls = w.calls.n;

      const w2 = newWatch();
      const resumed = await runNightlyReplay(replayDeps(b, w2, { seedOptions: SMALL }));
      expect(resumed.status).toBe('seeded_only');
      expect(resumed.seed?.mode).toBe('resumed');
      expect(readEpoch(b.cap)!.id).toBe(epoch.id);
      const after = await snapshotSeed(b);
      const primary = await primaryRows(b);
      expect(after.pages).toEqual(primary.pages);
      expect(after.tags).toEqual(primary.tags);
      // The Rust store skips the rows equal to its own bootstrap defaults (sources, config), so only `rows` agree.
      expect(after.arms.pglite!.rows).toBe(after.arms.rust!.rows);
      const resumedLosses = seedLosses(manifestOf(b));

      // The same brain seeded in one go, on a new epoch.
      await restartCapture(b);
      const w3 = newWatch();
      const once = await runNightlyReplay(replayDeps(b, w3, { seedOptions: SMALL }));
      expect(once.seed?.mode).toBe('fresh');
      const oneShot = await snapshotSeed(b);
      expect(after.ids).toEqual(oneShot.ids);
      expect(after.pages).toEqual(oneShot.pages);
      expect(after.tags).toEqual(oneShot.tags);
      expect(after.rust).toEqual(oneShot.rust);
      expect(after.arms).toEqual(oneShot.arms);
      // Same loss verdict as the one-shot seed (on any brain the Rust arm skips its bootstrap rows, so it is not asserted false).
      expect(resumedLosses).toBe(seedLosses(manifestOf(b)));
      // The resume made fewer calls than the whole seed: it did not start over.
      expect(w2.calls.n).toBeLessThan(w3.calls.n);
      expect(firstCalls + w2.calls.n).toBeGreaterThanOrEqual(w3.calls.n);
      for (const x of [w, w2, w3]) { expect(x.calls.underTx).toBe(0); expect(x.calls.replaceInterval).toBe(0); }
    });
  }, 240_000);

  test.skipIf(!HAVE_ADDON)('a connection lost past its retries is seed_partial, and the next run resumes', async () => {
    await inBrain(async b => {
      const w = newWatch();
      let lose = false;
      const loss = () => { if (lose) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }); };
      const stopped = await runNightlyReplay(replayDeps(b, w, { seedOptions: SMALL, seedFaults: { afterImport: () => { if (w.calls.n >= 2) lose = true; } } }, 0, loss));
      expect(stopped.status).toBe('seed_partial');
      expect(stopped.seed_stop?.code).toBe('seed_connection_lost');
      const w2 = newWatch();
      const resumed = await runNightlyReplay(replayDeps(b, w2, { seedOptions: SMALL }));
      expect(resumed.status).toBe('seeded_only');
      expect(resumed.seed?.mode).toBe('resumed');
      const after = await snapshotSeed(b);
      const primary = await primaryRows(b);
      expect(after.pages).toEqual(primary.pages);
      expect(after.tags).toEqual(primary.tags);
      expect(w.calls.underTx + w2.calls.underTx).toBe(0);
    });
  }, 240_000);
});

describe('shadow replay piece seed: resume refused', () => {
  /** A seed_partial run that stops after a few import calls. */
  async function partial(b: ReplayBrain): Promise<void> {
    const ac = new AbortController();
    const w = newWatch();
    const r = await runNightlyReplay(replayDeps(b, w, { signal: ac.signal, seedOptions: SMALL, seedFaults: { afterImport: () => { if (w.calls.n >= 3) ac.abort(); } } }));
    expect(r.status).toBe('seed_partial');
  }

  test.skipIf(!HAVE_ADDON)('a different addon build: the resume is refused and the copies are re-seeded from empty', async () => {
    await inBrain(async b => {
      await partial(b);
      const w = newWatch();
      const base = replayDeps(b, w, { seedOptions: SMALL });
      const other = { ...base, loadAddon: async () => {
        const load = await base.loadAddon();
        if (!load.ok) return load;
        return { ...load, addon: new Proxy(load.addon as object, { get: (t, p) => p === 'engineBuild' ? 'another-build' : Reflect.get(t, p) }) } as typeof load;
      } };
      const run = await runNightlyReplay(other);
      expect(run.status).toBe('seeded_only');
      expect(run.seed?.mode).toBe('reset');
      expect(run.seed?.reset_reason).toMatch(/^binding_/);
      const snap = await snapshotSeed(b);
      expect(snap.pages).toEqual((await primaryRows(b)).pages);
      expect(w.calls.underTx).toBe(0);
    });
  }, 240_000);

  test.skipIf(!HAVE_ADDON)('a missing sidecar: the copies are re-seeded from empty', async () => {
    await inBrain(async b => {
      await partial(b);
      rmSync(join(basesDir(b.cap, readEpoch(b.cap)!.id), 'replay-seed.json'));
      const run = await runNightlyReplay(replayDeps(b, newWatch(), { seedOptions: SMALL }));
      expect(run.seed).toEqual({ mode: 'reset', reset_reason: 'sidecar_missing' });
      const snap = await snapshotSeed(b);
      const primary = await primaryRows(b);
      expect(snap.pages).toEqual(primary.pages);
      expect(snap.tags).toEqual(primary.tags);
    });
  }, 240_000);
});

describe('shadow replay piece seed: live-brain race', () => {
  test.skipIf(!HAVE_ADDON)('a page created after the pages piece: its tag is deferred on both copies and counted as a seed loss', async () => {
    await inBrain(async b => {
      const w = newWatch();
      let injected = false;
      const deps = replayDeps(b, w, {
        seedOptions: SMALL,
        seedFaults: {
          // After the first pages call: the pages finish line was read before this page existed, and the tags finish
          // line, read later, includes its tag.
          afterImport: async (relation, call) => {
            if (injected || relation !== 'pages' || call !== 1) return;
            injected = true;
            const p = w.primaries.at(-1)!;
            await p.putPage('companies/late-co', { type: 'company', title: 'Late Co', compiled_truth: 'Late Co arrived late.', timeline: '' });
            await p.addTag('companies/late-co', 'late');
          },
        },
      });
      const run = await runNightlyReplay(deps);
      expect(injected).toBe(true);
      expect(run.status).toBe('seeded_only');
      const snap = await snapshotSeed(b);
      // Neither copy holds the late page's tag; the pages relation was read before the page existed.
      expect(snap.pages).not.toContain('default:companies/late-co');
      expect(snap.tags.some(t => t.startsWith('companies/late-co:'))).toBe(false);
      expect(snap.arms.pglite!.rows).toBe(snap.arms.rust!.rows);
      const m = manifestOf(b);
      const deferred = (m.seed as { deferred?: Record<string, Record<string, number>> }).deferred ?? {};
      expect(deferred.tags?.missing_parent_page).toBe(1);
      expect(seedLosses(m)).toBe(true);
      expect(w.calls.underTx).toBe(0);
    });
  }, 240_000);
});

describe('shadow replay piece seed: hard crash', () => {
  test.skipIf(!HAVE_ADDON)('a hard crash inside an import call: the next run re-seeds both copies from empty, in pieces', async () => {
    await inBrain(async b => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'helpers', 'shadow-replay-crash-child.ts'), b.home, '3'], {
        env: { ...process.env, GBRAIN_HOME: b.home, GBRAIN_RUST_ENGINE_ADDON: BUILT }, stdout: 'pipe', stderr: 'pipe',
      });
      const code = await child.exited;
      const out = await new Response(child.stdout).text();
      expect(out).toContain('KILL 3');
      expect(out).not.toContain('FINISHED');
      expect(child.signalCode ?? code).toBe('SIGKILL');
      const epoch = readEpoch(b.cap)!;
      const base = basesDir(b.cap, epoch.id);
      const progress = JSON.parse(readFileSync(join(base, 'seed-progress.json'), 'utf8')) as { intent: unknown };
      expect(progress.intent).not.toBeNull();

      // The killed run's lock stays: the next run refuses and names it; the operator removes it.
      const lock = join(b.shadowDir, 'replay', 'lock');
      let busy: unknown = null;
      try { await runNightlyReplay(replayDeps(b, newWatch(), { seedOptions: SMALL })); } catch (e) { busy = e; }
      expect(busy instanceof ReplayError && busy.code).toBe('shadow_replay_busy');
      expect(existsSync(lock)).toBe(true);
      rmSync(lock);

      const w = newWatch();
      const run = await runNightlyReplay(replayDeps(b, w, { seedOptions: SMALL }));
      expect(run.status).toBe('seeded_only');
      expect(run.seed).toEqual({ mode: 'reset', reset_reason: 'pending_intent' });
      expect(readEpoch(b.cap)!.id).toBe(epoch.id);
      const snap = await snapshotSeed(b);
      const primary = await primaryRows(b);
      expect(snap.pages).toEqual(primary.pages);
      expect(snap.tags).toEqual(primary.tags);
      expect(snap.arms.pglite!.rows).toBe(snap.arms.rust!.rows);
      expect(w.calls.underTx).toBe(0);
      expect(w.calls.replaceInterval).toBe(0);
      const longest = Math.max(0, ...w.spans);
      console.error(`replay re-seed after a hard crash: longest primary transaction ${Math.round(longest)} ms over ${w.spans.length} transactions, ${w.calls.n} import calls`);
      expect(longest).toBeLessThan(55_000);
    });
  }, 240_000);
});

describe('shadow replay piece seed: crash inside the copy reset', () => {
  /** Stops a seed at a checkpoint, then leaves the on-disk state a hard crash inside resetBase would leave. */
  async function crashedReset(b: ReplayBrain, leaveAside: boolean) {
    const ac = new AbortController();
    const w = newWatch();
    const stopped = await runNightlyReplay(replayDeps(b, w, { signal: ac.signal, seedOptions: SMALL, seedFaults: { afterImport: (_r, call) => { if (w.calls.n >= 2 && call >= 1) ac.abort(); } } }));
    expect(stopped.status).toBe('seed_partial');
    const epoch = readEpoch(b.cap)!;
    const base = basesDir(b.cap, epoch.id);
    // Stands in for the calls the epoch recorded: a retired epoch loses its whole directory.
    const recorded = join(epochDir(b.cap, epoch.id), 'recorded-test-marker');
    writeFileSync(recorded, 'synthetic');
    if (leaveAside) renameSync(base, `${base}.reset`); else rmSync(base, { recursive: true, force: true });
    return { epoch, base, recorded };
  }

  // The orphan sweep deletes a `<id>.reset` copy left aside before the seed starts, so both seed from empty ('fresh').
  for (const [label, leaveAside] of [['renamed aside', true], ['already deleted', false]] as const) {
    test.skipIf(!HAVE_ADDON)(`a crash with the copies ${label}: the recording survives and the copies are seeded from empty`, async () => {
      await inBrain(async b => {
        const { epoch, base, recorded } = await crashedReset(b, leaveAside);
        const w = newWatch();
        const run = await runNightlyReplay(replayDeps(b, w, { seedOptions: SMALL }));
        expect(run.status).toBe('seeded_only');
        expect(run.seed?.mode).toBe('fresh');
        expect(readEpoch(b.cap)!.id).toBe(epoch.id);
        expect(readFileSync(recorded, 'utf8')).toBe('synthetic');
        expect(existsSync(`${base}.reset`)).toBe(false);
        const snap = await snapshotSeed(b);
        const primary = await primaryRows(b);
        expect(snap.pages).toEqual(primary.pages);
        expect(snap.tags).toEqual(primary.tags);
        expect(snap.arms.pglite!.rows).toBe(snap.arms.rust!.rows);
        expect(w.calls.underTx).toBe(0);
      });
    }, 240_000);
  }
});

describe('shadow replay piece seed: a failure it cannot resume', () => {
  test.skipIf(!HAVE_ADDON)('keeps the recording, deletes only the copies, and the next run seeds them from empty', async () => {
    await inBrain(async b => {
      const w = newWatch();
      let recorded = '';
      const timeout = () => {
        if (!recorded) { recorded = join(epochDir(b.cap, readEpoch(b.cap)!.id), 'recorded-test-marker'); writeFileSync(recorded, 'synthetic'); }
        if (w.calls.n >= 2) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      };
      let failed: unknown = null;
      try { await runNightlyReplay(replayDeps(b, w, { seedOptions: SMALL, seedFaults: { afterImport: timeout } })); } catch (e) { failed = e; }
      expect(failed instanceof ReplayError && failed.code).toBe('shadow_replay_seed_failed');
      const epoch = readEpoch(b.cap)!;
      expect(epoch.state).toBe('recording');
      expect(readFileSync(recorded, 'utf8')).toBe('synthetic');
      const base = basesDir(b.cap, epoch.id);
      expect(existsSync(join(base, 'seed-progress.json'))).toBe(false);
      expect(existsSync(join(base, 'manifest.json'))).toBe(false);

      const w2 = newWatch();
      const run = await runNightlyReplay(replayDeps(b, w2, { seedOptions: SMALL }));
      expect(run.status).toBe('seeded_only');
      expect(run.seed?.mode).toBe('fresh');
      expect(readEpoch(b.cap)!.id).toBe(epoch.id);
      expect(readFileSync(recorded, 'utf8')).toBe('synthetic');
      const snap = await snapshotSeed(b);
      const primary = await primaryRows(b);
      expect(snap.pages).toEqual(primary.pages);
      expect(snap.tags).toEqual(primary.tags);
      expect(w.calls.underTx + w2.calls.underTx).toBe(0);
    });
  }, 240_000);
});

describe('shadow replay piece seed: a copy reset that fails after a seed failure', () => {
  test.skipIf(!HAVE_ADDON)('keeps the replay error of the seed and its fix text, and names the reset failure', async () => {
    await inBrain(async b => {
      const w = newWatch();
      let locked = '';
      // The addon load fails (a seed failure the next run cannot resume); the copies' parent is read-only, so the reset
      // of the copies fails with EACCES.
      const loadAddon = async () => {
        const base = basesDir(b.cap, readEpoch(b.cap)!.id);
        locked = dirname(base);
        mkdirSync(locked, { recursive: true });
        chmodSync(locked, 0o500);
        return { ok: false, code: 'addon_missing', reason: 'synthetic' } as never;
      };
      let failed: unknown = null;
      try { await runNightlyReplay(replayDeps(b, w, { loadAddon })); } catch (e) { failed = e; }
      finally { if (locked) chmodSync(locked, 0o700); }
      expect((failed as { code?: unknown } | null)?.code).toBe('shadow_replay_addon_unavailable');
      expect(failed instanceof ReplayError).toBe(true);
      const err = failed as ReplayError;
      expect(err.message).toContain('Fix: Install the addon for this release');
      expect(err.message).toContain('the partial copies could not be deleted (EACCES)');
      expect(err.json().fix).toBe('Install the addon for this release (or set GBRAIN_RUST_ENGINE_ADDON to a build), then rerun.');
      expect(readEpoch(b.cap)!.state).toBe('recording');
    });
  }, 240_000);
});
