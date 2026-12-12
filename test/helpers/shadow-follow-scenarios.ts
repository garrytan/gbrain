/**
 * The follow, reconcile, fingerprint, allocator and status scenarios shared by test/shadow-follow.test.ts (PGLite)
 * and test/e2e/shadow-follow.test.ts (Postgres). Each runs on a seeded store with the real follower, follow child
 * and reconciler (test/helpers/follow-rig.ts) and the real Rust addon.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { lstatSync, rmSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import type { RustStore } from '../../src/core/rust-engine/store.ts';
import { FollowChild } from '../../src/shadow/follow-child.ts';
import * as fingerprints from '../../src/shadow/fingerprints.ts';
import * as followStatus from '../../src/shadow/follow-status.ts';
import { buildFollowStatus, readFollowerFile, readPasses } from '../../src/shadow/follow-status.ts';
import { rowDigest, sortKey } from '../../src/shadow/follow-digest.ts';
import { nextGeneration } from '../../src/shadow/follower.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../../src/shadow/state.ts';
import { openReadSource } from '../../src/shadow/read-pool.ts';
import { fullPassDue, Reconciler } from '../../src/shadow/reconcile.ts';
import { planAsWrittenSource } from '../../src/shadow/writer-coverage.ts';
import { openFollowRig, type FollowRig } from './follow-rig.ts';
import { snapshotPersistence, snapshotTree } from './primary-snapshot.ts';
import { linkEntityIdentity } from '../../src/core/entity-identity.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';

export interface FollowScenarioContext {
  primary: () => BrainEngine;
  addon: () => RustAddon;
  kind: 'pglite' | 'postgres';
  tempDir: () => string;
}

const STATE = { enabled: true, sample_rate: 0.1 } as unknown as ShadowState;
type Snapshot = { tables: Record<string, string[]>; files: Record<string, string> };
const PERSON = (title: string) => ({ type: 'person' as const, title, compiled_truth: `${title} works on widgets.`, timeline: '' });
const tick = () => new Promise((resolve) => setTimeout(resolve, 5)); // a pass restores only what was invalidated before it started
const status = (rig: FollowRig) => { rig.child.tick(); return buildFollowStatus(rig.dir, STATE); };

export function defineFollowScenarios(ctx: FollowScenarioContext): void {
  async function rig(opts: { dirty?: (relation: string) => void; retryMs?: { first: number; max: number } } = {}): Promise<FollowRig> {
    const primary = ctx.primary();
    await fillSeedFixture(primary);
    const r = await openFollowRig(primary, ctx.addon(), ctx.tempDir(), ctx.kind, opts);
    // A fresh epoch starts invalid ("not_reconciled"); the first full pass proves the seed and restores coverage.
    const first = await r.reconciler.run('full');
    expect(first.error).toBeUndefined();
    expect(first.repaired_rows).toBe(0);
    return r;
  }

  describe('follower', () => {
    test('committed writes reach the store, and a delete takes the page and its links with it after a pass for pages', async () => {
      const r = await rig();
      try {
        await r.wrapped.putPage('people/bob-example', PERSON('Bob Example'));
        await r.wrapped.addLink('people/bob-example', 'companies/acme-example', 'works at', 'works_at');
        await r.wrapped.deletePage('people/alice-example');
        await r.settle();
        expect((await r.rust.getPage('people/bob-example'))?.title).toBe('Bob Example');
        expect((await r.rust.getLinks('people/bob-example')).map((l) => l.to_slug)).toEqual(['companies/acme-example']);
        // A delete is relation-level (naming the rows it removed would need a read before the write, which would delay it): so are the page,
        // its tags and the link pair state a link write refreshes. Deleting a page
        // clears stores by slug that no key names: those relations are dirty until a pass for them.
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        await tick();
        const dirty = await r.reconciler.run('dirty', ['pages', 'tags', 'link_relationships', 'owner_only_marks', 'slug_aliases', 'page_aliases', 'slug_rename_history', 'open_loops']);
        expect(dirty.error).toBeUndefined();
        expect(await r.rust.getPage('people/alice-example')).toBeNull();
        expect(await r.rust.getLinks('people/alice-example')).toEqual([]);
        const s = status(r);
        expect(s.follower.state).toBe('following');
        expect(s.follower.applied_rows).toBeGreaterThan(0);
        // The follower covered everything: the next full pass finds nothing to repair.
        const pass = await r.reconciler.run('full');
        expect(pass.repaired_rows).toBe(0);
        expect(pass.follower_misses).toBe(0);
      } finally { await r.close(); }
    }, 90_000);

    test('a rename also moves a subject-scoped withdrawal, and the watermark waits for a pass over it', async () => {
      const r = await rig();
      try {
        await ctx.primary().executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'people/alice-example', 'hash-1')`);
        await tick();
        expect((await r.reconciler.run('full')).error).toBeUndefined();
        await r.wrapped.updateSlug('people/alice-example', 'people/alice-renamed');
        await r.settle();
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        await tick();
        // Every relation a rename names except the withdrawals (facts and the old slug's page versions are relation-level: no read runs before
        // the write, and after it the old slug names no page): still not covered.
        expect((await r.reconciler.run('dirty', ['slug_aliases', 'slug_rename_history', 'page_aliases', 'owner_only_marks', 'facts', 'page_versions'])).error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        expect((await r.reconciler.run('dirty', ['fact_withdrawals'])).error).toBeUndefined();
        expect(status(r).follower.state).toBe('following');
        const pass = await r.reconciler.run('full');
        expect(pass.repaired_rows).toBe(0);
        expect(pass.follower_misses).toBe(0);
      } finally { await r.close(); }
    }, 90_000);

    test('a typed identity link alone reaches the follower as a change to entity_identities, and a pass for what was reported repairs it', async () => {
      const dirty: string[] = [];
      const r = await rig({ dirty: (relation) => dirty.push(relation) });
      try {
        await r.wrapped.putPage('people/bob-example', PERSON('Bob Example'));
        await r.settle();
        await tick();
        expect((await r.reconciler.run('full')).error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const groupRows = async () => (await r.rpc<{ rows: number }>('relationDigest', { relation: 'entity_identities', lo: null, hi: null })).rows;
        expect(await groupRows()).toBe(0);
        dirty.length = 0;
        // The application's own write, with nothing else in the step: the notification and the repair below come from it alone.
        await linkEntityIdentity(r.wrapped, { entityId: 'person/bob', slug: 'people/bob-example', sourceId: 'default', canonical: true });
        await r.settle();
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        await tick();
        const reported = [...new Set(dirty.splice(0))];
        expect(reported).toContain('entity_identities');
        expect((await r.reconciler.run('dirty', reported)).error).toBeUndefined();
        expect(await groupRows()).toBe(1);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const pass = await r.reconciler.run('full');
        expect(pass.repaired_rows).toBe(0);
        expect(pass.follower_misses).toBe(0);
      } finally { await r.close(); }
    }, 90_000);

    test('link state follows link writes, and entity groups, purge tombstones and tokens follow raw writes after a pass for them', async () => {
      const r = await rig();
      try {
        // The engine refreshes the relationship state of a link pair itself, so the write map names it. That refresh can remove rows, and so can
        // a link removal: naming the rows a write removes would need a read before the write, so both relations are dirty until a pass for them.
        await r.wrapped.removeLink('people/alice-example', 'companies/acme-example', 'works_at');
        await r.wrapped.addLink('people/alice-example', 'companies/acme-example', 'works at again', 'works_at');
        await r.wrapped.putPage('people/bob-example', PERSON('Bob Example'));
        await r.wrapped.addLink('people/bob-example', 'companies/acme-example', 'works at', 'works_at');
        await r.settle();
        const state = await ctx.primary().executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM link_relationships`);
        expect(state[0]!.n).toBe(4);
        await tick();
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        expect((await r.reconciler.run('dirty', ['links', 'link_relationships'])).error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        // A raw write reaches the follower as a relation-level change, which a pass for that relation repairs.
        await linkEntityIdentity(r.wrapped, { entityId: 'person/bob', slug: 'people/bob-example', sourceId: 'default', canonical: true });
        await r.wrapped.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, actor) VALUES ('default', 'world', '*', gbrain_fact_fingerprint('Bob owes Acme money'), 'owner')`);
        await r.wrapped.executeRaw(`INSERT INTO access_tokens (name, token_hash) VALUES ('bob-key', $1)`, [createHash('sha256').update('shadow-follow-token').digest('hex')]);
        await r.settle();
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        await tick();
        const probedAt = status(r).fingerprints.probe.checked_at;
        expect((await r.reconciler.run('dirty', ['entity_identities', 'fact_purges', 'access_tokens'])).error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        // A pass for the purge tombstones runs the fingerprint probe again: its answer depends on them.
        expect(status(r).fingerprints.probe.checked_at).not.toBe(probedAt);
        const pass = await r.reconciler.run('full');
        expect(pass.repaired_rows).toBe(0);
        expect(pass.follower_misses).toBe(0);
        expect(pass.repaired_by_relation).toEqual({});
      } finally { await r.close(); }
    }, 90_000);

    test('a probe that fails in a dirty pass for purge tombstones clears the cached verdict and keeps coverage invalid until a probe succeeds', async () => {
      const r = await rig();
      try {
        expect(status(r).fingerprints.probe.state).toBe('pass');
        await r.wrapped.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, actor) VALUES ('default', 'world', '*', gbrain_fact_fingerprint('Bob owes Acme money'), 'owner')`);
        await r.settle();
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        await tick();
        const failing = spyOn(r.reconciler, 'probe').mockRejectedValueOnce(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
        try {
          const failed = await r.reconciler.run('dirty', ['fact_purges']);
          expect(failed.error).toBe('probe:57014');
        } finally { failing.mockRestore(); }
        // The old passing verdict no longer stands, and the rows are not covered.
        expect(status(r).fingerprints.probe.state).toBe('not_run');
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        // A later pass whose probe succeeds records a fresh verdict and restores coverage: nothing is wedged.
        await tick();
        const again = await r.reconciler.run('dirty', ['fact_purges']);
        expect(again.error).toBeUndefined();
        // The fresh verdict follows the host: a host whose lower() or whitespace rules differ from PGLite's fails it while a tombstone exists.
        const probe = status(r).fingerprints.probe;
        expect(probe.state).toBe(probe.differing_code_points_total > 0 ? 'fail' : 'pass');
        expect(probe.checked_at).not.toBeNull();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a rolled-back transaction changes nothing in the store', async () => {
      const r = await rig();
      try {
        await r.wrapped.transaction(async (tx) => {
          await tx.putPage('people/ghost-example', PERSON('Ghost Example'));
          throw new Error('roll back');
        }).catch(() => undefined);
        await r.settle();
        expect(await r.rust.getPage('people/ghost-example')).toBeNull();
        expect((await r.reconciler.run('full')).repaired_rows).toBe(0);
      } finally { await r.close(); }
    }, 90_000);

    test('an older apply arriving after a newer one changes nothing', async () => {
      const r = await rig();
      try {
        const key = [{ name: 'key', type: 'text', collatable: true, category: 'S', generated: false }];
        const apply = (generation: number, value: string) => r.store.replaceRelationRows(
          r.seedId, 'config', generation, [{ sort: sortKey(key, ['gen_probe']).toString('hex'), key: { key: 'gen_probe' } }],
          [{ key: 'gen_probe', value }], [{ sort: sortKey(key, ['gen_probe']).toString('hex'), digest: rowDigest({ key: 'gen_probe', value }).toString('hex') }]);
        const base = Date.now() * 1000;
        expect((await apply(base + 2, 'new')).upserted).toBe(1);
        expect((await apply(base + 1, 'old')).skipped_older).toBe(1);
        const entries = await r.store.relationEntries(r.seedId, 'config', null, null, 5000);
        expect(entries.some((e) => e.generation === base + 2)).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('unsetConfig of a known key deletes that row from the store by its key: no table recheck, and the next full pass repairs nothing', async () => {
      const dirty: string[] = [];
      const r = await rig({ dirty: (relation) => dirty.push(relation) });
      try {
        await r.wrapped.setConfig('follow_unset_probe', 'v');
        await r.settle();
        expect(await r.rust.getConfig('follow_unset_probe')).toBe('v');
        await r.wrapped.unsetConfig('follow_unset_probe');
        await r.settle();
        expect(dirty).toEqual([]);
        expect(await r.rust.getConfig('follow_unset_probe')).toBeNull();
        await tick();
        const pass = await r.reconciler.run('full');
        expect(pass.error).toBeUndefined();
        expect(pass.repaired_rows).toBe(0);
      } finally { await r.close(); }
    }, 90_000);
  });

  describe('writes inside a transaction (no pre-read)', () => {
    /** Runs the dirty pass the supervisor schedules for the relations the follower and child marked dirty. */
    async function scheduledPass(r: FollowRig, dirtied: string[]) {
      await r.settle();
      await tick();
      const relations = [...new Set(dirtied.splice(0))];
      return r.reconciler.run('dirty', relations);
    }

    test('a tag of a page the same transaction created reaches the store after the scheduled pass', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      try {
        await r.wrapped.transaction(async (tx) => {
          const page = await tx.putPage('people/new-example', PERSON('New Example'));
          await tx.deleteChunks('people/new-example');
          await tx.addPageTagsById(page.id, ['probe-tag']);
        });
        const pass = await scheduledPass(r, dirtied);
        expect(pass.error).toBeUndefined();
        expect(await ctx.primary().getTags('people/new-example')).toEqual(['probe-tag']);
        expect(await r.rust.getTags('people/new-example')).toEqual(['probe-tag']);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const full = await r.reconciler.run('full');
        expect(full.repaired_by_relation).toEqual({});
      } finally { await r.close(); }
    }, 90_000);

    test('a fact a transaction wrote is fingerprint-checked by the pass that repairs it', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      try {
        const before = status(r).fingerprints;
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact: 'Bob likes C++ and .NET, v3.5.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        const pass = await scheduledPass(r, dirtied);
        expect(pass.error).toBeUndefined();
        expect(pass.repaired_by_relation.facts ?? 0).toBeGreaterThanOrEqual(1);
        const s = status(r).fingerprints;
        expect(s.relation_level_fact_writes ?? 0).toBeGreaterThan(before.relation_level_fact_writes ?? 0);
        expect(s.checked_rows).toBeGreaterThan(before.checked_rows);
        expect(s.mismatches).toBe(0);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a fact row reconcile repairs counts a fingerprint mismatch when the store fingerprints it differently', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      try {
        spyOn(r.store, 'factFingerprints').mockImplementation(async (texts: string[]) => texts.map(() => ({ fingerprint: 'differs', fingerprint_v1: 'differs' })) as never);
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact: 'Carol ships widgets weekly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        const pass = await scheduledPass(r, dirtied);
        expect(pass.error).toBeUndefined();
        expect(status(r).fingerprints.mismatches).toBeGreaterThanOrEqual(1);
      } finally { await r.close(); }
    }, 90_000);

    test('a failed fingerprint check of a repaired fact names the error, restores no coverage, and the next full pass repairs and checks it again', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      try {
        const real = r.store.factFingerprints.bind(r.store);
        let refuse = true;
        const asked: string[][] = [];
        // Refuses only the repaired fact, so the probe the dirty pass runs still passes and cannot be what keeps coverage invalid.
        spyOn(r.store, 'factFingerprints').mockImplementation(async (texts: string[]) => {
          if (texts.includes('Dana reviews budgets monthly.')) {
            asked.push(texts);
            if (refuse) throw Object.assign(new Error('refused'), { code: 'store_refused' });
          }
          return real(texts);
        });
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact: 'Dana reviews budgets monthly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        const pass = await scheduledPass(r, dirtied);
        expect(pass.error).toBe('fact_fingerprint:store_refused');
        expect(status(r).fingerprints.checked_rows).toBe(0);
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        // A transient failure: the next full pass finds the interval still different, repairs it and checks the fact again.
        refuse = false;
        await tick();
        const full = await r.reconciler.run('full');
        expect(full.error).toBeUndefined();
        expect(asked.length).toBe(2);
        expect(full.repaired_by_relation.facts ?? 0).toBeGreaterThanOrEqual(1);
        expect(status(r).fingerprints.checked_rows).toBeGreaterThanOrEqual(1);
        expect(status(r).fingerprints.mismatches).toBe(0);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a full pass stopped after a failed fact check leaves the fact for the resumed pass, which repairs and checks it, and a fresh full pass then brings coverage back', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const real = r.store.factFingerprints.bind(r.store);
        let refuse = true;
        const asked: string[][] = [];
        spyOn(r.store, 'factFingerprints').mockImplementation(async (texts: string[]) => {
          if (texts.includes('Erin audits invoices quarterly.')) {
            asked.push(texts);
            if (refuse) throw Object.assign(new Error('refused'), { code: 'store_refused' });
          }
          return real(texts);
        });
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact: 'Erin audits invoices quarterly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        // The scheduled pass repairs everything but the refused fact, so the full pass below has nothing else to repair
        // (a stopped pass with a repair goes on record and is not resumed).
        expect((await scheduledPass(r, dirtied)).error).toBe('fact_fingerprint:store_refused');
        await tick();
        // A full pass whose fact check fails again, then the process closes at its next read of the store.
        let failed = false;
        let small: Reconciler;
        const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          if (failed && (method === 'relationDigest' || method === 'allocatorCheck')) small.stop();
          try { return await r.rpc<T>(method, args); } finally { if (method === 'factCheck') failed = true; }
        };
        small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2 });
        const stopped = await small.run('full', undefined, { resume: true });
        expect(stopped.error).toBe('stopped');
        expect(asked.length).toBe(2);
        expect(existsSync(join(r.dir, 'reconcile', 'progress.json'))).toBe(true);
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        // The next process continues the same pass: it reads the fact's interval again, repairs and checks it.
        refuse = false;
        const resumed = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
        expect(resumed.id).toBe(stopped.id);
        // The resumed pass repairs and checks the fact but ends with `restore_invalid`: the failed check marked `facts` dirty (reason
        // `fact_fingerprint_failed`) after this pass started, so the child answers the watermark restore as invalid, and a pass that
        // does not restore coverage reports the child's answer as its error (the restore code rule from master, #10730).
        expect(resumed.error).toBe('restore_invalid');
        expect(asked.length).toBe(3);
        expect(resumed.repaired_by_relation.facts ?? 0).toBeGreaterThanOrEqual(1);
        expect(status(r).fingerprints.checked_rows).toBeGreaterThanOrEqual(1);
        expect(status(r).fingerprints.mismatches).toBe(0);
        // The failed check took coverage away when it failed, after this pass started, and a pass settles only what was marked
        // before it started: the resumed pass repaired and checked the fact but cannot restore coverage. A fresh pass can.
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        // A resumed pass that restored nothing is not a clean pass: the clean streak is not counted for it.
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(0);
        await tick();
        const fresh = await r.reconciler.run('full');
        expect(fresh.error).toBeUndefined();
        expect(status(r).fingerprints.mismatches).toBe(0);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    /** Waits, at most `ms`, for `find` to return something; fails the test when it never does. */
    async function waitFor<T>(find: () => T | null | undefined, ms: number): Promise<T> {
      const until = Date.now() + ms;
      for (;;) {
        const found = find();
        if (found) return found;
        if (Date.now() > until) throw new Error(`nothing found within ${ms} ms`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    test('a dirty pass whose fact check fails queues its relations again, and the retry repairs and checks the fact and restores coverage', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation), retryMs: { first: 50, max: 200 } });
      try {
        const real = r.store.factFingerprints.bind(r.store);
        let refuse = true;
        const asked: string[][] = [];
        spyOn(r.store, 'factFingerprints').mockImplementation(async (texts: string[]) => {
          if (texts.includes('Hana sorts receipts weekly.')) {
            asked.push(texts);
            if (refuse) throw Object.assign(new Error('refused'), { code: 'store_refused' });
          }
          return real(texts);
        });
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact: 'Hana sorts receipts weekly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        const pass = await scheduledPass(r, dirtied);
        expect(pass.error).toBe('fact_fingerprint:store_refused');
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        // A transient failure. No new write and no full pass follow: the reconciler's own retry repairs and checks the fact.
        refuse = false;
        const retried = await waitFor(() => readPasses(r.dir).find((p) => p.kind === 'dirty' && p.id !== pass.id && p.started_at >= pass.finished_at), 10_000);
        expect(retried.error).toBeUndefined();
        expect(retried.repaired_by_relation.facts ?? 0).toBeGreaterThanOrEqual(1);
        expect(asked.length).toBe(2);
        expect(status(r).fingerprints.checked_rows).toBeGreaterThanOrEqual(1);
        expect(status(r).fingerprints.mismatches).toBe(0);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a store that keeps refusing the fact check is retried after a doubling delay that stops growing at its cap, never in a hot loop', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation), retryMs: { first: 40, max: 120 } });
      try {
        const real = r.store.factFingerprints.bind(r.store);
        spyOn(r.store, 'factFingerprints').mockImplementation(async (texts: string[]) => {
          if (texts.includes('Ivan files reports nightly.')) throw Object.assign(new Error('refused'), { code: 'store_refused' });
          return real(texts);
        });
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact: 'Ivan files reports nightly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        expect((await scheduledPass(r, dirtied)).error).toBe('fact_fingerprint:store_refused');
        const failed = await waitFor(() => {
          const refused = readPasses(r.dir).filter((p) => p.kind === 'dirty' && p.error === 'fact_fingerprint:store_refused');
          return refused.length >= 6 ? refused : null;
        }, 20_000);
        r.reconciler.stop();
        await r.reconciler.idle(10_000);
        // Each retry starts at least its delay after the failed pass before it ended: 40, 80, then the 120 cap.
        const gaps = failed.slice(1, 6).map((p, i) => Date.parse(p.started_at) - Date.parse(failed[i]!.finished_at));
        expect(gaps[0]!).toBeGreaterThanOrEqual(39);
        expect(gaps[1]!).toBeGreaterThanOrEqual(79);
        for (const gap of gaps.slice(2)) expect(gap).toBeGreaterThanOrEqual(119);
        // Capped: an uncapped doubling would wait 640 ms before the fifth retry.
        expect(gaps[4]!).toBeLessThan(480);
        // A stopped reconciler schedules no more retries.
        const count = readPasses(r.dir).length;
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(readPasses(r.dir).length).toBe(count);
      } finally { await r.close(); }
    }, 90_000);

    // A fact written straight to the primary, behind the follower, leaves coverage valid while the store lacks it. A full pass
    // finds its interval different, then the fact check fails before the follow child runs it, so the child cannot say the
    // stale facts are not covered: only the reconciler can.
    test('a full pass whose fact check cannot read the primary\'s fingerprints takes coverage away until a later full pass repairs and checks the fact', async () => {
      const r = await rig();
      try {
        await ctx.primary().insertFact({ fact: 'Hugo files expenses biweekly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        await tick();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const refusing = spyOn(fingerprints, 'sqlFingerprints').mockRejectedValue(Object.assign(new Error('refused'), { code: 'fp_read_refused' }));
        try {
          expect((await r.reconciler.run('full')).error).toBe('fact_fingerprint:fp_read_refused');
        } finally { refusing.mockRestore(); }
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'fact_fingerprint_failed' });
        await tick();
        const again = await r.reconciler.run('full');
        expect(again.error).toBeUndefined();
        expect(again.repaired_by_relation.facts ?? 0).toBeGreaterThanOrEqual(1);
        expect(status(r).fingerprints.checked_rows).toBeGreaterThanOrEqual(1);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a full pass whose fact check call times out before the child answers takes coverage away until a later full pass repairs and checks the fact', async () => {
      const r = await rig();
      try {
        await ctx.primary().insertFact({ fact: 'Iris renews licences yearly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        await tick();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        try {
          // The call never reaches the child, as a call the supervisor gave up on after its timeout.
          const timingOut = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
            if (method === 'factCheck') throw new Error('timeout');
            return r.rpc<T>(method, args);
          };
          const lost = await new Reconciler({ dir: r.dir, reads: base, rpc: timingOut, follower: r.follower }).run('full');
          expect(lost.error).toBe('fact_fingerprint:failed');
        } finally { await base.close(); }
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'fact_fingerprint_failed' });
        await tick();
        const again = await r.reconciler.run('full');
        expect(again.error).toBeUndefined();
        expect(again.repaired_by_relation.facts ?? 0).toBeGreaterThanOrEqual(1);
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    // The supervisor's request() once `factCheck` starts: earlier RPCs (state, seedPlan, earlier relations) run
    // without a 30–60 ms wall-clock race against CI load; from `factCheck` on, 1 ms stands for 1 s so the hung call
    // and the next chained RPC time out promptly while `relationDirty` (which must bypass the hung queue and store
    // open) gets a generous ceiling so jitter never masks it while a real block still fails the watermark assertion.
    const superviseFromFactCheck = (r: FollowRig, onFactCheck?: () => void) => {
      let factChecked = false;
      return <T>(method: string, args?: Record<string, unknown>, timeoutMs = 60_000): Promise<T> => {
        if (method === 'factCheck') { factChecked = true; onFactCheck?.(); }
        if (!factChecked) return r.rpc<T>(method, args);
        const limit = method === 'relationDirty' ? Math.min(timeoutMs, 2_000) : Math.max(1, timeoutMs / 1000);
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          r.rpc<T>(method, args),
          new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), limit); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
      };
    };

    test('a fact check the child accepts but never finishes takes coverage away when the call times out', async () => {
      const r = await rig();
      let release!: () => void;
      const hung = new Promise<void>((resolve) => { release = resolve; });
      try {
        await ctx.primary().insertFact({ fact: 'Alice audits vendors quarterly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        await tick();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const original = r.store.factFingerprints.bind(r.store);
        const stalled = spyOn(r.store, 'factFingerprints').mockImplementation(async (...args: Parameters<typeof original>) => { await hung; return original(...args); });
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        try {
          const supervised = superviseFromFactCheck(r);
          const lost = await new Reconciler({ dir: r.dir, reads: base, rpc: supervised, follower: r.follower }).run('full');
          expect(lost.error).toContain('timeout');
          expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'fact_fingerprint_failed' });
        } finally { await base.close(); release(); stalled.mockRestore(); }
        await r.settle();
        await tick();
        const again = await r.reconciler.run('full');
        expect(again.error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { release(); await r.close(); }
    }, 90_000);

    test('a fact check stuck acquiring the Rust store still has its dirty mark applied when the call times out', async () => {
      const r = await rig();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let stuck = false;
      const o = (r.child as unknown as { o: { store: () => Promise<unknown> } }).o;
      const acquire = o.store;
      o.store = () => (stuck ? gate.then(acquire) : acquire());
      try {
        await ctx.primary().insertFact({ fact: 'Alice audits vendors quarterly.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        await tick();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        try {
          // From the fact check on, acquiring the store never returns.
          const supervised = superviseFromFactCheck(r, () => { stuck = true; });
          const lost = await new Reconciler({ dir: r.dir, reads: base, rpc: supervised, follower: r.follower }).run('full');
          expect(lost.error).toContain('timeout');
          expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'fact_fingerprint_failed' });
        } finally { await base.close(); stuck = false; release(); }
        await r.settle();
        await tick();
        const again = await r.reconciler.run('full');
        expect(again.error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { release(); await r.close(); }
    }, 90_000);

    test('a primary that gains the fingerprint functions while the reconciler runs has the next facts it repairs checked', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      const original = fingerprints.hasFingerprintFunctions;
      let absent = true; // an older schema first, then an online upgrade adds the functions
      const lookup = spyOn(fingerprints, 'hasFingerprintFunctions').mockImplementation(async (tx) => (absent ? false : original(tx)));
      try {
        const write = (fact: string) => r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example'); // a write that needs a pre-read: inside a transaction the whole batch goes table-level
          await tx.insertFact({ fact, entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        await write('Frank tracks shipments daily.');
        expect((await scheduledPass(r, dirtied)).error).toBeUndefined();
        const before = status(r).fingerprints.checked_rows;
        absent = false;
        await write('Grace plans releases monthly.');
        expect((await scheduledPass(r, dirtied)).error).toBeUndefined();
        expect(status(r).fingerprints.checked_rows).toBeGreaterThan(before);
      } finally { lookup.mockRestore(); await r.close(); }
    }, 90_000);

    // Not tested here, by design (residual F4): a pass that repairs a table a transaction wrote counts as an unknown writer
    // path. Crediting that table-level recheck to the known writer also hid an unwrapped write to the same table in the
    // same window (the swap check passed falsely), so the credit was taken out. Until a writer source can tell those
    // apart, the pass counts as an unknown writer path until its record ages out of the writer window: up to 7 days,
    // longer while tag writes keep coming. It errs closed. The PR that adds that writer source adds the test.
  });

  describe('coverage watermark', () => {
    test('it goes invalid on an invalid item and on a sequence gap, and a full pass restores it', async () => {
      const r = await rig();
      try {
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        r.follower.publish({ seq: 1_000_000, committed_at: Date.now(), items: [{ kind: 'invalid', reason: 'test_unmappable' }] });
        await r.settle();
        let s = status(r);
        expect(s.follower.state).toBe('invalid');
        expect(s.follower.coverage_watermark.invalidated_reason).toBe('invalid:test_unmappable');
        await tick();
        await r.reconciler.run('full');
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        r.follower.publish({ seq: 2_000_000, committed_at: Date.now(), items: [] });
        await r.settle();
        s = status(r);
        expect(s.follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'seq_gap' });
        await tick();
        await r.reconciler.run('full');
        expect(status(r).follower.state).toBe('following');
      } finally { await r.close(); }
    }, 90_000);
  });

  describe('reconcile', () => {
    test('it repairs a row changed behind the follower and counts it as a follower miss', async () => {
      const r = await rig();
      try {
        await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed Behind The Back' WHERE slug = 'people/alice-example'`);
        const pass = await r.reconciler.run('full');
        expect(pass.error).toBeUndefined();
        expect(pass.repaired_rows).toBe(1);
        expect(pass.repaired_by_relation).toEqual({ pages: 1 });
        expect(pass.follower_misses).toBe(1);
        expect((await r.rust.getPage('people/alice-example'))?.title).toBe('Changed Behind The Back');
        const clean = await r.reconciler.run('full');
        expect(clean.repaired_rows).toBe(0);
        const s = status(r);
        expect(s.reconcile).toMatchObject({ state: 'ok', consecutive_clean_full_passes: 1 });
        expect(readPasses(r.dir).map((p) => p.repaired_rows)).toEqual([0, 1, 0]);
        expect((await r.reconciler.run('full')).repaired_rows).toBe(0);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(2);
      } finally { await r.close(); }
    }, 90_000);

    test('a row repaired while a sent write still waits to publish is not a follower miss: the follower had not been told yet', async () => {
      const r = await rig();
      let second: ((items: [], committedAt: number) => void) | null = null;
      try {
        const first = r.follower.pend([]); // a write sent, its page-id read not done
        const pass = r.reconciler.run('full'); // waits for the writes sent so far: only the first
        await new Promise((resolve) => setTimeout(resolve, 0)); // the pass has started waiting
        second = r.follower.pend([]); // sent after the pass began waiting: the pass does not wait for it
        await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed While Waiting' WHERE slug = 'people/alice-example'`);
        first([], Date.now());
        const rec = await pass;
        expect(rec.error).toBeUndefined();
        expect(rec.repaired_rows).toBe(1);
        expect(rec.follower_misses).toBe(0);
      } finally { second?.([], Date.now()); await r.close(); }
    }, 90_000);

    test('a held flag the follower never saw is held by the next pass over the marks and counted as a follower miss', async () => {
      const r = await rig();
      const held = async () => (await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).held;
      try {
        expect(await held()).toBe(false);
        // The flag is a catalog comment: an owner-only state that came and went before the follower read leaves only it.
        await ctx.primary().executeRaw('SELECT gbrain_owner_only_hold()');
        const dirty = await r.reconciler.run('dirty', ['owner_only_marks']);
        expect(dirty.error).toBeUndefined();
        expect(dirty.repaired_by_relation).toEqual({ owner_only_marks: 1 });
        expect(await held()).toBe(true);
        const full = await r.reconciler.run('full');
        expect(full.error).toBeUndefined();
        expect(full.repaired_rows).toBe(0);
        expect(await held()).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a full pass holds a store whose held flag was lost', async () => {
      const r = await rig();
      try {
        await ctx.primary().executeRaw('SELECT gbrain_owner_only_hold()');
        const pass = await r.reconciler.run('full');
        expect(pass.error).toBeUndefined();
        expect(pass.repaired_by_relation).toEqual({ owner_only_marks: 1 });
        expect(pass.follower_misses).toBe(1);
        expect((await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).held).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a followed sources write copies the primary held flag, read in the same snapshot as its rows', async () => {
      const r = await rig();
      try {
        // The flag is set where the follower cannot see it; the next followed write of a source carries it.
        await ctx.primary().executeRaw('SELECT gbrain_owner_only_hold()');
        await r.wrapped.markSourceSynced('default');
        await r.settle();
        expect((await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).held).toBe(true);
      } finally { await r.close(); }
    }, 90_000);

    test('a sync timestamp on an owner-only source the primary never held for holds nothing, once the source opens', async () => {
      const r = await rig();
      const primary = ctx.primary();
      const held = async () => ({
        primary: (await primary.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_held() AS held'))[0]?.held,
        store: (await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).held,
      });
      try {
        // A restore can leave an owner-only source without the flag its trigger set.
        await primary.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault', 'vault', '{"owner_only":true}'::jsonb)`);
        await primary.executeRaw('COMMENT ON TABLE owner_only_marks IS NULL');
        await tick();
        expect((await r.reconciler.run('dirty', ['sources', 'owner_only_marks'])).error).toBeUndefined();
        // A sync writes only last_sync_at: the primary's UPDATE OF config trigger does not run.
        await r.wrapped.markSourceSynced('vault');
        await r.settle();
        await r.wrapped.updateSourceConfig('vault', { owner_only: false });
        await r.settle();
        // The sync also named the whole marks table while the source was still owner-only, so the copy closed the marks
        // (follower.ts closeMarks); the pass over the marks that batch left dirty removes the closure.
        expect((await r.reconciler.run('dirty', ['owner_only_marks'])).error).toBeUndefined();
        expect(await held()).toEqual({ primary: false, store: false });
      } finally { await r.close(); }
    }, 90_000);

    test('a pass whose login cannot read every mark leaves the stored marks and is not verified', async () => {
      const r = await rig();
      const primary = ctx.primary();
      const state = async () => await (r.store as unknown as RustStore).brain.ownerOnlyMarkState();
      const [{ def }] = await primary.executeRaw<{ def: string }>("SELECT pg_get_functiondef('gbrain_owner_only_marks_denied(text)'::regprocedure) AS def");
      try {
        await primary.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded')");
        expect((await r.reconciler.run('dirty', ['owner_only_marks'])).error).toBeUndefined();
        expect((await state()).closed).toBe(true);
        // Row-level security now hides the mark from this login: it reads as gone, though the primary still has it.
        await primary.executeRaw("CREATE OR REPLACE FUNCTION gbrain_owner_only_marks_denied(p_cmd TEXT) RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true'");
        await primary.executeRaw("DELETE FROM owner_only_marks WHERE row_table = '*'");
        const pass = await r.reconciler.run('full');
        expect(pass.error).toBe('owner_only_marks_unreadable');
        expect((await state()).closed).toBe(true);
      } finally {
        await primary.executeRaw(def);
        await r.close();
      }
    }, 90_000);

    test('marks that turn unreadable after the pass checked them are still left alone', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      // The first check of the marks finds them readable; every later one finds them denied, as when row-level security
      // takes effect after the pass checked: the read of the interval itself must see it.
      let checks = 0;
      const reads$ = {
        pauseMs: 0, close: () => base.close(),
        read: <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read((tx, query, marks) => fn(tx, (async (sql: string, params?: unknown[]) =>
          /gbrain_owner_only_marks_denied\('r'\)/.test(sql) ? [{ denied: ++checks === 1 ? 'false' : 'true' }] : query(sql, params)) as typeof query, marks)),
      };
      const state = async () => await (r.store as unknown as RustStore).brain.ownerOnlyMarkState();
      try {
        await ctx.primary().executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded')");
        expect((await r.reconciler.run('dirty', ['owner_only_marks'])).error).toBeUndefined();
        expect((await state()).closed).toBe(true);
        await ctx.primary().executeRaw("DELETE FROM owner_only_marks WHERE row_table = '*'");
        const racing = new Reconciler({ dir: r.dir, reads: reads$, rpc: r.rpc, follower: r.follower });
        const pass = await racing.run('dirty', ['owner_only_marks']);
        expect(checks).toBeGreaterThan(1);
        expect(pass.error).toBe('owner_only_marks_unreadable');
        expect((await state()).closed).toBe(true);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('a stopped pass that could not read the marks leaves them for the resumed pass to read', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      let small: Reconciler;
      // Row-level security limits this login's reads of the marks; the reconciler stops as soon as the pass has checked.
      const reads$ = {
        pauseMs: 0, close: () => base.close(),
        read: <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read((tx, query, marks) => fn(tx, (async (sql: string, params?: unknown[]) => {
          if (!/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) return query(sql, params);
          small.stop();
          return [{ denied: 'true' }];
        }) as typeof query, marks)),
      };
      try {
        small = new Reconciler({ dir: r.dir, reads: reads$, rpc: r.rpc, follower: r.follower });
        const stopped = await small.run('full', undefined, { resume: true });
        expect(stopped.error).toBe('stopped');
        const progress = JSON.parse(readFileSync(join(r.dir, 'reconcile', 'progress.json'), 'utf8')) as { id: string; verified: boolean; done: string[] };
        expect(progress.id).toBe(stopped.id);
        expect(progress.verified).toBe(false);
        expect(progress.done).not.toContain('owner_only_marks');
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('marks a pass cannot read leave the coverage watermark invalid until a pass reads them in full', async () => {
      const r = await rig();
      const primary = ctx.primary();
      const [{ def }] = await primary.executeRaw<{ def: string }>("SELECT pg_get_functiondef('gbrain_owner_only_marks_denied(text)'::regprocedure) AS def");
      try {
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        await primary.executeRaw("CREATE OR REPLACE FUNCTION gbrain_owner_only_marks_denied(p_cmd TEXT) RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true'");
        const pass = await r.reconciler.run('dirty', ['owner_only_marks']);
        expect(pass.error).toBe('owner_only_marks_unreadable');
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'owner_only_marks_unreadable' });
        await primary.executeRaw(def);
        await tick();
        expect((await r.reconciler.run('dirty', ['owner_only_marks'])).error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally {
        await primary.executeRaw(def);
        await r.close();
      }
    }, 90_000);

    // Fails on the old code: the relationDirty call a pass makes when it cannot read the marks is not a write, but it
    // added a lag sample (and, for facts, a relation-level fact write) that the restoring pass then counted.
    test('a relationDirty call adds no lag sample and no fact write count', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      const lagSamples = () => readFollowerFile(r.dir)!.lag.epoch.reduce((a, n) => a + (n ?? 0), 0);
      const factWrites = () => readFollowerFile(r.dir)!.fingerprints.relation_level_fact_writes ?? 0;
      try {
        status(r);
        const before = { lag: lagSamples(), facts: factWrites() };
        for (const relation of ['owner_only_marks', 'facts']) {
          await r.rpc('relationDirty', { relation, reason: 'owner_only_marks_unreadable', at: Date.now() - 1 });
          expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false });
        }
        await tick();
        expect((await r.reconciler.run('dirty', ['owner_only_marks', 'facts'])).error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        expect({ lag: lagSamples(), facts: factWrites() }).toEqual(before);

        // A real committed fact write still counts: one lag sample and one relation-level fact write.
        await r.wrapped.transaction(async (tx) => {
          await tx.deleteChunks('people/alice-example');
          await tx.insertFact({ fact: 'Bob likes C++ and .NET, v3.5.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        });
        await r.settle();
        await tick();
        expect((await r.reconciler.run('dirty', [...new Set(dirtied.splice(0))])).error).toBeUndefined();
        status(r);
        expect(lagSamples()).toBeGreaterThan(before.lag);
        expect(factWrites()).toBeGreaterThan(before.facts);
      } finally { await r.close(); }
    }, 90_000);

    test('a resumed pass that reads the marks in full is verified and restores the watermark', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      let small: Reconciler;
      let denied = true;
      const reads$ = {
        pauseMs: 0, close: () => base.close(),
        read: <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read((tx, query, marks) => fn(tx, (async (sql: string, params?: unknown[]) => {
          if (!denied || !/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) return query(sql, params);
          small.stop();
          return [{ denied: 'true' }];
        }) as typeof query, marks)),
      };
      try {
        // A write only a full pass settles, so the watermark is valid at the end only if the resumed pass restores it.
        await r.wrapped.executeRaw(`INSERT INTO access_tokens (name, token_hash) VALUES ('resume-key', $1)`, [createHash('sha256').update('shadow-resume-token').digest('hex')]);
        await r.settle();
        expect(status(r).follower.coverage_watermark.valid).toBe(false);
        await tick();
        small = new Reconciler({ dir: r.dir, reads: reads$, rpc: r.rpc, follower: r.follower });
        const stopped = await small.run('full', undefined, { resume: true });
        expect(stopped.error).toBe('stopped');
        denied = false;
        small = new Reconciler({ dir: r.dir, reads: reads$, rpc: r.rpc, follower: r.follower });
        const resumed = await small.run('full', undefined, { resume: true });
        expect(resumed.id).toBe(stopped.id);
        expect(resumed.error).toBeUndefined();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('each interval is its own short read, and nothing talks to the store while a read is open', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      let open = 0;
      let pageIntervals = 0;
      let rpcsInsideReads = 0;
      const reads$ = { pauseMs: 0, close: () => base.close(), read: <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read(async (tx, query, marks) => { open++; try { return await fn(tx, query, marks); } finally { open--; } }) };
      const rpc = <T>(method: string, args?: Record<string, unknown>): Promise<T> => { if (open > 0) rpcsInsideReads++; if (method === 'relationDigest' && args?.relation === 'pages') pageIntervals++; return r.rpc<T>(method, args); };
      try {
        await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed Behind The Back' WHERE slug = 'people/alice-example'`);
        const small = new Reconciler({ dir: r.dir, reads: reads$, rpc, follower: r.follower, intervalRows: 2 });
        const pass = await small.run('full');
        expect(pass.error).toBeUndefined();
        expect(pass.repaired_by_relation).toEqual({ pages: 1 });
        expect(pageIntervals).toBeGreaterThan(1); // the fixture's pages do not fit two rows
        expect(rpcsInsideReads).toBe(0);
        expect((await small.run('full')).repaired_rows).toBe(0);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('stopping the reconciler and closing the read source ends a pass in flight and opens nothing again', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      let readsAfterStop = 0;
      let stopped = false;
      const reads = { pauseMs: 0, close: () => base.close(), read: <T>(fn: Parameters<typeof base.read<T>>[0]) => { if (stopped) readsAfterStop++; return base.read(fn); } };
      let small: Reconciler;
      const rpc = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        const out = await r.rpc<T>(method, args);
        if (method === 'relationDigest' && !stopped) { stopped = true; small.stop(); await base.close(); }
        return out;
      };
      try {
        small = new Reconciler({ dir: r.dir, reads, rpc, follower: r.follower, intervalRows: 2 });
        const pass = await small.run('full');
        expect(pass.error).toMatch(/stopped/);
        expect(readsAfterStop).toBe(0);
        await expect(base.read(async () => 1)).rejects.toThrow(/closed/);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('a process that closes mid-pass records no failed pass and keeps the clean count; the next process finishes the same pass', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const before = status(r).reconcile.consecutive_clean_full_passes;
        const passes = readPasses(r.dir).length;
        const beforeAt = status(r).reconcile.last_clean_full_pass_at;
        expect(typeof beforeAt).toBe('string');
        expect(before).toBeGreaterThanOrEqual(1);
        let digests = 0;
        let small: Reconciler;
        const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          const out = await r.rpc<T>(method, args);
          if (method === 'relationDigest' && ++digests === 3) small.stop();
          return out;
        };
        small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2 });
        const stopped = await small.run('full', undefined, { resume: true });
        // Closing is not a failed pass: nothing is recorded, so the trailing clean passes still count.
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(before);
        expect(readPasses(r.dir)).toHaveLength(passes);
        expect(stopped.error).toBe('stopped');
        // The half done is no pass: the newest clean full pass is still the one before it (criterion 1's 24 h rule reads this).
        expect(status(r).reconcile.last_clean_full_pass_at).toBe(beforeAt);
        const progress = JSON.parse(readFileSync(join(r.dir, 'reconcile', 'progress.json'), 'utf8')) as { id: string; done: string[] };
        expect(progress.id).toBe(stopped.id);
        let resumedDigests = 0;
        const counting = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => { if (method === 'relationDigest') resumedDigests++; return r.rpc<T>(method, args); };
        const resumed = await new Reconciler({ dir: r.dir, reads: base, rpc: counting, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
        expect(resumed.error).toBeUndefined();
        expect(resumed.id).toBe(stopped.id);
        expect(resumed.started_at).toBe(stopped.started_at);
        expect(resumed.repaired_rows).toBe(0);
        expect(existsSync(join(r.dir, 'reconcile', 'progress.json'))).toBe(false);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(before + 1);
        // Only the finished pass counts, at the time it finished.
        expect(status(r).reconcile.last_clean_full_pass_at).toBe(resumed.finished_at);
        // The resumed pass walked only what was left: a fresh pass reads every interval again.
        let freshDigests = 0;
        const fresh = await new Reconciler({ dir: r.dir, reads: base, rpc: async <T>(method: string, args?: Record<string, unknown>): Promise<T> => { if (method === 'relationDigest') freshDigests++; return r.rpc<T>(method, args); }, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
        expect(fresh.id).not.toBe(stopped.id);
        expect(resumedDigests).toBeLessThan(freshDigests);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // A close that arrives while the watermark restore is pending (the read source then refuses, and the supervisor rejects
    // the restore call as child_unavailable) is no failed restore. The walk is done, so the pass is a stopped one: no
    // `restore_failed` record, no end to the clean streak when it saw nothing, and a resume point that says the walk is
    // complete, so the next process repeats only the restore for the same pass start.
    const restoreCutByClose = async (r: FollowRig, base: ReturnType<typeof openReadSource>) => {
      let small: Reconciler;
      let restores = 0;
      const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        if (method === 'watermark') { restores++; small.stop(); throw Object.assign(new Error('the follow child is not available'), { code: 'child_unavailable' }); }
        return r.rpc<T>(method, args);
      };
      small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2 });
      const stopped = await small.run('full', undefined, { resume: true });
      expect(restores).toBe(1);
      return stopped;
    };

    test('a close that arrives while the watermark restore is pending is a stopped pass: no failed restore, the clean streak stays, and the next process repeats only the restore', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const before = status(r).reconcile.consecutive_clean_full_passes;
        const beforeAt = status(r).reconcile.last_clean_full_pass_at;
        const passes = readPasses(r.dir).length;
        expect(before).toBeGreaterThanOrEqual(1);
        const stopped = await restoreCutByClose(r, base);
        expect(stopped.error).toBe('stopped');
        expect(readPasses(r.dir).filter((p) => p.error === 'restore_failed')).toHaveLength(0);
        expect(readPasses(r.dir)).toHaveLength(passes);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(before);
        expect(status(r).reconcile.last_clean_full_pass_at).toBe(beforeAt);
        const file = join(r.dir, 'reconcile', 'progress.json');
        expect(existsSync(file)).toBe(true);
        const progress = JSON.parse(readFileSync(file, 'utf8')) as { id: string; pass_start: number; walk_complete?: boolean };
        expect(progress.id).toBe(stopped.id);
        expect(progress.walk_complete).toBe(true);
        // The next process walks nothing and asks for the restore of the original pass start.
        const calls: string[] = [];
        let since: unknown = null;
        const counting = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          calls.push(method);
          if (method === 'watermark') since = args?.since;
          return r.rpc<T>(method, args);
        };
        const resumed = await new Reconciler({ dir: r.dir, reads: base, rpc: counting, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
        expect(resumed.error).toBeUndefined();
        expect(resumed.id).toBe(stopped.id);
        expect(resumed.started_at).toBe(stopped.started_at);
        expect(calls.filter((m) => m === 'relationDigest' || m === 'replaceInterval')).toHaveLength(0);
        expect(calls.filter((m) => m === 'watermark')).toHaveLength(1);
        expect(since).toBe(progress.pass_start);
        expect(existsSync(file)).toBe(false);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(before + 1);
        expect(status(r).reconcile.last_clean_full_pass_at).toBe(resumed.finished_at);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('a close during the watermark restore of a pass that repaired a row goes on record as stopped, not as a failed restore', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed Before The Restore' WHERE id = (SELECT max(id) FROM pages)`);
        const stopped = await restoreCutByClose(r, base);
        expect(stopped.error).toBe('stopped');
        expect(stopped.repaired_rows).toBeGreaterThanOrEqual(1);
        const rows = readPasses(r.dir).filter((p) => p.id === stopped.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.error).toBe('stopped');
        expect(readPasses(r.dir).filter((p) => p.error === 'restore_failed')).toHaveLength(0);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(0);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // Hole 1 (strict basis): a full pass reads the basis (the counters the follower's state will be proven from) before it
    // starts, keeps it in its resume point, and hands it to the serving process only once its watermark is restored. The
    // options are passed untyped, so a build without them fails on the assertions.
    for (const variant of ['resumed with its basis', 'resumed from a point an older build wrote'] as const) test(`a fresh full pass reads its basis before it starts and keeps it in its resume point; it is handed over only after the watermark restore (${variant})`, async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        let asked = 0;
        const askedAt: number[] = [];
        const basis = async (): Promise<string | null> => { askedAt.push(Date.now()); return `basis-${++asked}`; };
        const handed: Array<{ token: string; at: number }> = [];
        let restoredAt = 0;
        const onBasis = (token: string): void => { handed.push({ token, at: Date.now() }); };
        let digests = 0;
        let small: Reconciler;
        const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          const out = await r.rpc<T>(method, args);
          if (method === 'relationDigest' && ++digests === 3) small.stop();
          return out;
        };
        small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2, basis, onBasis } as never);
        const stopped = await small.run('full', undefined, { resume: true });
        expect(stopped.error).toBe('stopped');
        const file = join(r.dir, 'reconcile', 'progress.json');
        const progress = JSON.parse(readFileSync(file, 'utf8')) as { id: string; pass_start: number; db_at?: string | null };
        expect(progress.db_at).toBe('basis-1');
        expect(askedAt).toHaveLength(1);
        expect(askedAt[0]!).toBeLessThanOrEqual(progress.pass_start); // read before the pass started
        expect(handed).toEqual([]); // a stopped pass restores nothing and hands nothing over
        expect((small as unknown as { inProgressBasis?: () => string | null }).inProgressBasis?.()).toBe('basis-1'); // what a close seals with
        if (variant === 'resumed from a point an older build wrote') {
          const { db_at: _dropped, ...older } = progress;
          writeFileSync(file, JSON.stringify(older));
        }
        const watching = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          const out = await r.rpc<T>(method, args);
          if (method === 'watermark') restoredAt = Date.now();
          return out;
        };
        const next = new Reconciler({ dir: r.dir, reads: base, rpc: watching, follower: r.follower, intervalRows: 2, basis, onBasis } as never);
        const resumed = await next.run('full', undefined, { resume: true });
        expect(resumed.error).toBeUndefined();
        expect(resumed.id).toBe(stopped.id);
        expect(restoredAt).toBeGreaterThan(0);
        if (variant === 'resumed with its basis') {
          // The basis of the pass it continued, not a new reading: the state is proven from that pass's start.
          expect(handed.map((h) => h.token)).toEqual(['basis-1']);
          expect(handed[0]!.at).toBeGreaterThanOrEqual(restoredAt);
        } else {
          expect(handed).toEqual([]); // no basis on record: this session cannot seal
        }
        expect((next as unknown as { inProgressBasis?: () => string | null }).inProgressBasis?.()).toBeNull(); // finished: nothing in progress
        // A fresh pass reads a new basis and hands it over after its own restore.
        const fresh = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: 2, basis, onBasis } as never).run('full');
        expect(fresh.error).toBeUndefined();
        expect(handed.at(-1)?.token).toBe(`basis-${asked}`);
        expect(asked).toBeGreaterThanOrEqual(2);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // A full pass that repaired a row in the last interval of a relation (no interval checkpoint follows it) and is
    // stopped right after the store took the repair, before the reconciler reads again. The store now holds the repaired
    // row, so any later scan finds nothing: the repair must be on record at once, outside the resume point.
    const stopAfterTailRepair = async (r: FollowRig, base: ReturnType<typeof openReadSource>) => {
      const [{ n }] = await ctx.primary().executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages`);
      const size = Number(n) + 1; // one interval larger than the page count: all of pages is one short last interval
      await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed In The Last Interval' WHERE id = (SELECT max(id) FROM pages)`);
      let small: Reconciler;
      let cutAt: number | null = null;
      const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        const out = await r.rpc<T>(method, args);
        if (method === 'replaceInterval' && args?.relation === 'pages' && args?.hi === null && cutAt === null) { cutAt = Date.now(); small.stop(); }
        return out;
      };
      small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: size });
      const stopped = await small.run('full', undefined, { resume: true });
      expect(cutAt).not.toBeNull();
      expect(stopped.error).toBe('stopped');
      expect(stopped.repaired_by_relation).toEqual({ pages: 1 });
      return { stopped, size };
    };
    // The repair is on record: the clean streak ends, criterion 1 has no clean pass, and writer coverage counts the
    // path the plan as written did not account for.
    const expectRepairOnRecord = (r: FollowRig, stoppedId: string, since: Date, unknownBefore: number) => {
      const rows = readPasses(r.dir).filter((p) => p.id === stoppedId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.repaired_rows).toBeGreaterThanOrEqual(1);
      expect(rows[0]!.error).toBe('stopped');
      expect(planAsWrittenSource(r.dir).unknownPaths(since)).toBe(unknownBefore + 1);
    };

    test('a process stopped right after the last interval of a relation repaired a row puts that repair on record at once, and a fresh full pass afterwards does not erase it', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        expect(status(r).reconcile.consecutive_clean_full_passes).toBeGreaterThanOrEqual(1);
        const since = new Date(Date.now() - 1_000);
        const unknownBefore = planAsWrittenSource(r.dir).unknownPaths(since);
        const { stopped, size } = await stopAfterTailRepair(r, base);
        // Right after the stop, before any other pass runs.
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(0);
        expect(status(r).reconcile.last_clean_full_pass_at).toBeNull();
        expectRepairOnRecord(r, stopped.id, since, unknownBefore);
        // A stopped full pass did not finish, so a full pass is due at the next check whatever its age, and the status
        // says so: due since the stop, not a day later.
        expect(fullPassDue(readPasses(r.dir).filter((p) => p.kind === 'full').at(-1))).toBe(true);
        expect(status(r).reconcile.next_full_pass_due).toBe(stopped.finished_at);
        // A fresh full pass (what `engine shadow reconcile` and the nightly tick run) reads the healed rows clean. It is
        // a new pass, it counts as one clean pass, and the stopped pass's repair stays on record.
        const fresh = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full');
        expect(fresh.error).toBeUndefined();
        expect(fresh.id).not.toBe(stopped.id);
        expect(fresh.repaired_rows).toBe(0);
        expectRepairOnRecord(r, stopped.id, since, unknownBefore);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(1);
        expect(status(r).reconcile.last_clean_full_pass_at).toBe(fresh.finished_at);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('a repair put on record by a stopped pass survives the next owner drawing another continuity', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const since = new Date(Date.now() - 1_000);
        const unknownBefore = planAsWrittenSource(r.dir).unknownPaths(since);
        const { stopped, size } = await stopAfterTailRepair(r, base);
        // The next owner took no seal, so its child answers under another continuity: no resume point is admitted.
        const otherOwner = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          const out = await r.rpc<T>(method, args);
          return (method === 'state' ? { ...(out as Record<string, unknown>), continuity: 'another-owner-continuity' } : out) as T;
        };
        const next = await new Reconciler({ dir: r.dir, reads: base, rpc: otherOwner, follower: r.follower, intervalRows: size }).run('full', undefined, { resume: true });
        expect(next.error).toBeUndefined();
        expect(next.id).not.toBe(stopped.id);
        expectRepairOnRecord(r, stopped.id, since, unknownBefore);
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(1);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // The stopped pass's record could not be appended once (the pass log was briefly not writable), so its repair is held
    // only in the resume point. Append access is back before anything else runs. The repair is not lost: until it is
    // published, status and writer coverage count it, and a fresh pass or another owner's continuity publishes it before
    // dropping that resume point.
    for (const recovery of ['a fresh full pass', 'the next owner under another continuity'] as const) {
      test(`a repair whose stopped record could not be appended is counted at once and put on record by ${recovery}, never dropped with the resume point`, async () => {
        const r = await rig();
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        try {
          expect(status(r).reconcile.consecutive_clean_full_passes).toBeGreaterThanOrEqual(1);
          const since = new Date(Date.now() - 1_000);
          const unknownBefore = planAsWrittenSource(r.dir).unknownPaths(since);
          const original = followStatus.appendPass;
          let failed = false;
          const failing = spyOn(followStatus, 'appendPass').mockImplementation((d, p) => {
            if (p.error === 'stopped' && !failed) { failed = true; throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }); }
            return original(d, p);
          });
          let out: Awaited<ReturnType<typeof stopAfterTailRepair>>;
          try { out = await stopAfterTailRepair(r, base); } finally { failing.mockRestore(); }
          const { stopped, size } = out;
          // The injection fired: no record, and the repair is in the resume point.
          expect(failed).toBe(true);
          expect(readPasses(r.dir).filter((p) => p.id === stopped.id)).toHaveLength(0);
          const progress = JSON.parse(readFileSync(join(r.dir, 'reconcile', 'progress.json'), 'utf8')) as { id: string; repaired_rows: number };
          expect(progress.id).toBe(stopped.id);
          expect(progress.repaired_rows).toBeGreaterThanOrEqual(1);
          // Right away, before any other pass runs: the repair already ends the clean streak and counts for writer coverage.
          expect(status(r).reconcile.consecutive_clean_full_passes).toBe(0);
          expect(status(r).reconcile.last_clean_full_pass_at).toBeNull();
          expect(planAsWrittenSource(r.dir).unknownPaths(since)).toBe(unknownBefore + 1);
          const otherOwner = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
            const out = await r.rpc<T>(method, args);
            return (method === 'state' ? { ...(out as Record<string, unknown>), continuity: 'another-owner-continuity' } : out) as T;
          };
          const next = recovery === 'a fresh full pass'
            ? await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full')
            : await new Reconciler({ dir: r.dir, reads: base, rpc: otherOwner, follower: r.follower, intervalRows: size }).run('full', undefined, { resume: true });
          expect(next.error).toBeUndefined();
          expect(next.id).not.toBe(stopped.id);
          expect(next.repaired_rows).toBe(0);
          expectRepairOnRecord(r, stopped.id, since, unknownBefore);
          expect(status(r).reconcile.consecutive_clean_full_passes).toBe(1);
          expect(status(r).reconcile.last_clean_full_pass_at).toBe(next.finished_at);
        } finally { await base.close(); await r.close(); }
      }, 90_000);
    }

    // The stopped pass's record could not be appended once, so its repair is held only in the resume point, and then that
    // resume point cannot be read (an I/O error, or no read permission). Only a missing or torn resume point owes
    // nothing: an unreadable one may hold the repair. Until it can be read, status and writer coverage count it, and a
    // full pass fails, named, and keeps it; once it can be read again, a pass puts the repair on record.
    for (const fault of ['EIO', 'EACCES'] as const) {
      test.skipIf(fault === 'EIO' ? process.platform !== 'linux' : process.getuid?.() === 0)(`a stopped repair whose record could not be appended stays counted and kept while its resume point cannot be read (${fault})`, async () => {
        const r = await rig();
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        const path = join(r.dir, 'reconcile', 'progress.json');
        try {
          expect(status(r).reconcile.consecutive_clean_full_passes).toBeGreaterThanOrEqual(1);
          const since = new Date(Date.now() - 1_000);
          const unknownBefore = planAsWrittenSource(r.dir).unknownPaths(since);
          const original = followStatus.appendPass;
          let failed = false;
          const failing = spyOn(followStatus, 'appendPass').mockImplementation((d, p) => {
            if (p.error === 'stopped' && !failed) { failed = true; throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }); }
            return original(d, p);
          });
          let out: Awaited<ReturnType<typeof stopAfterTailRepair>>;
          try { out = await stopAfterTailRepair(r, base); } finally { failing.mockRestore(); }
          const { stopped, size } = out;
          expect(failed).toBe(true);
          const saved = readFileSync(path, 'utf8');
          expect((JSON.parse(saved) as { id: string }).id).toBe(stopped.id);
          // The resume point cannot be read: a link to a file whose read fails with EIO, or no read permission.
          if (fault === 'EIO') { rmSync(path); symlinkSync('/proc/self/mem', path); } else chmodSync(path, 0o000);
          let readError: unknown = null;
          try { readFileSync(path, 'utf8'); } catch (error) { readError = error; }
          expect((readError as { code?: string } | null)?.code).toBe(fault);
          const present = () => { try { lstatSync(path); return true; } catch { return false; } };
          let statusError: unknown = null;
          let clean: number | null = null;
          try { clean = status(r).reconcile.consecutive_clean_full_passes; } catch (error) { statusError = error; }
          const unknown = planAsWrittenSource(r.dir).unknownPaths(since) - unknownBefore;
          const fresh = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full');
          expect({ statusError, clean, unknown, failedNamed: (fresh.error ?? '').includes('pending_repair_unrecorded'), kept: present() })
            .toEqual({ statusError: null, clean: 0, unknown: 1, failedNamed: true, kept: true });
          expect(readPasses(r.dir).filter((p) => p.id === stopped.id)).toHaveLength(0);
          // Readable again: the next full pass puts the repair on record.
          if (fault === 'EIO') { rmSync(path); writeFileSync(path, saved, { mode: 0o600 }); } else chmodSync(path, 0o600);
          const next = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full');
          expect(next.error).toBeUndefined();
          expectRepairOnRecord(r, stopped.id, since, unknownBefore);
        } finally {
          try { if (lstatSync(path).isSymbolicLink()) rmSync(path); else chmodSync(path, 0o600); } catch { /* already removed */ }
          await base.close(); await r.close();
        }
      }, 90_000);
    }

    // F5. The stopped pass's record could not be appended once, so its repair is held only in the resume point. The next
    // full pass then fails in its setup, before it took that resume point over (its state or seed plan request, or its
    // first read of the primary). A pass that never took the resume point over must not remove it: it is the repair's
    // only record. A later pass that does take it over puts it on record exactly once.
    for (const point of ['state request', 'seed plan request', 'first primary read'] as const) {
      test(`a full pass that fails in its setup (${point}) keeps a stopped repair's only record, and a later pass puts it on record once`, async () => {
        const r = await rig();
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        try {
          const since = new Date(Date.now() - 1_000);
          const unknownBefore = planAsWrittenSource(r.dir).unknownPaths(since);
          const original = followStatus.appendPass;
          let failed = false;
          const failing = spyOn(followStatus, 'appendPass').mockImplementation((d, p) => {
            if (p.error === 'stopped' && !failed) { failed = true; throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }); }
            return original(d, p);
          });
          let out: Awaited<ReturnType<typeof stopAfterTailRepair>>;
          try { out = await stopAfterTailRepair(r, base); } finally { failing.mockRestore(); }
          const { stopped, size } = out;
          expect(failed).toBe(true);
          const held = (): { id: string; repaired_rows: number } | null => {
            try { return JSON.parse(readFileSync(join(r.dir, 'reconcile', 'progress.json'), 'utf8')) as { id: string; repaired_rows: number }; } catch { return null; }
          };
          expect(held()?.id).toBe(stopped.id);
          // The next pass fails before it took the resume point over.
          let thrown = false;
          const boom = () => { thrown = true; return Object.assign(new Error('setup failed'), { code: 'test_setup_failed' }); };
          const rpc = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
            if (!thrown && ((point === 'state request' && method === 'state') || (point === 'seed plan request' && method === 'seedPlan'))) throw boom();
            return r.rpc<T>(method, args);
          };
          const reads = point === 'first primary read'
            ? { pauseMs: 0, read: <T>(fn: Parameters<typeof base.read<T>>[0]): Promise<T> => (thrown ? base.read(fn) : Promise.reject(boom())), close: async () => undefined }
            : base;
          const failedPass = await new Reconciler({ dir: r.dir, reads, rpc, follower: r.follower, intervalRows: size }).run('full', undefined, { resume: true });
          expect(thrown).toBe(true);
          expect(failedPass.error).toContain('test_setup_failed');
          // The repair is still held, and still counted, though the failed pass is on record with no repair.
          const kept = held();
          expect(kept?.id).toBe(stopped.id);
          expect(kept?.repaired_rows).toBeGreaterThanOrEqual(1);
          expect(status(r).reconcile.consecutive_clean_full_passes).toBe(0);
          expect(planAsWrittenSource(r.dir).unknownPaths(since)).toBe(unknownBefore + 1);
          // A later pass takes it over and puts it on record exactly once.
          const next = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full');
          expect(next.error).toBeUndefined();
          expectRepairOnRecord(r, stopped.id, since, unknownBefore);
        } finally { await base.close(); await r.close(); }
      }, 90_000);
    }

    // F5. A pass whose own record cannot be appended at its end (a full disk for a moment) holds repairs: its own, or a
    // stopped pass's it took over and continued. Its resume point is the only other place those counts are, so it is
    // never removed before the record landed; the counts stay there and are counted until a later pass records them.
    for (const holder of ['a fresh pass that repaired rows itself', 'a resumed pass that took over a stopped repair'] as const) {
      test(`${holder} whose own record cannot be appended keeps the repair counts in the resume point until a later pass records them once`, async () => {
        const r = await rig();
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        try {
          const since = new Date(Date.now() - 1_000);
          const unknownBefore = planAsWrittenSource(r.dir).unknownPaths(since);
          const original = followStatus.appendPass;
          let size: number;
          let held: string;
          let failing: ReturnType<typeof spyOn>;
          if (holder === 'a fresh pass that repaired rows itself') {
            const [{ n }] = await ctx.primary().executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages`);
            size = Number(n) + 1;
            await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed Before A Fresh Pass' WHERE id = (SELECT max(id) FROM pages)`);
            let failed = false;
            failing = spyOn(followStatus, 'appendPass').mockImplementation((d, p) => {
              if (!failed && (p.repaired_rows ?? 0) > 0) { failed = true; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }
              return original(d, p);
            });
            let pass: Awaited<ReturnType<Reconciler['run']>>;
            try { pass = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full'); } finally { failing.mockRestore(); }
            expect(failed).toBe(true);
            expect(pass.repaired_rows).toBeGreaterThanOrEqual(1);
            held = pass.id;
          } else {
            let failedStop = false;
            failing = spyOn(followStatus, 'appendPass').mockImplementation((d, p) => {
              if (p.error === 'stopped' && !failedStop) { failedStop = true; throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }); }
              return original(d, p);
            });
            let out: Awaited<ReturnType<typeof stopAfterTailRepair>>;
            try { out = await stopAfterTailRepair(r, base); } finally { failing.mockRestore(); }
            expect(failedStop).toBe(true);
            size = out.size;
            held = out.stopped.id;
            let failedEnd = false;
            failing = spyOn(followStatus, 'appendPass').mockImplementation((d, p) => {
              if (!failedEnd && p.id === held) { failedEnd = true; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }
              return original(d, p);
            });
            let resumed: Awaited<ReturnType<Reconciler['run']>>;
            try { resumed = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full', undefined, { resume: true }); } finally { failing.mockRestore(); }
            expect(failedEnd).toBe(true);
            expect(resumed.id).toBe(held);
            expect(resumed.repaired_rows).toBeGreaterThanOrEqual(1);
          }
          expect(readPasses(r.dir).filter((p) => p.id === held)).toHaveLength(0);
          const progress = JSON.parse(readFileSync(join(r.dir, 'reconcile', 'progress.json'), 'utf8')) as { id: string; repaired_rows: number };
          expect(progress.id).toBe(held);
          expect(progress.repaired_rows).toBeGreaterThanOrEqual(1);
          expect(status(r).reconcile.consecutive_clean_full_passes).toBe(0);
          expect(planAsWrittenSource(r.dir).unknownPaths(since)).toBe(unknownBefore + 1);
          const next = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: size }).run('full');
          expect(next.error).toBeUndefined();
          const rows = readPasses(r.dir).filter((p) => p.id === held);
          expect(rows).toHaveLength(1);
          expect(rows[0]!.repaired_rows).toBeGreaterThanOrEqual(1);
          expect(planAsWrittenSource(r.dir).unknownPaths(since)).toBe(unknownBefore + 1);
          expect(existsSync(join(r.dir, 'reconcile', 'progress.json'))).toBe(false);
        } finally { await base.close(); await r.close(); }
      }, 90_000);
    }

    // The next owner took the seal over and its serving process sent ok:true, which the child applied, but the answer
    // was lost, and neither the veto line nor any revoke reached the child (seal.ts returns the doubt). The child still
    // says valid, under the sealed continuity, so a resume point written under that continuity would be admitted. A
    // foreign write then changes a row in a relation that resume point already walked. The first check must not resume
    // it: it withdraws the confirmation and scans fresh, so the changed row is found.
    test('after a seal confirmation left in doubt, the first check scans fresh: the resume point under the sealed continuity is not reused, and a row changed in a relation it already walked is repaired', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        // A clean pass stopped once pages was walked: its resume point holds pages as done.
        let sawPages = false;
        let small: Reconciler;
        const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          const out = await r.rpc<T>(method, args);
          if (method === 'relationDigest') { if (args?.relation === 'pages') sawPages = true; else if (sawPages) small.stop(); }
          return out;
        };
        small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2 });
        const stopped = await small.run('full', undefined, { resume: true });
        expect(stopped.error).toBe('stopped');
        expect(stopped.repaired_rows).toBe(0);
        const progress = JSON.parse(readFileSync(join(r.dir, 'reconcile', 'progress.json'), 'utf8')) as { id: string; done: string[]; continuity: string };
        expect(progress.id).toBe(stopped.id);
        expect(progress.done).toContain('pages');
        // The owner closes with a seal, and the next owner's child takes it over.
        writeShadowState(r.dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'state-start-1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind } as ShadowState);
        await r.settle();
        r.child.handle({ t: 'seal', db_at: 'mark-1' });
        await r.child.close();
        expect(readFollowerFile(r.dir)?.seal?.continuity).toBe(progress.continuity);
        const waiters = new Map<number, (m: { ok: boolean; value?: unknown; error?: { code: string; message: string } }) => void>();
        const next = new FollowChild({ dir: r.dir, store: async () => r.store, owner: () => true, writeControl: (line) => { const m = JSON.parse(line); waiters.get(m.id)?.(m); } });
        let id = 0;
        const nextRpc = <T,>(method: string, args: Record<string, unknown> = {}): Promise<T> => new Promise<T>((resolve, reject) => {
          const n = ++id;
          waiters.set(n, (m) => { waiters.delete(n); if (m.ok) resolve(m.value as T); else reject(Object.assign(new Error(m.error?.message), { code: m.error?.code })); });
          next.handle({ t: 'rpc', id: n, method, args });
        });
        expect(await nextRpc('state')).toMatchObject({ valid: false, pending_seal: { db_at: 'mark-1' } });
        // Both phases applied in the child (the confirmation is held invalid until the commit); the commit's answer is what was lost.
        expect(await nextRpc('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending', confirmed: true });
        expect(await nextRpc('state')).toMatchObject({ valid: false, continuity: null });
        // The commit carries the settings digest the serving process's check read; the store has not changed since.
        const held = await nextRpc('configHeld');
        expect(await nextRpc('commitSeal', { db_at: 'mark-1', held })).toMatchObject({ valid: true, confirmed: true });
        expect(await nextRpc('state')).toMatchObject({ valid: true, continuity: progress.continuity });
        await ctx.primary().executeRaw(`UPDATE pages SET title = 'Changed While The Confirmation Was In Doubt' WHERE id = (SELECT min(id) FROM pages)`);
        const before = readPasses(r.dir).length;
        const checked = new Reconciler({ dir: r.dir, reads: base, rpc: nextRpc, intervalRows: 2, ready: async () => ({ doubt: 'seal_commit_unacknowledged' }) });
        // The real first check (startNightly runs it FIRST_CHECK_MS after the start) with the real pass.
        await (checked as unknown as { firstRun(): Promise<void> }).firstRun();
        const added = readPasses(r.dir).slice(before);
        expect(added).toHaveLength(1);
        expect(added[0]!.id).not.toBe(stopped.id);
        expect(added[0]!.started_at).not.toBe(stopped.started_at);
        expect(added[0]!.error).toBeUndefined();
        expect(added[0]!.repaired_by_relation.pages ?? 0).toBeGreaterThanOrEqual(1);
        // No clean result came from the old resume point, and the child is valid again only through the fresh pass.
        expect(readPasses(r.dir).some((p) => p.id === stopped.id)).toBe(false);
        expect(existsSync(join(r.dir, 'reconcile', 'progress.json'))).toBe(false);
        expect(await nextRpc('state')).toMatchObject({ valid: true });
        await next.close();
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('a finished pass whose resume point could not be removed is never resumed again: one record per pass, and no clean pass without its own scan', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      const reconcileDir = join(r.dir, 'reconcile');
      const file = join(reconcileDir, 'progress.json');
      const counting = () => {
        const c = { digests: 0, rpc: <T>(method: string, args?: Record<string, unknown>): Promise<T> => { if (method === 'relationDigest') c.digests++; return r.rpc<T>(method, args); } };
        return c;
      };
      try {
        // How many interval digests one whole scan reads.
        const whole = counting();
        expect((await new Reconciler({ dir: r.dir, reads: base, rpc: whole.rpc, follower: r.follower, intervalRows: 2 }).run('full')).error).toBeUndefined();
        expect(whole.digests).toBeGreaterThan(3);
        let small: Reconciler;
        let digests = 0;
        const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          const out = await r.rpc<T>(method, args);
          if (method === 'relationDigest' && ++digests === 3) small.stop();
          return out;
        };
        small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2 });
        const stopped = await small.run('full', undefined, { resume: true });
        expect(stopped.error).toBe('stopped');
        expect(existsSync(file)).toBe(true);
        const cleanBefore = status(r).reconcile.consecutive_clean_full_passes;
        // The pass log stays writable; the directory does not, so removing the finished pass's resume point fails.
        chmodSync(reconcileDir, 0o500);
        const runs: { id: string; digests: number }[] = [];
        try {
          for (let i = 0; i < 3; i++) {
            const c = counting();
            const pass = await new Reconciler({ dir: r.dir, reads: base, rpc: c.rpc, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
            expect(pass.error).toBeUndefined();
            expect(existsSync(file)).toBe(true); // the injected failure fired: the resume point is still there
            runs.push({ id: pass.id, digests: c.digests });
          }
        } finally { chmodSync(reconcileDir, 0o700); }
        // The first run continues the stopped pass; it then is finished, so each later run is a new pass that scans everything.
        expect(runs[0]!.id).toBe(stopped.id);
        expect(runs[0]!.digests).toBeLessThan(whole.digests);
        for (const run of runs.slice(1)) {
          expect(run.id).not.toBe(stopped.id);
          expect(run.digests).toBe(whole.digests);
        }
        const ids = readPasses(r.dir).map((p) => p.id);
        expect(ids.length).toBe(new Set(ids).size);
        expect(ids.filter((id) => id === stopped.id)).toHaveLength(1);
        // Three clean passes, each from its own scan (the first finished the stopped one's remaining intervals).
        expect(status(r).reconcile.consecutive_clean_full_passes).toBe(cleanBefore + 3);
      } finally { await base.close(); await r.close(); }
    }, 120_000);

    test('a half-done pass is not resumed under another continuity, seed or evidence epoch, or without asking', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const file = join(r.dir, 'reconcile', 'progress.json');
        for (const change of [{ continuity: 'another-session-run' }, { seed_id: 'another-seed' }, { epoch_id: 'another-epoch' }, null]) {
          let small: Reconciler;
          let digests = 0;
          const stopping = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
            const out = await r.rpc<T>(method, args);
            if (method === 'relationDigest' && ++digests === 3) small.stop();
            return out;
          };
          small = new Reconciler({ dir: r.dir, reads: base, rpc: stopping, follower: r.follower, intervalRows: 2 });
          const stopped = await small.run('full', undefined, { resume: true });
          expect(stopped.error).toBe('stopped');
          if (change) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...change }));
          const next = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: 2 }).run('full', undefined, change ? { resume: true } : {});
          expect(next.error).toBeUndefined();
          expect(next.id).not.toBe(stopped.id);
          expect(existsSync(file)).toBe(false);
        }
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('an interval read before a delete does not bring the deleted row back', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      let stale = true;
      // The pass's first read of pages is taken, then the page is deleted and followed before the pass uses the rows.
      const reads = { pauseMs: 0, close: () => base.close(), read: async <T>(fn: Parameters<typeof base.read<T>>[0]): Promise<T> => {
        const out = await base.read(fn);
        if (stale && Array.isArray(out) && out.some((row) => (row as { values?: { slug?: string } })?.values?.slug === 'people/alice-example')) { stale = false; await r.wrapped.deletePage('people/alice-example'); await r.settle(); }
        return out;
      } };
      try {
        const pass = await new Reconciler({ dir: r.dir, reads, rpc: r.rpc, follower: r.follower }).run('full');
        expect(pass.error).toBe('restore_invalid'); // the delete dirtied a relation after the pass started, so the child refused the restore
        expect(stale).toBe(false);
        // The delete is relation-level and came after the pass started: the pass cannot cover it, and the next one removes the row.
        expect(status(r).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty' });
        await tick();
        expect((await r.reconciler.run('full')).error).toBeUndefined();
        expect(await r.rust.getPage('people/alice-example')).toBeNull();
        expect(status(r).follower.coverage_watermark.valid).toBe(true);
        expect((await r.reconciler.run('full')).repaired_rows).toBe(0);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // The row-gone race: an interval of a relation that hangs off pages is read, then its page is deleted on the primary and
    // followed into the store, and only then is the interval written. The store refuses rows whose page is gone (the
    // whole write rolls back), and that refusal ends the pass. These scenarios pin what the pass does about it.
    // The no-delay follower takes a plain delete by slug as a table-level recheck (the page is gone before its id can be
    // read), so a plain delete no longer reaches the store mid-pass: `resave` saves the page again at its slug, and the
    // store then displaces the old page and its rows, which is the path that still makes the store refuse.
    describe('a page deleted between the read of an interval and its write', () => {
      async function raced(opts: { deleteOnce: boolean; failEvery?: boolean; invalidateWhole?: boolean; resave?: boolean }) {
        const r = await rig();
        const base = openReadSource(ctx.primary(), { pauseMs: 0 });
        const writes: Array<{ relation: string; generation: number; rows: number }> = [];
        const calls: string[] = [];
        let reads = 0;
        let deleted = false;
        const rpc = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
          calls.push(method);
          if (method === 'relationDigest' && args?.relation === 'tags' && opts.deleteOnce && !deleted) {
            // The tags interval was read just before this call: its page goes now, and the store has applied that before the write.
            deleted = true;
            await r.wrapped.deletePage('people/alice-example');
            if (opts.resave) await r.wrapped.putPage('people/alice-example', PERSON('Alice Example'));
            await r.settle();
            // A write the follower could not carry (as a full queue loses one) invalidates the whole watermark during the pass.
            if (opts.invalidateWhole) r.follower.invalidate('queue_overflow');
          }
          if (method === 'replaceInterval' && args?.relation === 'tags') {
            writes.push({ relation: 'tags', generation: args.generation as number, rows: (args.rows as unknown[]).length });
            if (opts.failEvery) throw Object.assign(new Error('page_not_found: the page of a tags row is not in the store'), { code: 'page_not_found' });
          }
          return r.rpc<T>(method, args);
        };
        const counting = { pauseMs: 0, close: () => base.close(), read: <T>(fn: Parameters<typeof base.read<T>>[0]): Promise<T> => { reads++; return base.read(fn); } };
        const reconciler = new Reconciler({ dir: r.dir, reads: counting, rpc, follower: r.follower });
        return { r, base, writes, calls, reads: () => reads, reconciler };
      }

      test('the interval is read again with a newer generation and written again, and the pass does not fail', async () => {
        const { r, base, writes, reconciler } = await raced({ deleteOnce: true, resave: true });
        try {
          const pass = await reconciler.run('full');
          expect(pass.error).toBe('restore_invalid'); // the pass itself did not fail; the child refused its restore (the delete dirtied a relation after it started)
          // The first write carried alice's tag (read before the delete); the retry read the interval fresh, so it has none.
          expect(writes.length).toBe(2);
          expect(writes[0]!.rows).toBe(1);
          expect(writes[1]!.rows).toBe(0);
          expect(writes[1]!.generation).toBeGreaterThan(writes[0]!.generation);
          expect((await r.rust.getPage('people/alice-example'))?.id).toBe((await ctx.primary().getPage('people/alice-example'))!.id); // the page saved again, not the old one
          // The delete itself invalidated relations while this pass ran, so this pass restores nothing (it started before them);
          // a full pass that follows finds the store equal and restores the watermark.
          expect((await r.reconciler.run('full')).repaired_rows).toBe(0);
          expect((await r.rpc<{ valid: boolean }>('state')).valid).toBe(true);
        } finally { await base.close(); await r.close(); }
      }, 90_000);

      test('a dirty pass for one relation survives the same race: the interval is read again and written again, and the pass does not fail', async () => {
        const { r, base, writes, reconciler } = await raced({ deleteOnce: true, failEvery: false, resave: true });
        try {
          const pass = await reconciler.run('dirty', ['tags']);
          expect(pass.error).toBeUndefined();
          expect(writes.length).toBe(2);
          expect(writes[1]!.generation).toBeGreaterThan(writes[0]!.generation);
        } finally { await base.close(); await r.close(); }
      }, 90_000);

      test('a plain delete mid-pass no longer reaches the store before the write: no refusal, one write, and the next pass clears the page', async () => {
        const { r, base, writes, reconciler } = await raced({ deleteOnce: true });
        try {
          const pass = await reconciler.run('full');
          expect(pass.error ?? '').not.toContain('page_not_found');
          expect(writes.length).toBe(1); // the store still held the page, so it took the interval read before the delete
          expect(await r.rust.getPage('people/alice-example')).not.toBeNull(); // the delete is a table-level recheck, not yet run
          // The recheck: the pass that follows removes the page and its tags, and the one after it finds nothing left to repair.
          expect((await r.reconciler.run('full')).error).toBeUndefined();
          expect(await r.rust.getPage('people/alice-example')).toBeNull();
          expect(await r.rust.getTags('people/alice-example')).toEqual([]);
          const after = await r.reconciler.run('full');
          expect(after.repaired_rows).toBe(0);
          expect(after.follower_misses).toBe(0);
          expect((await r.rpc<{ valid: boolean }>('state')).valid).toBe(true);
        } finally { await base.close(); await r.close(); }
      }, 90_000);

      test('a store that keeps refusing is tried the bounded number of times (one write and three re-reads), and then the pass fails as before', async () => {
        const { r, base, writes, calls, reconciler } = await raced({ deleteOnce: false, failEvery: true });
        try {
          const pass = await reconciler.run('full');
          expect(writes.length).toBe(4);
          expect(new Set(writes.map((w) => w.generation)).size).toBe(4); // each attempt is a fresh read
          expect(pass.error).toContain('page_not_found');
          // A failed pass restores nothing: it never asks the store to mark the watermark valid.
          expect(calls.includes('watermark')).toBe(false);
        } finally { await base.close(); await r.close(); }
      }, 90_000);

      test('an error that is not a missing page is not retried', async () => {
        const { r, base, writes, reconciler } = await raced({ deleteOnce: false, failEvery: true });
        try {
          const failing = new Reconciler({
            dir: r.dir, reads: { pauseMs: 0, close: () => base.close(), read: (fn) => base.read(fn) }, follower: r.follower,
            rpc: async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
              if (method === 'replaceInterval' && args?.relation === 'tags') { writes.push({ relation: 'tags', generation: args.generation as number, rows: 0 }); throw Object.assign(new Error('disk full'), { code: 'store_io' }); }
              return r.rpc<T>(method, args);
            },
          });
          const before = writes.length;
          const pass = await failing.run('full');
          expect(writes.length - before).toBe(1);
          expect(pass.error).toContain('store_io');
        } finally { await base.close(); await r.close(); }
      }, 90_000);

      // The retry timer is the reconciler's own (a serving process has one); the test takes the two timers a started reconciler
      // sets (its first check, and the retry) out of real time and fires the retry itself, so no pass is started by hand.
      function takeTimers() {
        const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
        const held = new Map<unknown, { ms: number; by: string; fire: () => void }>();
        const set = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
          const by = /planFullRetry|startNightly/.exec(new Error().stack ?? '')?.[0];
          if (!by) return real.set(fn, ms, ...rest);
          const handle = real.set(() => undefined, 2 ** 30);
          (handle as { unref?: () => void }).unref?.();
          held.set(handle, { ms: ms ?? 0, by, fire: fn });
          return handle;
        }) as never);
        const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: never) => { held.delete(handle); real.clear(handle); }) as never);
        return {
          retries: () => [...held.values()].filter((t) => t.by === 'planFullRetry').map((t) => t.ms),
          fireRetry: () => { const [handle, t] = [...held].find(([, t]) => t.by === 'planFullRetry')!; held.delete(handle); t.fire(); },
          release: () => { set.mockRestore(); clear.mockRestore(); },
        };
      }

      test('a delete during a repair ends with the shadow valid, without anyone starting a pass: the pass that saw it armed a retry, and the retry restores the watermark', async () => {
        const { r, base, reconciler } = await raced({ deleteOnce: true });
        const timers = takeTimers();
        try {
          reconciler.startNightly();
          expect((await reconciler.run('full')).error).toBe('restore_invalid');
          // The delete dirtied a relation after this pass started, so the child refused its restore: the shadow is invalid.
          expect((await r.rpc<{ valid: boolean }>('state')).valid).toBe(false);
          expect(timers.retries()).toEqual([60_000]);
          await tick();
          timers.fireRetry();
          await reconciler.idle(60_000);
          expect((await r.rpc<{ valid: boolean }>('state')).valid).toBe(true);
          expect(timers.retries()).toEqual([]); // the retry ended clean, so none is set
        } finally { timers.release(); reconciler.stop(); await base.close(); await r.close(); }
      }, 90_000);

      test('a delete during a repair and another write the follower could not carry: the pass restores nothing, a retry is armed anyway, and it ends valid', async () => {
        const { r, base, reconciler } = await raced({ deleteOnce: true, invalidateWhole: true });
        const timers = takeTimers();
        try {
          reconciler.startNightly();
          const pass = await reconciler.run('full');
          expect(pass.error).toBe('restore_invalidated');
          expect((await r.rpc<{ valid: boolean }>('state')).valid).toBe(false);
          expect(timers.retries()).toEqual([60_000]);
          await tick();
          timers.fireRetry();
          await reconciler.idle(60_000);
          expect((await r.rpc<{ valid: boolean }>('state')).valid).toBe(true);
        } finally { timers.release(); reconciler.stop(); await base.close(); await r.close(); }
      }, 90_000);
    });

    // A failed full pass is put on record and its resume point removed, so the retry that follows it is a fresh pass even when it asks to resume.
    test('a full pass that fails partway leaves no resume point, so its retry walks the whole brain again', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        let digests = 0;
        const failing = new Reconciler({
          dir: r.dir, reads: base, follower: r.follower, intervalRows: 2,
          rpc: async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
            if (method === 'relationDigest' && ++digests === 3) throw Object.assign(new Error('disk full'), { code: 'store_io' });
            return r.rpc<T>(method, args);
          },
        });
        const passes = readPasses(r.dir).length;
        const failed = await failing.run('full', undefined, { resume: true });
        expect(failed.error).toContain('store_io');
        expect(readPasses(r.dir)).toHaveLength(passes + 1);
        expect(existsSync(join(r.dir, 'reconcile', 'progress.json'))).toBe(false);
        let retryDigests = 0;
        let firstLo: unknown = 'unset';
        const retry = await new Reconciler({
          dir: r.dir, reads: base, follower: r.follower, intervalRows: 2,
          rpc: async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
            if (method === 'relationDigest' && ++retryDigests === 1) firstLo = args?.lo;
            return r.rpc<T>(method, args);
          },
        }).run('full', undefined, { resume: true });
        expect(retry.error).toBeUndefined();
        expect(retry.id).not.toBe(failed.id); // a resumed pass keeps the id of the one it continues
        expect(firstLo).toBeNull(); // it starts at the beginning of the first relation
        expect(retryDigests).toBeGreaterThan(3); // and reads more than the three intervals the failed pass got through
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    test('it repairs a missing row and an extra row', async () => {
      const r = await rig();
      try {
        const primary = ctx.primary();
        await primary.executeRaw(`DELETE FROM tags WHERE page_id = (SELECT id FROM pages WHERE slug = 'people/alice-example')`);
        await primary.putPage('people/carol-example', PERSON('Carol Example')); // behind the follower: the unwrapped primary
        const pass = await r.reconciler.run('full');
        expect(pass.repaired_by_relation.tags).toBe(1);
        // Deleting alice's tag fires the knowledge_revision trigger on her page row: that row differs too.
        expect(pass.repaired_by_relation.pages).toBe(2);
        expect(await r.rust.getTags('people/alice-example')).toEqual([]);
        expect((await r.rust.getPage('people/carol-example'))?.title).toBe('Carol Example');
      } finally { await r.close(); }
    }, 90_000);

    test('a clean interval still raises the fence: an older apply that arrives after the pass changes nothing', async () => {
      const r = await rig();
      try {
        const key = [{ name: 'key', type: 'text', collatable: true, category: 'S', generated: false }];
        const sort = sortKey(key, ['gen_probe']).toString('hex');
        const apply = (generation: number, value: string) => r.store.replaceRelationRows(
          r.seedId, 'config', generation, [{ sort, key: { key: 'gen_probe' } }], [{ key: 'gen_probe', value }],
          [{ sort, digest: rowDigest({ key: 'gen_probe', value }).toString('hex') }]);
        await ctx.primary().executeRaw(`INSERT INTO config (key, value) VALUES ('gen_probe', 'current') ON CONFLICT (key) DO UPDATE SET value = 'current'`);
        expect((await r.reconciler.run('full')).repaired_rows).toBeGreaterThanOrEqual(1);
        // A follower read taken now carries this generation; its apply is still on the way when the next pass verifies the store.
        const early = nextGeneration();
        await tick();
        const clean = await r.reconciler.run('full');
        expect(clean.repaired_rows).toBe(0);
        const late = await apply(early, 'intermediate');
        expect(late.skipped_older).toBe(1);
        expect(await r.rust.getConfig('gen_probe')).toBe('current');
      } finally { await r.close(); }
    }, 90_000);

    test('displacing a page also marks its tags dirty, and a pass over what was reported leaves the store equal', async () => {
      const dirtied: string[] = [];
      const r = await rig({ dirty: (relation) => dirtied.push(relation) });
      try {
        const primary = ctx.primary();
        const tagsOf = async (slug: string) => (await primary.getTags(slug)).sort();
        expect(await tagsOf('people/alice-example')).not.toEqual([]);
        // Acme takes alice's slug and alice is renamed, but only acme's change reaches the follower: alice, still unrenamed in the store, is displaced.
        await primary.executeRaw(`UPDATE pages SET slug = 'people/alice-renamed' WHERE slug = 'people/alice-example'`);
        await primary.executeRaw(`UPDATE pages SET slug = 'people/alice-example' WHERE slug = 'companies/acme-example'`);
        r.follower.publish({ seq: 3_000_000, committed_at: Date.now(), items: [{ kind: 'rows', relation: 'pages', selector: { slug: 'people/alice-example' }, before_keys: null }] });
        await r.settle();
        expect(dirtied).toContain('pages');
        expect(dirtied).toContain('tags');
        await tick();
        expect((await r.reconciler.run('dirty', [...new Set(dirtied)])).error).toBeUndefined();
        expect(await r.rust.getTags('people/alice-renamed')).toEqual(await tagsOf('people/alice-renamed'));
        const pass = await r.reconciler.run('full');
        expect(pass.repaired_rows).toBe(0);
      } finally { await r.close(); }
    }, 90_000);

    // Readiness asks for three consecutive clean full passes. A full pass whose rewrite moved rows aside restored nothing, so it
    // must not count, and the one after it that moves none is the first clean one.
    test('a full pass whose rewrite displaced rows is not a clean pass: it ends with restore_displaced, and the next one is the first clean pass', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      const rpc = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        const out = await r.rpc<T>(method, args);
        return method === 'replaceInterval' && args?.relation === 'tags' ? { ...(out as object), displaced: 1 } as T : out;
      };
      try {
        const pass = await new Reconciler({ dir: r.dir, reads: base, rpc, follower: r.follower }).run('full');
        expect(status(r).reconcile).toMatchObject({ state: 'error', consecutive_clean_full_passes: 0 });
        expect(pass.error).toBe('restore_displaced');
        await tick();
        expect((await r.reconciler.run('full')).error).toBeUndefined();
        expect(status(r).reconcile).toMatchObject({ state: 'ok', consecutive_clean_full_passes: 1 });
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // The same rule across a restart: rows displaced in a relation that was already checkpointed are not seen again by the
    // process that finishes the pass, so the resume point must carry that they were displaced.
    async function stoppedAfterDisplacing(r: FollowRig, base: ReturnType<typeof openReadSource>) {
      let displaced = false;
      let small!: Reconciler;
      const rpc = async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        if (displaced && method === 'relationDigest' && args?.relation !== 'tags') small.stop(); // the tags relation is done and checkpointed
        const out = await r.rpc<T>(method, args);
        if (method === 'replaceInterval' && args?.relation === 'tags') { displaced = true; return { ...(out as object), displaced: 1 } as T; }
        return out;
      };
      small = new Reconciler({ dir: r.dir, reads: base, rpc, follower: r.follower, intervalRows: 2 });
      const stopped = await small.run('full', undefined, { resume: true });
      const file = join(r.dir, 'reconcile', 'progress.json');
      return { stopped, file, progress: JSON.parse(readFileSync(file, 'utf8')) as { done: string[]; verified: boolean; displaced?: boolean } & Record<string, unknown> };
    }

    test('a full pass that displaced rows, was stopped after that relation was checkpointed and then resumed, is not a clean pass', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const { stopped, progress } = await stoppedAfterDisplacing(r, base);
        expect(stopped.error).toBe('stopped');
        expect(progress.done).toContain('tags');
        expect(progress.verified).toBe(false);
        const resumed = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
        expect(resumed.id).toBe(stopped.id);
        expect(status(r).reconcile).toMatchObject({ state: 'error', consecutive_clean_full_passes: 0 });
        expect(resumed.error).toBe('restore_displaced');
        expect(progress.displaced).toBe(true);
      } finally { await base.close(); await r.close(); }
    }, 90_000);

    // A resume point written before the field existed cannot say whether rows were displaced, so it is not continued: the
    // pass starts again from the beginning and is counted only for what it verifies itself.
    test('a resume point written without the displaced field is not continued: the pass walks the whole brain again', async () => {
      const r = await rig();
      const base = openReadSource(ctx.primary(), { pauseMs: 0 });
      try {
        const { stopped, file, progress } = await stoppedAfterDisplacing(r, base);
        const { displaced: _dropped, ...older } = progress;
        writeFileSync(file, JSON.stringify(older));
        const next = await new Reconciler({ dir: r.dir, reads: base, rpc: r.rpc, follower: r.follower, intervalRows: 2 }).run('full', undefined, { resume: true });
        expect(next.id).not.toBe(stopped.id);
        expect(next.error).toBeUndefined();
        expect(status(r).reconcile.consecutive_clean_full_passes).toBeGreaterThanOrEqual(1);
      } finally { await base.close(); await r.close(); }
    }, 90_000);
  });

  describe('managed brain', () => {
    // The brain keeps its files in a checkout (persistence_brain.enabled); shadow mode must leave every persistence_* row and that checkout alone.
    async function managedRig(): Promise<{ r: FollowRig; contentRoot: string; before: Snapshot; snap: () => Promise<Snapshot> }> {
      const primary = ctx.primary();
      await fillSeedFixture(primary);
      await primary.executeRaw('INSERT INTO git_canonical_brain(singleton, strict_sources) VALUES (1, 0) ON CONFLICT (singleton) DO NOTHING'); // a fresh brain has this row; the PGLite test reset clears it
      await primary.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const contentRoot = join(ctx.tempDir(), 'content-root');
      mkdirSync(join(contentRoot, 'people'), { recursive: true });
      writeFileSync(join(contentRoot, 'people', 'alice-example.md'), '# Alice Example\n');
      writeFileSync(join(contentRoot, 'index.md'), '# index\n');
      const snap = async () => ({ tables: await snapshotPersistence(primary), files: snapshotTree(contentRoot) });
      const before = await snap(); // taken before the seed, so the seed is covered too
      const r = await openFollowRig(primary, ctx.addon(), ctx.tempDir(), ctx.kind);
      return { r, contentRoot, before, snap };
    }

    test('seeding, following a batch of writes and a full reconcile pass change no persistence_* row and nothing in the content root', async () => {
      const { r, before, snap } = await managedRig();
      try {
        expect(before.tables.persistence_brain!.some((row) => row.includes('"enabled":true'))).toBe(true);
        expect(Object.keys(before.files)).toContain('people/alice-example.md');
        const first = await r.reconciler.run('full');
        expect(first.error).toBeUndefined();
        // A managed brain accepts canonical writes only from a writer that names its source, as the persistence coordinator does.
        await r.wrapped.transaction(async (tx) => {
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.putPage('people/bob-example', PERSON('Bob Example'));
          await tx.addLink('people/bob-example', 'companies/acme-example', 'works at', 'works_at');
          await tx.deletePage('people/alice-example');
        });
        await r.settle();
        await tick();
        const pass = await r.reconciler.run('full');
        expect(pass.error).toBeUndefined();
        // The follower applied the writes, and the pass found nothing it had missed.
        expect((await r.rust.getPage('people/bob-example'))?.title).toBe('Bob Example');
        expect((await r.rust.getLinks('people/bob-example')).map((l) => l.to_slug)).toEqual(['companies/acme-example']);
        expect(await r.rust.getPage('people/alice-example')).toBeNull();
        expect(status(r).follower.applied_rows).toBeGreaterThan(0);
        expect(pass.follower_misses).toBe(0);
        // The writes changed pages and links on the brain; they and shadow mode left everything else alone.
        const after = await snap();
        expect(after.tables).toEqual(before.tables);
        expect(after.files).toEqual(before.files);
      } finally { await r.close(); }
    }, 120_000);

    test('the snapshot check catches a write to a persistence_* table and to the content root', async () => {
      const { r, contentRoot, before, snap } = await managedRig();
      try {
        await ctx.primary().executeRaw("UPDATE persistence_brain SET activated_at = '2026-01-02T03:04:05Z' WHERE singleton = 1");
        expect((await snap()).tables).not.toEqual(before.tables);
        await ctx.primary().executeRaw('UPDATE persistence_brain SET activated_at = NULL WHERE singleton = 1');
        expect((await snap()).tables).toEqual(before.tables);
        writeFileSync(join(contentRoot, 'index.md'), '# index changed\n');
        expect((await snap()).files).not.toEqual(before.files);
      } finally { await r.close(); }
    }, 90_000);
  });

  describe('fingerprints and allocators', () => {
    test('a fact the follower applies is fingerprint-checked, and the probe passes against this primary', async () => {
      const r = await rig();
      try {
        await r.wrapped.insertFact({ fact: 'Bob likes C++ and .NET, v3.5.', entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
        await r.settle();
        const s = status(r);
        expect(s.fingerprints.checked_rows).toBeGreaterThanOrEqual(1);
        expect(s.fingerprints.mismatches).toBe(0);
        expect(s.fingerprints.probe).toMatchObject({ state: 'pass', mismatches: 0 });
        expect(s.fingerprints.probe.server_version).not.toBeNull();
      } finally { await r.close(); }
    }, 90_000);

    test('the allocator check verifies the store hands out ids above the primary', async () => {
      const r = await rig();
      try {
        const s = status(r);
        expect(s.allocators.verified).toBe(true);
        expect(s.allocators.checked_at).not.toBeNull();
      } finally { await r.close(); }
    }, 90_000);

    test('a full pass counts the primary refresh rows a swap must drain first', async () => {
      const r = await rig();
      try {
        expect(status(r).primary_refreshes).toMatchObject({ nonterminal_rows: 0 });
        const primary = ctx.primary();
        const [wt] = await primary.executeRaw<{ id: string }>('INSERT INTO persistence_worktrees(owner_host_id) VALUES(gen_random_uuid()) RETURNING id::text AS id');
        await primary.executeRaw(`INSERT INTO persistence_worktree_refreshes(worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref)
          VALUES($1::uuid,ARRAY['default'],gen_random_uuid(),1,1,'fenced',$2,$3,'origin/main')`, [wt!.id, 'a'.repeat(40), 'b'.repeat(40)]);
        expect((await r.reconciler.run('full')).nonterminal_refresh_rows).toBe(1);
        const s = status(r);
        expect(s.primary_refreshes.nonterminal_rows).toBe(1);
        expect(s.primary_refreshes.checked_at).toBe(s.reconcile.last_pass!.finished_at);
        await primary.executeRaw("UPDATE persistence_worktree_refreshes SET state='aborted', completed_at=now()");
        await r.reconciler.run('full');
        expect(status(r).primary_refreshes.nonterminal_rows).toBe(0);
      } finally { await r.close(); }
    }, 90_000);
  });
}
