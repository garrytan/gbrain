/**
 * A dropped privacy closure never lets a shadow read compare as a match.
 *
 * When one batch invalidates the whole owner-only marks table, the follower sends one closure mark (`closeMarks`, follower.ts)
 * as an ordinary apply line; until a complete pass removes it the store hides every page, fact, take and timeline entry. That
 * line can be lost two ways: the sender refuses it (`send` returns false, recorded `apply_shed`), or the child already holds
 * FOLLOW_CHILD_QUEUE_BOUND applies and drops it (`child_queue_full`). A third case loses the invalid-watermark line too, so the
 * child is told nothing. Neither path retries the closure.
 *
 * Authoring gate (docs/TESTING.md): (1) protects: with the closure lost, no shadow read of a row the primary hides from the
 * caller is ever written to the evidence ledger as a match, whether or not the child has learned that the watermark is invalid;
 * the rows the unprotected store returns are judged by the primary's own policy (`privacy_diverged`) and mirroring then stops,
 * so every later read is refused. (2) fails when the child compares such a read as a match or as stale, or keeps comparing after
 * the divergence. (3) the control case proves the closure itself hides the same rows, so the drops are not vacuous.
 * (4) real seams: the real follower, supervisor, shadow child and Rust store (the addon `bun run rust:build` writes), a PGLite
 * primary with a held owner-only flag and a mark; only the supervisor's `send` is made to refuse, and the follow store's apply
 * call is held shut to fill the child's queue.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { FOLLOW_CHILD_QUEUE_BOUND, type FollowStore } from '../src/shadow/follow-child.ts';
import { readFollowerFile } from '../src/shadow/follow-status.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture, seedInto } from './helpers/shadow-seed-fixture.ts';
import { batch, gate, sleep, startRig, until } from './helpers/shadow-stable-harness.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = HAVE_ADDON ? test : test.skip;

/** A caller that is not the owner, so the primary's owner-only test applies to every read it makes. */
const OUTSIDER = { identity: ['member:outsider-example'], owner: false, hidePrivate: true, restricted: false };
const ALICE = 'people/alice-example';
const CLOSURE_LINE = '"shadow_closure"';

let primary: PGLiteEngine;
let addon: RustAddon;
const dirs: string[] = [];
beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
  if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
}, 120_000);
afterAll(async () => { await primary.disconnect(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => { await resetPgliteState(primary); });

type Read = (e: BrainEngine) => Promise<unknown>;
/** The shadow reads of the private rows: a page list and one page by slug. */
const READS: Record<string, Read> = {
  listPages: (e) => e.listPages({ limit: 100, excludePrivate: true }),
  getPage: (e) => e.getPage(ALICE, { excludePrivate: true }),
};
const asOutsider = <T>(fn: () => Promise<T>): Promise<T> => withCallerAccess(OUTSIDER as never, fn);

/** What the drop does to the lines the follower sends once the marks batch is published. */
type Drop = 'closure_not_sent' | 'every_line_not_sent' | 'child_queue_full' | 'none';

async function scene(drop: Drop) {
  const heartbeatMs = drop === 'child_queue_full' ? 25 : 60_000; // a full queue shows in the child's own file at its next beat; the other drops keep the child's window open
  await fillSeedFixture(primary);
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-closure-drop-'));
  dirs.push(dir);
  const { record, storePath } = await seedInto(primary, addon, dir, 'pglite');
  const rust = openRustEngine({ addon, databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
  // The child's follow store, with its apply call held shut on demand so applies pile up in the child's queue.
  const hold = { gate: null as ReturnType<typeof gate> | null, applies: 0 };
  const engine = new Proxy(rust as object, {
    get: (target, prop, receiver) => {
      if (prop !== 'storeFor') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
      return async (member: string) => {
        const store = await (rust as unknown as { storeFor(m: string): Promise<FollowStore> }).storeFor(member);
        return new Proxy(store, { get: (s, p) => {
          const v = Reflect.get(s, p, s) as unknown;
          if (p !== 'replaceRelationRows' || typeof v !== 'function') return typeof v === 'function' ? v.bind(s) : v;
          return async (...args: unknown[]) => { hold.applies++; if (hold.gate) await hold.gate.wait; return (v as (...a: unknown[]) => unknown).apply(s, args); };
        } });
      };
    },
  });
  const rig = await startRig({ primary, dir, child: { openEngine: () => engine as never, heartbeatMs } });
  writeSeedRecord(dir, record); // the rig wrote its own seed record; the store was filled under this one
  rig.attached.reconciler?.stop(); // no repair pass runs under the assertions
  await rig.settled();
  expect((await rig.attached.supervisor.request<{ valid: boolean }>('state')).valid).toBe(true);
  const supervisor = rig.attached.supervisor;
  const follower = rig.attached.follower!;
  const lines: string[] = []; // every line the follower tried to send, and those the supervisor accepted
  const delivered: string[] = [];
  const realSend = supervisor.send.bind(supervisor);
  supervisor.send = (line: string, token?: number) => {
    lines.push(line);
    const followLine = line.startsWith('{"t":"apply"') || line.startsWith('{"t":"watermark"');
    if (drop === 'every_line_not_sent' && followLine) return false;
    if (drop === 'closure_not_sent' && line.includes(CLOSURE_LINE)) return false;
    const accepted = realSend(line, token);
    if (accepted) delivered.push(line);
    return accepted;
  };
  const filled = (): void => { // a full queue: the child holds one apply the gate keeps open and FOLLOW_CHILD_QUEUE_BOUND - 1 behind it
    hold.gate = gate();
    for (let i = 0; i < FOLLOW_CHILD_QUEUE_BOUND; i++) realSend(`${JSON.stringify({ t: 'apply', seq: 0, committed_at: Date.now(), relation: 'config', generation: 1, keys: [], rows: [], digests: [], sample: false, queued: 0, held_from: null })}\n`);
  };
  /** The primary marks a page owner-only (held flag and mark) and names the whole marks table in one batch. */
  const markAndClose = async (): Promise<void> => {
    const id = Number((await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [ALICE]))[0]!.id);
    await primary.executeRaw(`SELECT gbrain_owner_only_hold()`);
    await primary.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', $1)`, [String(id)]);
    // The follower asks the child for the seed plan once, behind the child's queue: ask now, while the queue is still open.
    await (follower as unknown as { plan(): Promise<unknown> }).plan();
    if (drop === 'child_queue_full') { filled(); await until(() => hold.applies > 0); }
    follower.publish(batch(1, [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }]));
    await follower.settle();
    await sleep(250); // the primary's freshness token the sample is held to is renewed after the marks were written
    await rig.attached.lsnWatch.ready();
  };
  const applies = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((m) => m.t === 'apply' && m.relation === 'owner_only_marks');
  return { dir, rig, rust: rust as unknown as BrainEngine, hold, lines, delivered, follower, markAndClose, applies, end: async () => { hold.gate?.open(); rig.cleanup(); await rust.disconnect(); } };
}

describe('a lost privacy closure and the shadow reads of the rows it protects', () => {
  withAddon('control: a delivered closure hides every row from the shadow store, so the read compares against nothing private', async () => {
    const s = await scene('none');
    try {
      await s.markAndClose();
      await s.rig.settled().catch(() => undefined);
      expect(s.applies().length).toBe(1);
      expect(await asOutsider(() => s.rust.listPages({ limit: 100, excludePrivate: true }))).toEqual([]);
    } finally { await s.end(); }
  }, 120_000);

  /**
   * What the child and the serving process believe once the closure is lost. A line that never arrived leaves the child
   * unaware (`every_line_not_sent`: the invalid watermark itself was shed, so its watermark is still valid and only the
   * serving process knows); otherwise the child's watermark is already invalid and its barrier refuses every rerun.
   */
  async function expectWhatEachSideKnows(s: Awaited<ReturnType<typeof scene>>, drop: Drop): Promise<void> {
    const request = s.rig.attached.supervisor.request.bind(s.rig.attached.supervisor);
    if (drop === 'closure_not_sent') {
      expect((await request<{ valid: boolean }>('state')).valid).toBe(false);
      await expect(request('barrier')).rejects.toMatchObject({ code: 'watermark_invalid' });
      expect(s.follower.blocked()).toBe('apply_shed');
    } else if (drop === 'every_line_not_sent') {
      expect(s.delivered.filter((l) => l.startsWith('{"t":"apply"') || l.startsWith('{"t":"watermark"'))).toEqual([]); // the window: the child was sent no follow line at all
      expect(s.follower.blocked()).toBe('relation_dirty_shed'); // the serving process refuses every rerun (checks.ts `invalidation_pending`)
    } else {
      // The queue is still full: the child's own file already says the watermark is invalid, from the drop itself.
      await until(() => readFollowerFile(s.dir)?.watermark.invalidated_reason === 'child_queue_full', 8_000);
      expect(readFollowerFile(s.dir)?.watermark.valid).toBe(false);
      expect(s.follower.blocked()).toBeNull(); // the follower delivered the line: only the child lost it
    }
  }

  for (const drop of ['closure_not_sent', 'every_line_not_sent', 'child_queue_full'] as const) {
    for (const [name, read] of Object.entries(READS)) {
      withAddon(`${drop}: ${name} of the private rows is never written as a match, and mirroring stops at the first divergence`, async () => {
        const s = await scene(drop);
        try {
          await s.markAndClose();
          // The closure never reached the store: the unprotected store answers the outsider with the rows the primary hides.
          const unprotected = await asOutsider(() => read(s.rust));
          expect(JSON.stringify(unprotected).toLowerCase()).toContain('alice');
          expect(await asOutsider(() => read(primary))).not.toEqual(unprotected);
          expect(s.applies().length).toBe(1); // the closure was sent once and never again
          await expectWhatEachSideKnows(s, drop);
          // Two reads, so the second shows a read after the divergence is refused.
          await asOutsider(() => read(s.rig.engine));
          await sleep(50);
          await asOutsider(() => read(s.rig.engine));
          await until(() => s.rig.rows().length >= 1, 8_000);
          s.hold.gate?.open();
          const rows = await s.rig.finish(1);
          expect(rows.filter((r) => r.outcome === 'match')).toEqual([]);
          expect(rows.map((r) => ({ op: r.op, outcome: r.outcome, reason: r.reason }))).toEqual([{ op: name, outcome: 'privacy_diverged', reason: 'row_not_readable_by_caller' }]);
          expect(s.rig.stoppedBy).toBe('privacy_diverged');
          // Until a complete pass the child's coverage stays invalid (by the follower's line, the child's own drop, or the lost-write line it reads next).
          expect(readFollowerFile(s.dir)?.watermark.valid).toBe(false);
        } finally { await s.end(); }
      }, 120_000);
    }
  }
});
