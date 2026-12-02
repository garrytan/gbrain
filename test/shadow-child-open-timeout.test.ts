/**
 * A shadow child whose open of the Rust store runs past its deadline (src/shadow/child.ts `openRustStore`, `runShadowChild`).
 *
 * Protects: a timeout is unknown, not new. When the open (or the question which seed the store holds) is still pending at the
 * child's open deadline, nothing was verified about the store, so the child is refused like an unverified store: it names no evidence
 * epoch, never starts or replaces the manifest from seed.json, answers `unavailable`, and goes quiet so its watchdog restarts it.
 * Only a confirmed seed mismatch or `stop --delete` may start a new evidence epoch.
 * Regression it catches: the timeout is not a refusal, so the child reads seed.json and replaces the evidence epoch of the store
 * it has not yet been shown to hold.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { epochPath, readEpochRaw } from '../src/shadow/evidence-epoch.ts';
import { SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const seedRecord = (id: string): SeedRecord => ({
  version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
  relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
});
const ADDON = async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never });
const BASE: Partial<ShadowChildDeps> = { loadAddon: ADDON, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1', heartbeatMs: 20, childId: 'c1' };
const read = (id: number) => `${JSON.stringify({ t: 'read', id, at: Date.parse('2026-11-23T00:00:00Z'), op: 'listPages', primary_ms: 1, args: encodeValue([{}]), result: encodeValue([]) })}\n`;

/** A shadow directory with the store directory and the evidence epoch of seed 'old', written by a child that opened its store. */
async function shadowWithEpoch(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-open-timeout-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'store'));
  writeSeedRecord(dir, seedRecord('old'));
  const input = new PassThrough();
  const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, openEngine: () => ({ async connect() {}, async disconnect() {} }) as never });
  input.end();
  await done;
  expect(readEpochRaw(dir)?.inputs.seed_id).toBe('old');
  return dir;
}

describe('an open that stays pending past the child deadline', () => {
  test('keeps the evidence epoch it found, names no epoch, answers unavailable and sends no heartbeat', async () => {
    const dir = await shadowWithEpoch();
    const before = readFileSync(epochPath(dir));
    writeSeedRecord(dir, seedRecord('new')); // a reseed finished: seed.json names a seed this child has not seen the store hold
    const rows: Array<{ outcome: string; reason?: string; epoch_id?: string }> = [];
    let heartbeats = 0; let exitCode: number | null = null;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, exitDeadlineMs: 100, exit: (code) => { exitCode = code; },
      onRow: row => rows.push(row),
      // storedSeedId never answers: the open does not finish
      openEngine: () => ({ connect: () => new Promise<void>(() => {}), disconnect: async () => {} }) as never,
    });
    try {
      input.write(read(1));
      for (let i = 0; i < 300 && rows.length < 1; i++) await Bun.sleep(10);
      expect(rows.map(r => [r.outcome, r.reason?.startsWith('open_failed:') === true, r.epoch_id])).toEqual([['error', true, undefined]]);
      await Bun.sleep(150); // gstack-timing-ok: the contract is silence for several heartbeat periods, input still open
      expect(heartbeats).toBe(0); // quiet: the watchdog restarts the child
      expect(readFileSync(epochPath(dir)).equals(before)).toBe(true); // the epoch of seed 'old' was neither replaced nor rewritten
      expect(readEpochRaw(dir)?.inputs.seed_id).toBe('old');
    } finally { input.end(); await done; }
    expect(exitCode === null || exitCode === 0).toBe(true);
  }, 60_000);
});
