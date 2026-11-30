/**
 * The call log of the shadow child (src/shadow/call-log.ts): where it writes, what it prunes, and when it closes a full day.
 *
 * Protects: retention never deletes anything outside a real `calls/` directory (a symlinked calls/ is refused, a symlinked day
 * file is skipped, only regular files with an exact day name are removed); retention runs once per day even when every append
 * fails (a full volume must still reclaim the old logs); the day cap marker is written from the size after the append, so two
 * writers that cross the cap together still leave a marker.
 * Regression it catches: pruning through a symlink into a shared log directory or the shadow ledger, a full volume that never
 * reclaims space, a day log that stops without its capped marker.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendCallRecord, CALL_LOG_KEEP_DAYS, type CallRecord } from '../src/shadow/call-log.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-call-log-'));
  dirs.push(d);
  return d;
}
const rec = (day: string, id: number): CallRecord => ({ ts: `${day}T12:00:00.000Z`, kind: 'rpc', method: 'state', id, pid: 1, wait_ms: 0, run_ms: 1, outcome: 'ok' });
const day = (n: number) => `2026-10-${String(n).padStart(2, '0')}`;
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);

describe('retention never follows a link out of the calls directory', () => {
  test('a calls directory that is a symlink is refused: nothing is written there and nothing is deleted', () => {
    const shadow = tempDir();
    const outside = tempDir(); // stands for a shared log directory or the shadow ledger
    const old = Array.from({ length: CALL_LOG_KEEP_DAYS + 6 }, (_, i) => `${day(i + 1)}.jsonl`);
    for (const n of old) writeFileSync(join(outside, n), 'keep me\n');
    symlinkSync(outside, join(shadow, 'calls'));
    appendCallRecord(shadow, rec('2026-11-30', 1));
    appendCallRecord(shadow, rec('2026-12-01', 2));
    expect(readdirSync(outside).sort()).toEqual(old); // every old file survives and no new file appeared
    for (const n of old) expect(readFileSync(join(outside, n), 'utf8')).toBe('keep me\n');
  });

  test('a day file that is a symlink is neither written through nor pruned, and a regular day file is still pruned', () => {
    const shadow = tempDir();
    const outside = tempDir();
    const target = join(outside, 'precious.log');
    writeFileSync(target, 'precious\n');
    const calls = join(shadow, 'calls');
    mkdirSync(calls, { mode: 0o700 });
    symlinkSync(target, join(calls, `${day(1)}.jsonl`)); // the oldest name: retention would take it first
    for (let n = 2; n <= CALL_LOG_KEEP_DAYS + 4; n++) writeFileSync(join(calls, `${day(n)}.jsonl`), 'x\n');
    symlinkSync(target, join(calls, '2026-11-30.jsonl')); // today's name
    appendCallRecord(shadow, rec('2026-11-30', 1));
    expect(readFileSync(target, 'utf8')).toBe('precious\n'); // not appended to
    expect(existsSync(join(calls, `${day(1)}.jsonl`))).toBe(true); // a link is skipped, not removed
    expect(existsSync(join(calls, `${day(2)}.jsonl`))).toBe(false); // a regular old file still goes
    expect(readdirSync(outside)).toEqual(['precious.log']);
  });

  test('only exact day names are pruned', () => {
    const shadow = tempDir();
    const calls = join(shadow, 'calls');
    mkdirSync(calls, { mode: 0o700 });
    for (const n of ['2026-10-01.jsonl.bak', 'x2026-10-01.jsonl', '2026-10-01.jsonl.1', 'notes.txt']) writeFileSync(join(calls, n), 'x\n');
    for (let n = 1; n <= CALL_LOG_KEEP_DAYS + 2; n++) writeFileSync(join(calls, `${day(n)}.jsonl`), 'x\n');
    appendCallRecord(shadow, rec('2026-11-30', 1));
    const left = readdirSync(calls);
    for (const n of ['2026-10-01.jsonl.bak', 'x2026-10-01.jsonl', '2026-10-01.jsonl.1', 'notes.txt']) expect(left).toContain(n);
    expect(left.filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))).toHaveLength(CALL_LOG_KEEP_DAYS);
  });
});

describe('retention runs without a successful append', () => {
  test('old logs are removed even when every append fails, once per day', () => {
    const shadow = tempDir();
    const calls = join(shadow, 'calls');
    mkdirSync(calls, { mode: 0o700 });
    for (let n = 1; n <= CALL_LOG_KEEP_DAYS + 5; n++) writeFileSync(join(calls, `${day(n)}.jsonl`), 'x\n');
    mkdirSync(join(calls, '2026-11-30.jsonl')); // today's file cannot be appended to (a stand-in for ENOSPC)
    appendCallRecord(shadow, rec('2026-11-30', 1));
    const old = readdirSync(calls).filter(n => n.startsWith('2026-10-')).sort();
    expect(old).toHaveLength(CALL_LOG_KEEP_DAYS - 1); // room is kept for today's file
    expect(old[0]).toBe(`${day(7)}.jsonl`);
    // A second call the same day does not scan again: a file added now is left for tomorrow.
    writeFileSync(join(calls, '2026-09-01.jsonl'), 'x\n');
    appendCallRecord(shadow, rec('2026-11-30', 2));
    expect(existsSync(join(calls, '2026-09-01.jsonl'))).toBe(true);
    // The next day scans again.
    appendCallRecord(shadow, rec('2026-12-01', 3));
    expect(existsSync(join(calls, '2026-09-01.jsonl'))).toBe(false);
  });
});

describe('the day cap marker follows the size after the append', () => {
  const CAP = 1_000;
  test('two writers that cross the cap together leave a marker', () => {
    const shadow = tempDir();
    const file = join(shadow, 'calls', '2026-11-30.jsonl');
    const lineBytes = Buffer.byteLength(JSON.stringify({ ts: '2026-11-30T12:00:00.000Z', kind: 'rpc', method: 'state', id: 0, pid: 1, wait_ms: 0, run_ms: 1, outcome: 'ok' }) + '\n');
    appendCallRecord(shadow, rec('2026-11-30', 0), CAP); // creates the file
    while (statSync(file).size + 2 * lineBytes < CAP) appendFileSync(file, 'p'.repeat(lineBytes - 1) + '\n'); // pad to the edge
    expect(statSync(file).size + lineBytes).toBeLessThan(CAP); // one record alone does not cross
    // Another writer appends between this writer's size read and its write: neither writer's own size plus its line reaches the cap.
    appendCallRecord(shadow, rec('2026-11-30', 1), CAP, CALL_LOG_KEEP_DAYS, { beforeAppend: f => appendFileSync(f, JSON.stringify(rec('2026-11-30', 2)) + '\n') });
    expect(statSync(file).size).toBeGreaterThanOrEqual(CAP);
    expect(readFileSync(file, 'utf8').trim().split('\n').filter(l => l.startsWith('{') && JSON.parse(l).kind === 'capped')).toHaveLength(1);
    appendCallRecord(shadow, rec('2026-11-30', 3), CAP);
    expect(readFileSync(file, 'utf8')).not.toContain('"id":3'); // and the day stays closed
  });

  test('a single writer still leaves exactly one marker', () => {
    const shadow = tempDir();
    for (let i = 0; i < 200; i++) appendCallRecord(shadow, rec('2026-11-30', i), CAP);
    const got = lines(join(shadow, 'calls', '2026-11-30.jsonl'));
    expect(got.filter(r => r.kind === 'capped')).toHaveLength(1);
    expect(got[got.length - 1]!.kind).toBe('capped');
  });
});
