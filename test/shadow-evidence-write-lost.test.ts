/**
 * A failed write of comparison rows to the shadow ledger must never make the evidence look cleaner (plan: audit fix).
 *
 * Protects: when `appendLedgerRows` fails, the child drops that day's rows, and a dropped row can be a mismatch. The child
 * now records the loss as an `evidence_write_lost` fault of the epoch, which the evidence status counts as a child fault, so
 * criterion 9 of the swap check fails (with a plain reason) until a new epoch starts. When that fault line cannot be written
 * either, the loss stays in the child's memory: the next flush writes the fault line first, and no row is appended while a
 * loss is unrecorded. Reads the files raw so it does not depend on the aggregator beyond the status it asserts on.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { evaluateReadiness } from '../src/core/engine-swap/readiness.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { buildEvidenceStatus, renderEvidenceStatus } from '../src/shadow/evidence.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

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
