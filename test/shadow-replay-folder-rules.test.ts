/**
 * The replay's Rust copy holds none of the primary's folder rules, so a read with no caller record refuses (`folder_rules_unseeded`) while
 * the brain holds any. The replay learns that from the seed's counts on access_rules and access_pending_coverage, and it cannot see a rule
 * written during the epoch: capture records raw SQL (where every rule write goes), reserved connections and calls with a function
 * argument as a gap with no SQL and no table name. So an epoch with any gap record may have written a rule, and its Rust copy refuses too.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "a replay never serves a read the primary would have refused for a rule the copy lacks".
 * (2) Fails when the replay opens its Rust copy from the seed's counts alone (an epoch with a gap serves the read), or when it refuses
 * with no gap (every callerless read is uncompared), or when the report does not say why.
 * (3) The engine's own refusal is pinned in test/rust-engine-private-reads.test.ts; the report's coverage is pinned in test/shadow-replay.test.ts.
 * (4) No production seam: `runReplayChild` with the real `openReplayArm` over a store seeded from a PGLite primary; the PGLite arm is a stub.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { namedRefusalOf } from '../src/core/rust-engine/errors.ts';
import { openReplayArm } from '../src/commands/engine-shadow-replay.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import type { CaptureRecord } from '../src/shadow/capture.ts';
import { runReplayChild, type ArmName, type RunSpec } from '../src/shadow/replay.ts';
import { seedHoldsFolderRules } from '../src/shadow/seed-gaps.ts';
import { fillSeedFixture, seedInto } from './helpers/shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
const withAddon = test.skipIf(!HAVE_ADDON);

let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); await fillSeedFixture(primary); });
afterAll(async () => { await primary.disconnect(); });

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const READ = ['default', 'people/alice-example', { excludePrivate: true }];

/** Replays one epoch of a read with no caller record (plus `extra` records) and returns what the Rust copy answered and the report text. */
async function replay(extra: CaptureRecord[]): Promise<{ answers: string[]; report: { coverage: string; counts: Record<string, number> }; markdown: string }> {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const root = mkdtempSync(join(tmpdir(), 'gbrain-replay-folder-rules-'));
  dirs.push(root);
  const { record, storePath } = await seedInto(primary, addon, root, 'pglite');
  const segments = join(root, 'segments');
  mkdirSync(segments, { recursive: true });
  const read: CaptureRecord = { v: 1, proc: 'p1', seq: 2, t0: 1_000, t1: 1_001, kind: 'engine', member: 'listFactsByEntity', args: encodeValue(READ), ok: true };
  writeFileSync(join(segments, 'p1.jsonl'), [...extra, read].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const runDir = join(root, 'run');
  mkdirSync(runDir, { recursive: true });
  const spec: RunSpec = {
    version: 1, epoch: 'epoch-1', brain_key: 'pglite-abc', hmac_key: 'ab'.repeat(32), arms: { pglite: join(root, 'pglite'), rust: storePath }, cut: { before: 0, after: 0 },
    seed_losses_present: false, folder_rules: seedHoldsFolderRules(record.unseeded_gap_rows), segments,
  };
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(spec));
  const answers: string[] = [];
  const stub = { async listFactsByEntity() { return []; }, async getStats() { return { page_count: 0 }; }, async disconnect() {} } as unknown as BrainEngine;
  const prior = process.env.GBRAIN_RUST_ENGINE_ADDON;
  process.env.GBRAIN_RUST_ENGINE_ADDON = BUILT;
  try {
    const report = await runReplayChild(runDir, {
      blockNetwork: () => {},
      openArm: async (arm: ArmName, armSpec: RunSpec) => {
        if (arm === 'pglite') return stub;
        const real = await openReplayArm('rust', armSpec);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop !== 'listFactsByEntity') return Reflect.get(target, prop, receiver);
            return (...args: unknown[]) => (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>).listFactsByEntity!(...args)
              .then((v) => { answers.push('served'); return v; }, (e: unknown) => { answers.push(`${(e as { code?: string }).code}:${namedRefusalOf(e) ?? 'unnamed'}`); throw e; });
          },
        });
      },
    });
    return { answers, report, markdown: readFileSync(join(runDir, 'out', 'report.md'), 'utf8') };
  } finally {
    if (prior === undefined) delete process.env.GBRAIN_RUST_ENGINE_ADDON; else process.env.GBRAIN_RUST_ENGINE_ADDON = prior;
  }
}

const gap = (member: string, reason: string, seq = 1): CaptureRecord => ({ v: 1, proc: 'p1', seq, t0: 999, t1: 999, kind: 'gap', member, reason });

describe('a replayed read with no caller record, on a store whose seed counted no folder rule', () => {
  withAddon('is served when the epoch holds no gap record', async () => {
    const { answers, report, markdown } = await replay([]);
    expect(answers).toEqual(['served']);
    expect(report.coverage).toBe('complete');
    expect(markdown).not.toContain('folder_rules_unseeded');
  }, 60_000);

  withAddon('refuses folder_rules_unseeded when the epoch holds a raw-SQL gap, which may have written a rule, and the report says why', async () => {
    const { answers, report, markdown } = await replay([gap('executeRaw', 'raw')]);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain('folder_rules_unseeded');
    expect(report.coverage).toBe('incomplete');
    expect(markdown).toContain('folder_rules_unseeded');
    expect(markdown).toContain('uncompared');
  }, 60_000);

  withAddon('refuses for any other gap too (a reserved connection, a call with a function argument)', async () => {
    for (const record of [gap('withReservedConnection', 'raw'), gap('someMember', 'function_arg')]) {
      const { answers } = await replay([record]);
      expect(answers).toHaveLength(1);
      expect(answers[0]).toContain('folder_rules_unseeded');
    }
  }, 60_000);
});
