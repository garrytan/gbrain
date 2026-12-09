/** Managed sync's ghost-report fallback must not turn a typed refusal into a healthy result. */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';

let arm = false;
mock.module('../src/core/persistence/sync-ghosts.ts', () => ({
  countSyncGhosts: async () => {
    // `performManagedBranch` deliberately starts this background read before
    // its upstream bookkeeping. Delay the injected error until it awaits the
    // scan, so Bun does not classify the intentional rejection as unhandled.
    if (arm) await new Promise<void>((_, reject) => setTimeout(() => reject(capabilityMissing('sources', 'countSyncGhosts')), 100));
    return null;
  },
}));
mock.module('../src/core/persistence/soak-counters.ts', () => ({
  sweepNeedsHumanHolds: async () => ({ needs_human: 0, file_drift_hold: 0 }),
}));

const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
const { performSync } = await import('../src/commands/sync/perform.ts');
const { claimWorktree } = await import('../src/core/persistence/ownership.ts');
let engine: InstanceType<typeof PGLiteEngine>;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });

test('managed sync rethrows a typed ghost-scan refusal', async () => {
  const sourceId = `ghost-refusal-${crypto.randomUUID()}`;
  const root = mkdtempSync(join(tmpdir(), 'gbrain-ghost-refusal-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const commit = (body: string) => { writeFileSync(join(root, 'notes/a.md'), `---\ntitle: A\n---\n${body}\n`); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', body); };
  const sync = () => performSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true, drain: true });
  try {
    mkdirSync(join(root, 'notes'), { recursive: true }); git('init', '-q'); commit('first');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,\'{}\')', [sourceId, root]);
    await claimWorktree(engine, sourceId, root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await sync();
    arm = true; commit('second');
    await expect(sync()).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally {
    arm = false;
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
