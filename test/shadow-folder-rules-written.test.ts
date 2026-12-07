/**
 * The seeded Rust store holds none of the primary's folder rules, so a read with no caller record refuses (`folder_rules_unseeded`)
 * while the brain holds any: the seed's gap counts on access_rules and access_pending_coverage say whether it did, and a write to
 * either table after the seed must say so again, because the store never sees it. The serving process's follower sees the write and
 * tells its child (`folder_rules`); the child marks its engine and leaves a mark in the shadow directory, which every other child
 * of the shadow reads. A reseed counts afresh.
 *
 * The mark is durable before anything is sent: the follower writes it when it captures the write (before the primary call runs, for a
 * planned write), so a child killed between the capture and the send, or between receiving the line and writing its own mark, is
 * replaced by one that still refuses. A seed that was not made for follow (no digests) has no follower to tell any child, so it
 * counts as holding rules. A mark made under an earlier seed still counts when it was made after this seed began (a write racing a reseed).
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
    expect(noteFolderRulesWritten(dir, 'seed-0', Date.parse(SEED.started_at) - 1)).toBe(true); // made before this seed began: the seed's counts include it
    expect(held()).toBe(false);
    expect(noteFolderRulesWritten(dir, 'seed-1')).toBe(true);
    expect(held()).toBe(true);
    expect(folderRulesWritten(dir, 'seed-1')).toBe(true);
    expect(folderRulesWritten(dir, 'seed-2')).toBe(false);
    expect(folderRulesWritten(dir, 'seed-2', SEED.started_at)).toBe(true); // made under seed-1, after seed-2 began: its counts may not include it
    expect(folderRulesWritten(dir, 'seed-2', new Date(Date.now() + 60_000).toISOString())).toBe(false);
    writeFileSync(join(dir, 'folder-rules-written.json'), 'garbled');
    expect(folderRulesWritten(dir, 'seed-2')).toBe(true); // a mark that cannot be read is not proof of none
  });
});

describe('a child that starts with no proof that no rule write is pending holds folder rules', () => {
  test('a seed made without follow (no digests) has no follower to tell the child: it holds rules whatever its counts say', () => {
    const dir = tmp();
    writeSeedRecord(dir, { ...SEED, seed_id: 'seed-1', digests: undefined, unseeded_gap_rows: { access_rules: 0, access_pending_coverage: 0 } } as unknown as SeedRecord);
    expect(folderRulesOf(dir, 'seed-1')()).toBe(true);
    seedWith(dir, { access_rules: 0, access_pending_coverage: 0 });
    expect(folderRulesOf(dir, 'seed-1')()).toBe(false);
  });

  test('a mark made under an earlier seed counts when it was made after the current seed began', () => {
    const dir = tmp();
    seedWith(dir, { access_rules: 0, access_pending_coverage: 0 }, 'seed-2');
    const held = folderRulesOf(dir, 'seed-2');
    expect(noteFolderRulesWritten(dir, 'seed-1', Date.parse(SEED.started_at) - 1)).toBe(true);
    expect(held()).toBe(false);
    expect(noteFolderRulesWritten(dir, 'seed-1', Date.parse(SEED.started_at) + 1)).toBe(true);
    expect(held()).toBe(true);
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

describe('the follower makes the mark durable before it sends the line', () => {
  const PLAN = { relations: [{ relation: 'config', key: ['key'] }], carried: [], not_copied: [], gap_columns: [] };
  const batch = (seq: number, items: unknown[]) => ({ seq, committed_at: Date.now(), items: items as never });
  const rule = { kind: 'relation', relation: 'access_rules', reason: 'raw_sql' };
  function follower(mark: () => boolean, accept: () => boolean = () => true) {
    const events: string[] = [];
    const reads = openReadSource(primary, { pauseMs: 0 });
    const rpc = async (method: string) => (method === 'seedPlan' ? PLAN : {});
    const f = new ShadowFollower({
      reads, rpc: rpc as never,
      markFolderRules: () => { const ok = mark(); events.push(ok ? 'mark' : 'mark_failed'); return ok; },
      send: (line) => { const message = JSON.parse(line) as Record<string, unknown>; if (message.t !== 'folder_rules') return true; if (!accept()) { events.push('refused'); return false; } events.push('line'); return true; },
    });
    return { f, events, end: () => reads.close() };
  }

  test('a planned write (before its call runs) and a published one are marked first, then told', async () => {
    const r = follower(() => true);
    try {
      const fill = r.f.pend([rule as never]); // the write is about to run: nothing has committed
      expect(r.events).toEqual(['mark', 'line']);
      fill([], Date.now());
      r.f.publish(batch(2, [rule]));
      await r.f.settle();
      expect(r.events[0]).toBe('mark');
    } finally { r.end(); }
  });

  test('a child that is gone when the write is captured still finds the mark: it is made whether or not the line is accepted', async () => {
    const r = follower(() => true, () => false);
    try {
      r.f.publish(batch(1, [rule]));
      await r.f.settle();
      expect(r.events).toContain('mark');
      expect(r.events).not.toContain('line');
    } finally { r.end(); }
  });

  test('a mark that could not be written is tried again with the next batch, even when the line was accepted', async () => {
    let writable = false;
    const r = follower(() => writable);
    try {
      r.f.publish(batch(1, [rule]));
      await r.f.settle();
      expect(r.events.filter((e) => e === 'mark')).toHaveLength(0);
      expect(r.events).toContain('mark_failed');
      writable = true;
      r.f.publish(batch(2, [{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.events.filter((e) => e === 'mark')).toHaveLength(1);
      const marked = r.events.length;
      r.f.publish(batch(3, [{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.events).toHaveLength(marked); // done: nothing more is written or sent
    } finally { r.end(); }
  });

  test('a write to another table writes no mark', async () => {
    const r = follower(() => true);
    try {
      r.f.publish(batch(1, [{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]));
      await r.f.settle();
      expect(r.events).toEqual([]);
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

  const ZERO = { access_rules: 0, access_pending_coverage: 0 };
  const addRule = async (rig: Awaited<ReturnType<typeof startRig>>): Promise<void> => {
    await primary.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
    await rig.engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES('default','r1','secret/',ARRAY['member:alice-example'],1)`);
  };

  test('(e) the child dies between the capture and the send: the child that starts next still holds folder rules', async () => {
    const rig = await startRig({ primary });
    try {
      writeSeedRecord(rig.dir, { ...SEED, unseeded_gap_rows: ZERO } as unknown as SeedRecord);
      await rig.settled();
      expect(folderRulesOf(rig.dir, SEED.seed_id)()).toBe(false);
      // The child is gone when the follower sends: the supervisor takes no line for it.
      const supervisor = rig.attached.supervisor;
      const send = supervisor.send.bind(supervisor);
      supervisor.send = (line: string) => (line.includes('"folder_rules"') ? false : send(line));
      await addRule(rig);
      await rig.attached.follower?.settle();
      rig.killChild();
      expect(folderRulesOf(rig.dir, SEED.seed_id)()).toBe(true); // what the restarted child asks at each served read
    } finally { rig.cleanup(); }
  }, 30_000);

  test('(e) the child dies after it read the line and before it wrote its own mark: the child that starts next still holds folder rules', async () => {
    const rig = await startRig({ primary });
    try {
      writeSeedRecord(rig.dir, { ...SEED, unseeded_gap_rows: ZERO } as unknown as SeedRecord);
      await rig.settled();
      // The line goes into the pipe (accepted), but the child never acts on it: its input is cut first.
      const supervisor = rig.attached.supervisor;
      const send = supervisor.send.bind(supervisor);
      supervisor.send = (line: string) => { if (line.includes('"folder_rules"')) return true; return send(line); };
      await addRule(rig);
      await rig.attached.follower?.settle();
      rig.killChild();
      expect(folderRulesOf(rig.dir, SEED.seed_id)()).toBe(true);
    } finally { rig.cleanup(); }
  }, 30_000);
});
