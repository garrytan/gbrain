/**
 * Populated three-engine proof for the Part 6a access-control capability batch.
 *
 * OAuth uses its typed registration boundary: a valid bound source is accepted,
 * while a missing bound source yields a real positive diagnostic row on arms
 * where the migration's optional foreign-key installation is absent. Reader
 * diagnostics use typed page/member/version producers and retain malformed,
 * unknown, removed, private, and historical rows as real counterexamples.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, arms } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({
  type: 'note' as const,
  title,
  compiled_truth: `${title} body`,
  timeline: '',
  frontmatter,
});

const member = (id: string, groups: string[] = []) => ({
  id,
  displayName: id,
  email: null,
  kind: 'person' as const,
  groups,
  bindTokenId: null,
});

async function resultOf(run: () => Promise<unknown>): Promise<{ code: unknown; constraint: unknown } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const e = error as { code?: unknown; constraint?: unknown; constraint_name?: unknown };
    if (e.code === 'engine_capability_missing') throw error;
    return { code: e.code, constraint: e.constraint_name ?? e.constraint };
  }
}

async function insertClient(engine: BrainEngine, id: string, sourceId: string, boundSourceId: string): Promise<void> {
  await engine.insertOauthClient({
    client_id: id,
    client_name: `Client ${id}`,
    scope: 'read',
    source_id: sourceId,
    federated_read: [sourceId],
    bound_source_id: boundSourceId,
  });
}

describe('Part 6a access-control capability proof', () => {
  parityTest(
    'OAuth bound-source schema is present, accepts a client bound to a populated real source, and returns no false dangling rows for that valid client',
    { methods: ['hasOAuthBoundSourceColumn', 'listDanglingOAuthClients'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'oauth-bound');
      await insertClient(engine, 'bound-client', 'oauth-bound', 'oauth-bound');
      const present = await engine.hasOAuthBoundSourceColumn();
      const dangling = await engine.listDanglingOAuthClients();

      expect(present).toBe(true);
      expect(dangling).toEqual([]);
      return { present, dangling };
    },
  );

  // Master 1fe246f7e6 v085 installs the bound-source FK only on Postgres.
  // Rust preserves master's PGLite diagnostic behavior; Postgres retains its rejection.
  test('OAuth dangling-client diagnostic receives a typed-writer positive row where the bound-source foreign key is not enforced', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await createSource(arm.engine, arm.backend, 'oauth-bound');
      await insertClient(arm.engine, 'bound-client', 'oauth-bound', 'oauth-bound');
      const missingBoundSource = await resultOf(() => insertClient(arm.engine, 'missing-bound-source', 'oauth-bound', 'missing-bound-source'));
      const dangling = await arm.engine.listDanglingOAuthClients();

      if (arm.backend === 'postgres') {
        expect(missingBoundSource).toMatchObject({ code: '23503' });
        expect(dangling).toEqual([]);
      } else {
        expect(missingBoundSource).toBeNull();
        expect(dangling).toEqual([{ client_id: 'missing-bound-source', client_name: 'Client missing-bound-source', bound_source_id: 'missing-bound-source' }]);
      }
    }
  });

  parityTest(
    'reader diagnostics retain malformed pages, unknown and removed readers, an empty group, and exclude valid or deleted reader pages',
    { methods: ['listMalformedReaderPages', 'listUnknownReaders'] },
    async engine => {
      await engine.insertAccessMember(member('live-reader'));
      await engine.insertAccessMember(member('removed-reader'));
      await engine.tombstoneAccessMember('removed-reader');
      await engine.insertAccessMember(member('group-seed', ['empty-group']));
      await engine.tombstoneAccessMember('group-seed');

      await engine.putPage('readers/malformed-a', page('Malformed A', { readable_by: [] }));
      await engine.putPage('readers/malformed-b', page('Malformed B', { readable_by: ['not valid!'] }));
      await engine.putPage('readers/unknown-a', page('Unknown A', { readable_by: ['missing-reader'] }));
      await engine.putPage('readers/unknown-b', page('Unknown B', { readable_by: ['missing-reader'] }));
      await engine.putPage('readers/removed', page('Removed', { readable_by: ['removed-reader'] }));
      await engine.putPage('readers/empty-group', page('Empty group', { readable_by: ['group:empty-group'] }));
      await engine.putPage('readers/live', page('Live', { readable_by: ['live-reader'] }));
      await engine.putPage('readers/deleted', page('Deleted', { readable_by: [] }));
      await engine.softDeletePage('readers/deleted');

      const malformed = await engine.listMalformedReaderPages(10);
      const unknown = await engine.listUnknownReaders(10);
      expect(malformed).toEqual([
        { source_id: 'default', slug: 'readers/malformed-a', total: 2 },
        { source_id: 'default', slug: 'readers/malformed-b', total: 2 },
      ]);
      expect(unknown).toEqual([
        { reader: 'group:empty-group', kind: 'empty_group', pages: 1, sample: { source_id: 'default', slug: 'readers/empty-group' } },
        { reader: 'member:removed-reader', kind: 'retired', pages: 1, sample: { source_id: 'default', slug: 'readers/removed' } },
        { reader: 'member:missing-reader', kind: 'unknown', pages: 2, sample: { source_id: 'default', slug: 'readers/unknown-a' } },
      ]);
      return { malformed, unknown };
    },
  );

  parityTest(
    'reader narrowing returns a page that gained readers from its newest broad version and excludes an already-restricted page within the supplied seven-day window',
    { methods: ['listRecentReaderNarrowings'] },
    async engine => {
      const windowStartedAt = Date.now();
      await engine.putPage('readers/narrowed', page('Narrowed'));
      await engine.createVersion('readers/narrowed');
      await engine.putPage('readers/narrowed', page('Narrowed', { readable_by: ['alice-reader'] }));
      await engine.putPage('readers/already-restricted', page('Already restricted', { readable_by: ['bob-reader'] }));
      await engine.createVersion('readers/already-restricted');
      await engine.putPage('readers/already-restricted', page('Already restricted', { readable_by: ['bob-reader', 'carol-reader'] }));

      const rows = await engine.listRecentReaderNarrowings(7, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        source_id: 'default', slug: 'readers/narrowed', readers: ['member:alice-reader'], writer: null, total: 1,
      });
      expect(new Date(rows[0]!.updated_at).getTime()).toBeGreaterThanOrEqual(windowStartedAt - 1_000);
      return rows.map(row => ({ ...row, updated_at: 'inside-seven-day-window' }));
    },
  );

  parityTest(
    'page access keys preserve derived readers and raw labels, distinguish a private snapshot, and omit an unknown page id',
    { methods: ['listPageAccessKeys'] },
    async engine => {
      const readers = await engine.putPage('access/readers', page('Readers', { readable_by: ['alice-reader'] }));
      const privatePage = await engine.putPage('access/private', page('Private', { visibility: 'private', readable_by: ['bob-reader'] }));
      const world = await engine.putPage('access/world', page('World'));
      const rows = await engine.listPageAccessKeys([privatePage.id, 999_999_999, readers.id, world.id]);
      const view = rows.sort((a, b) => a.id - b.id).map(row => ({
        page: row.id === readers.id ? 'readers' : row.id === privatePage.id ? 'private' : 'world',
        readers: row.readers,
        folder: row.folder,
        readable_by: row.readable_by,
        world: row.world,
      }));

      expect(view).toEqual([
        { page: 'readers', readers: ['member:alice-reader'], folder: null, readable_by: ['alice-reader'], world: true },
        { page: 'private', readers: ['member:bob-reader'], folder: null, readable_by: ['bob-reader'], world: false },
        { page: 'world', readers: null, folder: null, readable_by: null, world: true },
      ]);
      return view;
    },
  );
});
