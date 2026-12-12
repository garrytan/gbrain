/**
 * An engine swap whose process is killed (SIGKILL) mid-run, then restarted with `--resume`
 * (src/commands/engine-swap-world/run.ts, test/fixtures/engine-swap-kill/child.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the user's brain across a crash during the swap: after the kill the
 * config names exactly one engine, the old primary is fenced exactly when the run recorded the fence, and no page is
 * lost or duplicated on either engine; after the restart the run finishes on the Rust engine with the same pages.
 * (2) Fails when a kill leaves authority on an engine that was not verified, leaves the primary fenced before the run
 * recorded it or unfenced after, loses a page written before the fence, duplicates a page in the Rust store, or when
 * `--resume` cannot finish from a real process death (no finally block, no flush). (3) test/engine-swap-run.serial.test.ts
 * throws inside one process; only this file kills the process. (4) Seams: the shadow child's RPC runs inside the killed
 * process (test/helpers/follow-rig.ts) and the route probe is injected; the primary, the store, the record and the
 * kill are real. Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 * makes it an error).
 *
 * The store fence block (docs/guides/engine-swap.md#write-fence) kills the run at each step around the Rust store's
 * write fence and resumes through the command (`gbrain engine swap --to rust --resume`, the production opener and the
 * production route probe: a real `gbrain engine status --json --probe` process against the fenced store). It fails when
 * a kill leaves the store writable before the probe passed, when the probe itself needs a write the fence refuses, when
 * a resume after `accepted` probes or rolls back, or when a config change before the resume changes the probe kind.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import type { SwapState } from '../src/commands/engine-swap-world/record.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const CHILD = join(import.meta.dir, 'fixtures', 'engine-swap-kill', 'child.ts');
const ORDER: SwapState[] = ['planned', 'checkpointed', 'fenced', 'verified', 'switched', 'succeeded'];

interface Seen {
  engine: string; state: SwapState | null; fenced: boolean; graduation: string | null; marker: { run_id: string; state: 'fenced' | 'accepted' } | null; rustWrite: string | null;
  primaryPages: Record<string, number>; rustPages: Record<string, number> | null }

const homes: string[] = [];
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

function child(args: string[], extraEnv: Record<string, string> = {}): { status: number | null; signal: NodeJS.Signals | null; out: string; err: string } {
  const env = { ...process.env, GBRAIN_RUST_ENGINE_ADDON: BUILT, ...extraEnv };
  const r = spawnSync(process.execPath, [CHILD, ...args], { env, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, signal: r.signal, out: r.stdout, err: r.stderr };
}
const inspect = (home: string): Seen => {
  const r = child(['inspect', home]);
  if (r.status !== 0) throw new Error(`inspect failed: ${r.err}`);
  return JSON.parse(r.out.trim().split('\n').pop()!) as Seen;
};

/** A fresh world: a file-backed PGLite brain with the seed fixture, its config naming PGLite. */
async function world(): Promise<{ home: string; pages: Record<string, number> }> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-kill-'));
  homes.push(home);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
  const primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: dbPath });
  await primary.initSchema();
  await fillSeedFixture(primary);
  const rows = await primary.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug');
  await primary.disconnect();
  return { home, pages: Object.fromEntries(rows.map(r => [r.slug, 1])) };
}

(HAVE_ADDON ? describe : describe.skip)('an engine swap killed mid-run', () => {
  for (const at of ['planned', 'checkpointed', 'fenced', 'verified', 'switched'] as SwapState[]) {
    test(`a SIGKILL at ${at} leaves one engine, a fence exactly when recorded and every page once; --resume finishes on Rust`, async () => {
      const { home, pages } = await world();
      const killed = child(['run', home, at]);
      expect({ signal: killed.signal, err: killed.signal ? '' : killed.err }).toEqual({ signal: 'SIGKILL', err: '' });

      const after = inspect(home);
      expect(after.state).toBe(at);
      // Exactly one engine has authority: the config names the old engine until the run switched it.
      const switched = ORDER.indexOf(at) >= ORDER.indexOf('switched');
      expect(after.engine).toBe(switched ? 'rust' : 'pglite');
      // The fence is in place exactly when the run recorded it (a kill before `fenced` leaves the primary writable).
      const fencedRecorded = ORDER.indexOf(at) >= ORDER.indexOf('fenced');
      expect(after.fenced).toBe(fencedRecorded);
      // No page lost or duplicated on the primary.
      expect(after.primaryPages).toEqual(pages);

      // Before the fence the old engine still takes writes, and the resumed run must carry them.
      const expected = { ...pages };
      if (!fencedRecorded) {
        const primary = new PGLiteEngine();
        await primary.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
        await primary.putPage('notes/after-kill-example', { type: 'note', title: 'After kill', compiled_truth: 'Written between the kill and the restart.', timeline: '' });
        await primary.disconnect();
        expected['notes/after-kill-example'] = 1;
      }

      const resumed = child(['resume', home]);
      expect({ status: resumed.status, err: resumed.status === 0 ? '' : resumed.err }).toEqual({ status: 0, err: '' });
      const done = inspect(home);
      expect({ engine: done.engine, state: done.state, fenced: done.fenced }).toEqual({ engine: 'rust', state: 'succeeded', fenced: true });
      expect(done.primaryPages).toEqual(expected);
      expect(done.rustPages).toEqual(expected);
    }, 300_000);
  }
});

/** A `gbrain` first on PATH: logs its arguments, then runs this checkout's CLI (the production route probe's process). */
function probeBin(home: string): { PATH: string; log: string } {
  const bin = join(home, 'bin');
  const log = join(home, 'probe-args.log');
  mkdirSync(bin, { recursive: true });
  const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
  writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\necho "$@" >> '${log}'\nexec '${process.execPath}' '${cli}' "$@"\n`);
  chmodSync(join(bin, 'gbrain'), 0o755);
  return { PATH: `${bin}:${process.env.PATH ?? ''}`, log };
}

type Step = 'store_fenced' | 'probe_wait' | 'config_published' | 'store_accepted' | 'primary_cutover';
const AFTER: Record<Step, { engine: string; state: SwapState; marker: 'fenced' | 'accepted'; graduation: 'quiesced' | 'cutover' }> = {
  store_fenced: { engine: 'pglite', state: 'verified', marker: 'fenced', graduation: 'quiesced' },
  config_published: { engine: 'rust', state: 'verified', marker: 'fenced', graduation: 'quiesced' },
  probe_wait: { engine: 'rust', state: 'switched', marker: 'fenced', graduation: 'quiesced' },
  // Accepted but not yet cut over: the resume must still mark the primary.
  store_accepted: { engine: 'rust', state: 'switched', marker: 'accepted', graduation: 'quiesced' },
  primary_cutover: { engine: 'rust', state: 'switched', marker: 'accepted', graduation: 'cutover' },
};

(HAVE_ADDON ? describe : describe.skip)('an engine swap killed around the Rust store fence', () => {
  for (const at of Object.keys(AFTER) as Step[]) {
    test(`a SIGKILL at ${at} leaves the store fenced until the probe passed; --resume finishes${AFTER[at].engine === 'rust' ? ' through the command' : ''}`, async () => {
      const { home, pages } = await world();
      const killed = child(['run', home, at]);
      expect({ signal: killed.signal, err: killed.signal ? '' : killed.err }).toEqual({ signal: 'SIGKILL', err: '' });

      const want = AFTER[at];
      const after = inspect(home);
      expect({ engine: after.engine, state: after.state, fenced: after.fenced, graduation: after.graduation, marker: after.marker?.state }).toEqual({ engine: want.engine, state: want.state, fenced: true, graduation: want.graduation, marker: want.marker });
      // Until the probe passed, a writer that reaches the store (any process) is refused and writes nothing.
      if (want.marker === 'fenced') expect(after.rustWrite).toBe('engine_swap_write_fenced');
      expect(after.primaryPages).toEqual(pages);

      let resumed: ReturnType<typeof child>;
      let log: string | null = null;
      if (want.engine === 'rust') {
        // A config change before the resume (a served key) cannot change the probe: it is the fresh-process probe.
        const configPath = join(home, '.gbrain', 'config.json');
        writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, 'utf8')), serve: { engine: 'rust', served: true } }));
        const bin = probeBin(home);
        log = bin.log;
        resumed = child(['resume-cli', home], { PATH: bin.PATH });
      } else {
        resumed = child(['resume', home]);
      }
      expect({ status: resumed.status, err: resumed.status === 0 ? '' : resumed.err }).toEqual({ status: 0, err: '' });
      if (log) {
        // `accepted` is the proof the probe passed: the resume finishes without probing again and never rolls back.
        const probes = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
        expect(probes).toEqual(want.marker === 'accepted' ? [] : ['engine status --json --probe']);
      }
      const done = inspect(home);
      expect({ engine: done.engine, state: done.state, fenced: done.fenced, graduation: done.graduation, marker: done.marker }).toEqual({ engine: 'rust', state: 'succeeded', fenced: true, graduation: 'cutover', marker: { run_id: after.marker!.run_id, state: 'accepted' } });
      expect(done.primaryPages).toEqual(pages);
      expect(done.rustPages).toEqual(pages);
    }, 300_000);
  }
});
