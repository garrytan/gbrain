/**
 * Contract: the file-claim census, the mention pass reads and the page head reads answer the same on every engine.
 * The census sees one source's live pages whose recorded path or `file:` URI ends in the target file name; the id
 * ceiling counts a soft-deleted page; the mention source list is in byte order; a missing page answers null.
 */
import { expect } from 'bun:test';
import { createSource, parityArms, setPageOrigin } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, extra: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, ...extra });

parityTest(
  'the file-claim census keeps to one source, skips the page itself and soft-deleted pages, and the id ceiling counts them',
  { methods: ['readSourceMaxPageId', 'listFileClaimCandidates'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {});
    await createSource(engine, backend, 'acme2', {});
    expect(await engine.readSourceMaxPageId('acme-example')).toBe(0);
    await engine.putPage('notes/a', page('A', { source_path: 'dir/target.md' }), { sourceId: 'acme-example' });
    await engine.putPage('notes/b', page('B', { source_path: 'other/target.md' }), { sourceId: 'acme-example' });
    await engine.putPage('notes/c', page('C', { source_path: 'dir/unrelated.md' }), { sourceId: 'acme-example' });
    await engine.putPage('notes/d', page('D'), { sourceId: 'acme-example' });
    await setPageOrigin(engine, backend, 'notes/d', { sourceId: 'acme-example', sourcePath: 'elsewhere/notes-d.md', sourceUri: 'file:///srv/acme-example/target.md' });
    await engine.putPage('notes/e', page('E', { source_path: 'third/target.md' }), { sourceId: 'acme-example' });
    await engine.putPage('notes/f', page('F', { source_path: 'dir/target.md' }), { sourceId: 'acme2' });
    await engine.softDeletePage('notes/e', { sourceId: 'acme-example' });
    const maxId = await engine.readSourceMaxPageId('acme-example');
    const maxId2 = await engine.readSourceMaxPageId('acme2');
    const ids = new Map<string, number>();
    const all = await engine.listFileClaimCandidates({ sourceId: 'acme-example', pageId: 0, afterId: 0, maxId, fileName: 'target.md', uriNames: ['target.md'], win32: false });
    for (const row of all) ids.set(row.slug, row.id);
    const slugs = (rows: Array<{ slug: string }>) => rows.map(r => r.slug);
    const pathOnly = await engine.listFileClaimCandidates({ sourceId: 'acme-example', pageId: 0, afterId: 0, maxId, fileName: 'target.md', uriNames: [], win32: false });
    const skipSelf = await engine.listFileClaimCandidates({ sourceId: 'acme-example', pageId: ids.get('notes/a')!, afterId: 0, maxId, fileName: 'target.md', uriNames: ['target.md'], win32: false });
    const afterA = await engine.listFileClaimCandidates({ sourceId: 'acme-example', pageId: 0, afterId: ids.get('notes/a')!, maxId, fileName: 'target.md', uriNames: ['target.md'], win32: false });
    const belowB = await engine.listFileClaimCandidates({ sourceId: 'acme-example', pageId: 0, afterId: 0, maxId: ids.get('notes/b')!, fileName: 'target.md', uriNames: ['target.md'], win32: false });
    const other = await engine.listFileClaimCandidates({ sourceId: 'acme2', pageId: 0, afterId: 0, maxId: maxId2, fileName: 'target.md', uriNames: ['target.md'], win32: false });
    const none = await engine.listFileClaimCandidates({ sourceId: 'nobody-example', pageId: 0, afterId: 0, maxId: 1_000_000, fileName: 'target.md', uriNames: ['target.md'], win32: false });
    const result = {
      all: slugs(all), pathOnly: slugs(pathOnly), skipSelf: slugs(skipSelf), afterA: slugs(afterA), belowB: slugs(belowB), other: slugs(other), none: slugs(none),
      paths: all.map(r => [r.source_path, r.source_uri]),
      maxCountsSoftDeleted: maxId > ids.get('notes/d')!, missingMax: await engine.readSourceMaxPageId('nobody-example'),
    };
    expect(result.all).toEqual(['notes/a', 'notes/b', 'notes/d']);
    expect(result.pathOnly).toEqual(['notes/a', 'notes/b']);
    expect(result.skipSelf).toEqual(['notes/b', 'notes/d']);
    expect(result.afterA).toEqual(['notes/b', 'notes/d']);
    expect(result.belowB).toEqual(['notes/a', 'notes/b']);
    expect(result.other).toEqual(['notes/f']);
    expect(result.none).toEqual([]);
    expect(result.maxCountsSoftDeleted).toBe(true);
    expect(result.missingMax).toBe(0);
    return result;
  },
);

/** Valid source-id fixture that exposes the Postgres locale reorder without using invalid case or punctuation. */
const MENTION_ORDER_IDS = ['a-10', 'a-2', 'a0', 'a10', 'a2', 'acme-b', 'acme-example', 'acme2'];
const POSTGRES_MENTION_ORDER_IDS = ['a0', 'a-10', 'a10', 'a-2', 'a2', 'acme2', 'acme-b', 'acme-example'];

parityTest(
  'the mention pass preserves PGLite and Rust byte order; Postgres keeps the original locale order and compares as the same set',
  { methods: ['listMentionSourceIds', 'readPageStampTimes'], timeout: 60_000 },
  async (engine, backend) => {
    for (const id of MENTION_ORDER_IDS) await createSource(engine, backend, id, {});
    await engine.putPage('notes/shared', page('Shared'), { sourceId: 'acme-example' });
    await engine.putPage('notes/shared', page('Shared'), { sourceId: 'acme2' });
    await engine.putPage('notes/gone', page('Gone'), { sourceId: 'acme-example' });
    await engine.softDeletePage('notes/gone', { sourceId: 'acme-example' });
    const ids = (await engine.listMentionSourceIds()).map(r => r.id).filter(id => MENTION_ORDER_IDS.includes(id));
    const stamps = await engine.readPageStampTimes(['notes/shared', 'notes/shared', 'notes/gone', 'notes/nothing'], ['acme-example', 'acme2', 'acme-example', 'acme-example']);
    const shape = stamps.map(s => ({ slug: s.slug, source_id: s.source_id, iso: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(s.updated_at_iso) }))
      .sort((a, b) => a.source_id.localeCompare(b.source_id));
    const empty = await engine.readPageStampTimes([], []);
    expect(ids).toEqual(backend === 'postgres' ? POSTGRES_MENTION_ORDER_IDS : MENTION_ORDER_IDS);
    expect(shape).toEqual([{ slug: 'notes/shared', source_id: 'acme-example', iso: true }, { slug: 'notes/shared', source_id: 'acme2', iso: true }]);
    expect(empty).toEqual([]);
    // Postgres is compared by set for this one named reorder; PGLite and Rust have exact byte-order assertions above.
    return { ids: [...ids].sort(), shape, empty };
  },
);

parityTest(
  'the page origin, head and database-only reads see a soft-deleted page only where they say so',
  { methods: ['readPageFileOrigin', 'readStoredPageHead', 'readPageDatabaseOnlyReason'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {});
    await createSource(engine, backend, 'acme2', {});
    await engine.putPage('notes/live', page('Live', { source_path: 'notes/live.md', frontmatter: { kind: 'fixture' } }), { sourceId: 'acme-example' });
    await engine.putPage('notes/live', page('Other Live'), { sourceId: 'acme2' });
    await engine.putPage('notes/gone', page('Gone', { source_path: 'notes/gone.md' }), { sourceId: 'acme-example' });
    await engine.softDeletePage('notes/gone', { sourceId: 'acme-example' });
    const result = {
      live: await engine.readPageFileOrigin('acme-example', 'notes/live'),
      otherSource: await engine.readPageFileOrigin('acme2', 'notes/live'),
      goneLive: await engine.readPageFileOrigin('acme-example', 'notes/gone'),
      goneAny: await engine.readPageFileOrigin('acme-example', 'notes/gone', { includeDeleted: true }),
      missing: await engine.readPageFileOrigin('acme-example', 'notes/nothing', { includeDeleted: true }),
      head: await engine.readStoredPageHead('acme-example', 'notes/live'),
      otherHead: await engine.readStoredPageHead('acme2', 'notes/live'),
      goneHead: await engine.readStoredPageHead('acme-example', 'notes/gone'),
      noHead: await engine.readStoredPageHead('acme-example', 'notes/nothing'),
      reason: await engine.readPageDatabaseOnlyReason('acme-example', 'notes/live'),
      goneReason: await engine.readPageDatabaseOnlyReason('acme-example', 'notes/gone'),
      noReason: await engine.readPageDatabaseOnlyReason('acme-example', 'notes/nothing'),
    };
    expect(result.live).toEqual({ source_path: 'notes/live.md', source_uri: null });
    expect(result.otherSource).toEqual({ source_path: null, source_uri: null });
    expect(result.goneLive).toBeNull();
    expect(result.goneAny?.source_path).toBe('notes/gone.md');
    expect(result.missing).toBeNull();
    expect(result.head?.title).toBe('Live');
    expect(result.otherHead?.title).toBe('Other Live');
    expect(result.goneHead?.title).toBe('Gone');
    expect(result.noHead).toBeNull();
    expect(result.reason).toBeNull();
    expect(result.noReason).toBeNull();
    return result;
  },
);
