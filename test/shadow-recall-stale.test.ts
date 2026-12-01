/**
 * A vector read compared while the follow store was behind, while a relation was dirty, or while coverage was lost after the
 * session started (a failed apply, a sequence gap), is no recall sample.
 *
 * Authoring gate (docs/TESTING.md): (1) protects the recall evidence (criterion 4's recall floor) from samples where the
 * two stores held different data: the reference is the primary's own exact top ten, and a Rust store that had not applied
 * a write scores low (or high) recall for a reason that is not the Rust search. (2) Fails when a lagged or dirty
 * searchVector read asks the serving process for a recall reference, including when the two answers match, or when a
 * fresh read no longer asks. (3) No existing test scores recall on a stale read. (4) The real child loop; the Rust engine
 * is a fake and the serving process is the control channel, which answers every ask with a refusal.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { encodeValue } from '../src/shadow/codec.ts';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const ADDON = async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never });
const BASE: Partial<ShadowChildDeps> = { loadAddon: ADDON, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1', heartbeatMs: 60_000, childId: 'c1' };
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const hits = (slugs: string[]) => slugs.map((slug, i) => ({ slug, source_id: 'default', chunk_id: i + 1, score: 1 - i / 100 }));
const DIRTY = JSON.stringify({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages' }) + '\n';
const vectorRead = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ t: 'read', id: 1, sid: 's1', at: Date.now(), op: 'searchVector', primary_ms: 2, args: encodeValue([[1], { limit: 20 }]), result: encodeValue(hits(['a', 'b', 'c'])), ...extra }) + '\n';
const ledger = (dir: string): Array<Record<string, unknown>> => {
  try { return readdirSync(join(dir, 'ledger')).flatMap((n) => readFileSync(join(dir, 'ledger', n), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))); } catch { return []; }
};

/**
 * Runs one child over `lines`; Rust answers `rust`. Returns the recall references the child asked for and its ledger rows.
 * `during` runs while the Rust call is in flight, with a way to write lines to the child.
 */
async function run(lines: string[], rust: unknown[], during?: (send: (line: string) => void) => Promise<void>, at?: string): Promise<{ recallAsks: number; rows: Array<Record<string, unknown>>; dir: string }> {
  const dir = at ?? mkdtempSync(join(tmpdir(), 'gbrain-shadow-recall-stale-'));
  if (!at) { dirs.push(dir); writeSeedRecord(dir, SEED); }
  const input = new PassThrough();
  let recallAsks = 0;
  const writeControl = (line: string): void => {
    const msg = JSON.parse(line) as { t?: string; id?: number; session?: string; kind?: string };
    if (msg.t !== 'ask') return;
    if (msg.kind === 'vector') recallAsks++;
    if (!input.writableEnded) input.write(JSON.stringify({ t: 'answer', id: msg.id, session: msg.session, ok: false, error: { code: 'busy' } }) + '\n');
  };
  const done = runShadowChild(dir, { input, writeControl, ...BASE, openEngine: () => ({ async connect() {}, async disconnect() {}, storeFor: async () => ({}), searchVector: async () => { await during?.((l) => input.write(l)); return rust; } }) as never }); // the follow store answers the reconcile pass's watermark call, which needs no store method
  for (const l of lines) { input.write(l); for (let i = 0; i < 20; i++) await tick(); } // each line is taken in (the follower's chain included) before the next arrives
  for (let i = 0; i < 500 && ledger(dir).filter((r) => r.op === 'searchVector').length === 0; i++) await tick();
  for (let i = 0; i < 50; i++) await tick(); // the recall ask, when there is one, is sent right after the comparison
  input.end();
  await done;
  return { recallAsks, rows: ledger(dir).filter((r) => r.op === 'searchVector'), dir };
}

describe('recall scoring of stale vector reads', () => {
  test('control: a fresh vector read asks for its recall reference', async () => {
    const r = await run([vectorRead()], hits(['a', 'b', 'c']));
    expect(r.rows[0]).toMatchObject({ outcome: 'match' });
    expect(r.recallAsks).toBe(1);
  });

  test('a read taken while the follow store was behind is no recall sample, also when it matches', async () => {
    for (const rust of [hits(['a', 'b', 'c']), hits(['c', 'b', 'a'])]) {
      const r = await run([vectorRead({ behind: true })], rust);
      expect(r.rows).toHaveLength(1);
      expect(r.recallAsks).toBe(0); // before the fix: 1
    }
  });

  test('a read taken while a relation is dirty is no recall sample, also when it matches', async () => {
    for (const rust of [hits(['a', 'b', 'c']), hits(['c', 'b', 'a'])]) {
      const r = await run([DIRTY, vectorRead()], rust);
      expect(r.rows).toHaveLength(1);
      expect(r.recallAsks).toBe(0); // before the fix: 1
    }
  });

  test('a read during which a relation was marked dirty and then repaired is no recall sample', async () => {
    const r = await run([vectorRead()], hits(['a', 'b', 'c']), async (send) => {
      send(DIRTY); // a write the follower had not applied lands while the Rust search runs
      for (let i = 0; i < 20; i++) await tick();
      send(JSON.stringify({ t: 'rpc', id: 7, method: 'watermark', args: { valid: true, since: Date.now() + 1_000 } }) + '\n'); // and a pass settles it before the answer returns
      for (let i = 0; i < 20; i++) await tick();
    });
    expect(r.rows).toHaveLength(1);
    expect(r.recallAsks).toBe(0); // before the fix: 1, the relation read clean again by the time the answers were compared
  });

  test('a read while the coverage watermark is invalid with no dirty relation (a failed apply, a sequence gap) is no recall sample', async () => {
    for (const reason of ['apply_failed:busy', 'sequence_gap']) {
      const before = await run([JSON.stringify({ t: 'watermark', valid: false, reason }) + '\n', vectorRead()], hits(['a', 'b', 'c']));
      expect(before.rows).toHaveLength(1);
      expect(before.recallAsks).toBe(0); // before the fix: 1, the store may lack writes the primary saw
      const during = await run([vectorRead()], hits(['a', 'b', 'c']), async (send) => {
        send(JSON.stringify({ t: 'watermark', valid: false, reason }) + '\n');
        for (let i = 0; i < 20; i++) await tick();
      });
      expect(during.recallAsks).toBe(0); // before the fix: 1
    }
  });

  test('a read that starts while coverage is lost is no recall sample, also when a full pass restores coverage before its answer returns', async () => {
    const pass = JSON.stringify({ t: 'rpc', id: 7, method: 'watermark', args: { valid: true, since: Date.now() + 1_000 } }) + '\n';
    const r = await run([JSON.stringify({ t: 'watermark', valid: false, reason: 'apply_failed:busy' }) + '\n', vectorRead()], hits(['a', 'b', 'c']), async (send) => {
      send(pass); // the reconcile pass lands while the Rust search runs
      for (let i = 0; i < 20; i++) await tick();
    });
    expect(r.rows).toHaveLength(1);
    expect(r.recallAsks).toBe(0); // before the fix: 1, coverage read sound again by the time the answers were compared
  });

  test('a restarted follower whose saved watermark still shows a loss (a failed apply) takes no recall sample until a full pass', async () => {
    const pass = JSON.stringify({ t: 'rpc', id: 7, method: 'watermark', args: { valid: true, since: Date.now() + 1_000 } }) + '\n';
    const first = await run([pass, JSON.stringify({ t: 'watermark', valid: false, reason: 'apply_failed:busy' }) + '\n'], hits(['a', 'b', 'c'])); // the session ends with the loss on disk
    const restarted = await run([vectorRead()], hits(['a', 'b', 'c']), undefined, first.dir);
    expect(restarted.rows).toHaveLength(1);
    expect(restarted.recallAsks).toBe(0); // before the fix: 1, the restart's own session-start doubt hid the saved loss
    const clean = await run([pass], hits(['a', 'b', 'c'])); // control: a session that ended with coverage sound
    expect((await run([vectorRead()], hits(['a', 'b', 'c']), undefined, clean.dir)).recallAsks).toBe(1);
  });

  test('a loss before the first full pass (the startup doubt still showing) survives a restart: no recall sample until a full pass', async () => {
    const first = await run([JSON.stringify({ t: 'watermark', valid: false, reason: 'apply_failed:busy' }) + '\n'], hits(['a', 'b', 'c'])); // no full pass yet: the saved reason stays not_reconciled
    const restarted = await run([vectorRead()], hits(['a', 'b', 'c']), undefined, first.dir);
    expect(restarted.rows).toHaveLength(1);
    expect(restarted.recallAsks).toBe(0); // before the fix: 1, the saved startup reason hid the loss behind it
    const pass = JSON.stringify({ t: 'rpc', id: 7, method: 'watermark', args: { valid: true, since: Date.now() + 1_000 } }) + '\n';
    const repaired = await run([pass], hits(['a', 'b', 'c']), undefined, first.dir); // control: a full pass that restores coverage clears it
    expect((await run([vectorRead()], hits(['a', 'b', 'c']), undefined, repaired.dir)).recallAsks).toBe(1);
  });

  test('control: after a full pass restores coverage, a fresh vector read asks again', async () => {
    const pass = JSON.stringify({ t: 'rpc', id: 7, method: 'watermark', args: { valid: true, since: Date.now() + 1_000 } }) + '\n';
    const r = await run([JSON.stringify({ t: 'watermark', valid: false, reason: 'apply_failed:busy' }) + '\n', pass, vectorRead()], hits(['a', 'b', 'c']));
    expect(r.recallAsks).toBe(1);
  });
});
