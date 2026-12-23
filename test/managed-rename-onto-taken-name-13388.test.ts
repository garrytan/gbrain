/**
 * #13388: a managed sync of a note renamed in Git onto the name of a page stored without a file. The new file is held, and
 * the note's own page keeps its takes, grades, raw data and identity record through every later sync and the purge, until
 * the held file is settled. The page that had the name keeps its own text and data.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { readReconcileState } from '../src/core/persistence/reconcile-state.ts';
import { gitHoldFix, readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { previewFileDriftClass } from '../src/core/repair/file-drift-class.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const LONG = Array.from({ length: 40 }, (_, i) => `Line ${i} of a long synthetic observation.`).join('\n');
const person = (title: string, body = LONG, id?: string) => `---\ntype: person\ntitle: ${title}\n${id ? `id: ${id}\n` : ''}---\n\n${body}\n`;
const ROWS = { raw: 1, identity: 1, grades: 1 };

for (const kind of testBackends()) describe(`managed rename onto a taken name (${kind})`, () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-managed-rename-'));
  let engine: BrainEngine, close: (() => Promise<void>) | undefined, source: string, root: string;
  const scoped = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, run);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  const writes = (on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
  const sync = (extra: Partial<SyncOpts> = {}) => scoped(() => performManagedSync(engine, { sourceId: source, noPull: true, noEmbed: true, noExtract: true, ...extra }));
  const holds = async () => (await readGitSourceHolds(engine, { sourceIds: [source] }))[0]?.holds ?? [];
  const page = async (id: number) => (await engine.executeRaw<{ slug: string; live: boolean; body: string; raw: number; identity: number; grades: number }>(`SELECT slug, deleted_at IS NULL AS live, compiled_truth AS body,
      (SELECT count(*)::int FROM raw_data r WHERE r.page_id=p.id) AS raw, (SELECT count(*)::int FROM entity_identities e WHERE e.page_id=p.id) AS identity,
      (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id AND t.resolved_outcome) AS grades FROM pages p WHERE id=$1`, [id]))[0];
  /** What each later sync and the purge must leave as it is. */
  const everyStep = async (check: (step: string) => Promise<void>) => {
    await sync(); await check('the sync');
    await sync(); await check('a second sync');
    await sync({ full: true }); await check('sync --full');
    await scoped(() => purgeDeletedPagesForCycle(engine, 0)); await check('the purge');
    await sync(); await check('a sync after the purge');
  };
  /** A note at people/old and a page at people/new that no file holds, each with a graded take, raw data and an identity record. */
  const arrange = async (text: { old?: string; stored?: string | null; storedId?: string } = {}) => {
    write('people/old.md', text.old ?? person('Alice Example'));
    write('people/peer.md', person('Peer Example', 'Peer is someone else.'));
    commit();
    await writes(false);
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
    await scoped(() => claimWorktree(engine, source, root));
    await writes(true);
    await sync();
    await writes(false);
    if (text.stored !== null) await engine.transaction(tx => withCoordinatedWrite(tx, [source], () => tx.putPage('people/new', { type: 'person', title: text.stored ? 'Alice Example' : 'Another page', compiled_truth: text.stored ?? 'Another page.',
      ...(text.storedId ? { frontmatter: { id: text.storedId } } : {}) }, { sourceId: source }), TEST_WRITE_ATTRIBUTION));
    const ids: number[] = [];
    for (const slug of text.stored === null ? ['people/old'] : ['people/old', 'people/new']) {
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', [source, slug]) as [{ id: number }];
      await engine.executeRaw(`INSERT INTO raw_data(page_id,source,data) VALUES($1,'crm','{"a":1}')`, [id]);
      await engine.executeRaw('INSERT INTO entity_identities(entity_id,source_id,page_id,canonical) VALUES($1,$2,$3,true)', [`${slug}-${source}`, source, id]);
      await engine.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder,resolved_at,resolved_outcome,resolved_quality,resolved_by) VALUES($1,1,'It ships by May','bet','self',now(),true,'correct','owner')", [id]);
      ids.push(id);
    }
    await writes(true);
    return { old: ids[0]!, stored: ids[1]! };
  };
  const removeStored = async () => {
    await writes(false);
    await engine.transaction(tx => withCoordinatedWrite(tx, [source], () => tx.softDeletePage('people/new', { sourceId: source }), TEST_WRITE_ATTRIBUTION));
    await writes(true);
  };
  /** A page a file at people/new had, deleted through Git; its id. */
  const deletedThroughGit = async (path = 'people/new.md') => {
    write(path, person('Another Example', 'Another page.'));
    commit();
    await sync();
    const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/new'", [source]) as [{ id: number }];
    git('rm', '-q', path);
    commit();
    await sync();
    return id;
  };
  const restore = async () => {
    await writes(false);
    await engine.transaction(tx => withCoordinatedWrite(tx, [source], () => tx.restorePage('people/new', { sourceId: source }), TEST_WRITE_ATTRIBUTION));
    await writes(true);
  };
  const rename = (to = 'people/new.md', text?: string) => { git('mv', 'people/old.md', to); if (text) write(to, text); commit(); };

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  beforeEach(() => {
    source = `mr-${randomUUID().slice(0, 12)}`; root = join(home, source);
    mkdirSync(join(root, 'people'), { recursive: true });
    git('init', '-q');
  });
  afterAll(async () => {
    await scoped(() => disposePersistenceConsumer(engine));
    if (close) await close(); else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  for (const [what, text, edited, code] of [
    ['a note', {}, undefined, 'file_drift'],
    ['an edited note', {}, person('Alice Example', `${LONG}\nAn added line.`), 'file_drift'],
    ['a note whose id differs from the stored page\'s', { old: person('Alice Example', LONG, 'alice-example'), storedId: 'another-example' }, undefined, 'file_drift'],
    ['a note with the stored page\'s text', { stored: LONG }, undefined, 'file_drift'],
  ] as const) test(`${what}: both pages keep their records through every sync and the purge`, async () => {
    const { old, stored } = await arrange(text);
    rename('people/new.md', edited);
    expect(await sync({ dryRun: true })).toMatchObject({ added: 0, deleted: 0, renamed: 0, would_hold_count: 1 });
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, stored: await page(stored) }).toMatchObject({ step, stored: { slug: 'people/new', live: true, body: text.stored ?? 'Another page.', ...ROWS } });
      expect({ step, held: (await holds()).map(hold => [hold.path, hold.code]) }).toEqual({ step, held: [['people/new.md', code]] });
    });
    const [hold] = await holds();
    expect(hold!.message).toContain('it was renamed from page people/old');
    expect(gitHoldFix(hold!)).toMatchObject({ actor: 'user', argv: ['gbrain', 'sources', 'status', source, '--json'] });
  }, 180_000);

  test('the way out the hold names: the file renamed to a free name takes its page along with its records', async () => {
    const { old, stored } = await arrange();
    rename();
    await sync();
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } });
      expect({ step, stored: await page(stored) }).toMatchObject({ step, stored: { slug: 'people/new', live: true, body: 'Another page.', ...ROWS } });
      expect({ step, held: await holds() }).toEqual({ step, held: [] });
    });
  }, 180_000);

  test('the stored page deleted while the file is held: the note stays held with its records, and the same way out moves it', async () => {
    const { old } = await arrange();
    rename();
    await sync();
    await removeStored();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } }));
    expect((await holds()).map(hold => hold.message)).toEqual([expect.stringContaining('it was renamed from page people/old')]);
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  for (const [what, gone, edited] of [
    ['a page deleted through Git', 'people/new.md', undefined],
    ['a page deleted through Git, with an edit to the note', 'people/new.md', person('Alice Example', `${LONG}\nAn added line.`)],
    ['a deleted page whose file had another ending', 'people/new.mdx', undefined],
  ] as const) test(`the name of ${what}: the note is held the same way, and the same way out moves it`, async () => {
    const { old } = await arrange({ stored: null });
    await deletedThroughGit(gone);
    rename('people/new.md', edited);
    expect(await sync({ dryRun: true })).toMatchObject({ added: 0, deleted: 0, renamed: 0, would_hold_count: 1 });
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, held: (await holds()).map(hold => [hold.path, hold.code]) }).toEqual({ step, held: [['people/new.md', 'file_drift']] });
    });
    const [hold] = await holds();
    expect(hold!.message).toContain('it was renamed from page people/old');
    expect(gitHoldFix(hold!)).toMatchObject({ actor: 'user', argv: ['gbrain', 'sources', 'status', source, '--json'] });
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  /** A page at people/new that `gbrain delete` removed, its file removed from Git by the same or a later commit. */
  const deletedByHand = async (text = person('Another Example', 'Another page.')) => {
    write('people/new.md', text);
    commit();
    await sync();
    await removeStored();
    git('rm', '-q', 'people/new.md');
    commit();
    await sync();
  };

  for (const [what, name, pause, edited] of [
    ['a page deleted with gbrain delete, its file gone too', 'by hand', null, false],
    ['a page deleted with gbrain delete that had the note\'s text', 'by hand, same text', null, false],
    ['a page deleted with gbrain delete, with an edit to the note', 'by hand', null, true],
    ['a page deleted through Git while imports_only pauses deletes', 'through Git', ['sync.admission', 'imports_only'], false],
    ['a page deleted through Git while sync.max_deletes withholds deletes', 'through Git', ['sync.max_deletes', '0'], false],
    ['a page deleted through Git while deletes wait, with an edit to the note', 'through Git', ['sync.admission', 'imports_only'], true],
    ['a page deleted with gbrain delete while imports_only pauses deletes', 'by hand', ['sync.admission', 'imports_only'], false],
    ['a page deleted with gbrain delete while sync.max_deletes withholds deletes, with an edit to the note', 'by hand', ['sync.max_deletes', '0'], true],
  ] as const) test(`the name of ${what}: the note keeps its page, and the same way out moves it`, async () => {
    // A live copy of the note's text is what let the purge remove the note's own page for good.
    if (!edited) write('people/twin.md', person('Alice Example'));
    const { old } = await arrange({ stored: null });
    await (name === 'through Git' ? deletedThroughGit() : deletedByHand(name === 'by hand, same text' ? person('Alice Example') : undefined));
    rename('people/new.md', edited ? person('Alice Example', `${LONG}\nAn added line.`) : undefined);
    const stays = async (step: string) => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, held: (await holds()).map(hold => [hold.path, hold.code]) }).toEqual({ step, held: [['people/new.md', 'file_drift']] });
    };
    if (pause) {
      await engine.setConfig(pause[0], pause[1]);
      try { for (const step of ['a paused sync', 'a second paused sync']) { await sync(); await stays(step); } } finally { await engine.unsetConfig(pause[0]); }
    }
    await everyStep(stays);
    expect((await holds())[0]!.message).toContain('it was renamed from page people/old');
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  for (const paused of [false, true]) test(`a deleted page's file that stays where it was takes no part in another note's deletion${paused ? ', also after a pause' : ''}`, async () => {
    write('people/new.md', person('Alice Example'));
    const { old } = await arrange({ stored: null });
    await removeStored();
    git('rm', '-q', 'people/old.md');
    commit();
    if (paused) {
      await engine.setConfig('sync.admission', 'imports_only');
      try { await sync(); expect(await page(old)).toMatchObject({ live: true }); } finally { await engine.unsetConfig('sync.admission'); }
      await sync({ full: true });
    } else await sync();
    expect(await page(old)).toMatchObject({ slug: 'people/old', live: false });
    expect((await holds()).filter(hold => hold.meta.rename_from)).toEqual([]);
  }, 180_000);

  /** What an older sync left: the note's page deleted by sync, and another page at the note's new name. */
  const damaged = async () => {
    const { old } = await arrange({ stored: null });
    rename();
    await engine.setConfig('sync.admission', 'imports_only');
    try { await sync(); } finally { await engine.unsetConfig('sync.admission'); }
    await sync({ full: true });
    const [{ id: other }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/new'", [source]) as [{ id: number }];
    expect([await page(old), await page(other)]).toMatchObject([{ live: false, ...ROWS }, { live: true }]);
    return { old, other };
  };
  for (const [what, text] of [
    ['', undefined], [', with an edit', person('Alice Example', `${LONG}\nAn added line.`)], [', rewritten into another note', person('Bob Example', 'Bob is someone else.', 'bob-example')],
  ] as const) test(`a note whose page an older sync deleted, its file moved back${what}: held, neither page loses anything, and both ways out work`, async () => {
    for (const way of ['rename', 'delete'] as const) {
      if (way === 'delete') { source = `mr-${randomUUID().slice(0, 12)}`; root = join(home, source); mkdirSync(join(root, 'people'), { recursive: true }); git('init', '-q'); }
      const { old, other } = await damaged();
      if (text) { write('people/new.md', text); commit(); await sync(); }
      await engine.executeRaw(`INSERT INTO raw_data(page_id,source,data) VALUES($1,'crm','{"b":2}')`, [other]);
      git('mv', 'people/new.md', 'people/old.md');
      commit();
      await everyStep(async step => {
        expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: false, body: LONG, ...ROWS } });
        expect({ step, other: await page(other) }).toMatchObject({ step, other: { slug: 'people/new', live: true, raw: 1 } });
        expect({ step, held: (await holds()).map(hold => [hold.path, hold.code]) }).toEqual({ step, held: [['people/old.md', 'file_drift']] });
      });
      expect((await holds())[0]!.message).toContain('If the file belongs to page people/old instead, delete page people/new');
      if (way === 'rename') { git('mv', 'people/old.md', 'people/alice.md'); commit(); }
      else await removeStored();
      await sync();
      expect(await page(way === 'rename' ? other : old)).toMatchObject(way === 'rename' ? { slug: 'people/alice', live: true, raw: 1 } : { slug: 'people/old', live: true, ...ROWS });
      expect(await holds()).toEqual([]);
    }
  }, 240_000);

  for (const [what, gone, same] of [['live', null, false], ['deleted with gbrain delete', 'deleted', false], ['deleted with gbrain delete', 'deleted', true], ['deleted and purged', 'purged', false], ['deleted and purged', 'purged', true]] as const) test(`a file removed in one commit and a note renamed to its name in the next, before one sync (its page ${what}${same ? ', with the same text' : ''}): the note keeps its page`, async () => {
    write('people/twin.md', person('Alice Example'));
    write('people/new.md', same ? person('Alice Example') : person('Another Example', 'Another page.'));
    const { old } = await arrange({ stored: null });
    if (gone) await removeStored();
    if (gone === 'purged') await scoped(() => purgeDeletedPagesForCycle(engine, 0));
    git('rm', '-q', 'people/new.md');
    commit();
    rename();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { live: true, ...ROWS } }));
    if (gone !== 'purged') expect((await holds()).map(hold => [hold.path, hold.meta.rename_from?.slug])).toEqual([['people/new.md', 'people/old']]);
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  for (const [what, gone, pause] of [['live', null, false], ['deleted with gbrain delete', 'deleted', false], ['deleted and purged', 'purged', false], ['live, deletes paused', null, true]] as const) test(`two notes with the same text, one removed and the other renamed to the name of a file removed with it, before one sync (its page ${what}): the renamed note keeps its page`, async () => {
    write('people/a.md', person('Alice Example'));
    write('people/new.md', person('Another Example', 'Another page.'));
    const { old } = await arrange({ stored: null });
    if (gone) await removeStored();
    if (gone === 'purged') await scoped(() => purgeDeletedPagesForCycle(engine, 0));
    git('rm', '-q', 'people/a.md', 'people/new.md');
    commit();
    rename();
    if (pause) { await engine.setConfig('sync.admission', 'imports_only'); try { await sync(); await sync(); } finally { await engine.unsetConfig('sync.admission'); } }
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: gone === 'purged' ? 'people/new' : 'people/old', live: true, ...ROWS } }));
    expect((await holds()).map(hold => [hold.path, hold.meta.rename_from?.slug])).toEqual(gone === 'purged' ? [] : [['people/new.md', 'people/old']]);
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  for (const pause of [false, true]) test(`a file removed in one commit and a note with the same text renamed to its name in the next, before one sync${pause ? ', deletes paused' : ''}: the note keeps its page`, async () => {
    for (const path of ['people/new.md', 'people/twin.md']) write(path, person('Alice Example'));
    const { old } = await arrange({ stored: null });
    git('rm', '-q', 'people/new.md');
    commit();
    rename();
    if (pause) { await engine.setConfig('sync.admission', 'imports_only'); try { await sync(); await sync(); } finally { await engine.unsetConfig('sync.admission'); } }
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, held: (await holds()).map(hold => [hold.path, hold.meta.rename_from?.slug]) }).toEqual({ step, held: [['people/new.md', 'people/old']] });
    });
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  for (const gone of [false, true]) test(`a file removed in one commit and a note renamed to its name with an edit in the next, before one sync${gone ? ' (its page deleted with gbrain delete)' : ''}: the note keeps its page`, async () => {
    write('people/new.md', person('Another Example', 'Another page.'));
    const { old } = await arrange({ stored: null });
    if (gone) await removeStored();
    git('rm', '-q', 'people/new.md');
    commit();
    rename('people/new.md', person('Alice Example', `${LONG}\nAn added line.`));
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, held: (await holds()).map(hold => [hold.path, hold.meta.rename_from?.slug]) }).toEqual({ step, held: [['people/new.md', 'people/old']] });
    });
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  test('a note renamed to a purged name that a page stored without a file took since: both pages stay', async () => {
    write('people/new.md', person('Another Example', 'Another page.'));
    const { old } = await arrange({ stored: null });
    await removeStored();
    await scoped(() => purgeDeletedPagesForCycle(engine, 0));
    await writes(false);
    await engine.transaction(tx => withCoordinatedWrite(tx, [source], () => tx.putPage('people/new', { type: 'person', title: 'Another page', compiled_truth: 'A page stored later.' }, { sourceId: source }), TEST_WRITE_ATTRIBUTION));
    await writes(true);
    const [{ id: stored }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/new'", [source]) as [{ id: number }];
    git('rm', '-q', 'people/new.md');
    commit();
    rename();
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, stored: await page(stored) }).toMatchObject({ step, stored: { slug: 'people/new', live: true, body: 'A page stored later.' } });
    });
    expect((await holds()).map(hold => [hold.path, hold.meta.rename_from?.slug])).toEqual([['people/new.md', 'people/old']]);
  }, 180_000);

  for (const purged of [false, true]) test(`the file of a ${purged ? 'purged' : 'deleted'} page that nobody touched takes no part when a note with the same text is deleted`, async () => {
    write('people/new.md', person('Alice Example'));
    const { old } = await arrange({ stored: null });
    await removeStored();
    if (purged) await scoped(() => purgeDeletedPagesForCycle(engine, 0));
    git('rm', '-q', 'people/old.md');
    commit();
    await sync();
    expect(await page(old)).toMatchObject({ slug: 'people/old', live: false });
    await sync({ full: true });
    expect(await page(old)).toMatchObject({ slug: 'people/old', live: false });
    expect(await engine.executeRaw("SELECT id FROM pages WHERE source_id=$1 AND slug='people/new' AND deleted_at IS NULL", [source])).toEqual([]);
    expect(await holds()).toEqual([]);
  }, 180_000);

  test('two notes with the same text leave in the commit that replaces a purged page\'s file with that text: neither page takes the name', async () => {
    write('people/a.md', person('Alice Example'));
    write('people/new.md', person('Another Example', Array.from({ length: 40 }, (_, i) => `Entry ${i * 7} about something else entirely.`).join('\n')));
    const { old } = await arrange({ stored: null });
    const [{ id: twin }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/a'", [source]) as [{ id: number }];
    await removeStored();
    await scoped(() => purgeDeletedPagesForCycle(engine, 0));
    git('rm', '-q', 'people/a.md', 'people/new.md');
    rename();
    for (const full of [false, false, true]) {
      await sync({ full });
      expect([await page(old), await page(twin)]).toMatchObject([{ slug: 'people/old', ...ROWS }, { slug: 'people/a' }]);
    }
  }, 180_000);

  const alice = person('Alice Example', LONG, 'alice-example'), bob = person('Bob Example', 'Bob is someone else.'), bobId = person('Bob Example', 'Bob is someone else.', 'bob-example');
  for (const purged of [false, true]) for (const [what, change] of [
    ['a note renamed and then rewritten into another note', () => { rename('people/new.md'); write('people/new.md', bob); commit(); }],
    ['a note renamed and then rewritten into a note with another id', () => { rename('people/new.md'); write('people/new.md', bobId); commit(); }],
    ['a note rewritten into another note and then renamed', () => { write('people/old.md', bobId); commit(); rename('people/new.md'); }],
    ['a rename on a branch whose changes the merge dropped', () => {
      git('checkout', '-qb', 'side');
      git('mv', 'people/old.md', 'people/new.md');
      execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', 'commit', '-qm', 'later'], { env: { ...process.env, GIT_COMMITTER_DATE: '2099-01-01T00:00:00Z' } });
      git('checkout', '-q', '-');
      write('people/new.md', bobId); commit(); git('merge', '-q', '-s', 'ours', '--no-edit', 'side'); git('rm', '-q', 'people/old.md'); commit();
    }],
    ['a rename in a history that never had this note', () => {
      const [first] = execFileSync('git', ['-C', root, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).split('\n');
      git('checkout', '-qb', 'fork', first!); write('people/old.md', bobId); if (purged) git('rm', '-q', 'people/new.md'); commit(); rename('people/new.md');
    }],
  ] as const) test(`${what}, before one sync${purged ? ', at a purged name' : ''}: the other note never gets its page`, async () => {
    if (purged) write('people/new.md', person('Another Example', 'Another page.'));
    const { old } = await arrange({ stored: null, old: alice });
    if (purged) {
      await removeStored();
      await scoped(() => purgeDeletedPagesForCycle(engine, 0));
      git('rm', '-q', 'people/new.md');
      commit();
    }
    change();
    for (const full of [false, false, true]) {
      await sync({ full });
      expect(await page(old)).toMatchObject({ slug: 'people/old', body: LONG, ...ROWS });
    }
  }, 180_000);

  for (const purged of [false, true]) test(`a note renamed in a commit and rewritten into another note without one, then sync --working-tree${purged ? ', at a purged name' : ''}: the other note never gets its page`, async () => {
    if (purged) write('people/new.md', person('Another Example', 'Another page.'));
    const { old } = await arrange({ stored: null, old: alice });
    if (purged) {
      await removeStored();
      await scoped(() => purgeDeletedPagesForCycle(engine, 0));
      git('rm', '-q', 'people/new.md');
      commit();
    }
    rename('people/new.md');
    write('people/new.md', bobId);
    for (const step of ['working', 'committed', 'again', 'full']) {
      if (step === 'committed') commit();
      await sync(step === 'working' ? { workingTree: true } : { full: step === 'full' });
      expect({ step, page: await page(old) }).toMatchObject({ step, page: { slug: 'people/old', body: LONG, ...ROWS } });
    }
  }, 180_000);

  test('history rewritten to a commit without a deleted note: the untouched file of a purged page with the same text gets nothing', async () => {
    write('people/first.md', person('First Example', 'First.'));
    commit();
    write('people/new.md', person('Alice Example'));
    const { old } = await arrange({ stored: null });
    await removeStored();
    await scoped(() => purgeDeletedPagesForCycle(engine, 0));
    git('reset', '-q', '--hard', 'HEAD~1');
    write('people/new.md', person('Alice Example'));
    write('people/peer.md', person('Peer Example', 'Peer is someone else.'));
    commit();
    await sync();
    expect(await page(old)).toMatchObject({ slug: 'people/old', live: false });
    expect(await engine.executeRaw("SELECT id FROM pages WHERE source_id=$1 AND slug='people/new' AND deleted_at IS NULL", [source])).toEqual([]);
  }, 180_000);

  test('two notes with the same text, one removed and the other renamed to a free name in the next commit: the renamed note\'s page moves', async () => {
    write('people/a.md', person('Alice Example'));
    const { old } = await arrange({ stored: null });
    git('rm', '-q', 'people/a.md');
    commit();
    rename('people/alice.md');
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);

  // Sync never moves the page of a code file or an image, and code can't take another name, so neither is held.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  for (const [file, strategy, first, second, third] of [
    ['parser.ts', 'code', 'export const parse = (text: string) => text.split(",");\n', 'export function parse(text: string): string[] {\n  return text.trim().split("\\n");\n}\n', 'export const VERSION = 3;\n'],
    ['photo.png', 'markdown', Buffer.from(PNG, 'base64'), Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from('two')]), Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from('three')])],
  ] as const) for (const when of ['an earlier sync removed', 'an earlier commit removed', 'the same commit replaces'] as const) test(`${file} renamed to the name of a file that ${when}: imported there, and so is its next edit`, () => withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true' }, async () => {
    const other = file.replace('.', '-v2.');
    const live = async () => (await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [source])).map(row => row.source_path).sort();
    writeFileSync(join(root, file), first); writeFileSync(join(root, other), second); write('people/peer.md', person('Peer Example')); write('keep.ts', 'export const keep = true;\n');
    commit();
    const peer = strategy === 'code' ? 'keep.ts' : 'people/peer.md';
    await writes(false);
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,jsonb_build_object('strategy',$3::text))", [source, root, strategy]);
    await scoped(() => claimWorktree(engine, source, root));
    await writes(true);
    await sync();
    expect(await live()).toEqual([peer, file, other].sort());
    git('rm', '-q', file);
    if (when !== 'the same commit replaces') commit();
    if (when === 'an earlier sync removed') await sync();
    git('mv', other, file);
    commit();
    if (when === 'an earlier sync removed') expect((await sync({ dryRun: true })).would_hold_count ?? 0).toBe(0);
    await everyStep(async step => {
      expect({ step, holds: await holds() }).toEqual({ step, holds: [] });
      expect({ step, live: await live() }).toEqual({ step, live: [peer, file].sort() });
    });
    writeFileSync(join(root, file), third);
    commit();
    await sync();
    expect({ holds: await holds(), live: await live() }).toEqual({ holds: [], live: [peer, file].sort() });
    if (strategy === 'code') expect(await engine.executeRaw('SELECT compiled_truth AS body FROM pages WHERE source_id=$1 AND source_path=$2 AND deleted_at IS NULL', [source, file])).toEqual([{ body: third }]);
  }), 180_000);

  for (const deleted of [false, true]) test(`sync.holds=fail with a ${deleted ? 'deleted' : 'live'} stored page: sync stops and says why, and the note's page stays`, async () => {
    const { old, stored } = await arrange();
    if (deleted) await removeStored();
    await engine.setConfig('sync.holds', 'fail');
    try {
      rename();
      for (const full of [false, true]) {
        await expect(sync({ full })).rejects.toThrow(expect.objectContaining({ code: 'file_drift', suggestion: expect.stringContaining('it was renamed from page people/old') }));
        expect({ full, old: await page(old) }).toMatchObject({ full, old: { slug: 'people/old', live: true, ...ROWS } });
        expect({ full, stored: await page(stored) }).toMatchObject({ full, stored: { slug: 'people/new', live: !deleted, ...ROWS } });
      }
      git('mv', 'people/new.md', 'people/alice.md');
      commit();
      await sync();
      expect(await page(old)).toMatchObject({ slug: 'people/alice', live: true, ...ROWS });
    } finally { await engine.unsetConfig('sync.holds'); }
  }, 180_000);

  for (const how of ['stored', 'deleted through Git'] as const) test(`a deleted page (${how}) restored while the file is held: both pages and the hold stay`, async () => {
    const { old, stored } = await arrange(how === 'stored' ? {} : { stored: null });
    const taken = how === 'stored' ? stored : await deletedThroughGit();
    if (how === 'stored') await removeStored();
    rename();
    await sync();
    await restore();
    await expect(scoped(() => readReconcileState(engine, source, 'people/new', undefined, { adoptSlugPath: true }))).rejects.toMatchObject({ detail: 'renamed_from_another_page' });
    expect(await sync({ dryRun: true })).toMatchObject({ added: 0, deleted: 0, renamed: 0, would_hold_count: 1 });
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, taken: await page(taken) }).toMatchObject({ step, taken: { slug: 'people/new', live: true, body: 'Another page.' } });
      expect({ step, held: (await holds()).map(hold => [hold.path, hold.code]) }).toEqual({ step, held: [['people/new.md', 'file_drift']] });
    });
    git('mv', 'people/new.md', 'people/alice.md');
    commit();
    await sync();
    expect(await page(old)).toMatchObject({ slug: 'people/alice', live: true, ...ROWS });
  }, 180_000);

  test('the held file moved back and another note renamed there instead: each note keeps its own page', async () => {
    const { old } = await arrange();
    const [{ id: peer }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/peer'", [source]) as [{ id: number }];
    rename();
    await sync();
    git('mv', 'people/new.md', 'people/old.md');
    git('mv', 'people/peer.md', 'people/new.md');
    commit();
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      expect({ step, peer: await page(peer) }).toMatchObject({ step, peer: { slug: 'people/peer', live: true } });
    });
    git('mv', 'people/new.md', 'people/pat.md');
    commit();
    await sync();
    expect(await page(old)).toMatchObject({ slug: 'people/old', live: true, ...ROWS });
    expect(await page(peer)).toMatchObject({ slug: 'people/pat', live: true, body: 'Peer is someone else.' });
  }, 180_000);

  for (const deleted of [null, 'stored', 'through Git'] as const) for (const [what, select] of [
    ['--prefer file', { slugs: ['people/new'], prefer: 'file' }],
    ['--prefer database', { slugs: ['people/new'], prefer: 'database' }],
    ['--held --prefer file', { held: true, side: 'unknown', prefer: 'file' }],
  ] as const) test(`gbrain repair file-drift ${what} doesn't settle the hold, so the note's page stays${deleted ? ` (the other page deleted: ${deleted})` : ''}`, async () => {
    const { old, stored } = await arrange(deleted === 'through Git' ? { stored: null } : {});
    if (deleted === 'stored') await removeStored();
    if (deleted === 'through Git') await deletedThroughGit();
    rename();
    await sync();
    const repair = (expect?: string) => scoped(async () => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
      (await repairRunner(engine, { apply: expect !== undefined, logger: { info() {}, warn() {}, error() {} } })).run('file-drift', await resolveRepairScope(engine, source),
        { explicit: true, sourceFlag: source, ...select, ...(expect ? { expect } : {}) } as never)));
    const preview = await repair();
    if (preview.preview_hash) await repair(preview.preview_hash);
    expect(preview.affected).toBe(0);
    const whole = await scoped(async () => previewFileDriftClass(engine, await resolveRepairScope(engine, source), { sourceId: source, side: 'unknown', only: [], skip: [] }, { remote: false }));
    expect(whole).toMatchObject({ none: false, class_manifest: { pages: 0 } });
    await expect(scoped(() => readReconcileState(engine, source, 'people/new', undefined, { adoptSlugPath: true }))).rejects.toMatchObject(deleted ? { code: 'page_not_found' }
      : { detail: 'renamed_from_another_page', suggestion: expect.stringContaining('Rename the file to a name no page has') });
    await everyStep(async step => {
      expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/old', live: true, ...ROWS } });
      if (!deleted) expect({ step, stored: await page(stored) }).toMatchObject({ step, stored: { slug: 'people/new', live: true, body: 'Another page.', ...ROWS } });
    });
    expect((await holds()).map(hold => hold.path)).toEqual(['people/new.md']);
  }, 180_000);

  test('a free name still moves the page with its records', async () => {
    const { old } = await arrange();
    rename('people/alice.md');
    await everyStep(async step => expect({ step, old: await page(old) }).toMatchObject({ step, old: { slug: 'people/alice', live: true, ...ROWS } }));
    expect(await holds()).toEqual([]);
  }, 180_000);
});
