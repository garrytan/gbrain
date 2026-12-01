/**
 * A recall score line that cannot be written is lost evidence: the epoch reads missing.
 *
 * Authoring gate (docs/TESTING.md): (1) protects criterion 4's recall floor from a sample that was scored and then lost
 * on disk with nothing to say so: the floor would then be read from fewer samples than were taken, and a lost low score
 * could lift the mean. (2) Fails when a failed `appendRecall` leaves the epoch whole (no loss record), or when a written
 * score line stops counting. (3) The ledger path has its own tests (shadow-evidence-missing.test.ts 'a failed append');
 * no test covers the recall line. (4) The real child loop; the Rust engine is a fake and the serving process is the
 * control channel, which answers the recall reference ask.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { readEpochRaw } from '../src/shadow/evidence-epoch.ts';
import { readEvidenceIntegrity } from '../src/shadow/evidence-integrity.ts';
import { buildEvidenceStatus } from '../src/shadow/evidence.ts';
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
const REFERENCE = hits(['a', 'b', 'c']).map((h) => ({ k: String(h.chunk_id), s: h.score })); // the primary's exact top ten, as the serving process answers it
const vectorRead = JSON.stringify({ t: 'read', id: 1, sid: 's1', at: Date.now(), op: 'searchVector', primary_ms: 2, args: encodeValue([[1], { limit: 20 }]), result: encodeValue(hits(['a', 'b', 'c'])) }) + '\n';
const recallLines = (dir: string): string[] => { try { return readdirSync(join(dir, 'recall')).flatMap((n) => readFileSync(join(dir, 'recall', n), 'utf8').trim().split('\n').filter(Boolean)); } catch { return []; } };

/** Runs one child over one vector read whose recall reference is answered; `before` prepares the shadow directory. */
async function run(before?: (dir: string) => void): Promise<{ dir: string; epoch: string; asks: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-recall-loss-'));
  dirs.push(dir);
  writeSeedRecord(dir, SEED);
  before?.(dir);
  const input = new PassThrough();
  let asks = 0;
  const writeControl = (line: string): void => {
    const msg = JSON.parse(line) as { t?: string; id?: number; session?: string; kind?: string };
    if (msg.t !== 'ask' || input.writableEnded) return;
    if (msg.kind === 'vector') asks++;
    const answer = msg.kind === 'vector' ? { ok: true, value: REFERENCE } : { ok: false, error: { code: 'busy' } };
    input.write(JSON.stringify({ t: 'answer', id: msg.id, session: msg.session, ...answer }) + '\n');
  };
  const done = runShadowChild(dir, { input, writeControl, ...BASE, openEngine: () => ({ async connect() {}, async disconnect() {}, storeFor: async () => ({}), searchVector: async () => hits(['a', 'b', 'c']) }) as never });
  input.write(vectorRead);
  for (let i = 0; i < 500 && asks === 0; i++) await tick();
  for (let i = 0; i < 100; i++) await tick(); // the answer is taken in and the score written (or lost) before the input ends
  input.end();
  await done;
  return { dir, epoch: readEpochRaw(dir)!.epoch_id, asks };
}

describe('a recall score line that cannot be written', () => {
  test('control: a scored vector read writes its recall line, and the epoch stays whole', async () => {
    const r = await run();
    expect(r.asks).toBe(1);
    expect(recallLines(r.dir)).toHaveLength(1);
    expect(readEvidenceIntegrity(r.dir, r.epoch)).toEqual({ intact: true });
  });

  test('a failed recall append records the epoch as missing: the status says so and no recall field is read', async () => {
    const r = await run((dir) => writeFileSync(join(dir, 'recall'), 'not a directory\n')); // the recall folder cannot be made: every append throws
    expect(r.asks).toBe(1); // the sample was scored
    expect(recallLines(r.dir)).toHaveLength(0); // and its line is not on disk
    const integrity = readEvidenceIntegrity(r.dir, r.epoch);
    expect(integrity.intact).toBe(false); // before the fix: { intact: true }, the lost score left no mark
    expect((integrity as { reason?: string }).reason).toMatch(/^recall_append_failed(:[a-z0-9_]+)?$/);
    const s = buildEvidenceStatus({ dir: r.dir, now: new Date(), epoch: readEpochRaw(r.dir)! as never });
    expect(s.evidence?.evidence_missing).toEqual({ reason: (integrity as { reason: string }).reason, durable: true });
    expect(s.search?.vector_recall_at_10).toBeUndefined();
  });
});
