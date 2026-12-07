/**
 * BrainEngine parity: the owned-content reads of repair content-receipt-root, shared-skills content freshness and the
 * graduation verify (listOwnedContentRows, readContentReceiptBinding, engine-sql/owned-content.ts), on a managed brain
 * whose content sources hold writer bindings.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on the same sources, content receipts, worktrees, host bindings, source bindings and write requests, both
 *    members answer the same rows on PGLite, Postgres (DATABASE_URL) and Rust (GBRAIN_TEST_RUST_ARM=1): the active owned
 *    source with its owner root, relative path and pending and recovering counts; no row while the brain is not managed
 *    (unless the caller inherits persistence); and the receipt binding of a source whose worktree is draining.
 *  - Regression: both members answered "a Rust brain is never managed" (an empty list and null) although the Rust store
 *    keeps the worktrees, host bindings, source bindings, brain mode and requests, so on a managed Rust brain a stale
 *    content receipt root was never rebound and graduation verify saw no owned content.
 *  - Why existing coverage misses it: repair-bookkeeping.test.ts calls both on a brain with no binding, where the empty
 *    answer is right on every arm.
 *  - Seam: none. Rows go in through typed writers (the claim store, insertWriteRequest, setBrainEnabled, setConfig).
 *    Generated ids (brain id, incarnations) are compared by shape.
 */
import { describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { seedHostBinding, seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const HOST = '00000000-0000-4000-8000-0000000000c1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const receipt = (id: string, incarnation: string) => JSON.stringify({ version: 1, source_id: id, source_incarnation: incarnation, owned_root: true,
  stage: 'complete', status: 'ready', repository_kind: 'content_directory', root: `/var/tmp/owned-content-${id}` });

/** One request on the source's live incarnation, in `state`. */
async function request(engine: BrainEngine, sourceId: string, incarnation: string, state: 'queued' | 'deferred'): Promise<void> {
  const keys = ['principal:local_cli:owned-content', 'brain'];
  await engine.lockPersistenceCounters(keys);
  await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: 'owned-content', requestId: randomUUID(), operation: 'put_page', sourceId,
    sourceIncarnation: incarnation, pageId: null, slug: `notes/${randomUUID().slice(0, 8)}`, worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: {}, authority: {}, intentBytes: 10, terminalReservation: 4096, targetKind: 'page',
    protocolVersion: 1, admitterVersion: 'v-test', admitterHostId: null, counterKeys: keys, clientRequestId: null,
    state, deferredRefreshId: null,
  });
}

/** A content source bound to a worktree in `state`, owned by HOST at its own root; returns its incarnation. */
async function owned(engine: BrainEngine, backend: Parameters<typeof createSource>[1], id: string, state: 'active' | 'draining'): Promise<string> {
  const root = `/var/tmp/owned-content-${id}`;
  const incarnation = await seedSource(engine, backend, id, root);
  await engine.setConfig(`shared_skills.content.v1.${id}.${incarnation}`, receipt(id, incarnation));
  const worktree = await seedWorktree(engine, HOST, state);
  await seedHostBinding(engine, worktree, HOST, root);
  await seedSourceBinding(engine, id, incarnation, worktree, `content/${id}`);
  return incarnation;
}

describe('owned-content reads on a managed brain', () => {
  parityTest(
    'listOwnedContentRows and readContentReceiptBinding answer the owner binding of a bound content source and honour the brain mode',
    { methods: ['setConfig', 'worktreeClaimStore', 'writerReleaseStore', 'insertWriteRequest', 'lockPersistenceCounters', 'listOwnedContentRows', 'readContentReceiptBinding'], timeout: 60_000 },
    async (engine, backend) => {
      const active = await owned(engine, backend, 'notes', 'active');
      await owned(engine, backend, 'draining', 'draining');
      // A receipt and a source with no binding at all, and a binding at a replaced incarnation.
      const bare = await seedSource(engine, backend, 'bare', '/var/tmp/owned-content-bare');
      await engine.setConfig(`shared_skills.content.v1.bare.${bare}`, receipt('bare', bare));
      const stale = await seedSource(engine, backend, 'stale', '/var/tmp/owned-content-stale');
      await engine.setConfig(`shared_skills.content.v1.stale.${stale}`, receipt('stale', stale));
      await seedSourceBinding(engine, 'stale', randomUUID(), await seedWorktree(engine, HOST), '');
      await request(engine, 'notes', active, 'queued');
      await request(engine, 'notes', active, 'queued');
      await request(engine, 'notes', active, 'deferred');

      const view = (rows: Awaited<ReturnType<BrainEngine['listOwnedContentRows']>>) => rows.map(row => {
        expect(row.incarnation).toMatch(UUID);
        expect(row.brain_id).toMatch(UUID);
        return { id: row.id, local_path: row.local_path, last_commit: row.last_commit, owner_root: row.owner_root, relative_path: row.relative_path,
          pending: row.pending, recovering: row.recovering, receipt: JSON.parse(row.receipt).root, config: row.config };
      });
      const bindingOf = async (id: string) => {
        const row = await engine.readContentReceiptBinding(id);
        if (!row) return null;
        expect(row.incarnation).toMatch(UUID);
        expect(row.brain_id).toMatch(UUID);
        expect(row.owner_host_id).toBe(HOST);
        return { key: row.key.replace(/\.[0-9a-f-]{36}$/, '.<incarnation>'), root: JSON.parse(row.value).root, manifest: row.manifest, worktree_root: row.worktree_root, relative_path: row.relative_path };
      };

      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      const managed = {
        all: view(await engine.listOwnedContentRows(null, false)),
        named: view(await engine.listOwnedContentRows(['notes', 'bare'], false)),
        other: view(await engine.listOwnedContentRows(['draining'], false)),
        none: view(await engine.listOwnedContentRows([], false)),
      };
      expect(managed.all.map(row => row.id)).toEqual(['notes']);
      expect(managed.all[0]).toMatchObject({ owner_root: '/var/tmp/owned-content-notes', relative_path: 'content/notes', pending: 2, recovering: 0 });
      expect(managed.named).toEqual(managed.all);
      expect(managed.other).toEqual([]);
      expect(managed.none).toEqual([]);

      const bindings = { notes: await bindingOf('notes'), draining: await bindingOf('draining'), bare: await bindingOf('bare'), stale: await bindingOf('stale'), missing: await bindingOf('missing') };
      expect(bindings.notes).toMatchObject({ worktree_root: '/var/tmp/owned-content-notes', relative_path: 'content/notes' });
      expect(bindings.draining).toMatchObject({ worktree_root: '/var/tmp/owned-content-draining' });
      expect([bindings.bare, bindings.stale, bindings.missing]).toEqual([null, null, null]);

      await (await engine.writerReleaseStore()).setBrainEnabled(false);
      const unmanaged = { own: view(await engine.listOwnedContentRows(null, false)), inherited: view(await engine.listOwnedContentRows(null, true)), binding: await bindingOf('notes') };
      expect(unmanaged.own).toEqual([]);
      expect(unmanaged.inherited).toEqual(managed.all);
      expect(unmanaged.binding).toEqual(bindings.notes);
      return { managed, bindings, unmanaged };
    },
  );
});
