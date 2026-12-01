/**
 * Two Rust-engine members that must keep the SQL engines' behaviour where the parity suite cannot compare answers.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: (1) `readAdmissionSource` on a guest source returns the source's guest_sources row (its writers and
 *    trust ceiling), as the SQL engines' LEFT JOIN does; a source whose config says guest but that has no guest row
 *    (only upsertGuestSource makes one) returns `guest_writers: null`, as on SQL; an ordinary source returns its row.
 *    (2) `replaceDerivedLinks` primes the pack relation semantics when the caller did not (`semanticsPrimed` unset),
 *    as derived-links.ts does on PGLite and Postgres, and skips the priming when the caller says it primed them.
 *    (3) `lockEffectGuard` answers the owner host and state of a recorded worktree, as the SQL guard reads the worktree
 *    row, so an effect bound to a worktree runs on its active owner (persistence/effect-recovery.ts guardEffectSource).
 *  - Regression: a guest source admitted with `guest_writers: null` (the guest writer and attribution checks skipped),
 *    derived edges published under stale relation semantics, and a worktree effect that waits forever on
 *    owner_unavailable because the guard read no owner.
 *  - Why existing coverage misses it: no parity case reads admission for a guest source, and the semantics are
 *    process-wide state no parity answer exposes.
 *  - Seam: spyOn on the repo's own `primeRelationSemantics` export, which the Rust member imports by name.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import * as semanticsPack from '../src/core/link-semantics-pack.ts';
import { createRustSource, openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

describe.skipIf(!rustArmRequested())('Rust engine: guest admission and derived-link semantics', () => {
  let engine: BrainEngine;
  let dir: string;

  beforeAll(async () => {
    const opened = await openRustBrain();
    engine = opened.engine as unknown as BrainEngine;
    dir = opened.dir;
    await createRustSource(engine, 'guest-src', { guest: true });
    await createRustSource(engine, 'config-guest-src', { guest: true });
    await createRustSource(engine, 'plain-src', {});
    await engine.upsertGuestSource('guest-src', ['writer-a'], 'agent_written');
  }, 120_000);
  afterAll(async () => {
    await engine.disconnect();
    removeBrainDir(dir);
  });

  test('readAdmissionSource returns a guest source\'s writers and trust ceiling and serves an ordinary one', async () => {
    const guest = await engine.readAdmissionSource('guest-src');
    expect(guest).toMatchObject({ guest_writers: ['writer-a'], guest_trust_ceiling: 'agent_written', guest_sources_hidden: false });
    const configOnly = await engine.readAdmissionSource('config-guest-src');
    expect(configOnly).not.toBeNull();
    expect(configOnly!.guest_writers ?? null).toBeNull();
    const plain = await engine.readAdmissionSource('plain-src');
    expect(plain).not.toBeNull();
    expect(plain!.guest_writers ?? null).toBeNull();
    expect(await engine.readAdmissionSource('no-such-source')).toBeNull();
  });

  describe('replaceDerivedLinks relation semantics', () => {
    let spy: ReturnType<typeof spyOn> | undefined;
    afterEach(() => spy?.mockRestore());

    async function replace(opts: { semanticsPrimed?: boolean }) {
      await engine.putPage('sem/origin', { type: 'note', title: 'o', compiled_truth: 'o', timeline: '' });
      await engine.putPage('sem/target', { type: 'note', title: 't', compiled_truth: 't', timeline: '' });
      const snap = await engine.readPageSnapshot('sem/origin', { sourceId: 'default' });
      const origin = { slug: 'sem/origin', sourceId: 'default', expectedRevision: snap!.revision, sourceIncarnation: snap!.sourceIncarnation };
      spy = spyOn(semanticsPack, 'primeRelationSemantics');
      await engine.replaceDerivedLinks(origin, [{ from_slug: 'sem/origin', to_slug: 'sem/target', link_type: 'cites', link_source: 'markdown' }], opts);
      return spy.mock.calls.length;
    }

    test('primes them when the caller did not', async () => {
      expect(await replace({})).toBe(1);
    });

    test('does not prime them when the caller says it did', async () => {
      expect(await replace({ semanticsPrimed: true })).toBe(0);
    });
  });

  test('lockEffectGuard answers the owner and state of a recorded worktree, and null for none', async () => {
    const host = crypto.randomUUID(), worktreeId = crypto.randomUUID();
    const store = (await (engine as unknown as { storeFor(m: string): Promise<{ brain: { insertWorktree(input: object): Promise<unknown> } }> }).storeFor('lockEffectGuard')).brain;
    await store.insertWorktree({ id: worktreeId, ownerHostId: host });
    const answers = await engine.transaction(async tx => [await tx.lockEffectGuard(null), await tx.lockEffectGuard(worktreeId), await tx.lockEffectGuard(crypto.randomUUID())]);
    expect(answers).toEqual([null, { owner_host_id: host, state: 'active' }, null]);
  });
});
