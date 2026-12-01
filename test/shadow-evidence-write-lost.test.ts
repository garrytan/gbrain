/**
 * A failed write of comparison rows to the shadow ledger must never make the evidence look cleaner (plan: audit fix).
 *
 * Protects: when `appendLedgerRows` fails, the child drops that day's rows, and a dropped row can be a mismatch. The child
 * now records the loss as an `evidence_write_lost` fault of the epoch, which the evidence status counts as a child fault, so
 * criterion 9 of the swap check fails (with a plain reason) until a new epoch starts. When that fault line cannot be written
 * either, the loss stays in the child's memory: the next flush writes the fault line first, and no row is appended while a
 * loss is unrecorded. Reads the files raw so it does not depend on the aggregator beyond the status it asserts on.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fsm from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { evaluateReadiness } from '../src/core/engine-swap/readiness.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { buildEvidenceStatus, renderEvidenceStatus } from '../src/shadow/evidence.ts';
import * as ledger from '../src/shadow/ledger.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
async function until(cond: () => boolean, ms = 3_000): Promise<boolean> { const end = Date.now() + ms; while (Date.now() < end) { try { if (cond()) return true; } catch { /* the epoch manifest is not written yet */ } await new Promise((r) => setTimeout(r, 10)); } return cond(); }

const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const ADDON = async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never });
const BASE: Partial<ShadowChildDeps> = { loadAddon: ADDON, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1', heartbeatMs: 60_000, childId: 'c1' };
const engineOf = (over: Record<string, unknown>) => ({ async connect() {}, async disconnect() {}, ...over });

const D1 = Date.parse('2026-11-23T00:00:10Z');
const D2 = Date.parse('2026-11-24T00:00:10Z');
const read = (op: string, args: unknown[], result: unknown, at: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ t: 'read', id: 1, at, op, primary_ms: 2, args: encodeValue(args), result: encodeValue(result), ...extra }) + '\n';
const DIRTY = JSON.stringify({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages' }) + '\n';

const seeded = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-shadow-lost-')); dirs.push(d); writeSeedRecord(d, SEED); return d; };
const manifest = (dir: string): { epoch_id: string; started_at: string } => JSON.parse(readFileSync(join(dir, 'evidence', 'epoch.json'), 'utf8'));
const faults = (dir: string): Array<Record<string, unknown>> => {
  try { return readFileSync(join(dir, 'faults.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const ledgerRows = (dir: string): Array<Record<string, unknown>> => {
  try {
    return readdirSync(join(dir, 'ledger')).sort().flatMap((n) => {
      let text = '';
      try { text = readFileSync(join(dir, 'ledger', n), 'utf8'); } catch { /* a day file held as a directory by the test */ }
      return text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l)) : [];
    });
  } catch { return []; }
};
const swapCheck = (dir: string) => {
  const epoch = { ...manifest(dir), started_at: '2026-11-23T00:00:00.000Z' } as never;
  const evidence = buildEvidenceStatus({ dir, now: new Date('2026-11-24T00:00:00Z'), epoch });
  const verdict = evaluateReadiness({ epoch_id: manifest(dir).epoch_id, epoch_started_at: '2026-11-23T00:00:00.000Z', ...evidence }, new Date('2026-11-24T00:00:00Z'));
  return { evidence, criterion9: verdict.criteria.find((c) => c.n === 9)! };
};

describe('a failed evidence write keeps the swap check closed', () => {
  test('a mismatch row dropped by a failed ledger append closes criterion 9 with a plain reason', async () => {
    const dir = seeded();
    mkdirSync(join(dir, 'ledger', '2026-11-23.jsonl'), { recursive: true }); // the day file is a directory, so the append fails (EISDIR)
    const input = new PassThrough();
    const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: () => engineOf({ getPage: async () => ({ slug: 'other' }) }) as never });
    input.write(read('getPage', ['a'], { slug: 'a' }, D1)); // Rust differs from the primary: a mismatch row
    input.end();
    await done;
    expect(ledgerRows(dir)).toEqual([]); // the mismatch row was lost: the ledger holds nothing against the epoch
    const { evidence, criterion9 } = swapCheck(dir);
    expect(evidence.child?.evidence_writes_lost).toBeGreaterThan(0);
    expect(criterion9.state).toBe('fail'); // before the fix: pass, zero child faults
    expect(criterion9.detail).toMatch(/failed ledger write\(s\) lost evidence of this epoch/);
    expect(faults(dir).map((f) => [f.kind, f.epoch_id])).toEqual([['evidence_write_lost', manifest(dir).epoch_id]]);
    expect(renderEvidenceStatus(evidence).join('\n')).toContain('the swap check stays closed until a new epoch starts');
  });

  test('a clean flush records no loss: the status and the swap check are unchanged', async () => {
    const dir = seeded();
    const input = new PassThrough();
    const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: () => engineOf({ getPage: async () => ({ slug: 'a' }) }) as never });
    input.write(read('getPage', ['a'], { slug: 'a' }, D1));
    input.end();
    await done;
    expect(faults(dir)).toEqual([]);
    const { evidence, criterion9 } = swapCheck(dir);
    expect(evidence.child).toEqual({ panics: 0, faults: 0 });
    expect(criterion9.state).toBe('pass');
  });

  // The fault line shares the disk that refused the rows. The first flush (forced by a private relation_dirty row) fails on both files.
  async function lossWithFaultFileBlocked(recover: boolean): Promise<string> {
    const dir = seeded();
    const day1 = join(dir, 'ledger', '2026-11-23.jsonl');
    const faultFile = join(dir, 'faults.jsonl');
    mkdirSync(day1, { recursive: true });
    mkdirSync(faultFile, { recursive: true }); // the fault line cannot be appended either
    const input = new PassThrough();
    let rowsSeen = 0;
    let at2!: () => void; let at3!: () => void;
    const second = new Promise<void>((r) => { at2 = r; });
    const third = new Promise<void>((r) => { at3 = r; });
    const privateRead = JSON.stringify({ t: 'read', id: 1, sid: 's1', at: D1 + 10_000, op: 'getTags', primary_ms: 2, args: encodeValue(['p', { excludePrivate: true }]), result: encodeValue(['a']) }) + '\n';
    const done = runShadowChild(dir, {
      input, writeControl: () => {}, ...BASE, flushMs: 600_000,
      onRow: () => { rowsSeen++; if (rowsSeen === 2) at2(); if (rowsSeen === 3) at3(); },
      openEngine: () => engineOf({ getPage: async (s: string) => ({ slug: s === 'a' ? 'other' : s }), getTags: async () => ['a', 'x'] }) as never,
    });
    input.write(read('getPage', ['a'], { slug: 'a' }, D1)); // a mismatch row (day 1)
    input.write(DIRTY);
    input.write(privateRead); // the immediate flush: the mismatch row is dropped, the private row is kept; both files refuse
    await second;
    await tick();
    expect(existsSync(join(dir, 'ledger', '2026-11-24.jsonl'))).toBe(false);
    input.write(read('getPage', ['b'], { slug: 'b' }, D2)); // a clean row of day 2: the day-2 file would take the write
    await third;
    if (recover) rmSync(faultFile, { recursive: true });
    input.end();
    await done;
    return dir;
  }

  test('when the fault line cannot be written, no row is appended behind the unrecorded loss', async () => {
    const dir = await lossWithFaultFileBlocked(false);
    expect(existsSync(join(dir, 'ledger', '2026-11-24.jsonl'))).toBe(false); // before the fix: the day-2 row was appended
  });

  test('when the fault line can be written again, the next flush records the loss first and then appends', async () => {
    const dir = await lossWithFaultFileBlocked(true);
    expect(faults(dir).map((f) => [f.kind, f.epoch_id])).toEqual([['evidence_write_lost', manifest(dir).epoch_id]]);
    const { criterion9 } = swapCheck(dir);
    expect(criterion9.state).toBe('fail');
    expect(ledgerRows(dir).map((r) => [r.op, r.outcome])).toContainEqual(['getPage', 'match']); // the held and later rows are written once the loss is on record
  });
});

describe('an unconfirmed or unrecorded evidence write is visible on disk, not only in the child', () => {
  const obligation = (dir: string): string => join(dir, 'evidence', 'ledger-pending.c1.json');
  const match = (slug: string, at: number): string => read('getPage', [slug], { slug }, at);
  const open = (dir: string, input: PassThrough, flushMs: number) => runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs, openEngine: () => engineOf({ getPage: async (s: string) => ({ slug: s }) }) as never });

  // Refuses appends to faults.jsonl only (the file stays readable, so the status still reads the fault history); `fail.on` turns it off.
  function refuseFaultAppends(): { fail: { on: boolean; hits: number }; restore: () => void } {
    const real = fsm.appendFileSync;
    const fail = { on: true, hits: 0 };
    const spy = spyOn(fsm, 'appendFileSync').mockImplementation(((path: string, ...rest: unknown[]) => {
      if (fail.on && String(path).endsWith('/faults.jsonl')) { fail.hits++; throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); }
      return (real as (...a: unknown[]) => unknown)(path, ...rest);
    }) as never);
    return { fail, restore: () => spy.mockRestore() };
  }

  test('the ledger append and the fault line both fail, the child stays alive: the swap check reads the outstanding write and fails criterion 9', async () => {
    const dir = seeded();
    mkdirSync(join(dir, 'ledger', '2026-11-23.jsonl'), { recursive: true });
    const hook = refuseFaultAppends();
    const input = new PassThrough();
    const done = open(dir, input, 20);
    try {
      input.write(match('a', D1));
      expect(await until(() => hook.fail.hits > 0)).toBe(true); // the marker write was tried and refused
      expect(existsSync(join(dir, 'evidence', 'epoch.json'))).toBe(true);
      const { evidence, criterion9 } = swapCheck(dir);
      expect(faults(dir)).toEqual([]); // nothing on record in faults.jsonl
      expect(criterion9.state).toBe('fail'); // before the fix: pass, the loss lived only in the child's memory
      expect(criterion9.detail).toMatch(/ledger write\(s\) begun and not confirmed/);
      expect(evidence.child?.evidence_writes_pending).toBe(1);
      expect(existsSync(obligation(dir))).toBe(true);
      expect(renderEvidenceStatus(evidence).join('\n')).toContain('evidence write outstanding');
    } finally { input.end(); await done; hook.restore(); }
  });

  test('an idle child retries its unrecorded loss with no further event, then clears the obligation', async () => {
    const dir = seeded();
    mkdirSync(join(dir, 'ledger', '2026-11-23.jsonl'), { recursive: true });
    const hook = refuseFaultAppends();
    const input = new PassThrough();
    const done = open(dir, input, 20);
    try {
      input.write(match('a', D1));
      expect(await until(() => hook.fail.hits > 0)).toBe(true); // the first flush failed on both files
      const hitsBefore = hook.fail.hits;
      expect(await until(() => hook.fail.hits > hitsBefore)).toBe(true); // before the fix: the idle child never tried the marker again
      hook.fail.on = false; // the disk recovers; stdin stays open and no event arrives
      expect(await until(() => faults(dir).some((f) => f.kind === 'evidence_write_lost'))).toBe(true);
      expect(await until(() => !existsSync(obligation(dir)))).toBe(true); // the loss is on record: the note is cleared
      const { criterion9 } = swapCheck(dir);
      expect(criterion9.state).toBe('fail'); // the lost rows keep the epoch closed
      expect(criterion9.detail).toMatch(/failed ledger write\(s\) lost evidence/);
    } finally { input.end(); await done; hook.restore(); }
  });

  test('an obligation that cannot be written appends and drops nothing: the rows are held and written once it can be', async () => {
    const dir = seeded();
    mkdirSync(obligation(dir), { recursive: true }); // writing the note fails (EISDIR)
    const input = new PassThrough();
    const done = open(dir, input, 20);
    try {
      input.write(match('a', D1));
      await new Promise((r) => setTimeout(r, 300)); // several flushes
      expect(existsSync(join(dir, 'ledger', '2026-11-23.jsonl'))).toBe(false); // before the fix: appended with no note on disk
      expect(faults(dir)).toEqual([]); // and nothing was dropped
      rmSync(obligation(dir), { recursive: true });
      expect(await until(() => ledgerRows(dir).length === 1)).toBe(true);
      expect(await until(() => !existsSync(obligation(dir)))).toBe(true);
      expect(faults(dir)).toEqual([]);
      expect(swapCheck(dir).criterion9.state).toBe('pass');
    } finally { input.end(); await done; }
  });

  // One flush holding two days: the loss gate is rechecked before each day's append, and the marker is tried right after a loss.
  async function twoDaysInOneFlush(blockFaults: boolean): Promise<string[]> {
    const dir = seeded();
    mkdirSync(join(dir, 'ledger', '2026-11-23.jsonl'), { recursive: true }); // day 1 refuses its append
    if (blockFaults) mkdirSync(join(dir, 'faults.jsonl'), { recursive: true });
    const real = fsm.appendFileSync;
    const order: string[] = [];
    const spy = spyOn(fsm, 'appendFileSync').mockImplementation(((path: string, ...rest: unknown[]) => {
      const p = String(path);
      if (p.includes('/ledger/') || p.endsWith('/faults.jsonl')) order.push(p.slice(dir.length + 1));
      return (real as (...a: unknown[]) => unknown)(path, ...rest);
    }) as never);
    try {
      const input = new PassThrough();
      const done = open(dir, input, 600_000);
      input.write(match('a', D1));
      input.write(match('b', D2));
      input.end();
      await done; // the only flush is the closing one: both days are in it
    } finally { spy.mockRestore(); }
    return order;
  }

  test('the marker is written between day 1 failing and day 2 appending', async () => {
    const order = await twoDaysInOneFlush(false);
    expect(order).toEqual(['ledger/2026-11-23.jsonl', 'faults.jsonl', 'ledger/2026-11-24.jsonl']); // before the fix: day 2, then the marker
  });

  test('when the marker cannot be written after day 1 fails, day 2 is not appended', async () => {
    const order = await twoDaysInOneFlush(true);
    expect(order.slice(0, 2)).toEqual(['ledger/2026-11-23.jsonl', 'faults.jsonl']);
    expect(order).not.toContain('ledger/2026-11-24.jsonl'); // the marker is tried again before day 2, fails again, and day 2 is not appended
  });
});

describe('a ledger backlog and the end of the child never drop compared rows silently', () => {
  const obligation = (dir: string, id = 'c1'): string => join(dir, 'evidence', `ledger-pending.${id}.json`);
  const match = (slug: string, at: number): string => read('getPage', [slug], { slug }, at);
  const summaryShed = (dir: string): number => JSON.parse(readFileSync(join(dir, 'summaries', 'c1.json'), 'utf8')).child_shed;

  test('with no obligation note writable, a backlog past its cap sheds new reads and drops no compared row', async () => {
    const dir = seeded();
    mkdirSync(obligation(dir), { recursive: true }); // the note cannot be written (EISDIR), so nothing can be appended
    const real = fsm.appendFileSync;
    const spy = spyOn(fsm, 'appendFileSync').mockImplementation(((path: string, ...rest: unknown[]) => {
      if (String(path).endsWith('/faults.jsonl')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); // and no loss marker either
      return (real as (...a: unknown[]) => unknown)(path, ...rest);
    }) as never);
    const input = new PassThrough();
    let seen = 0;
    const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, onRow: () => { seen++; }, openEngine: () => engineOf({ getPage: async (s: string) => ({ slug: s }) }) as never });
    const N = 5_300;
    try {
      let sent = 0;
      while (sent < N) {
        const chunk = Math.min(400, N - sent);
        for (let i = 0; i < chunk; i++) input.write(match(`p${sent + i}`, D1 + sent + i));
        sent += chunk;
        await until(() => seen >= Math.min(sent, 5_000) || seen >= sent - 1, 5_000);
        await tick();
      }
      await until(() => seen >= 5_000, 5_000);
      rmSync(obligation(dir), { recursive: true }); // the disk recovers
      spy.mockRestore();
    } finally { spy.mockRestore(); input.end(); await done; }
    // Every read is either in the ledger or counted as shed: none was compared and then dropped for room.
    expect(ledgerRows(dir).length + summaryShed(dir)).toBe(N); // before the fix: rows past the backlog cap were dropped
    expect(faults(dir).filter((f) => f.kind === 'evidence_write_lost')).toEqual([]);
  }, 60_000);

  test('rows still carried when the child ends are booked as lost: the loss marker closes the epoch', async () => {
    const dir = seeded();
    mkdirSync(obligation(dir), { recursive: true }); // no note can be written, so the row is carried and never appended
    const input = new PassThrough();
    const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: () => engineOf({ getPage: async (s: string) => ({ slug: s === 'a' ? 'other' : s }) }) as never });
    input.write(match('a', D1)); // a mismatch row
    input.end();
    await done;
    expect(ledgerRows(dir)).toEqual([]);
    expect(faults(dir).map((f) => f.kind)).toEqual(['evidence_write_lost']); // before the fix: nothing on disk says a row was lost
    expect(swapCheck(dir).criterion9.state).toBe('fail');
  });

  test('a note written while the status is read still counts: the child hands its note over to the fault line between the two reads', async () => {
    const dir = seeded();
    const input = new PassThrough();
    const quiet = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: () => engineOf({}) as never });
    input.end();
    await quiet; // opens the epoch; no row
    const epochId = manifest(dir).epoch_id;
    ledger.armLedgerObligation(dir, 'c1', [epochId], new Date('2026-11-23T12:00:00Z')); // a child in the middle of a flush
    const real = ledger.readAllFaults;
    const spy = spyOn(ledger, 'readAllFaults').mockImplementation(((d: string) => {
      const out = real(d); // the status has read the fault history ...
      // ... and now the child records the loss and removes its note
      ledger.appendFault(d, { ts: '2026-11-23T12:00:01.000Z', kind: 'evidence_write_lost', detail: 'rows=1', epoch_id: epochId });
      unlinkSync(join(d, 'evidence', 'ledger-pending.c1.json'));
      return out;
    }) as never);
    let state: string; let calls: number;
    try {
      state = swapCheck(dir).criterion9.state;
      calls = spy.mock.calls.length;
    } finally { spy.mockRestore(); }
    expect(calls).toBeGreaterThan(0); // the hook fired: the interleaving really happened
    expect(state).toBe('fail'); // before the fix: pass, the status saw neither the note nor the fault line
  });
});

describe('notes left by dead children', () => {
  const note = (dir: string, id: string, epochs: string[]): string => {
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    const path = join(dir, 'evidence', `ledger-pending.${id}.json`);
    writeFileSync(path, JSON.stringify({ v: 1, child_id: id, epoch_ids: epochs, ts: '2026-01-01T00:00:00.000Z' }) + '\n');
    return path;
  };
  const start = async (dir: string): Promise<void> => {
    const input = new PassThrough();
    const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: () => engineOf({}) as never });
    input.end();
    await done;
  };

  test('a new epoch reclaims the notes of older epochs (named and torn) and keeps a note that names the active epoch', async () => {
    const dir = seeded();
    await start(dir);
    const active = manifest(dir).epoch_id;
    const old = note(dir, 'dead1', ['an-older-epoch']);
    const torn = join(dir, 'evidence', 'ledger-pending.dead2.json');
    writeFileSync(torn, '{"v":1,'); // a torn write
    utimesSync(torn, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z')); // older than the epoch
    const mine = note(dir, 'live', [active, 'an-older-epoch']);
    await start(dir); // a child joining the same epoch
    expect(manifest(dir).epoch_id).toBe(active);
    expect(existsSync(old)).toBe(false); // before the fix: left behind for good
    expect(existsSync(torn)).toBe(false);
    expect(existsSync(mine)).toBe(true);
  });
});
