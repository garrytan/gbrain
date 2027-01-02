/**
 * The last look of `gbrain engine back`, which knows nothing of the steps before it.
 *
 * 1. Protects: a step that forgot a page, a private mark or an older text can't end with "everything is back".
 * 2. Fails when: something is missing here, is here and gone there, or is private there and open here, and this neither closes nor names it.
 * 3. Real database: PGLite. test/rust-next-move-engine.test.ts has the whole way back, on Postgres too.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { factsAgainst, keepVersions, type Change, type Difference, type There } from '../src/core/brain-copy/bring-back.ts';
import { holdAgainst } from '../src/core/brain-copy/bring-check.ts';
import { closeFirst } from '../src/core/brain-copy/bring-close.ts';
import { atOneMoment, openFacts, pagesNamed, versionsOf, type Survey } from '../src/core/brain-copy/read-postgres.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readHonorAliases } from '../src/core/search/private-visibility.ts';
import { fillBrain } from './helpers/brain-with-everything.ts';

let engine: BrainEngine, ids: Record<string, number>;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  ids = await fillBrain(engine);
}, 120_000);
afterAll(() => engine.disconnect());

const reading = <T>(what: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withEngineScope(tx, async () => { await atOneMoment(tx); await readHonorAliases(tx); return what(tx); }), { readOnly: true });
type Named = [number, string, string, boolean, boolean, unknown, number[]?];
const PAGES = 100_000;

/** The brain there is as this one, but for what a test changes. */
async function hold(change: (pages: Named[], facts: number[]) => Named[], changes: Change[] = [], refused: string[] = [], wasOpen: number[] = [], untouched: number[] = []): Promise<Difference[]> {
  const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string; deleted: boolean }>('SELECT id, source_id, slug, deleted_at IS NOT NULL AS deleted FROM pages ORDER BY id');
  const here = await reading(tx => pagesNamed(tx, rows.map(p => ({ source: p.source_id, slug: p.slug }))));
  const facts: number[] = [];
  const pages = change(here.map(p => [p.id, p.source, p.slug, p.deleted || p.hidden, !p.open, null]), facts);
  const each = <T>(all: T[]) => async function* () { yield* all; };
  const there: There = { changes: each(changes), pages: each(pages), privateFacts: each(facts), withdrawals: each([]), areForgotten: async claims => claims.map(() => false), held: async () => [] };
  const out: Difference[] = [];
  await holdAgainst(engine, reading, { factsAfter: PAGES } as Survey, { facts: 1000 }, there, new Set(refused), out, new Set(wasOpen), new Set(untouched));
  return out;
}
const lost = (name: string, how: string) => ({ name, how, what: 'lost' as const });

test('two brains that are the same differ in nothing', async () => {
  expect(await hold(pages => pages)).toEqual([]);
});

test('a page that is in only one of them is named', async () => {
  const found = await hold(pages => [...pages.filter(p => p[2] !== 'notes/exact').map((p): Named => (p[2] === 'notes/remade' ? p : p[2] === 'notes/linked' ? [p[0], p[1], p[2], true, p[4], p[5]] : p[2] === 'notes/deleted' ? [p[0], p[1], p[2], false, p[4], p[5]] : p)),
    [999, 'default', 'notes/forgotten', false, false, null], [998, 'default', 'notes/nul', false, false, null]], [], ['default/notes/nul']);
  expect(found).toEqual([lost('default/notes/deleted', 'it is deleted here'), lost('default/notes/linked', 'it is deleted there'), lost('default/notes/forgotten', 'it is missing'), lost('default/notes/exact', 'it isn\'t there any more')]);
});

test('what is private there is closed here, and named if that fails', async () => {
  const [open] = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM facts WHERE fact = 'Alice works at Widget'");
  const found = await hold((pages, facts) => {
    facts.push(PAGES + Number(open!.id));
    return pages.map((p): Named => (['companies/acme-example', 'notes/long'].includes(p[2]) ? [p[0], p[1], p[2], p[3], true, p[5]] : p));
  });
  expect(found).toEqual([]);
  // One that is stored in pieces too.
  expect(await reading(tx => pagesNamed(tx, [{ source: 'default', slug: 'notes/long' }]))).toMatchObject([{ open: false }]);
  expect(await reading(tx => pagesNamed(tx, [{ source: 'default', slug: 'companies/acme-example' }]))).toMatchObject([{ open: false }]);
  expect(await reading(tx => openFacts(tx, [Number(open!.id)]))).toEqual([]);
});

test('a page that is closed there only with another gets no mark here while nothing it was made from was changed there', async () => {
  const slugs = ['made/one', 'made/two', 'made/three'];
  const [one, two, three] = (await engine.executeRaw<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) SELECT 'default', s, 'note', s, 'Something.', '', '{}' FROM unnest($1::text[]) WITH ORDINALITY AS n(s, i) ORDER BY i RETURNING id`, [slugs])).map(p => Number(p.id));
  const from = new Map([[one!, [one!, 7001]], [two!, [two!, 7001, 7002]], [three!, [three!]]]);
  const closed = (pages: Named[]) => pages.map((p): Named => (from.has(p[0]) ? [p[0], p[1], p[2], p[3], true, null, from.get(p[0])!] : p));
  const names = async () => (await reading(tx => pagesNamed(tx, slugs.map(slug => ({ source: 'default', slug }))))).filter(p => p.open).map(p => p.slug);
  // Nothing of the first origin itself is another. The third page has a fact that nobody but the owner ever got.
  const changes: Change[] = [{ number: 7001, gone: true }, { number: 7002, gone: true }, { number: PAGES + 5000, fact: { page: three! } }];
  const notes = await hold(closed, changes, [], [one!, two!, three!], [7001]);
  expect(notes.map(({ name, what }) => [name, what])).toEqual([['default/made/two', 'note'], ['default/made/three', 'note']]);
  expect(await names()).toEqual(['made/one']);
  // Nobody but the owner read it here before, so it was closed by something that is gone or open there.
  expect((await hold(closed)).map(({ name, what }) => [name, what])).toEqual([['default/made/one', 'note']]);
  expect(await names()).toEqual([]);
});

test('an older text that isn\'t here is named, and one that was private there is closed', async () => {
  const alice = ids['people/alice-example']!;
  const before = await reading(tx => versionsOf(tx, alice));
  const wasOpen = before.filter(v => v.open).map(v => v.id);
  expect(wasOpen.length).toBeGreaterThan(1);
  const change = (versions: Change['versions'], open_versions: number[]): Change => ({ number: alice, current: true, page: { source: 'default', slug: 'people/alice-example' }, file: '# Alice\n\nShe is new.\n', versions, open_versions });
  expect(await hold(pages => pages, [change([[7001, { truth: 'Nobody brought this.', timeline: '' }]], [7001, ...wasOpen])])).toEqual([{ name: 'default/people/alice-example.before-1', how: 'what this page said before is missing', what: 'held', file: expect.stringContaining('Nobody brought this.') }]);
  expect(await hold(pages => pages, [change([], wasOpen.slice(0, 1))])).toEqual([]);
  expect((await reading(tx => versionsOf(tx, alice))).filter(v => v.open).map(v => v.id)).toEqual(wasOpen.slice(0, 1));
});

test('a fact is held against the one about the same person, and as valid', () => {
  const there = (subject: string, isPrivate = false, ended = false) => ({ text: 'Works at Acme', subject, private: isPrivate, ended });
  const here = (subject: string, open = true, ended = false) => ({ id: 1, text: 'Works at  Acme', subject, open, private: !open, ended });
  const found = (slug: string, a: Array<ReturnType<typeof there>>, b: Array<ReturnType<typeof here>>) => factsAgainst(slug, a, b, false).map(d => [d.fact.subject, d.kind]);
  const held = 'memory/unattributed';
  expect(found(held, [there('dana'), there('finn', true)], [here('dana'), here('finn', false)])).toEqual([]);
  expect(found(held, [there('dana'), there('finn', true)], [here('dana'), here('finn', false, true)])).toEqual([['finn', 'missing']]);
  expect(found(held, [there('dana'), there('finn', true)], [here('dana'), here('finn')])).toEqual([['finn', 'open']]);
  // One that ended was open; the one that holds now is private.
  const both = [there('dana', false, true), there('dana', true)];
  expect(found(held, both, [here('dana', true, true), here('dana', false)])).toEqual([]);
  expect(found(held, both, [here('dana')])).toEqual([['dana', 'missing']]);
  expect(found(held, [there('dana', false, true)], [here('dana')])).toEqual([['dana', 'ended']]);
  expect(found(held, [there('dana', false, true)], [])).toEqual([['dana', 'missing']]);
});

test('a page that was made from the first and the last of many private ones is closed before any of them goes', async () => {
  const add = async (slug: string, fields: Record<string, unknown>) => (await engine.executeRaw<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', $1, 'note', $1, 'Something.', '', $2::text::jsonb) RETURNING id`, [slug, JSON.stringify(fields)]))[0]!.id;
  const origins: Array<{ id: number; source: string; slug: string }> = [];
  for (let i = 0; i < 1001; i++) origins.push({ id: await add(`many/${i}`, { visibility: 'private' }), source: 'default', slug: `many/${i}` });
  await add('many/made', { derived_from: ['many/0', 'many/1000'] });
  await closeFirst(engine, reading, { there: [], leaving: origins, openVersions: [] });
  await engine.executeRaw("UPDATE pages SET frontmatter = '{}' WHERE id = ANY($1::int[])", [origins.map(o => o.id)]);
  expect(await reading(tx => pagesNamed(tx, [{ source: 'default', slug: 'many/made' }]))).toMatchObject([{ open: false }]);
});

test('a deletion stays behind what was said before it, also after a way back that stopped in between', async () => {
  const slug = 'notes/own-again', at = '2026-01-02T03:04:05Z';
  await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', $1, 'note', 'Mine', 'My own page.', '', '{}')", [slug]);
  const said = (truth: string, reason?: string) => ({ title: 'Theirs', kind: 'note', frontmatter: { collector_item: 'one' }, truth, timeline: '', at, ...(reason ? { reason } : {}) });
  const versions: NonNullable<Change['versions']> = [[7001, said('First.')], [7002, said('Second.')], [7003, said('First.', 'deleted')]];
  const keep = (some: Change['versions']) => keepVersions(engine, reading, { number: 7000, current: true, page: { source: 'default', slug }, versions: some, open_versions: [] }, '2026-01-03T00:00:00Z', false);
  const { id } = (await reading(tx => pagesNamed(tx, [{ source: 'default', slug }])))[0]!;
  const deleted = async () => (await reading(tx => versionsOf(tx, id))).map(v => v.deleted);
  expect(await keep(versions.slice(0, 2))).toBe(2);
  expect(await keep(versions)).toBe(1);
  expect((await deleted()).at(-1)).toBe(true);
  expect(await keep(versions)).toBe(0);
  expect((await deleted()).length).toBe(3);
});
