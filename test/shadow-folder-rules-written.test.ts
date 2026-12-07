/**
 * The seeded Rust store holds none of the primary's folder rules, so a read with no caller record refuses (`folder_rules_unseeded`)
 * while the brain holds any: the seed's gap counts on access_rules and access_pending_coverage say whether it did, and a write to
 * either table after the seed must say so again, because the store never sees it. The serving process's follower sees the write and
 * tells its child (`folder_rules`); the child marks its engine and leaves a mark in the shadow directory, which every other child
 * of the shadow reads. A reseed counts afresh.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "a brain that gains a folder rule after its seed is not judged as one with none".
 * (2) Fails when the child opens its engine without the seed's counts (every callerless read refuses, or none does), when a
 * missing or unreadable count reads as zero, when the follower does not send the line for a write naming either table (or sends
 * it for any write), when a refused line is never sent again, or when the mark outlives the seed it was made under.
 * (3) The engine's own refusal is pinned in test/rust-engine-private-reads.test.ts; this file pins what carries it there.
 * (4) No production seam beyond the exported `folderRulesOf`: a PGLite primary, a recording send and the stable-rerun rig. PGLite only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { folderRulesOf } from '../src/shadow/child.ts';
import { folderRulesWritten, noteFolderRulesWritten } from '../src/shadow/folder-rules-written.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { SEED, startRig } from './helpers/shadow-stable-harness.ts';

let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); });

const dirs: string[] = [];
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-folder-rules-written-')); dirs.push(dir); return dir; };
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const seedWith = (dir: string, gaps: Record<string, unknown> | undefined, seedId = 'seed-1'): void => {
  writeSeedRecord(dir, { ...SEED, seed_id: seedId, unseeded_gap_rows: gaps } as unknown as SeedRecord);
};

describe('the child opens the seeded engine with the seed\'s counts', () => {
  test('(a) a count above zero on either table, (b) a missing, unreadable or foreign count, and no record, hold folder rules', () => {
    for (const gaps of [{ access_rules: 1, access_pending_coverage: 0 }, { access_rules: 0, access_pending_coverage: 3 }, { access_rules: 0 }, { access_pending_coverage: 0 }, {}, undefined]) {
      const dir = tmp();
      seedWith(dir, gaps as Record<string, unknown> | undefined);
      expect(folderRulesOf(dir, 'seed-1')()).toBe(true);
    }
    const noRecord = tmp();
    expect(folderRulesOf(noRecord, 'seed-1')()).toBe(true);
    expect(folderRulesOf(noRecord, null)()).toBe(true);
    const unreadable = tmp();
    writeFileSync(join(unreadable, 'seed.json'), '{ not json');
    expect(folderRulesOf(unreadable, 'seed-1')()).toBe(true);
    const other = tmp();
    seedWith(other, { access_rules: 0, access_pending_coverage: 0 }, 'seed-2'); // a reseed replaced the seed this child opened under
    expect(folderRulesOf(other, 'seed-1')()).toBe(true);
  });

  test('(c) counts of zero on both tables hold none, until a write is marked under that seed (d); another seed\'s mark says nothing', () => {
    const dir = tmp();
    seedWith(dir, { access_rules: 0, access_pending_coverage: 0 });
    const held = folderRulesOf(dir, 'seed-1');
    expect(held()).toBe(false);
    expect(noteFolderRulesWritten(dir, 'seed-0')).toBe(true);
    expect(held()).toBe(false);
    expect(noteFolderRulesWritten(dir, 'seed-1')).toBe(true);
    expect(held()).toBe(true);
    expect(folderRulesWritten(dir, 'seed-1')).toBe(true);
    expect(folderRulesWritten(dir, 'seed-2')).toBe(false);
    writeFileSync(join(dir, 'folder-rules-written.json'), 'garbled');
    expect(folderRulesWritten(dir, 'seed-2')).toBe(true); // a mark that cannot be read is not proof of none
  });
});

describe('the follower tells the child when a write may have changed the folder rules', () => {
  const PLAN = { relations: [{ relation: 'config', key: ['key'] }], carried: [], not_copied: [], gap_columns: [] };
  function follower(accept: () => boolean = () => true) {
    const sent: Array<Record<string, unknown>> = [];
    const reads = openReadSource(primary, { pauseMs: 0 });
    const rpc = async (method: string) => (method === 'seedPlan' ? PLAN : {});
    const f = new ShadowFollower({ reads, rpc: rpc as never, send: (line) => { const message = JSON.parse(line) as Record<string, unknown>; if (message.t === 'folder_rules' && !accept()) return false; sent.push(message); return true; } });
    const count = () => sent.filter((m) => m.t === 'folder_rules').length;
    return { f, sent, count, end: () => reads.close() };
  }
  const batch = (seq: number, items: unknown[]) => ({ seq, committed_at: Date.now(), items: items as never });

  test('a write naming access_rules or access_pending_coverage, rows or whole, and one nothing describes, send the line', async () => {
    for (const item of [
      { kind: 'relation', relation: 'access_rules', reason: 'raw_sql' },
      { kind: 'rows', relation: 'access_pending_coverage', selector: { source_id: 'default' }, before_keys: null },
      { kind: 'invalid', reason: 'unmapped_write:someMember' },
    ]) {
      const r = follower();
      try { r.f.publish(batch(1, [item])); await r.f.settle(); expect(r.count()).toBe(1); } finally { r.end(); }
    }
  });

  test('a write to another table does not', async () => {
    const r = follower();
    try {
      r.f.publish(batch(1, [{ kind: 'relation', relation: 'config', reason: 'raw_sql' }, { kind: 'relation', relation: 'access_members', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.count()).toBe(0);
    } finally { r.end(); }
  });

  test('a line the child did not accept is sent again with the next batch, and once accepted not again', async () => {
    let open = false;
    const r = follower(() => open);
    try {
      r.f.publish(batch(1, [{ kind: 'relation', relation: 'access_rules', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.count()).toBe(0);
      open = true;
      r.f.publish(batch(2, [{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.count()).toBe(1);
      r.f.publish(batch(3, [{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.count()).toBe(1);
    } finally { r.end(); }
  });
});

describe('a rule written through the serving process reaches the child and its store', () => {
  test('(d) the primary gains an access rule after the seed: the child marks its engine and the shadow directory', async () => {
    const rig = await startRig({ primary });
    try {
      let noted = 0;
      rig.rust.noteFolderRules = () => { noted++; };
      await rig.settled();
      expect(folderRulesWritten(rig.dir, SEED.seed_id)).toBe(false);
      await primary.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
      await rig.engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES('default','r1','secret/',ARRAY['member:alice-example'],1)`);
      for (let i = 0; i < 200 && (noted === 0 || !folderRulesWritten(rig.dir, SEED.seed_id)); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(noted).toBeGreaterThan(0);
      expect(folderRulesWritten(rig.dir, SEED.seed_id)).toBe(true);
    } finally { rig.cleanup(); }
  }, 30_000);
});
