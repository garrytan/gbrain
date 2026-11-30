/**
 * The managed-brain write comparison rules (shadow/managed-members.ts) and the epoch they open (shadow/child.ts,
 * evidence-epoch.ts). Fake engines, no Rust addon.
 *
 * Protects: a brain that is not managed (no managed-mode file, or one that says false) keeps its epoch inputs and so its
 * epoch id, byte for byte; a managed brain opens a new epoch whose inputs carry the managed rules' hash; a flip of one
 * brain's mode opens a new epoch in that brain's directory only; a mode file that cannot be read opens no epoch; every
 * member a managed write meets that is not compared is named with a reason, and only a member whose pinned statements
 * write nothing the comparison reads is called bookkeeping; the group publication store's statement list is complete.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { groupPublishStoreStatements, sqlGroupPublishStore } from '../src/core/engine-sql/group-publish-store.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { runShadowChild, scoreWithReruns, type ShadowChildDeps } from '../src/shadow/child.ts';
import { ensureEpoch, type EpochInputs } from '../src/shadow/evidence-epoch.ts';
import {
  managedCompareRules, managedLoss, managedMemberStatements, managedModePath, MANAGED_NAMED_LOSSES, MANAGED_REPLAYED,
  readManagedModeFile, writeManagedModeFile,
} from '../src/shadow/managed-members.ts';
import { JOURNAL_MEMBER_STATEMENTS, noComparedWrites } from '../src/shadow/write-capture.ts';
import { memberKind } from '../src/shadow/write-map.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-shadow-managed-')); dirs.push(d); return d; };

const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const ADDON = async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never });
const engine = () => ({ async connect() {}, async disconnect() {}, getPage: async () => ({ slug: 'a' }) });
const BASE: Partial<ShadowChildDeps> = {
  loadAddon: ADDON, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1',
  heartbeatMs: 60_000, childId: 'c1', adapterVersion: 1, openEngine: () => engine() as never,
};
const read = (): string => JSON.stringify({ t: 'read', id: 1, at: Date.parse('2026-11-23T00:00:00Z'), op: 'getPage', primary_ms: 2, args: encodeValue(['a']), result: encodeValue({ slug: 'a' }) }) + '\n';
const mode = (managed: boolean): string => JSON.stringify({ t: 'mode', managed }) + '\n';
const seeded = (): string => { const d = tmp(); writeSeedRecord(d, SEED); return d; };
const manifest = (dir: string): { epoch_id: string; inputs: Record<string, unknown> } => JSON.parse(readFileSync(join(dir, 'evidence', 'epoch.json'), 'utf8'));
const ledgerEpochs = (dir: string): unknown[] => {
  try { return readFileSync(join(dir, 'ledger', '2026-11-23.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).epoch_id); } catch { return []; }
};

async function runChild(dir: string, lines: string[], deps: Partial<ShadowChildDeps> = {}): Promise<void> {
  const input = new PassThrough();
  const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, ...deps });
  for (const l of lines) input.write(l);
  input.end();
  await done;
}

describe('the managed-mode file', () => {
  test('absent reads as not managed; a foreign or torn file reads as unknown; a written flag reads back and is rewritten only on change', () => {
    const dir = tmp();
    expect(readManagedModeFile(dir)).toBe(false);
    writeFileSync(managedModePath(dir), '{"version":2,"managed":true}');
    expect(readManagedModeFile(dir)).toBeNull();
    writeFileSync(managedModePath(dir), '{"version":1,');
    expect(readManagedModeFile(dir)).toBeNull();
    writeManagedModeFile(dir, true, Date.parse('2026-11-29T00:00:00Z'));
    expect(readManagedModeFile(dir)).toBe(true);
    expect(statSync(managedModePath(dir)).mode & 0o777).toBe(0o600);
    const first = readFileSync(managedModePath(dir), 'utf8');
    writeManagedModeFile(dir, true, Date.parse('2026-11-30T00:00:00Z'));
    expect(readFileSync(managedModePath(dir), 'utf8')).toBe(first);
    writeManagedModeFile(dir, false);
    expect(readManagedModeFile(dir)).toBe(false);
  });
});

describe('the epoch of a managed brain', () => {
  test('(a) a brain that is not managed keeps the epoch id it had: no file and a false file open the same epoch, with no managed input', async () => {
    const dir = seeded();
    await runChild(dir, [read()]);
    const before = manifest(dir);
    const bytes = readFileSync(join(dir, 'evidence', 'epoch.json'), 'utf8');
    expect(Object.keys(before.inputs)).not.toContain('managed_compare_rules');
    // The inputs a build before managed rules opened (evidence-epoch.ts canonical() ends at the policy hash): the same epoch, no new one.
    expect(ensureEpoch(dir, { ...before.inputs } as unknown as EpochInputs).epoch_id).toBe(before.epoch_id);
    writeManagedModeFile(dir, false);
    await runChild(dir, [read()]);
    expect(manifest(dir).epoch_id).toBe(before.epoch_id);
    expect(readFileSync(join(dir, 'evidence', 'epoch.json'), 'utf8')).toBe(bytes);
    expect(existsSync(join(dir, 'evidence', 'epochs.jsonl'))).toBe(false); // no epoch was ever replaced
    expect(ledgerEpochs(dir)).toEqual([before.epoch_id, before.epoch_id]);
  });

  test('(b) a managed brain opens a new epoch whose inputs carry the managed rules, and keeps it across restarts', async () => {
    const dir = seeded();
    await runChild(dir, [read()]);
    const plain = manifest(dir);
    writeManagedModeFile(dir, true);
    await runChild(dir, [read()]);
    const managed = manifest(dir);
    expect(managed.epoch_id).not.toBe(plain.epoch_id);
    expect(managed.inputs).toEqual({ ...plain.inputs, managed_compare_rules: managedCompareRules() });
    await runChild(dir, [read()]);
    expect(manifest(dir).epoch_id).toBe(managed.epoch_id);
    expect(ledgerEpochs(dir)).toEqual([plain.epoch_id, managed.epoch_id, managed.epoch_id]);
  });

  test('a flip of one brain\'s mode opens a new epoch for that brain only', async () => {
    const a = seeded();
    const b = seeded();
    await runChild(a, [read()]);
    await runChild(b, [read()]);
    const [a0, b0] = [manifest(a), manifest(b)];
    expect(a0.inputs).toEqual(b0.inputs);
    const bBytes = readFileSync(join(b, 'evidence', 'epoch.json'), 'utf8');
    await runChild(a, [read(), mode(true), read()]);
    const a1 = manifest(a);
    expect(a1.epoch_id).not.toBe(a0.epoch_id);
    expect(a1.inputs.managed_compare_rules).toBe(managedCompareRules());
    expect(readFileSync(join(b, 'evidence', 'epoch.json'), 'utf8')).toBe(bBytes);
    await runChild(b, [read()]);
    expect(readFileSync(join(b, 'evidence', 'epoch.json'), 'utf8')).toBe(bBytes);
    expect(existsSync(join(b, 'evidence', 'epochs.jsonl'))).toBe(false);
    expect(ledgerEpochs(a)).toEqual([a0.epoch_id, a0.epoch_id, a1.epoch_id]); // the read before the mode line stays in the epoch it was taken in
    // Flipping back opens a new epoch with the plain inputs again.
    await runChild(a, [mode(false), read()]);
    expect(manifest(a).epoch_id).not.toBe(a1.epoch_id);
    expect(manifest(a).inputs).toEqual(a0.inputs);
  });

  test('a write sample taken before the flip is saved under the old epoch, never counted in the new one', async () => {
    const dir = seeded();
    const w = (reason: string): string => JSON.stringify({ t: 'write', op: 'putPage', outcome: 'uncomparable', reason }) + '\n';
    await runChild(dir, [w('before_flip'), mode(true), w('after_flip')]);
    const tally = JSON.parse(readFileSync(join(dir, 'write-comparisons.json'), 'utf8')) as { epoch_id: string; uncomparable: number; uncomparable_by_reason: Record<string, number> };
    expect(tally.epoch_id).toBe(manifest(dir).epoch_id);
    expect(manifest(dir).inputs.managed_compare_rules).toBe(managedCompareRules());
    expect([tally.uncomparable, tally.uncomparable_by_reason]).toEqual([1, { after_flip: 1 }]);
  });

  test('a flip whose earlier write outcomes cannot be saved opens no epoch: nothing judged before it is counted in a new one', async () => {
    const dir = seeded();
    const w = (reason: string): string => JSON.stringify({ t: 'write', op: 'putPage', outcome: 'uncomparable', reason }) + '\n';
    const blocker = join(dir, `write-comparisons.json.${process.pid}.tmp`);
    mkdirSync(blocker); // every tally save fails while this stands: the outcome taken before the flip stays unsaved
    let opened = 0; // the second epoch open is the one after the flip: saves work again from there, so an outcome carried across would land in it
    const policy = (): string => { if (++opened > 1) rmSync(blocker, { recursive: true, force: true }); return 'p1'; };
    await runChild(dir, [w('before_flip'), mode(true), read(), w('after_flip')], { readinessPolicyHash: policy });
    expect(manifest(dir).inputs.managed_compare_rules).toBeUndefined(); // the managed epoch never opened
    expect(ledgerEpochs(dir)).toEqual([undefined]); // the read after the flip names no epoch
    const path = join(dir, 'write-comparisons.json');
    const tally = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as { epoch_id: string; uncomparable_by_reason?: Record<string, number> } : null;
    expect(tally === null || tally.epoch_id !== manifest(dir).epoch_id || !tally.uncomparable_by_reason?.before_flip).toBe(true);
    expect(tally?.uncomparable_by_reason?.before_flip).toBeUndefined();
  });

  test('a recall score whose reference answers after a flip is not written under the new epoch', async () => {
    const top = Array.from({ length: 10 }, (_, i) => ({ chunk_id: `c${i}`, score: 0.5 }));
    const ref = top.map((r, i) => ({ k: r.chunk_id, s: 1 - i / 100 }));
    const run = async (rerun: boolean) => {
      let current = 'old'; const written: string[] = []; const asks: Array<Record<string, unknown>> = [];
      const env = {
        timeoutMs: 1000, now: () => 0, curEpoch: () => current, pause: async () => {},
        ask: async (p: Record<string, unknown>) => {
          asks.push(p);
          if (p.kind === 'rerun') { current = 'new'; return { stamp: 1, epoch_id: 'new', keys: ref, attempt: 'a1' }; } // the flip lands while the rerun is asked
          if (rerun && p.phase === 'sample') throw Object.assign(new Error('moved'), { code: 'moved' });
          current = 'new'; return ref; // the flip lands while the reference runs
        },
        exclusive: async (_s: number, fn: () => Promise<unknown>) => fn(),
        callRust: async () => ({ value: top }),
        write: (_score: unknown, epoch: string) => { written.push(epoch); },
      };
      await scoreWithReruns(env as never, { op: 'searchVector', sid: 's', result: top, args: [] } as never, [], top);
      return { written, asks };
    };
    expect((await run(false)).written).toEqual([]);
    const moved = await run(true);
    expect(moved.written).toEqual([]);
    expect(moved.asks.find((p) => p.kind === 'rerun')?.epoch_id).toBe('old'); // the rerun is asked for the epoch the sample was taken in
  });

  test('a mode that cannot be read opens no epoch: the rows carry none', async () => {
    const dir = seeded();
    writeFileSync(managedModePath(dir), 'not json');
    await runChild(dir, [read()]);
    expect(ledgerEpochs(dir)).toEqual([undefined]);
    await runChild(dir, [read()], { managed: () => null });
    expect(ledgerEpochs(dir)).toEqual([undefined, undefined]);
  });
});

describe('the managed members', () => {
  test('the group publication store\'s statements cover every method, and write only bookkeeping tables', () => {
    const settings = ['SELECT set_config($1,$2,true)'];
    const sent = groupPublishStoreStatements(settings);
    expect(sent).not.toBeNull();
    expect(sent!.some((q) => q.startsWith("UPDATE persistence_requests r SET state='running'"))).toBe(true); // the claim, sent only after the candidates read answers
    expect(sent).toContain(settings[0]);
    expect(Object.keys(sqlGroupPublishStore({ kind: 'postgres', executeRaw: async () => [] } as never)).length).toBe(16);
    expect(noComparedWrites(sent!)).toBe(true);
    expect(groupPublishStoreStatements([])).toBeNull();
    expect(managedMemberStatements().get('groupPublishStore')).toBeDefined();
    expect(noComparedWrites(managedMemberStatements().get('groupPublishStore')!)).toBe(true);
  });

  test('every named loss is a write member the write map does not know, named once with a reason; bookkeeping only where its pinned statements say so', () => {
    const names = MANAGED_NAMED_LOSSES.map((l) => l.member);
    expect(new Set(names).size).toBe(names.length);
    for (const l of MANAGED_NAMED_LOSSES) {
      expect(memberKind(l.member)).toBe('unmapped');
      expect(l.reason.length).toBeGreaterThan(10);
      expect(managedLoss(l.member)).toEqual(l);
      const pinned = JOURNAL_MEMBER_STATEMENTS.get(l.member) ?? managedMemberStatements().get(l.member);
      expect([l.member, l.judged_bookkeeping]).toEqual([l.member, pinned !== undefined && noComparedWrites(pinned)]);
    }
    expect(managedLoss('manualLinkStore')?.judged_bookkeeping).toBe(false);
    expect(managedLoss('manualLinkStore')?.reason).toContain('links');
    for (const m of MANAGED_REPLAYED) { expect(memberKind(m)).toBe('unmapped'); expect(managedLoss(m)).toBeUndefined(); }
    expect(managedLoss('putPage')).toBeUndefined();
  });

  test('the rules hash is stable and short', () => {
    expect(managedCompareRules()).toMatch(/^[0-9a-f]{16}$/);
    expect(managedCompareRules()).toBe(managedCompareRules());
  });
});
