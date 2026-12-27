/**
 * Every path that erases a deleted page nobody ordered gone keeps the owner's copy first (kept-pages.test.ts has the rest).
 *
 * 1. Protects: a segmented page, a page a managed sync deleted, a concept the rebuild replaces and a page's stored files all
 *    outlive the erase in the copy; an archived source stays past its expiry; copies made from content a person purged come
 *    back closed; restoring an old backup drops from the copies what was purged since.
 * 2. Fails when: one of the paths erases without a copy, or a purge replay leaves purged text in one.
 * 3. Real seams: performManagedSync, runCycle, concept synthesis, purge_fact and delete_page, a backup archive on disk.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { copyMigrationKeptPages } from '../src/commands/migrate-kept-pages.ts';
import { clearForcedTarget, emptyRefilledTables, occupiedTargetTable } from '../src/commands/migrate-takes.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { listKeptPages, readKeptRows } from '../src/core/persistence/kept-pages.ts';
import { restoreKeptPage } from '../src/core/persistence/kept-restore.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { SYNC_DELETE_TOMBSTONE_OP } from '../src/core/persistence/sync-delete-tombstones.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { beliefPage, openFileBeliefBrain, withFileBeliefBrain } from './helpers/belief-ledger.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { makePurgeHandler } from '../src/core/minions/handlers/purge.ts';
import { CONCEPT, heldConcept, NEW, OLD, state, synthesize, unmanagedWhile } from './helpers/concept-rebuild-9653.ts';
import { CLAIM, fill, keptBrain, note, PAGE, PERSON, type KeptBrain } from './helpers/kept-brain.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) for (const managed of [true, false]) {
  const it = (name: string, run: (at: KeptBrain) => Promise<void>) => test(`${backend}, managed writing ${managed ? 'on' : 'off'}: ${name}`, () => keptBrain(backend, managed, run), 240_000);
  const body = async (engine: BrainEngine, slug: string) => {
    const { page } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    return page.body_storage !== 'segmented' ? page.compiled_truth : (await engine.executeRaw<{ body: string }>(`SELECT convert_from(string_agg(t.body, ''::bytea ORDER BY m.seq), 'UTF8') AS body
      FROM page_body_manifest m JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256 WHERE m.page_id = $1 AND m.gen_to IS NULL AND m.staging_id IS NULL`, [page.id]))[0]!.body;
  };

  it('a segmented page comes back whole, and without a claim purged since', async at => {
    const { engine } = at, long = Array.from({ length: 6000 }, (_, i) => i === 3000 ? `Row ${i}: ${CLAIM}.` : `Row ${i} on widget-co and fund-a.`).join('\n');
    for (const slug of [PAGE, 'notes/second']) await at.raw(() => createSegmentedPage(engine, { slug, truth: long, meta: { title: 'Plan' } }));
    for (const slug of [PAGE, 'notes/second']) await at.remove(slug);
    await at.night();
    expect((await engine.executeRaw('SELECT 1 FROM page_body_manifest')).length).toBe(0);
    await at.cli('kept', 'restore', String((await at.copies(PAGE))[0]!.id));
    expect(await body(engine, PAGE)).toBe(long);
    await at.remove(PAGE);
    await at.night();

    await at.put(PERSON, '---\ntitle: Alice\ntype: person\n---\n# Alice');
    const fact = await at.raw(() => engine.insertFact({ fact: CLAIM, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' }));
    const dry = await at.call('purge_fact', { id: fact.id, dry_run: true });
    await at.call('purge_fact', { id: fact.id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(JSON.stringify(await at.copies())).not.toContain('QX7731');
    const [second] = await at.copies('notes/second');
    await at.cli('kept', 'restore', String(second!.id));
    const back = await body(engine, 'notes/second');
    expect(back).not.toContain('QX7731');
    expect(back).toContain('Row 5999 on widget-co and fund-a.');
  });

  it("a page's stored files stay until its copy is erased", async at => {
    await fill(at);
    await at.remove(PAGE);
    const night = await at.night();
    expect(JSON.stringify(night)).not.toContain('plan.pdf');
    const [copy] = await at.copies(PAGE);
    expect(copy!.rows.files!.map(row => row.storage_path)).toEqual(['default/plan.pdf']);
    // No storage is set up here, so the file is named as left instead of deleted. Without a write owner its row outlives the page, and so the file.
    expect(await at.cli('kept', 'erase', String(copy!.id), '--yes')).toEqual({ erased: 1, ...(managed ? { files_left: ['default/plan.pdf'] } : {}) });
    expect(await at.copies()).toEqual([]);
  });

  it('a copy made from a page a person purged comes back closed', async at => {
    await fill(at);
    await at.put('notes/origin', note('The origin.'));
    await at.raw(async () => recordDerivationInputs(at.engine, { table: 'pages', id: await at.id(PAGE), sourceId: 'default' }, [{ table: 'pages', id: await at.id('notes/origin') }]));
    await at.remove(PAGE);
    await at.night();
    expect(await at.copies(PAGE)).toMatchObject([{ closed: false, limited: false }]);
    await at.call('delete_page', { slug: 'notes/origin', purge: true });
    const [copy] = await at.copies(PAGE);
    expect(copy).toMatchObject({ closed: true, limited: true });
    await at.cli('kept', 'restore', String(copy!.id));
    expect(await at.member('get_page', { slug: PAGE })).not.toContain('The plan.');
    expect(await body(at.engine, PAGE)).toContain('The plan.');
  });

  it('an archived source outlives its expiry', async at => {
    await at.raw(async () => {
      await at.engine.executeRaw(`INSERT INTO sources (id, name, archived, archived_at, archive_expires_at) VALUES ('old', 'old', true, now() - interval '100 hours', now() - interval '28 hours')`);
      await at.engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('old', 'notes/kept', 'note', 'Kept', 'Still here.')`);
    });
    await at.night();
    expect(await at.engine.executeRaw("SELECT compiled_truth FROM pages WHERE source_id = 'old'")).toEqual([{ compiled_truth: 'Still here.' }]);
  });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  for (const unmanaged of [true, false]) for (const job of ['alone', 'after a purge job', 'during a purge job', 'while a purge job chooses']) test(`${backend}, managed writing ${unmanaged ? 'off' : 'on'}: the rebuild of a hidden concept keeps the old page, ${job}`, () => managedBrain(async ({ engine, ctx, root }) => {
    const id = await heldConcept(engine, ctx, root), wait = "interval '100 hours'";
    await unmanagedWhile(engine, true, () => engine.executeRaw(`WITH mark AS (UPDATE needs_rederive SET marked_at = marked_at - ${wait} WHERE derived_table = 'pages' AND derived_id = $1::text) UPDATE pages SET deleted_at = deleted_at - ${wait} WHERE id = $1::int`, [id]));
    let rebuilt: unknown;
    const rebuild = async () => { rebuilt = (await synthesize(engine, root, [1, 2, 3, 4, 5], { text: NEW, unmanaged })).rebuilt; };
    if (job === 'during a purge job') installFaultHook(async point => { if (point === 'purge:after_carry' && !rebuilt) { rebuilt = []; await rebuild(); } });
    const read = engine.executeRaw;
    if (job === 'while a purge job chooses') engine.executeRaw = (async function (this: typeof engine, sql: string, ...rest: never[]) {
      const rows = await read.call(this, sql, ...rest);
      if (!rebuilt && /AS deleted_us[^]*FROM pages\b/.test(sql)) { rebuilt = []; await rebuild(); }
      return rows;
    }) as typeof read;
    try {
      if (job !== 'alone') await unmanagedWhile(engine, unmanaged, () => makePurgeHandler(engine)({ id: 1, name: 'purge', data: { scope: 'pages', olderThanHours: 72 }, signal: new AbortController().signal } as never));
    } finally { installFaultHook(undefined); engine.executeRaw = read; }
    if (!rebuilt) await rebuild();
    expect(rebuilt).toEqual([CONCEPT]);
    expect((await state(engine)).body).toContain(NEW);
    const [copy] = await listKeptPages(engine, { slug: CONCEPT });
    expect(copy).toMatchObject({ page_id: id, closed: true, limited: true });
    expect((await readKeptRows(engine, copy!.id)).pages![0]!.compiled_truth).toContain(OLD);
  }, { databaseUrl }), 300_000);

  test(`${backend}: a page a managed sync deleted keeps the version no commit holds`, () => {
    const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8' });
    const doc = (title: string, text: string) => `---\ntype: concept\ntitle: ${title}\n---\n\n${text}\n`;
    const write = (root: string, path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };
    const Y = doc('Doc Y', Array.from({ length: 12 }, (_, i) => `Row ${i} on widget-co and fund-a.`).join('\n')), X = doc('Doc X', 'A short text on fund-b.'), Z = doc('Doc Z', 'Words on partner-example.');
    return managedBrain(async ({ engine, root }) => {
      const sync = (more: Partial<SyncOpts> = {}) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, ...more } as SyncOpts);
      await sync();
      write(root, 'notes/b.md', doc('Doc B', 'A version no commit holds.'));
      await sync({ workingTree: true });
      write(root, 'notes/b.md', Z);
      write(root, 'notes/c.md', Y);
      await sync({ workingTree: true });
      git(root, 'checkout', '-q', '--', 'notes/b.md', 'notes/c.md');
      git(root, 'mv', 'notes/b.md', 'notes/f.md');
      git(root, 'mv', 'notes/c.md', 'notes/q.md');
      commit(root, 'move both');
      await sync();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE source_id='default' AND deleted_at IS NOT NULL");
      await engine.executeRaw(`UPDATE op_checkpoints c SET completed_keys = jsonb_set(c.completed_keys, '{0,deleted_at}', to_jsonb(p.deleted_at)) FROM pages p WHERE c.op=$1 AND p.id::text = c.fingerprint`, [SYNC_DELETE_TOMBSTONE_OP]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const purged = await withEnv({ GBRAIN_CONSENT: undefined }, () => purgeDeletedPagesCoordinated(engine, 72, { automatic: true }));
      const copies = await listKeptPages(engine);
      expect(copies.map(copy => copy.slug).sort()).toEqual([...purged.slugs].sort());
      const live = (await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM page_versions')).map(row => row.text);
      for (const copy of copies) live.push(...(await readKeptRows(engine, copy.id)).page_versions?.map(row => String(row.compiled_truth)) ?? []);
      expect(live.join('\n')).toContain('A version no commit holds.');
    }, { databaseUrl, setup: ({ root }) => {
      git(root, 'init', '-q', '-b', 'main');
      for (const [path, text] of Object.entries({ 'notes/b.md': Y, 'notes/c.md': X, 'notes/e.md': Z })) write(root, path, text);
      for (const n of [1, 2, 3, 4]) write(root, `other/n${n}.md`, doc(`Other ${n}`, `Unrelated note number ${n}.`));
      commit(root, 'notes');
    } });
  }, 240_000);
}

for (const backend of testBackends()) test(`the page-by-page engine copy carries the copies to ${backend}`, async () => {
  const target = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
  try {
    await keptBrain('pglite', false, async at => {
      await fill(at);
      await at.put('notes/made', note('Made from the plan.'));
      await at.raw(async () => recordDerivationInputs(at.engine, { table: 'pages', id: await at.id('notes/made'), sourceId: 'default' }, [{ table: 'pages', id: await at.id(PAGE) }]));
      await at.put('events/launch', note('The launch.'));
      await at.raw(async () => at.engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, event_page_id) VALUES ($1, '2026-05-01', 'test', 'Canary launch', $2)`, [await at.id(PAGE), await at.id('events/launch')]));
      for (const slug of [PAGE, 'notes/made']) await at.remove(slug);
      await at.night();
      expect(await occupiedTargetTable(target.engine)).toBeNull();
      expect(await copyMigrationKeptPages(at.engine, target.engine)).toBe(2);
      // A target that holds nothing but copies is not empty; a resumed move replaces its own copies and nobody else's.
      expect(await occupiedTargetTable(target.engine)).toBe('kept_pages');
      await emptyRefilledTables(at.engine, target.engine);
      expect(await copyMigrationKeptPages(at.engine, target.engine)).toBe(2);
      await target.engine.executeRaw("INSERT INTO kept_pages (id, source_id, slug, page_id, deleted_at) VALUES (999, 'default', 'notes/own', 5, now())");
      await expect(emptyRefilledTables(at.engine, target.engine)).rejects.toThrow('kept_pages');
      expect(await listKeptPages(target.engine)).toHaveLength(3);
      await target.engine.transaction(clearForcedTarget);
      expect(await listKeptPages(target.engine)).toEqual([]);
      expect(await copyMigrationKeptPages(at.engine, target.engine)).toBe(2);
      const [plan] = await listKeptPages(target.engine, { slug: PAGE }), [made] = await listKeptPages(target.engine, { slug: 'notes/made' });
      expect(plan).toMatchObject({ page_id: 0, closed: false, limited: false });
      expect(made).toMatchObject({ page_id: 0, closed: true, limited: true });
      const [there, here] = [await readKeptRows(target.engine, plan!.id), await readKeptRows(at.engine, plan!.id)];
      expect(Object.keys(there)).toEqual(Object.keys(here).filter(table => table !== 'derivation_inputs' && table !== 'erased_refs'));
      for (const table of ['pages', 'page_versions', 'facts', 'takes', 'raw_data']) expect(there[table]).toEqual(here[table]);
      expect(there.links![0]).toEqual({ ...here.links![0], from_page_id: null, to_page_id: null, origin_page_id: null });
      expect(there.timeline_entries!.map(row => [row.summary, row.event_page_id, row.kept_hidden])).toEqual([['The plan was made', null, undefined], ['Canary launch', null, true]]);
    });
    const [plan] = await listKeptPages(target.engine, { slug: PAGE });
    const ctx = { engine: target.engine, config: { engine: target.engine.kind, embedding_disabled: true }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } };
    await restoreKeptPage(ctx as never, plan!.id);
    const back = (await target.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
    expect(back.page.compiled_truth).toContain('The plan.');
    expect(back.page.id).toBeGreaterThan(0);
    expect(await target.engine.executeRaw('SELECT summary FROM timeline_entries WHERE page_id = $1', [back.page.id])).toEqual([{ summary: 'The plan was made' }]);
  } finally { await disposePersistenceConsumer(target.engine); await target.close(); }
}, 240_000);

for (const what of ['fact', 'page'] as const) test(`an old backup restored after a ${what} purge holds none of it in a copy`, () => withFileBeliefBrain('kept-restore', async fb => {
  const COPIED = 'companies/acme-example', LIVE = 'companies/widget-co', claim = 'Door code is QX4417';
  await fb.open(async b => {
    await b.put(COPIED, beliefPage({ prose: `Acme. ${claim}.`, facts: [claim, 'Acme sells widgets'] }));
    await b.op('delete_page', { slug: COPIED, expected_revision: (await b.engine.readPageSnapshot(COPIED, { sourceId: b.sourceId }))!.revision });
    await b.engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug = $1", [COPIED]);
    await purgeDeletedPagesCoordinated(b.engine, 72, { automatic: true });
    expect(await listKeptPages(b.engine)).toHaveLength(1);
    await b.put(what === 'fact' ? LIVE : COPIED, beliefPage({ facts: [claim] }));
  });
  const archive = join(fb.home, 'old.gbrain-backup');
  expect((await createPgliteBackup({ root: fb.home, output: archive })).kept_pages).toBe(1);
  await fb.open(async b => {
    if (what === 'page') { await b.op('delete_page', { slug: COPIED, purge: true, expected_revision: (await b.engine.readPageSnapshot(COPIED, { sourceId: b.sourceId }))!.revision }); return; }
    const { operations } = await import('../src/core/operations.ts');
    const purgeFact = operations.find(op => op.name === 'purge_fact')!;
    const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1 AND expired_at IS NULL', [claim]);
    const dry = await purgeFact.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, string>;
    await purgeFact.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
  });
  const into = join(fb.home, 'restored');
  const restored = await restorePgliteBackup({ archive, into });
  expect(restored.purge_replay.state).toBe('complete');
  const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), 'kept-restore', join(into, 'content'));
  try {
    const copies = await listKeptPages(brain.engine);
    expect(copies).toHaveLength(what === 'fact' ? 1 : 0);
    for (const copy of copies) {
      const rows = JSON.stringify(await readKeptRows(brain.engine, copy.id));
      expect(rows).not.toContain('QX4417');
      expect(rows).toContain('Acme sells widgets');
    }
  } finally { await close(); }
}), 300_000);
