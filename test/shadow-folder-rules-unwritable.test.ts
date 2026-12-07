/**
 * A folder-rules mark that cannot be written fails closed. The mark (folder-rules-written.ts) is the only thing on disk that tells a child
 * that started after a rule write about it; when the directory takes no file, the follower and the child hold the write in memory, and a
 * child that starts later, with the directory writable again, would find no mark and serve what a folder rule restricts. So: a child whose
 * directory does not take a mark when its engine opens holds folder rules for its life; the child holds them for the rest of its run once it
 * was told of a write, whether or not it could write the mark (a takeover's engine included); the follower tells each child it starts
 * while the mark is unwritten, before any read line, and tries the mark again by itself until the directory takes it.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "a rule write whose mark could not be written is not forgotten by the child that starts next".
 * (2) Fails when an engine opens on an unwritable directory with no rules held, when a line the child could not mark is forgotten by the engine
 * its run opens next, when a restarted child is not told, or when an unwritten mark waits for the next write.
 * (3) The mark's other cases are pinned in test/shadow-folder-rules-written.test.ts.
 * (4) No production seam beyond the exported `folderRulesOf` and `noteFolderRules`: a chmod'ed directory (these tests run as a user that
 * the mode binds), a PGLite primary, a recording send and the stable-rerun rig. PGLite only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as child from '../src/shadow/child.ts';
import { folderRulesWritten } from '../src/shadow/folder-rules-written.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { SEED, startRig, until } from './helpers/shadow-stable-harness.ts';

let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); });

const dirs: string[] = [];
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-folder-rules-unwritable-')); dirs.push(dir); return dir; };
afterAll(() => { for (const dir of dirs) { try { chmodSync(dir, 0o755); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); } });

const ZERO = { access_rules: 0, access_pending_coverage: 0 };
const seeded = (dir: string): void => { writeSeedRecord(dir, { ...SEED, unseeded_gap_rows: ZERO } as unknown as SeedRecord); };
const lock = (dir: string): void => chmodSync(dir, 0o555);
const unlock = (dir: string): void => chmodSync(dir, 0o755);
type NoteFolderRules = (dir: string, seedId: string | null, engine: () => null, run?: object) => void;
const noteFolderRules = (): NoteFolderRules => (child as unknown as { noteFolderRules: NoteFolderRules }).noteFolderRules;

describe('a child whose directory takes no mark holds folder rules', () => {
  test('an engine that opens on an unwritable directory holds them for its life, even when the directory takes files again', () => {
    const dir = tmp();
    seeded(dir);
    expect(child.folderRulesOf(dir, SEED.seed_id)()).toBe(false); // a writable directory and counts of zero: none held
    lock(dir);
    const held = child.folderRulesOf(dir, SEED.seed_id);
    expect(held()).toBe(true);
    unlock(dir);
    expect(held()).toBe(true); // a mark it could not take is not on disk now: this engine does not forget it
    expect(child.folderRulesOf(dir, SEED.seed_id)()).toBe(false); // an engine that opens on a writable directory sees what is there: nothing
  });

  test('a line the child could not mark is held by the run: the engine its takeover opens holds folder rules too', () => {
    const dir = tmp();
    seeded(dir);
    const run = {};
    expect(child.folderRulesOf(dir, SEED.seed_id, run)()).toBe(false);
    lock(dir);
    noteFolderRules()(dir, SEED.seed_id, () => null, run); // the line arrives; the mark cannot be written
    unlock(dir);
    expect(folderRulesWritten(dir, SEED.seed_id)).toBe(false); // nothing on disk
    expect(child.folderRulesOf(dir, SEED.seed_id, run)()).toBe(true); // the engine the run opens next
    expect(child.folderRulesOf(dir, SEED.seed_id, {})()).toBe(false); // another run was told nothing
  });
});

describe('the follower does not leave an unwritten mark to the next write', () => {
  const PLAN = { relations: [{ relation: 'config', key: ['key'] }], carried: [], not_copied: [], gap_columns: [] };
  const rule = { kind: 'relation', relation: 'access_rules', reason: 'raw_sql' };
  function follower(mark: () => boolean) {
    const lines: string[] = [];
    const reads = openReadSource(primary, { pauseMs: 0 });
    const rpc = async (method: string) => (method === 'seedPlan' ? PLAN : {});
    const f = new ShadowFollower({
      reads, rpc: rpc as never, markFolderRules: mark, markRetryMs: 20,
      send: (line) => { if (JSON.parse(line).t === 'folder_rules') lines.push(line); return true; },
    });
    return { f, lines, end: () => { f.close(); return reads.close(); } };
  }

  test('a mark that fails is tried again on its own until the directory takes it, then no more', async () => {
    let writable = false;
    let tries = 0;
    const r = follower(() => { tries++; return writable; });
    try {
      r.f.publish({ seq: 1, committed_at: Date.now(), items: [rule] as never });
      await r.f.settle();
      const first = tries;
      expect(first).toBeGreaterThan(0);
      writable = true;
      await until(() => tries > first, 2_000);
      const done = tries;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tries).toBe(done); // marked: no more tries
    } finally { await r.end(); }
  });

  test('a child started while the mark is unwritten is told first; once it is written a started child is told nothing', async () => {
    let writable = false;
    const r = follower(() => writable);
    try {
      r.f.publish({ seq: 1, committed_at: Date.now(), items: [rule] as never });
      await r.f.settle();
      r.lines.length = 0;
      r.f.folderRulesAtChildStart();
      expect(r.lines).toHaveLength(1);
      writable = true;
      r.f.folderRulesAtChildStart(); // the mark is written and the line sent: done
      r.lines.length = 0;
      r.f.folderRulesAtChildStart();
      expect(r.lines).toHaveLength(0);
    } finally { await r.end(); }
  });
});

describe('a child restarted after a mark that could not be written is told of the write', () => {
  test('the restarted child hears it first, with the directory writable again and no mark on disk', async () => {
    const rig = await startRig({ primary });
    try {
      seeded(rig.dir);
      await rig.settled();
      let noted = 0;
      rig.rust.noteFolderRules = () => { noted++; };
      lock(rig.dir);
      await primary.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
      await rig.engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES('default','r1','secret/',ARRAY['member:alice-example'],1)`);
      await until(() => noted === 1);
      expect(folderRulesWritten(rig.dir, SEED.seed_id)).toBe(false); // neither the follower nor the child could write it
      rig.killChild();
      unlock(rig.dir);
      await rig.settled(); // the supervisor starts a new child, which is told before anything else it is asked
      expect(noted).toBeGreaterThanOrEqual(2); // told again at start, by the retry and by the count; a repeat is harmless
    } finally { unlock(rig.dir); rig.cleanup(); }
  }, 30_000);
});
