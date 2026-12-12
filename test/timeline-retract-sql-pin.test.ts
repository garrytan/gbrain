/**
 * The timeline retraction (timeline-extract.ts retractRemovedTimelineEntries) sends Postgres the statements it sent
 * before the C1 carry: the same text, the same bound values, in the same order.
 *
 * Protects: on PGLite and Postgres the retraction keeps its hand-written reads and delete: the page_versions list, one
 * inline body with its md5 digests per statement, the page's id and tier, the revision check `FOR SHARE` inside the
 * transaction and the delete by id. A brain with no raw SQL (the Rust store) reads the same facts through typed members
 * (getVersions, readPageVersion, getPage, readPageTierRef, filterPagesAtRevision, removeTimelineRows); none of their
 * statements may reach a raw-SQL engine. A replayed scan (`versions` filled by a dry run) checks its witness with the
 * hand-written md5 statement. Fails when the retraction sends a typed member's statement on a raw-SQL engine, or drifts
 * in text, parameters or order. No database: the engine runs on the recording fake.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { retractRemovedTimelineEntries, versionTimelineScan } from '../src/core/timeline-extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeFakeSql, type RecordedStatement } from './helpers/fake-postgres-sql.ts';

// The statements as retractRemovedTimelineEntries wrote them by hand (master before the carry).
const VERSIONS = `SELECT v.id, v.body_storage, v.page_id, v.body_generation AS generation, v.content_hash FROM page_versions v JOIN pages p ON p.id = v.page_id
        WHERE p.source_id = $1 AND p.slug = $2 ORDER BY v.id DESC`;
const BODY = `SELECT compiled_truth, timeline, md5(compiled_truth) AS head, md5(coalesce(timeline, '')) AS tail FROM page_versions WHERE id = $1`;
const STILL_INLINE = `SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE v.id = $1 AND p.source_id = $2 AND p.slug = $3
        AND v.body_storage = 'inline' AND md5(v.compiled_truth) = $4 AND md5(coalesce(v.timeline, '')) = $5`;
const PAGE = 'SELECT id, trust_tier FROM pages WHERE source_id = $1 AND slug = $2';
const REVISION = 'SELECT knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE';
const DELETE = `DELETE FROM timeline_entries WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb)::int)`;
const HAND = new Set([VERSIONS, BODY, STILL_INLINE, PAGE, REVISION, DELETE]);

const SLUG = 'people/alice-example';
const OLD = '- **2024-03-01** | Spoke at a conference';
const CURRENT = `---\ntype: person\ntitle: Alice Example\n---\n\nAlice.\n\n<!-- timeline -->\n\n## Timeline\n\n- **2024-01-05** | Joined widget-co\n`;
const STORED = [{ id: 41, date: '2024-03-01', source: 'markdown', summary: 'Spoke at a conference', detail: '' }];

/** Every query statement the retraction sends on the recording fake. */
async function sent(opts: Parameters<typeof retractRemovedTimelineEntries>[4]): Promise<RecordedStatement[]> {
  const fake = makeFakeSql((s) => {
    if (s.text === VERSIONS) return [{ id: 9, body_storage: 'inline', page_id: 7, generation: null, content_hash: null }];
    if (s.text === BODY) return [{ compiled_truth: 'Alice.', timeline: OLD, head: 'h9', tail: 't9' }];
    if (s.text === STILL_INLINE) return [{ '?column?': 1 }];
    if (s.text === PAGE) return [{ id: 7, trust_tier: null }];
    if (s.text === REVISION) return [{ revision: '5' }];
    return undefined;
  });
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const removed = await retractRemovedTimelineEntries(engine as unknown as BrainEngine, SLUG, 'default', CURRENT, { storedRows: STORED, ...opts });
  expect(removed.map(row => row.id)).toEqual([41]);
  return fake.trace.flatMap(s => (s.kind === 'query' ? [s] : []));
}

/** The hand-written statements among `statements`, with their values; anything else must be the held-rows lock. */
function handWritten(statements: RecordedStatement[]) {
  for (const s of statements) {
    if (!HAND.has(s.text)) expect(s.text).toStartWith('SELECT x.id, x.trust_tier FROM timeline_entries x WHERE x.id = ANY($1::bigint[])');
  }
  return statements.filter(s => HAND.has(s.text)).map(s => ({ text: s.text, params: s.params }));
}

describe('the timeline retraction sends the hand-written statements on a raw-SQL engine', () => {
  test('a first scan: versions, one body, the page, then the revision check and the delete by id', async () => {
    expect(handWritten(await sent({ expectedRevision: '5' }))).toEqual([
      { text: VERSIONS, params: ['default', SLUG] },
      { text: BODY, params: [9] },
      { text: PAGE, params: ['default', SLUG] },
      { text: REVISION, params: ['default', SLUG] },
      { text: DELETE, params: ['[41]'] },
    ]);
  });

  test('with no expected revision the delete runs on its own', async () => {
    expect(handWritten(await sent({}))).toEqual([
      { text: VERSIONS, params: ['default', SLUG] },
      { text: BODY, params: [9] },
      { text: PAGE, params: ['default', SLUG] },
      { text: DELETE, params: ['[41]'] },
    ]);
  });

  test('a replayed scan checks its witness with the md5 statement and reads no body', async () => {
    const versions = versionTimelineScan();
    versions.done = true;
    versions.produced.set(JSON.stringify(['2024-03-01', 'markdown', 'Spoke at a conference']), [{ id: 9, storage: 'inline', digests: ['h9', 't9'] }]);
    const statements = await sent({ versions });
    expect(handWritten(statements)).toEqual([
      { text: STILL_INLINE, params: [9, 'default', SLUG, 'h9', 't9'] },
      { text: PAGE, params: ['default', SLUG] },
      { text: DELETE, params: ['[41]'] },
    ]);
  });
});

describe('a brain with no raw SQL reads the same facts through typed members', () => {
  const md5 = (text: string) => new Bun.CryptoHasher('md5').update(text).digest('hex');
  const store = (body: { compiled_truth: string; timeline: string } = { compiled_truth: 'Alice.', timeline: OLD }) => {
    const calls: Array<[string, ...unknown[]]> = [];
    const engine = {
      capabilities: new Set<string>(),
      executeRaw: async () => { throw new Error('a brain with no raw SQL refuses executeRaw'); },
      getVersions: async (...a: unknown[]) => { calls.push(['getVersions', ...a]); return [{ id: 8, page_id: 7 }, { id: 9, page_id: 7 }]; },
      readPageVersion: async (...a: unknown[]) => { calls.push(['readPageVersion', ...a]); return { body_storage: 'inline', ...body }; },
      getPage: async (...a: unknown[]) => { calls.push(['getPage', ...a]); return { id: 7 }; },
      readPageTierRef: async (...a: unknown[]) => { calls.push(['readPageTierRef', ...a]); return { source_id: 'default', slug: SLUG, trust_tier: 'agent_written' }; },
      listHeldRows: async (...a: unknown[]) => { calls.push(['listHeldRows', ...a]); return []; },
      filterPagesAtRevision: async (...a: unknown[]) => { calls.push(['filterPagesAtRevision', ...a]); return [{ slug: SLUG, source_id: 'default' }]; },
      removeTimelineRows: async (...a: unknown[]) => { calls.push(['removeTimelineRows', ...a]); return [{ date: '2024-03-01', removed: true }]; },
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(engine),
    };
    return { calls, engine: engine as unknown as BrainEngine };
  };
  const REMOVE = ['removeTimelineRows', 7, [{ id: 41, date: '2024-03-01', source: 'markdown', summary: 'Spoke at a conference', detail: '', removed: true }]] as [string, ...unknown[]];

  test('a first scan lists versions newest first, reads one body each, checks the revision and removes the row as read', async () => {
    const { calls, engine } = store();
    const removed = await retractRemovedTimelineEntries(engine, SLUG, 'default', CURRENT, { storedRows: STORED, expectedRevision: '5' });
    expect(removed.map(row => row.id)).toEqual([41]);
    expect(calls.map(([name, ...args]) => name === 'listHeldRows' ? [name, (args[0] as { pageId: number }).pageId] : [name, ...args])).toEqual([
      ['getVersions', SLUG, { sourceId: 'default', includeBody: false }],
      ['readPageVersion', 9, 7],
      ['readPageVersion', 8, 7],
      ['getPage', SLUG, { sourceId: 'default', includeDeleted: true }],
      ['readPageTierRef', 7],
      ['listHeldRows', 7],
      ['filterPagesAtRevision', [{ source_id: 'default', slug: SLUG, revision: '5' }]],
      REMOVE,
    ]);
  });

  test('a replayed scan rereads its witness and keeps the row when the version body changed', async () => {
    const witness = () => {
      const versions = versionTimelineScan();
      versions.done = true;
      versions.produced.set(JSON.stringify(['2024-03-01', 'markdown', 'Spoke at a conference']), [{ id: 9, storage: 'inline', digests: [md5('Alice.'), md5(OLD)] }]);
      return versions;
    };
    const same = store();
    expect((await retractRemovedTimelineEntries(same.engine, SLUG, 'default', CURRENT, { storedRows: STORED, versions: witness() })).map(row => row.id)).toEqual([41]);
    expect(same.calls.filter(([name]) => name === 'readPageVersion' || name === 'removeTimelineRows')).toEqual([['readPageVersion', 9, 7], REMOVE]);
    const changed = store({ compiled_truth: 'Alice, edited.', timeline: OLD });
    expect(await retractRemovedTimelineEntries(changed.engine, SLUG, 'default', CURRENT, { storedRows: STORED, versions: witness() })).toEqual([]);
    expect(changed.calls.some(([name]) => name === 'removeTimelineRows')).toBe(false);
  });

  test('a page that moved past the expected revision removes nothing', async () => {
    const { calls, engine } = store();
    (engine as unknown as { filterPagesAtRevision: () => Promise<unknown[]> }).filterPagesAtRevision = async () => [];
    expect(await retractRemovedTimelineEntries(engine, SLUG, 'default', CURRENT, { storedRows: STORED, expectedRevision: '5' })).toEqual([]);
    expect(calls.some(([name]) => name === 'removeTimelineRows')).toBe(false);
  });
});
