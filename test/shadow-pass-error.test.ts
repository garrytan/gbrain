/**
 * Reconcile pass errors carry no raw exception text.
 *
 * Protects: the pass record (`reconcile/passes.jsonl`), the record `Reconciler.run` returns, and
 * `gbrain engine shadow reconcile` stderr, stdout and `--json` hold only a phase, a vetted code, an identifier-shaped
 * relation and a trace id; the raw text goes to the private 0600 trace file. The CLI's lock-error hint still fires on
 * the safe code.
 * Regression it catches: a primary-read, digest or store exception whose message (row values, key text, driver detail)
 * was saved and printed verbatim, including the raw shape a stopped pass's repair error uses.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { appendPass, passesPath, readPasses } from '../src/shadow/follow-status.ts';
import { classifyPassError, isSafePassError, passTracesPath, safePass, safePassError } from '../src/shadow/pass-error.ts';
import { fullPassDue, Reconciler } from '../src/shadow/reconcile.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';

const SENTINEL = 'SENTINEL-row-value-7f3a9c "alice-example" secret';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-pass-error-')); dirs.push(d); return d; };
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const PLAN = { relations: [{ relation: 'pages', key: ['id'] }] };
const VALID = { valid: true, through: null, invalidated_reason: null };
const readTraces = (dir: string): Array<{ trace_id: string; raw: string }> => readFileSync(passTracesPath(dir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const noReads = { pauseMs: 0, read: async () => { throw Object.assign(new Error(`new row for relation "pages" violates check constraint "pages_slug_check" DETAIL: Failing row contains (${SENTINEL})`), { code: '23505' }); }, close: async () => undefined };

describe('safePassError', () => {
  test('keeps the safe shapes unchanged and is a no-op on its own output', () => {
    for (const s of ['probe:57014', 'allocator_check:failed', 'refresh_count:42P01', 'repair:not_owner trace=0123456789ab']) {
      expect(isSafePassError(s)).toBe(true);
      expect(safePassError(tmp(), s)).toBe(s);
    }
    const dir = tmp();
    const once = safePassError(dir, `23505: ${SENTINEL}`);
    expect(safePassError(dir, once)).toBe(once);
  });

  test('a raw repair error keeps code, phase and an identifier relation; the raw text goes to a 0600 trace file only', () => {
    const dir = tmp();
    const safe = safePassError(dir, `23505: new row for relation "pages" violates check constraint "pages_slug_check" DETAIL: Failing row contains (${SENTINEL})`);
    expect(safe).toMatch(/^repair:23505 relation=pages trace=[0-9a-f]{12}$/);
    expect(safe).not.toContain('SENTINEL');
    const [trace] = readTraces(dir);
    expect(trace!.raw).toContain(SENTINEL);
    expect(trace!.trace_id).toBe(safe.slice(-12));
    expect(statSync(passTracesPath(dir)).mode & 0o777).toBe(0o600);
  });

  test('an unvetted code, an Error name and a non-identifier relation become safe placeholders', () => {
    expect(classifyPassError(`${SENTINEL}: x`)).toEqual({ phase: 'repair', code: 'failed' });
    expect(classifyPassError(`Error: ${SENTINEL}`)).toEqual({ phase: 'repair', code: 'failed' });
    expect(classifyPassError(`57014: relation "${SENTINEL}" x`)).toEqual({ phase: 'repair', code: '57014' });
    expect(classifyPassError(`probe:${SENTINEL.replace(/\s/g, '')}`)).toEqual({ phase: 'probe', code: 'failed' });
    // With no writable trace file, the raw text is dropped, never kept in the result.
    expect(safePassError(null, `not_owner: ${SENTINEL}`)).toBe('repair:not_owner');
  });

  test('a relation name is taken only from the driver\'s own phrase, never from row text inside quotes or a detail', () => {
    // The driver's phrases name the relation.
    expect(classifyPassError('42P01: relation "pages" does not exist')).toEqual({ phase: 'repair', code: '42P01', relation: 'pages' });
    // Row text that happens to look like a driver phrase: inside a quoted value, or after the first parenthesis (the detail).
    expect(classifyPassError('22P02: invalid input syntax for type integer: "relation "secret_name" does not exist"')).toEqual({ phase: 'repair', code: '22P02' });
    expect(classifyPassError('23505: duplicate key value violates unique constraint "x" (Key (slug)=(relation "secret_name" does not exist))')).toEqual({ phase: 'repair', code: '23505' });
    expect(classifyPassError('23505: Key (slug)=(a) already exists. DETAIL: relation "secret_name" already exists')).toEqual({ phase: 'repair', code: '23505' });
    expect(classifyPassError('23505: duplicate key: relation "secret_name"')).toEqual({ phase: 'repair', code: '23505' });
  });

  test("gbrain's own fixed messages keep their meaning; any other plain Error text stays failed", () => {
    expect(classifyPassError('Error: reconciler stopped')).toEqual({ phase: 'repair', code: 'stopped' });
    expect(classifyPassError('Error: timeout')).toEqual({ phase: 'repair', code: 'timeout' });
    expect(classifyPassError('Error: timeout after a row value')).toEqual({ phase: 'repair', code: 'failed' });
    expect(classifyPassError('Error: reconciler stopped ' + SENTINEL)).toEqual({ phase: 'repair', code: 'failed' });
    expect(safePassError(null, 'Error: reconciler stopped')).toBe('repair:stopped');
  });

  test('a stopped pass repair error in the raw 120-character shape is sanitized at the append boundary', () => {
    const dir = tmp();
    appendPass(dir, {
      id: 'p-1', kind: 'dirty', started_at: 'a', finished_at: 'a', repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0,
      error: `pending_repair_unrecorded: ${`stopped pass could not record its repair: ${SENTINEL}`.slice(0, 120)}`,
    });
    const raw = readFileSync(passesPath(dir), 'utf8');
    expect(raw).not.toContain('SENTINEL');
    expect(readPasses(dir)[0]!.error).toMatch(/^repair:pending_repair_unrecorded trace=[0-9a-f]{12}$/);
  });

  test('a stopped full pass keeps its bare `stopped` marker on the log, so the next full pass is due at once', () => {
    const dir = tmp();
    const finished = new Date().toISOString();
    appendPass(dir, { id: 'p-stop', kind: 'full', started_at: finished, finished_at: finished, repaired_rows: 3, repaired_by_relation: { pages: 3 }, follower_misses: 0, error: 'stopped' });
    const logged = readPasses(dir)[0]!;
    expect(logged.error).toBe('stopped');
    expect(fullPassDue(logged)).toBe(true);
    expect(safePassError(dir, 'stopped')).toBe('stopped');
    expect(safePassError(dir, 'stopped ' + SENTINEL)).not.toContain('SENTINEL');
  });

  test('a pass that cannot read every owner-only mark keeps its bare `owner_only_marks_unreadable` marker', () => {
    const dir = tmp();
    const finished = new Date().toISOString();
    appendPass(dir, { id: 'p-marks', kind: 'full', started_at: finished, finished_at: finished, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, error: 'owner_only_marks_unreadable' });
    expect(readPasses(dir)[0]!.error).toBe('owner_only_marks_unreadable');
    expect(safePassError(dir, 'owner_only_marks_unreadable')).toBe('owner_only_marks_unreadable');
    expect(safePassError(dir, 'owner_only_marks_unreadable ' + SENTINEL)).not.toContain('SENTINEL');
  });

  test('a full pass that did not restore coverage keeps its bare `restore_<outcome>` marker (reconcile.ts restore_${restoreCode})', () => {
    for (const marker of ['restore_displaced', 'restore_failed', 'restore_invalid', 'restore_invalidated']) {
      const dir = tmp();
      const finished = new Date().toISOString();
      appendPass(dir, { id: `p-${marker}`, kind: 'full', started_at: finished, finished_at: finished, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, error: marker });
      expect(readPasses(dir)[0]!.error).toBe(marker);
      expect(safePassError(dir, marker)).toBe(marker);
      expect(safePassError(dir, `${marker} ${SENTINEL}`)).not.toContain('SENTINEL');
    }
  });

  test('safePass copies; it never mutates the pass it prints', () => {
    const pass = { id: 'x', error: `57014: ${SENTINEL}` };
    const out = safePass(null, pass);
    expect(out.error).toBe('repair:57014');
    expect(pass.error).toContain('SENTINEL');
  });
});

describe('reconcile pass records', () => {
  test('a primary read that throws row text: the stored line and the returned record carry only the safe error', async () => {
    const dir = tmp();
    const rpc = (async (method: string) => (method === 'state' ? VALID : method === 'seedPlan' ? PLAN : {})) as never;
    const pass = await new Reconciler({ dir, rpc, reads: noReads }).run('full');
    expect(pass.error).toMatch(/^repair:23505 relation=pages trace=[0-9a-f]{12}$/);
    expect(readFileSync(passesPath(dir), 'utf8')).not.toContain('SENTINEL');
    expect(readTraces(dir)[0]!.raw).toContain(SENTINEL);
  });

  test('a store call of a stopped pass that throws the sentinel (pending_repair_unrecorded) is sanitized too', async () => {
    const dir = tmp();
    const rpc = (async (method: string) => {
      if (method === 'state') return VALID;
      throw Object.assign(new Error(`stopped pass could not record its repair: ${SENTINEL}`.slice(0, 120)), { code: 'pending_repair_unrecorded' });
    }) as never;
    const pass = await new Reconciler({ dir, rpc, reads: noReads }).run('dirty', ['pages']);
    expect(pass.error).toMatch(/^repair:pending_repair_unrecorded trace=[0-9a-f]{12}$/);
    expect(JSON.stringify(readPasses(dir))).not.toContain('SENTINEL');
  });
});

describe('gbrain engine shadow reconcile output', () => {
  // A stand-in child that answers every request with a lock error whose message is the sentinel.
  const CHILD = `const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (l) => { let m; try { m = JSON.parse(l); } catch { return; }
  if (m.t === 'rpc') process.stdout.write(JSON.stringify({ t: 'resp', id: m.id, ok: false, error: { code: 'not_owner', message: process.argv[2] } }) + '\\n'); });`;

  for (const json of [false, true]) {
    test(`${json ? '--json' : 'text'}: no sentinel on stdout, stderr or disk, and the lock hint still fires on the safe code`, async () => {
      const home = tmp();
      const child = join(home, 'child.cjs');
      writeFileSync(child, CHILD);
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
        const dir = shadowDirFor(shadowBrainKey(config)!);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeSeedRecord(dir, SEED);
        const out: string[] = [];
        const err: string[] = [];
        const code = await runEngineShadow(['reconcile', ...(json ? ['--json'] : [])], {
          config: () => config, openPrimary: async () => ({ capabilities: new Set(), disconnect: async () => {} }) as never,
          out: (l) => out.push(l), err: (l) => err.push(l),
          reconcileSupervisor: { argv: [process.execPath, child, SENTINEL] },
        });
        expect(code).toBe(1);
        const all = [...out, ...err].join('\n');
        expect(all).not.toContain('SENTINEL');
        expect(err.join('\n')).toContain('another process holds the Rust store');
        if (json) expect(JSON.parse(out.join('\n')).error).toMatch(/^repair:not_owner trace=[0-9a-f]{12}$/);
        else expect(out.join('\n')).toMatch(/failed \(repair:not_owner trace=[0-9a-f]{12}\)/);
        expect(readFileSync(passesPath(dir), 'utf8')).not.toContain('SENTINEL');
      });
    }, 30_000);
  }
});
