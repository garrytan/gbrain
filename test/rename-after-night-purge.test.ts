/**
 * A page keeps its new name after the nightly cleanup purged a page one of its claims came from, and the purged claim
 * stays purged under that name.
 *
 * 1. Protects: a rename moves the page's facts, the withdrawn row a purge left included, and then copies the purge marks to
 *    the new name (src/core/page-state/rename-alias.ts).
 * 2. Fails when: the marks are copied first, so that they refuse the withdrawn row's own move and the rename, or the sync
 *    of a file renamed in Git, stops with `purged_content`; or when the claim can be saved again under the new name.
 * 3. Real seams: put_page, the nightly cleanup, updateSlug and the managed sync, on PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { beliefPage } from './helpers/belief-ledger.ts';
import { CLAIM, git, keptBrain, note, PAGE, PERSON, type KeptBrain } from './helpers/kept-brain.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const RENAMED = 'people/alice-renamed', OWN = 'Alice drinks green tea';
const PERSON_PAGE = beliefPage({ title: 'Alice', type: 'person', facts: [CLAIM, OWN] });
const factRows = (at: KeptBrain, fact = CLAIM) => at.engine.executeRaw<{ entity_slug: string; live: boolean }>("SELECT entity_slug, expired_at IS NULL AS live FROM facts WHERE source_id = 'default' AND fact = $1", [fact]);

/** PERSON holds a claim made from PAGE, and the night purged PAGE: the claim is marked purged and its row is withdrawn. */
async function purgedOrigin(at: KeptBrain): Promise<void> {
  await at.put(PAGE, note('The plan.'));
  await at.put(PERSON, PERSON_PAGE);
  const [fact] = await at.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [CLAIM]);
  const page = await at.id(PAGE);
  await at.raw(() => recordDerivationInputs(at.engine, { table: 'facts', id: Number(fact!.id), sourceId: 'default' }, [{ table: 'pages', id: page }]));
  await at.remove(PAGE);
  await at.night();
  expect(await factRows(at)).toEqual([{ entity_slug: PERSON, live: false }]);
}

/** No read finds the purged claim, and the page's own claim moved along. */
async function readsWithoutClaim(at: KeptBrain): Promise<void> {
  expect((await factRows(at)).filter(row => row.live)).toEqual([]);
  expect(await factRows(at, OWN)).toEqual([{ entity_slug: RENAMED, live: true }]);
  for (const [tool, params] of [['search', { query: 'QX7731' }], ['recall', { entity: RENAMED }], ['get_page', { slug: RENAMED }]] as const) expect(JSON.stringify(await at.call(tool, { ...params }))).not.toContain('QX7731');
  expect(JSON.stringify(await at.call('recall', { entity: RENAMED }))).toContain(OWN);
}

async function staysPurged(at: KeptBrain): Promise<void> {
  expect(await at.engine.executeRaw("SELECT subject FROM fact_purges WHERE source_id = 'default' AND subject = ANY($1::text[]) ORDER BY subject", [[PERSON, RENAMED]])).toEqual([{ subject: PERSON }, { subject: RENAMED }]);
  expect(await factRows(at)).toEqual([{ entity_slug: RENAMED, live: false }]);
  await readsWithoutClaim(at);
  await at.raw(() => at.engine.executeRaw("INSERT INTO facts (source_id, fact, entity_slug, visibility, source) VALUES ('default', $1, $2, 'world', 'test')", [CLAIM, RENAMED])).catch(() => {});
  await at.put(RENAMED, PERSON_PAGE).catch(() => {});
  expect((await factRows(at)).filter(row => row.live)).toEqual([]);
}

for (const backend of testBackends()) {
  for (const managed of [true, false]) test(`${backend}, managed writing ${managed ? 'on' : 'off'}: a rename after the night purged the origin of a claim`, () => keptBrain(backend, managed, async at => {
    await purgedOrigin(at);
    await at.raw(() => at.engine.updateSlug(PERSON, RENAMED, { sourceId: 'default' }));
    expect(await at.engine.getPage(RENAMED, { sourceId: 'default' })).toBeTruthy();
    await staysPurged(at);
  }), 180_000);

  test(`${backend}: a sync of a file renamed in Git after the night purged the origin of a claim`, () => keptBrain(backend, true, async at => {
    const sync = () => performManagedSync(at.engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await purgedOrigin(at);
    await settleManagedGitEffects(at.engine);
    git(at.root, 'add', '-A');
    git(at.root, 'commit', '-q', '--allow-empty', '-m', 'pages');
    await sync();
    const id = await at.id(PERSON);
    mkdirSync(join(at.root, 'people'), { recursive: true });
    git(at.root, 'mv', `${PERSON}.md`, `${RENAMED}.md`);
    appendFileSync(join(at.root, `${RENAMED}.md`), '\nWritten after the move.\n');
    for (const folder of ['aa', 'zz']) { mkdirSync(join(at.root, folder)); writeFileSync(join(at.root, folder, 'new.md'), note(`A new note in ${folder}.`)); }
    git(at.root, 'add', '-A');
    git(at.root, 'commit', '-q', '-m', 'rename');
    await sync();
    expect(((await readGitSourceHolds(at.engine, { sourceIds: ['default'] }))[0]?.holds ?? []).map(hold => hold.code)).toEqual([]);
    expect(await at.id(RENAMED)).toBe(id);
    expect((await at.engine.getPage(RENAMED, { sourceId: 'default' }))!.compiled_truth).toContain('Written after the move.');
    for (const folder of ['aa', 'zz']) expect((await at.engine.getPage(`${folder}/new`, { sourceId: 'default' }))?.compiled_truth).toContain(`A new note in ${folder}.`);
    git(at.root, 'commit', '-q', '--allow-empty', '-m', 'next');
    await performManagedSync(at.engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full: true });
    await staysPurged(at);
  }), 180_000);
}
