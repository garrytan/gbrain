/**
 * Lost ledger rows make the evidence epoch read missing (shadow/evidence-integrity.ts, shadow/evidence-writer.ts).
 *
 * Protects: a shadow child that dies before it signs out (its rows in memory are lost) leaves a writer record, and status
 * then leaves reads, search and privacy out, so readiness reads criteria 2 to 6 as missing; a final flush that fails writes
 * the loss record; when the loss record cannot be written either, the child exits at once and leaves its writer record; a
 * clean end removes the record (after the ledger folder is synced) and the evidence counts as before, and so does a
 * service stop; a child that can write neither record compares nothing; a writer record carries its process's start
 * time and boot, so a process id given again reads dead; a write that stops short and a cut-off last line are loss
 * too. Fake engines and stores, no Rust addon. The killed-child tests run the child in a real subprocess.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { evaluateReadiness } from '../src/core/engine-swap/readiness.ts';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import * as integrity from '../src/shadow/evidence-integrity.ts';
import { appendWhole, markEvidenceMissing, openWriter, processIdentity, readEvidenceIntegrity, writerAlive } from '../src/shadow/evidence-integrity.ts';
import * as durable from '../src/core/fs-durable.ts';
import { createEvidenceWriter } from '../src/shadow/evidence-writer.ts';
import { buildEvidenceStatus, renderEvidenceStatus } from '../src/shadow/evidence.ts';
import { readEpochRaw } from '../src/shadow/evidence-epoch.ts';
import { appendLedgerRows, type ShadowLedgerRow } from '../src/shadow/ledger.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

const dirs: string[] = [];
const procs: ChildProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-shadow-missing-')); dirs.push(d); return d; };
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const seeded = (): string => { const d = tmp(); writeSeedRecord(d, SEED); return d; };
const ADDON = async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never });
const BASE: Partial<ShadowChildDeps> = { loadAddon: ADDON, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1', heartbeatMs: 60_000, childId: 'c1' };
const engine = () => ({ async connect() {}, async disconnect() {}, getPage: async (slug: string) => ({ slug }) }) as never;
const DAY1 = Date.parse('2026-11-23T00:00:10Z');
const DAY2 = Date.parse('2026-11-24T00:00:10Z');
const read = (slug: string, at: number) => JSON.stringify({ t: 'read', id: 1, at, op: 'getPage', primary_ms: 2, args: encodeValue([slug]), result: encodeValue({ slug }) }) + '\n';
const epochOf = (dir: string): string => readEpochRaw(dir)!.epoch_id;
const evidenceNames = (dir: string): string[] => { try { return readdirSync(join(dir, 'evidence')); } catch { return []; } };
const writerRecords = (dir: string): string[] => evidenceNames(dir).filter((n) => n.startsWith('writer.'));
const ledgerText = (dir: string): string => { try { return readdirSync(join(dir, 'ledger')).map((n) => readFileSync(join(dir, 'ledger', n), 'utf8')).join(''); } catch { return ''; } };
const status = (dir: string) => buildEvidenceStatus({ dir, now: new Date('2026-11-25T00:00:00Z'), epoch: { ...readEpochRaw(dir)!, started_at: '2026-11-23T00:00:00.000Z' } as never });
const until = async (what: () => boolean, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
};
/** Criteria 2 to 6 of a document whose every other field passes, with this status's evidence fields. */
const criteria2to6 = (s: ReturnType<typeof buildEvidenceStatus>) => {
  const doc = {
    reads: s.reads ?? undefined, search: s.search, privacy_diverged: s.privacy_diverged, evidence: s.evidence as never,
    write_comparisons: { state: 'on', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 },
  };
  return evaluateReadiness(doc as never, new Date('2026-12-01T00:00:00Z')).criteria.filter((c) => c.n >= 2 && c.n <= 6);
};

/**
 * Makes nothing writable under the evidence folder, for root too (a mode bit does not stop root): the folder moves aside
 * and a plain file takes its name. The returned function puts the folder back.
 */
const blockEvidence = (dir: string): (() => void) => {
  const path = join(dir, 'evidence');
  const aside = `${path}.aside`;
  if (existsSync(path)) renameSync(path, aside);
  writeFileSync(path, 'not a folder');
  return () => { rmSync(path, { force: true }); if (existsSync(aside)) renameSync(aside, path); };
};

/** A shadow child in its own process, reading the read lines the test writes to its stdin. `signals` installs the CLI's termination handlers; with `hang`, the Rust read of slug `hang` never returns; the Rust read of slug `slow` takes 300 ms. */
function childProcess(dir: string, o: { flushMs?: number; signals?: boolean; hang?: boolean } = {}): { proc: ChildProcess; exited: Promise<number | null>; send: (line: string) => void; end: () => void } {
  const file = join(tmp(), 'child.ts');
  const src = (p: string) => JSON.stringify(join(import.meta.dir, '..', 'src', 'shadow', p));
  const cleanup = JSON.stringify(join(import.meta.dir, '..', 'src', 'core', 'process-cleanup.ts'));
  writeFileSync(file, `import { runShadowChild } from ${src('child.ts')};
${o.signals ? `import { installSignalHandlers } from ${cleanup};\ninstallSignalHandlers();\n` : ''}const [dir] = process.argv.slice(2);
const n = await runShadowChild(dir!, {
  input: process.stdin, writeControl: () => {}, flushMs: ${o.flushMs ?? 20}, heartbeatMs: 60000, childId: 'k1',
  loadAddon: async () => ({ ok: true, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } }) as never,
  addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1',
  openEngine: () => ({ async connect() {}, async disconnect() {}, getPage: (slug: string) => (${o.hang ? "slug === 'hang' ? new Promise(() => {}) : " : ''}slug === 'slow' ? new Promise((r) => setTimeout(() => r({ slug }), 300)) : Promise.resolve({ slug })) }) as never,
  exit: (code: number) => process.exit(code),
});
process.exit(n >= 0 ? 0 : 2);
`);
  const proc = spawn(process.execPath, ['run', file, dir], { stdio: ['pipe', 'ignore', 'pipe'] });
  procs.push(proc);
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
  return { proc, exited, send: (line) => { proc.stdin!.write(line); }, end: () => { proc.stdin!.end(); } };
}

describe('a child that dies before it signs out', () => {
  test('killed after its first row reached disk: the epoch reads evidence missing (writer_interrupted), and criteria 2 to 6 read missing', async () => {
    const dir = seeded();
    const c = childProcess(dir);
    c.send(read('a', DAY1));
    await until(() => ledgerText(dir).includes('"getPage"'));
    c.proc.kill('SIGKILL'); // a crash, an OOM kill, a power cut: the rows still in memory are lost, and nobody wrote that down
    await c.exited;
    const s = status(dir);
    expect(s.evidence?.evidence_missing).toEqual({ reason: 'writer_interrupted', durable: true }); // before the fix: absent, and the row on disk counted
    expect(s.reads).toBeUndefined();
    expect(s.privacy_diverged).toBeUndefined();
    expect(criteria2to6(s).map((x) => x.state)).toEqual(['missing', 'missing', 'missing', 'missing', 'missing']);
    expect(criteria2to6(s)[0]!.detail).toContain('writer_interrupted');
    expect(renderEvidenceStatus(s).join('\n')).toContain('evidence missing (writer_interrupted)');
  }, 30_000);

  test('control: the same child that ends cleanly removes its writer record, and its row counts', async () => {
    const dir = seeded();
    const c = childProcess(dir);
    c.send(read('a', DAY1));
    await until(() => writerRecords(dir).length === 1); // the record is on disk before the first row is held
    c.end();
    expect(await c.exited).toBe(0);
    expect(writerRecords(dir)).toEqual([]);
    const s = status(dir);
    expect(s.evidence?.evidence_missing).toBeUndefined();
    expect(s.reads?.ops).toEqual([{ op: 'getPage', successful: 1, minimum: expect.any(Number) }]);
  }, 30_000);

  test('a failed append whose loss record cannot be written either ends the child at once (exit 1) and leaves its writer record', async () => {
    const dir = seeded();
    const c = childProcess(dir);
    c.send(read('a', DAY1));
    await until(() => ledgerText(dir).includes('"getPage"') && writerRecords(dir).length === 1);
    mkdirSync(join(dir, 'ledger', '2026-11-24.jsonl')); // the next day's append fails (EISDIR)
    const unblock = blockEvidence(dir); // and so does the loss record
    c.send(read('b', DAY2));
    const code = await Promise.race([c.exited, new Promise<'alive'>((r) => setTimeout(() => r('alive'), 10_000))]);
    expect(code).toBe(1); // before the fix: still running, the row silently gone
    unblock();
    expect(writerRecords(dir)).toHaveLength(1);
    expect(status(dir).evidence?.evidence_missing).toEqual({ reason: 'writer_interrupted', durable: true });
  }, 30_000);

  test('a service stop (SIGTERM) appends the rows held in memory and removes the writer record: the rows count', async () => {
    const dir = seeded();
    const c = childProcess(dir, { flushMs: 600_000, signals: true }); // no timed flush: the row is only in memory when the signal comes
    c.send(read('a', DAY1));
    await until(() => writerRecords(dir).length === 1);
    await new Promise((r) => setTimeout(r, 200)); // the comparison is held
    expect(ledgerText(dir)).not.toContain('"getPage"');
    c.proc.kill('SIGTERM');
    expect(await c.exited).toBe(143);
    expect(writerRecords(dir)).toEqual([]); // before the fix: the record stayed, and every routine restart forced a reseed
    const s = status(dir);
    expect(s.evidence?.evidence_missing).toBeUndefined();
    expect(s.reads?.ops).toEqual([{ op: 'getPage', successful: 1, minimum: expect.any(Number) }]);
  }, 30_000);

  test('a service stop (SIGTERM) with reads queued behind a running comparison starts none of them: the record goes and the epoch stays whole', async () => {
    const dir = seeded();
    const c = childProcess(dir, { flushMs: 600_000, signals: true });
    c.send(read('slow', DAY1)); // settles within the signal's settle wait
    await until(() => writerRecords(dir).length === 1);
    c.send(read('q1', DAY1 + 1)); c.send(read('q2', DAY1 + 2)); // queued behind it
    await new Promise((r) => setTimeout(r, 100));
    c.proc.kill('SIGTERM');
    expect(await c.exited).toBe(143);
    expect(writerRecords(dir)).toEqual([]); // before the fix: the next queued read began after the sign-out and left a new writer record (writer_interrupted: a reseed)
    const s = status(dir);
    expect(s.evidence?.evidence_missing).toBeUndefined();
    expect(s.reads?.ops).toEqual([{ op: 'getPage', successful: 1, minimum: expect.any(Number) }]); // the queued reads are shed, never compared
  }, 30_000);

  test('a service stop (SIGTERM) while a comparison is still in flight records the epoch as missing (comparison_interrupted)', async () => {
    const dir = seeded();
    const c = childProcess(dir, { flushMs: 600_000, signals: true, hang: true });
    c.send(read('hang', DAY1)); // the Rust read never returns: its row, and any privacy question it would open, is never written
    await until(() => writerRecords(dir).length === 1);
    await new Promise((r) => setTimeout(r, 200));
    c.proc.kill('SIGTERM');
    expect(await c.exited).toBe(143);
    expect(status(dir).evidence?.evidence_missing).toEqual({ reason: 'comparison_interrupted', durable: true }); // before the fix: absent, the writer record removed and the epoch read whole
  }, 30_000);

  test('a service stop (SIGTERM) while a rerun asks its first privacy question again lets it write its row before the sign-out: the record goes and the epoch stays whole', async () => {
    const dir = seeded();
    const file = join(tmp(), 'rerun-child.ts');
    const src = (p: string) => JSON.stringify(join(import.meta.dir, '..', 'src', p));
    // A privacy-filtered read whose Rust answer keeps a row the primary's lacks: its first privacy question cannot be
    // answered (left open), so a rerun is queued and asks it again; the signal comes while that second question waits.
    writeFileSync(file, `import { PassThrough } from 'node:stream';
import { runShadowChild } from ${src('shadow/child.ts')};
import { installSignalHandlers } from ${src('core/process-cleanup.ts')};
installSignalHandlers();
const [dir] = process.argv.slice(2);
const input = new PassThrough();
process.stdin.pipe(input);
let asks = 0;
const n = await runShadowChild(dir!, {
  input, flushMs: 600000, heartbeatMs: 60000, childId: 'k1', passMs: 600000,
  loadAddon: async () => ({ ok: true, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } }) as never,
  addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1',
  openEngine: () => ({ async connect() {}, async disconnect() {}, listPages: async () => [{ id: 2, source_id: 'default', slug: 'synthetic' }] }) as never,
  exit: (code: number) => process.exit(code),
  writeControl: (line: string) => {
    const q = JSON.parse(line);
    if (q.t !== 'ask' || q.kind !== 'privacy') return;
    if (++asks === 1) queueMicrotask(() => input.write(JSON.stringify({ t: 'answer', id: q.id, session: q.session, ok: true, value: { verdict: 'privacy_check_unavailable', complete: false } }) + '\\n'));
    else process.stderr.write('second-privacy-ask\\n');
  },
});
process.exit(n >= 0 ? 0 : 2);
`);
    const proc = spawn(process.execPath, ['run', file, dir], { stdio: ['pipe', 'ignore', 'pipe'] });
    procs.push(proc);
    const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
    let err = '';
    proc.stderr!.on('data', (b) => { err += String(b); if (err.includes('second-privacy-ask')) proc.kill('SIGTERM'); });
    proc.stdin!.write(JSON.stringify({ t: 'read', id: 1, sid: 's1', at: DAY1, op: 'listPages', primary_ms: 2, args: encodeValue([{ excludePrivate: true }]), result: encodeValue([]) }) + '\n');
    expect(await exited).toBe(143);
    expect(err).toContain('second-privacy-ask'); // the signal came while the rerun waited on its question
    expect(writerRecords(dir)).toEqual([]); // before the fix: the sign-out ran first, the rerun's row then opened a new writer record (writer_interrupted: a reseed)
    expect(status(dir).evidence?.evidence_missing).toBeUndefined();
    const reruns = ledgerText(dir).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).rerun);
    expect(reruns).toEqual(['pending', 'skipped:closing']); // the rerun's own row, written before the writer record went
  }, 30_000);

  test('when neither the writer record nor the loss record can be written, the child exits before it compares anything', async () => {
    const dir = seeded();
    const fail = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); }; // a full disk: the epoch was written, nothing after it can be
    const spies = [spyOn(integrity, 'openWriter').mockImplementation(fail), spyOn(integrity, 'markEvidenceMissing').mockImplementation(fail)];
    const codes: number[] = []; const rows: ShadowLedgerRow[] = [];
    try {
      const input = new PassThrough();
      const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: engine, exit: (code) => { codes.push(code); }, onRow: (row) => { rows.push(row); } });
      input.write(read('a', DAY1));
      input.end();
      await done;
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(codes[0]).toBe(1);
    expect(rows).toEqual([]); // before the fix: the comparison ran and its row was held, then lost with no record on disk
  });
});

describe('the writer record identifies its process', () => {
  test('a writer record whose process start time or boot is another process\'s reads as an interrupted writer', () => {
    const dir = tmp();
    openWriter(dir, 'e1'); // this process
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: true });
    const mine = processIdentity(process.pid);
    if (mine.start === undefined) return; // no /proc here: the process id alone decides
    const other = (start: string | undefined, boot: string | undefined) => (pid: number, rec: Record<string, unknown>) => writerAlive(pid, rec, () => ({ start, boot_id: boot }));
    expect(readEvidenceIntegrity(dir, 'e1', other(`${mine.start}1`, mine.boot_id))).toEqual({ intact: false, reason: 'writer_interrupted' }); // the id was given again: before the fix, a live writer
    expect(readEvidenceIntegrity(dir, 'e1', other(mine.start, 'another-boot'))).toEqual({ intact: false, reason: 'writer_interrupted' });
    expect(readEvidenceIntegrity(dir, 'e1', other(undefined, undefined))).toEqual({ intact: true }); // the system shows neither now: the process id decides
  });

  test('processIdentity reads the start time after a command name that holds spaces and brackets', () => {
    const fields = ['S', ...Array.from({ length: 18 }, (_, i) => String(i)), '987654', '0'];
    const stat = `4242 (a (b) c) ${fields.join(' ')}`;
    const read = (path: string) => (path.endsWith('boot_id') ? 'f00dfeed-0000-4000-8000-000000000001\n' : path === '/proc/4242/stat' ? stat : null);
    expect(processIdentity(4242, read)).toEqual({ boot_id: 'f00dfeed-0000-4000-8000-000000000001', start: '987654', state: 'S' });
    expect(processIdentity(4242, () => null)).toEqual({});
  });

  test('a writer that has exited but was not yet reaped (a zombie) reads as an interrupted writer', () => {
    expect(writerAlive(process.pid, {}, () => ({ state: 'Z' }))).toBe(false); // before the fix: true, the zombie keeps its process id and start time
    expect(writerAlive(process.pid, {}, () => ({ state: 'X' }))).toBe(false);
    expect(writerAlive(process.pid, {}, () => ({ state: 'S' }))).toBe(true);
    const stat = `4242 (sh) Z ${Array.from({ length: 19 }, (_, i) => String(i)).join(' ')}`;
    expect(processIdentity(4242, (path) => (path === '/proc/4242/stat' ? stat : null)).state).toBe('Z');
  });
});

describe('a failed append', () => {
  test('a final flush that fails writes the loss record: the epoch reads evidence missing, though earlier rows reached disk', async () => {
    const dir = seeded();
    const run = async (line: string): Promise<void> => {
      const input = new PassThrough();
      const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: engine });
      input.write(line);
      input.end();
      await done;
    };
    await run(read('a', DAY1)); // a clean run: its row is on disk
    expect(ledgerText(dir)).toContain('"getPage"');
    mkdirSync(join(dir, 'ledger', '2026-11-24.jsonl')); // the next run's final flush writes a day file that is a directory (EISDIR)
    await run(read('b', DAY2));
    expect(existsSync(join(dir, 'evidence', `evidence-missing.${epochOf(dir)}.json`))).toBe(true); // the injection fired
    const s = status(dir);
    expect(s.evidence?.evidence_missing).toEqual({ reason: 'append_failed:eisdir', durable: true }); // before the fix: absent, and getPage 1 counted
    expect(s.reads).toBeUndefined();
    expect(criteria2to6(s).every((x) => x.state === 'missing')).toBe(true);
  });

  test('a write that stops short is a failed append (short_write), never a row counted whole', async () => {
    const dir = seeded();
    const input = new PassThrough();
    const spy = spyOn(integrity, 'appendWhole').mockImplementation(() => { throw Object.assign(new Error('short_write'), { code: 'short_write' }); });
    try {
      const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, flushMs: 600_000, openEngine: engine });
      input.write(read('a', DAY1));
      input.end();
      await done;
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
    expect(status(dir).evidence?.evidence_missing).toEqual({ reason: 'append_failed:short_write', durable: true });
  });

  test('appendWhole loops over partial writes and throws short_write when a write returns zero', () => {
    const path = join(tmp(), 'day.jsonl');
    let calls = 0;
    appendWhole(path, 'abcdef\n', (fd, buf, off, len) => { calls++; return writeSync(fd, buf, off, Math.min(2, len)); });
    expect(readFileSync(path, 'utf8')).toBe('abcdef\n');
    expect(calls).toBe(4);
    expect(() => appendWhole(path, 'xyz\n', () => 0)).toThrow('short_write');
    expect(readFileSync(path, 'utf8')).toBe('abcdef\n');
  });

  test('a writer record that cannot be written writes the loss record (writer_open_failed) before the row is held', () => {
    const dir = seeded();
    const spy = spyOn(integrity, 'openWriter').mockImplementation(() => { throw new Error('EIO'); });
    try {
      const w = createEvidenceWriter({ dir, now: () => DAY1 });
      w.push({ ts: new Date(DAY1).toISOString(), op: 'getPage', outcome: 'match', epoch_id: 'e1', primary_ms: 1, rust_ms: 1, primary_rows: 1, rust_rows: 1 });
      expect(spy).toHaveBeenCalled();
      w.finish();
    } finally { spy.mockRestore(); }
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: false, reason: 'writer_open_failed' });
  });
});

describe('the integrity records', () => {
  const row = (epoch: string): ShadowLedgerRow => ({ ts: new Date(DAY1).toISOString(), op: 'getPage', outcome: 'match', epoch_id: epoch, primary_ms: 1, rust_ms: 1, primary_rows: 1, rust_rows: 1 });

  test('a ledger file whose last line is cut off reads missing (ledger_tail_cut, not durable)', async () => {
    const dir = seeded();
    await (async () => { const input = new PassThrough(); const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, openEngine: engine }); input.end(); await done; })();
    const epoch = epochOf(dir);
    mkdirSync(join(dir, 'ledger'), { recursive: true });
    writeFileSync(join(dir, 'ledger', '2026-11-23.jsonl'), JSON.stringify(row(epoch)) + '\n' + JSON.stringify(row(epoch))); // the second line's newline never landed
    const s = status(dir);
    expect(s.evidence?.evidence_missing).toEqual({ reason: 'ledger_tail_cut', durable: false }); // before the fix: both rows counted
    expect(s.reads).toBeUndefined();
  });

  test('a writer record of a live process is whole; a dead one, an unreadable one or a loss record is not; another epoch\'s records do not count', () => {
    const dir = tmp();
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: true }); // no evidence folder
    const path = openWriter(dir, 'e1', 4242);
    expect(readEvidenceIntegrity(dir, 'e1', (pid) => pid === 4242)).toEqual({ intact: true });
    expect(readEvidenceIntegrity(dir, 'e1', () => false)).toEqual({ intact: false, reason: 'writer_interrupted' });
    expect(readEvidenceIntegrity(dir, 'e2', () => false)).toEqual({ intact: true });
    writeFileSync(path, '{not json');
    expect(readEvidenceIntegrity(dir, 'e1', () => true)).toEqual({ intact: false, reason: 'integrity_record_unreadable' });
    rmSync(path);
    closeSync(openSync(join(dir, 'evidence', 'writer.e1.9.ab.json.1234.tmp'), 'w')); // never published: no row followed it
    expect(readEvidenceIntegrity(dir, 'e1', () => false)).toEqual({ intact: true });
    markEvidenceMissing(dir, 'e1', 'append_failed:enospc');
    markEvidenceMissing(dir, 'e1', 'writer_open_failed'); // the first reason is kept
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: false, reason: 'append_failed:enospc' });
  });

  test('a clean end syncs the ledger folder before it removes the writer record', () => {
    const dir = seeded();
    const order: string[] = [];
    const spy = spyOn(durable, 'flushDirectory').mockImplementation((path: string) => { order.push(`${path === join(dir, 'ledger') ? 'ledger' : path === dir ? 'shadow' : 'other'}:${writerRecords(dir).length}`); });
    try {
      const w = createEvidenceWriter({ dir, now: () => DAY1 });
      w.push(row('e1'));
      w.finish();
    } finally { spy.mockRestore(); }
    expect(writerRecords(dir)).toEqual([]);
    expect(order).toContain('ledger:1'); // before the fix: the new day file's folder entry was never synced while the record stood
    expect(order).toContain('shadow:1');
  });

  test('a day file that is gone at the clean end records the epoch as missing (ledger_file_missing), never removes its writer record', () => {
    const dir = seeded();
    const w = createEvidenceWriter({ dir, now: () => DAY1 });
    w.push(row('e1'));
    w.flush(true);
    const day = join(dir, 'ledger', readdirSync(join(dir, 'ledger'))[0]!);
    rmSync(day); // removed (or renamed) by something else after the append: its rows are gone
    w.finish();
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: false, reason: 'ledger_file_missing' }); // before the fix: whole, the file skipped and the writer record removed
  });

  test('a day file removed after an append and created again by a later append records the epoch as missing (ledger_file_missing)', () => {
    for (const late of ['push', 'flush'] as const) {
      const dir = seeded();
      const w = createEvidenceWriter({ dir, now: () => DAY1 });
      w.push(row('e1'));
      w.flush(true);
      rmSync(join(dir, 'ledger', readdirSync(join(dir, 'ledger'))[0]!)); // the first row is gone with the file
      w.push(row('e1'));
      if (late === 'flush') w.flush(true); // the second append makes a new file under the same name
      w.finish();
      expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: false, reason: 'ledger_file_missing' }); // before the fix: whole (finish's own append made the file again) and the writer record removed
    }
  });

  test('a day file cut shorter between appends records the epoch as missing (ledger_file_missing); appends that only grow it stay whole', () => {
    const dir = seeded();
    const w = createEvidenceWriter({ dir, now: () => DAY1 });
    w.push(row('e1'));
    w.flush(true);
    w.push(row('e1'));
    w.flush(true);
    const day = join(dir, 'ledger', readdirSync(join(dir, 'ledger'))[0]!);
    writeFileSync(day, ''); // truncated in place: same file, fewer bytes
    w.finish();
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: false, reason: 'ledger_file_missing' }); // before the fix: whole
    const ok = seeded();
    const w2 = createEvidenceWriter({ dir: ok, now: () => DAY1 });
    for (let i = 0; i < 3; i++) { w2.push(row('e2')); w2.flush(true); }
    w2.finish();
    expect(readEvidenceIntegrity(ok, 'e2')).toEqual({ intact: true });
  });

  test('a comparison still running at the end records its epoch as missing (comparison_interrupted); one that finished does not', () => {
    const dir = seeded();
    const w = createEvidenceWriter({ dir, now: () => DAY1 });
    const done = w.begin('e1');
    expect(done).not.toBeNull();
    done!();
    done!(); // idempotent
    w.push(row('e1'));
    w.finish();
    expect(readEvidenceIntegrity(dir, 'e1')).toEqual({ intact: true });
    const w2 = createEvidenceWriter({ dir, now: () => DAY1 });
    expect(w2.begin('e2')).not.toBeNull(); // never ends: a service stop came first
    w2.finish();
    expect(readEvidenceIntegrity(dir, 'e2')).toEqual({ intact: false, reason: 'comparison_interrupted' });
  });

  test('a writer record removed between the folder listing and its read is a writer that signed out, not an unreadable record', () => {
    const dir = tmp();
    const a = openWriter(dir, 'e1', 4242);
    const b = openWriter(dir, 'e1', 4343);
    const signOut = (pid: number) => { rmSync(pid === 4242 ? b : a, { force: true }); return true; }; // the first record read: the other writer signs out at that moment
    expect(readEvidenceIntegrity(dir, 'e1', signOut)).toEqual({ intact: true }); // before the fix: integrity_record_unreadable
  });

  test('the records are never written into a shadow directory that is gone, and a late append there writes nothing', () => {
    const dir = join(tmp(), 'gone');
    expect(() => markEvidenceMissing(dir, 'e1', 'append_failed')).toThrow('shadow_dir_missing');
    expect(() => openWriter(dir, 'e1')).toThrow('shadow_dir_missing');
    expect(appendLedgerRows(dir, [row('e1')])).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });
});

describe('the queued reruns', () => {
  test('keep at most their byte cap of first Rust answers: a rerun past it closes skipped:queue_full, never queued', async () => {
    const dir = seeded();
    const input = new PassThrough();
    const rows: ShadowLedgerRow[] = [];
    const big = [{ id: 2, source_id: 'default', slug: 'synthetic', pad: 'x'.repeat(4_000) }]; // ~4 KB a first answer
    const done = runShadowChild(dir, {
      input, ...BASE, flushMs: 600_000, rerunQueueBytes: 6_000, onRow: (row) => { rows.push(row); },
      openEngine: () => ({ async connect() {}, async disconnect() {}, listPages: async () => big }) as never,
      // Every privacy question is answered open; a rerun's own ask is never answered, so the first rerun holds the queue.
      writeControl: (line) => {
        const q = JSON.parse(line);
        if (q.t === 'ask' && q.kind === 'privacy') queueMicrotask(() => input.write(JSON.stringify({ t: 'answer', id: q.id, session: q.session, ok: true, value: { verdict: 'privacy_check_unavailable', complete: false } }) + '\n'));
      },
    });
    const sample = (sid: string): string => JSON.stringify({ t: 'read', id: 1, sid, at: DAY1, op: 'listPages', primary_ms: 2, args: encodeValue([{ excludePrivate: true }]), result: encodeValue([]) }) + '\n';
    input.write(sample('s1')); input.write(sample('s2')); input.write(sample('s3'));
    await until(() => rows.filter((r) => r.rerun === 'pending').length === 3);
    await new Promise((r) => setTimeout(r, 50));
    const bySid = (sid: string) => rows.filter((r) => r.sid === sid).map((r) => r.rerun);
    expect(bySid('s2')).toEqual(['pending', 'skipped:queue_full']); // before the fix: queued with its 4 KB answer, past the cap
    expect(bySid('s3')).toEqual(['pending', 'skipped:queue_full']);
    input.end();
    await done;
    expect(bySid('s1')).toEqual(['pending', 'skipped:closing']); // control: the first rerun, under the cap, was queued and ran
    expect(writerRecords(dir)).toEqual([]);
  }, 30_000);
});
