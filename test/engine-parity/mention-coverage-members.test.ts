/** Mention member counts and populated CAS; SQL/native calls below seed only unavailable TS writers. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string, privatePage = false, type = 'note') => ({ type: type as 'note', title,
  compiled_truth: `${title} body`, timeline: '', frontmatter: privatePage ? { visibility: 'private' } : {} });
async function served<T>(body: () => Promise<T>): Promise<T> {
  try { return await body(); } catch (cause) { throw new Error('mention success contract failed', { cause }); }
}
async function scanned(engine: BrainEngine, backend: ParityBackend, id: number, revision: string, version: number) {
  if (backend === 'rust') {
    await (engine as unknown as RustEngine).openStore('mention-fixture').brain.upsertPageMentionState('default', [{ id, revision }], version, '1');
  } else {
    await engine.executeRaw(`INSERT INTO page_mention_state (page_id, source_id, mention_revision, mention_version, mention_generation, mentions_scanned_at)
      VALUES ($1, 'default', $2::uuid, $3, 1, now()) ON CONFLICT (page_id) DO UPDATE SET mention_revision=EXCLUDED.mention_revision, mention_version=EXCLUDED.mention_version`, [id, revision, version]);
  }
}
async function statusFixture(engine: BrainEngine, backend: ParityBackend) {
  const countedAt = '2020-01-01T00:00:10.123456Z';
  const lastPassAt = '2019-12-31T00:00:00.000000Z';
  if (backend === 'rust') {
    await (engine as unknown as RustEngine).openStore('mention-status-fixture').brain.writeMentionIndexStatus('default',
      { state: 'complete', pending: 0, countedAt, lastPassAt, fingerprint: 'old', setFingerprint: true });
  } else {
    await engine.executeRaw(`INSERT INTO mention_index_status (source_id, state, pending, counted_at, last_pass_at, policy_fingerprint)
      VALUES ('default', 'complete', 0, $1::text::timestamptz - interval '5 seconds', $2::text::timestamptz, 'old')`, [countedAt, lastPassAt]);
  }
}

parityTest('M1 live, due-since and total counts honor source, privacy, deletion and time',
  { methods: ['countLivePagesInSource', 'countMentionDueSince', 'countPagesDueForMentions'] },
  async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'other');
    for (const slug of ['public-a', 'public-b', 'gone']) await engine.putPage(slug, page(slug));
    await engine.putPage('private', page('Private', true));
    await engine.putPage('elsewhere', page('Other'), { sourceId: 'other' });
    await engine.softDeletePage('gone');
    const out = {
      live: await engine.countLivePagesInSource('default'),
      public: await engine.countLivePagesInSource('default', { excludePrivate: true }),
      other: await engine.countLivePagesInSource('other'),
      absent: await engine.countLivePagesInSource('missing'),
      due: await engine.countMentionDueSince('default', '-infinity', 7),
      publicDue: await engine.countMentionDueSince('default', '-infinity', 7, { excludePrivate: true }),
      future: await engine.countMentionDueSince('default', '2999-01-01T00:00:00Z', 7),
      all: await engine.countPagesDueForMentions({ mentionVersion: 7 }),
      source: await engine.countPagesDueForMentions({ sourceId: 'default', mentionVersion: 7 }),
      sourcePublic: await engine.countPagesDueForMentions({ sourceId: 'default', mentionVersion: 7, excludePrivate: true }),
      noSource: await engine.countPagesDueForMentions({ sourceId: 'missing', mentionVersion: 7 }),
    };
    expect(out).toEqual({ live: 3, public: 2, other: 1, absent: 0, due: 3, publicDue: 2, future: 0, all: 4, source: 3, sourcePublic: 2, noSource: 0 });
    return out;
  }));

parityTest('M2 current mention revisions exclude scanned pages; alias predicates add only matching types',
  { methods: ['countMentionDueSince', 'countPagesDueForMentions'] }, async (engine, backend) => served(async () => {
    const a = await engine.putPage('current', page('Current'));
    const b = await engine.putPage('stale-version', page('Old version'));
    const c = await engine.putPage('stale-revision', page('Old revision'));
    const d = await engine.putPage('meeting', page('Meeting', false, 'meeting'));
    await scanned(engine, backend, a.id, a.knowledge_revision!, 7);
    await scanned(engine, backend, b.id, b.knowledge_revision!, 6);
    await scanned(engine, backend, c.id, '00000000-0000-0000-0000-000000000001', 7);
    await scanned(engine, backend, d.id, d.knowledge_revision!, 7);
    const q = { sourceId: 'default', mentionVersion: 7 };
    const out = {
      due: await engine.countPagesDueForMentions(q),
      since: await engine.countMentionDueSince('default', '-infinity', 7),
      aliasMeeting: await engine.countPagesDueForMentions({ ...q, aliases: { types: ['meeting'], version: 3 } }),
      aliasNote: await engine.countPagesDueForMentions({ ...q, aliases: { types: ['note'], version: 3 } }),
      aliasAbsent: await engine.countPagesDueForMentions({ ...q, aliases: { types: ['company'], version: 3 } }),
    };
    expect(out).toEqual({ due: 2, since: 2, aliasMeeting: 3, aliasNote: 3, aliasAbsent: 2 });
    await scanned(engine, backend, b.id, b.knowledge_revision!, 7);
    expect(await engine.countPagesDueForMentions(q)).toBe(1);
    expect(await engine.countMentionDueSince('default', '-infinity', 7)).toBe(1);
    // Existing native writer is fixture-only; a current alias revision/version removes only the alias debt.
    if (backend === 'rust') {
      await (engine as unknown as RustEngine).openStore('alias-state-fixture').brain.upsertPageAliasState('default', [{ id: d.id, revision: d.knowledge_revision! }], 3);
    } else {
      await engine.executeRaw(`UPDATE page_mention_state SET alias_revision=$2::uuid, alias_version=3 WHERE page_id=$1`, [d.id, d.knowledge_revision!]);
    }
    expect(await engine.countPagesDueForMentions({ ...q, aliases: { types: ['meeting'], version: 3 } })).toBe(1);
    expect(await engine.countPagesDueForMentions({ ...q, aliases: { types: ['meeting'], version: 4 } })).toBe(2);
    return out;
  }));

parityTest('M3 count-at returns the exact positive count with a bounded microsecond clock',
  { methods: ['countPagesDueForMentionsAt', 'countPagesDueForMentions'] }, async engine => served(async () => {
    await engine.putPage('due-a', page('A'));
    await engine.putPage('due-b', page('B'));
    const q = { sourceId: 'default', mentionVersion: 7 };
    const lower = Date.now() - 1000;
    const at = await engine.countPagesDueForMentionsAt(q);
    const upper = Date.now() + 1000;
    expect(at.n).toBe(2);
    expect(at.n).toBe(await engine.countPagesDueForMentions(q));
    expect(at.countedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(Date.parse(at.countedAt)).toBeGreaterThanOrEqual(lower);
    expect(Date.parse(at.countedAt)).toBeLessThanOrEqual(upper);
    expect((await engine.countPagesDueForMentionsAt({ ...q, sourceId: 'missing' })).n).toBe(0);
    return { n: at.n, bounded: Date.parse(at.countedAt) >= lower && Date.parse(at.countedAt) <= upper };
  }));

parityTest('M4 populated status CAS updates count/state/fingerprint with margin; stale and missing rows stay untouched',
  { methods: ['readMentionIndexStatus', 'recountMentionIndexStatus'] }, async (engine, backend) => served(async () => {
    await statusFixture(engine, backend);
    const view = (r: Awaited<ReturnType<BrainEngine['readMentionIndexStatus']>>[number]) => ({ ...r,
      last_pass_at: r.last_pass_at == null ? null : new Date(r.last_pass_at).toISOString() });
    const initial = (await engine.readMentionIndexStatus(['default', 'missing'])).map(view);
    expect(initial).toEqual([{ source_id: 'default', state: 'complete', pending: 0,
      counted_at: '2020-01-01T00:00:05.123456Z', last_pass_at: '2019-12-31T00:00:00.000Z', policy_fingerprint: 'old' }]);
    await engine.recountMentionIndexStatus('default', { pending: 2, fingerprint: 'new', expectedFingerprint: 'old', countedAt: '2026-01-02T03:04:10.654321Z' });
    const after = (await engine.readMentionIndexStatus(['default'])).map(view);
    expect(after).toEqual([{ ...initial[0]!, state: 'pending', pending: 2, policy_fingerprint: 'new', counted_at: '2026-01-02T03:04:05.654321Z' }]);
    await engine.recountMentionIndexStatus('default', { pending: 99, fingerprint: 'wrong', expectedFingerprint: 'old' });
    expect((await engine.readMentionIndexStatus(['default'])).map(view)).toEqual(after);
    await engine.recountMentionIndexStatus('missing', { pending: 3, fingerprint: 'none', expectedFingerprint: null });
    expect(await engine.readMentionIndexStatus(['missing'])).toEqual([]);
    // A second successful CAS proves the old fingerprint is no longer accepted.
    await engine.recountMentionIndexStatus('default', { pending: 0, fingerprint: 'final', expectedFingerprint: 'new', countedAt: '2026-01-02T03:05:10.000001Z' });
    const final = (await engine.readMentionIndexStatus(['default'])).map(view);
    expect(final).toEqual([{ ...after[0]!, pending: 0, policy_fingerprint: 'final', counted_at: '2026-01-02T03:05:05.000001Z' }]);
    return { initial, after, final };
  }));
