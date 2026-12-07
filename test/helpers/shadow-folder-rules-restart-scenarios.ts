/**
 * Shared scenarios for test/shadow-folder-rules-restart.test.ts (PGLite) and test/e2e/shadow-folder-rules-restart.test.ts (Postgres): a child
 * the serving process starts asks the primary whether it holds a folder rule or a pending prefix (src/shadow/follower.ts
 * `folderRulesAtChildStart`), so a rule written while no mark could be written is not forgotten when that process exits.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { folderRulesOf } from '../../src/shadow/child.ts';
import { folderRulesWritten, primaryHoldsFolderRules } from '../../src/shadow/folder-rules-written.ts';
import { openReadSource } from '../../src/shadow/read-pool.ts';
import { writeSeedRecord, type SeedRecord } from '../../src/shadow/seed.ts';
import { fillSeedFixture, seedInto } from './shadow-seed-fixture.ts';
import { SEED, startRig } from './shadow-stable-harness.ts';

const ZERO = { access_rules: 0, access_pending_coverage: 0 };
const ENTITY = 'people/alice-example';
const read = (engine: BrainEngine) => engine.listFactsByEntity('default', ENTITY, { excludePrivate: true });
const RULE = `INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES('default','r1','secret/',ARRAY['member:alice-example'],1)`;

const dirs: string[] = [];
export const cleanScenarioDirs = (): void => { for (const dir of dirs.splice(0)) { try { chmodSync(dir, 0o755); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); } };
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-folder-rules-restart-')); dirs.push(dir); return dir; };

/** A shadow dir with a seed of zero folder-rule counts, and a store seeded from the primary. */
async function seededShadow(primary: BrainEngine, addon: RustAddon, primaryEngine: 'pglite' | 'postgres'): Promise<{ dir: string; storePath: string }> {
  await fillSeedFixture(primary);
  const dir = tmp();
  writeSeedRecord(dir, { ...SEED, primary_engine: primaryEngine, unseeded_gap_rows: ZERO } as unknown as SeedRecord);
  return { dir, storePath: (await seedInto(primary, addon, tmp(), primaryEngine)).storePath };
}

/** The Rust engine as a child opens it on the shadow dir: its folder rules asked at each read. */
async function openChildEngine(addon: RustAddon, dir: string, storePath: string) {
  const e = openRustEngine({ addon, databasePath: storePath, seeded: { folderRules: folderRulesOf(dir, SEED.seed_id) } });
  await e.connect({ engine: 'pglite', database_path: storePath } as never);
  return e;
}

/** The count: none is no, one row in either table is yes, a source that fails is yes. */
export async function expectCountReadsThePrimary(primary: BrainEngine): Promise<void> {
  const reads = openReadSource(primary, { pauseMs: 0 });
  try {
    expect(await primaryHoldsFolderRules(reads)).toBe(false);
    await primary.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
    await primary.executeRaw(RULE);
    expect(await primaryHoldsFolderRules(reads)).toBe(true);
    await primary.executeRaw(`DELETE FROM access_rules`);
    expect(await primaryHoldsFolderRules(reads)).toBe(false);
  } finally { await reads.close(); }
  expect(await primaryHoldsFolderRules(reads)).toBe(true); // a closed source cannot be read
}

/** Zero counts, an unwritable dir, a rule written, the serving process gone, the dir writable, a new process: its child refuses a read with no caller. */
export async function expectRestartedProcessRefuses(primary: BrainEngine, addon: RustAddon, primaryEngine: 'pglite' | 'postgres'): Promise<void> {
  const { dir, storePath } = await seededShadow(primary, addon, primaryEngine);
  const first = await startRig({ primary, dir, unseeded: true, isolatedChild: true });
  try {
    await first.settled();
    chmodSync(dir, 0o555); // no mark can be written
    await primary.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
    await first.engine.executeRaw(RULE);
    await first.attached.follower?.settle();
    expect(folderRulesWritten(dir, SEED.seed_id)).toBe(false);
  } finally { first.cleanup(true); } // the serving process exits
  chmodSync(dir, 0o755);
  expect(folderRulesWritten(dir, SEED.seed_id)).toBe(false); // nothing on disk to find
  const second = await startRig({ primary, dir, unseeded: true, isolatedChild: true });
  const rust = await openChildEngine(addon, dir, storePath);
  try {
    second.rust.listFactsByEntity = (...args: unknown[]) => (rust.listFactsByEntity as (...a: unknown[]) => unknown)(...args);
    await read(second.engine);
    const [row] = await second.finish(1);
    expect(row).toMatchObject({ op: 'listFactsByEntity', outcome: 'capability_missing', reason: expect.stringMatching(/folder_rules_unseeded/) });
  } finally { await rust.disconnect().catch(() => undefined); second.cleanup(); }
}

/** No folder rule row: the child is told nothing but that it may serve, and serves. */
export async function expectNoRowsServes(primary: BrainEngine, addon: RustAddon, primaryEngine: 'pglite' | 'postgres'): Promise<void> {
  const { dir, storePath } = await seededShadow(primary, addon, primaryEngine);
  const rig = await startRig({ primary, dir, unseeded: true, isolatedChild: true });
  const sent: string[] = [];
  const supervisor = rig.attached.supervisor;
  const send = supervisor.send.bind(supervisor);
  supervisor.send = (line: string, token?: number) => { sent.push(line); return send(line, token); };
  const rust = await openChildEngine(addon, dir, storePath);
  try {
    rig.rust.listFactsByEntity = (...args: unknown[]) => (rust.listFactsByEntity as (...a: unknown[]) => unknown)(...args);
    await read(rig.engine);
    const [row] = await rig.finish(1);
    expect(row).toMatchObject({ op: 'listFactsByEntity', outcome: 'match' });
    expect(sent.filter((l) => l.includes('"folder_rules"'))).toEqual([]);
    expect(sent.some((l) => l.includes('"folder_rules_clear"'))).toBe(true);
    expect(folderRulesWritten(dir, SEED.seed_id)).toBe(false);
  } finally { await rust.disconnect().catch(() => undefined); rig.cleanup(); }
}
