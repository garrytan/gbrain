/**
 * What a purge, and its replay in a restored brain, takes out of the owner's copies of deleted pages.
 *
 * 1. Protects: a replayed page purge drops the older copy at that name and keeps the only copy of a page written after the
 *    purge, with what other copies say about it; a fact purge and its replay take out timeline entries linked to the fact.
 * 2. Fails when: the replay goes by the page's name alone, or a reworded linked entry stays in a copy.
 * 3. Real seams: delete_page, purge_fact, the nightly cleanup, a second engine on a copy of the database, replay-purges.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayPurgesCli, type ReplayPurgesReport } from '../src/commands/beliefs-replay-purges.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { readOwedReplay } from '../src/core/belief/purge-gate.ts';
import { softDeleteSyncPages } from '../src/core/company-brain/profile.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { readForgetTarget } from '../src/core/persistence/forget-prepare.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { listKeptPages, readKeptRows } from '../src/core/persistence/kept-pages.ts';
import { restoreKeptPage } from '../src/core/persistence/kept-restore.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { openSetAside } from '../src/core/set-aside.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PLAN = 'notes/plan', LIST = 'notes/list', PERSON = 'people/alice-example', CLAIM = 'Vault combination is QX7731';
const call = (engine: BrainEngine, name: string, params: Record<string, unknown>) => operations.find(op => op.name === name)!.handler(
  { engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, params) as Promise<Record<string, any>>;
const put = (engine: BrainEngine, slug: string, body: string, title = slug, more = '') => importFromContent(engine, slug, `---\ntype: note\ntitle: ${title}\n${more}---\n${body}\n`, { noEmbed: true, sourceId: 'default' });
const night = async (engine: BrainEngine, slug: string) => {
  await engine.softDeletePage(slug, { sourceId: 'default' });
  await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug = $1", [slug]);
  await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
};
const copies = async (engine: BrainEngine) => Promise.all((await listKeptPages(engine)).map(async copy => ({ slug: copy.slug, rows: await readKeptRows(engine, copy.id) })));
const pageId = async (engine: BrainEngine, slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
const purgePage = async (engine: BrainEngine, slug: string) => call(engine, 'delete_page', { slug, purge: true, expected_revision: (await call(engine, 'get_page', { slug })).revision, request_id: randomUUID() });
const bringBack = (engine: BrainEngine, id: number, to?: string) => restoreKeptPage({ engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, id, to);
const purgeFact = async (engine: BrainEngine, id: number) => {
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  return call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
};
/** What a move to another engine leaves of the numbers in the copies: other pages get them there. */
const moveCopies = async (engine: BrainEngine) => {
  await engine.executeRaw('UPDATE kept_pages SET page_id = 0');
  await engine.executeRaw(`UPDATE kept_page_rows SET data = data || '{"from_page_id": null, "to_page_id": null, "origin_page_id": null}' WHERE tbl = 'links'`);
};
/** A deleted page whose copy holds a timeline entry linked to a fact, in other words than the fact's. */
const linkedCopy = async (engine: BrainEngine): Promise<number> => {
  await put(engine, PERSON, 'Alice.');
  await put(engine, PLAN, 'The plan.');
  const fact = await engine.insertFact({ fact: CLAIM, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' });
  await engine.addTimelineEntriesBatch([{ slug: PLAN, date: '2026-04-20', source: 'event_fact', summary: 'Alice shared the number of the vault', detail: `fact_id=${fact.id}`, source_id: 'default' },
    { slug: PLAN, date: '2026-04-21', source: 'test', summary: 'The plan was made', detail: '', source_id: 'default' }] as never);
  await night(engine, PLAN);
  expect((await copies(engine))[0]!.rows.timeline_entries).toHaveLength(2);
  return Number(fact.id);
};

/** A brain restored from a backup with a copy at the name that was purged later, and the page of that copy brought back in it. */
const broughtBack = async (brain: CopyableBrain, more = ''): Promise<{ restored: BrainEngine; archivedAt: string }> => {
  await put(brain.engine, PLAN, 'The old plan.', PLAN, more);
  await brain.engine.putRawData(PLAN, 'crm', { change_reason: 'Old' }, { sourceId: 'default' });
  await night(brain.engine, PLAN);
  const archivedAt = new Date().toISOString(), restored = await brain.copy();
  await put(brain.engine, PLAN, 'The old plan.', PLAN, more);
  await purgePage(brain.engine, PLAN);
  await bringBack(restored, (await listKeptPages(restored))[0]!.id);
  return { restored, archivedAt };
};

// The purges come from the record beside the brain, with the command gbrain prints, which does not know when the backup was
// made; or, on Postgres, from the original database, with the backup's own time.
for (const [backend, from] of testBackends().flatMap(kind => (kind === 'postgres' ? ['record', 'database'] : ['record']).map(from => [kind, from] as const))) {
  const it = (name: string, run: (brain: CopyableBrain, replay: (engine: BrainEngine, archivedAt: string) => Promise<ReplayPurgesReport>) => Promise<void>) => test(`${backend}, ${from}: ${name}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'kept-replay-')), home = join(root, 'home');
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_CONSENT: undefined }, async () => {
        const brain = await openCopyableBrain(backend, root);
        try {
          await registerLocalWriter(brain.engine, 'cli');
          await run(brain, async (engine, archivedAt) => {
            const args = from === 'record' ? (await readOwedReplay(engine))!.argv.slice(3) : ['--archived-at', archivedAt, '--from-url-env', 'ORIGINAL_BRAIN'];
            const { value } = await withEnv({ ORIGINAL_BRAIN: (brain.engine as { connectedDatabaseUrl?: string }).connectedDatabaseUrl }, () => replayPurgesCli(engine, [...args, '--apply']));
            expect(value.replays).toHaveLength(1);
            return value;
          });
        } finally { await brain.close(); }
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);

  it('a page purge replayed after a restore keeps the copy of a newer page with that name', async (brain, replay) => {
    await put(brain.engine, PLAN, 'The old plan.');
    await night(brain.engine, PLAN);
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await put(brain.engine, PLAN, 'The old plan, once more.');
    await purgePage(brain.engine, PLAN);
    expect((await copies(brain.engine)).length).toBe(0);

    // Its text is one the purge records, but its timeline is new.
    await put(restored, PLAN, 'The old plan, once more.');
    await restored.addTimelineEntry(PLAN, { date: '2026-04-20', summary: 'The new plan was made', source: 'test' }, { sourceId: 'default' });
    await put(restored, LIST, 'A list.');
    await restored.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'See the new plan')", [await pageId(restored, LIST), await pageId(restored, PLAN)]);
    await night(restored, LIST);
    await night(restored, PLAN);
    expect((await copies(restored)).map(copy => copy.slug).sort()).toEqual([LIST, PLAN, PLAN]);

    await replay(restored, archivedAt);
    const left = await copies(restored);
    expect(left.map(copy => copy.slug).sort()).toEqual([LIST, PLAN]);
    expect(left.find(copy => copy.slug === PLAN)!.rows.timeline_entries!.map(entry => entry.summary)).toEqual(['The new plan was made']);
    expect(left.find(copy => copy.slug === LIST)!.rows.links!.map(link => link.context)).toEqual(['See the new plan']);
  });

  for (const later of [false, true]) it(`a page purge replayed after a restore leaves a fact saved about the page with the readers it had${later ? ', also when the page became private after the backup' : ''}`, async (brain, replay) => {
    await call(brain.engine, 'remember', { fact: CLAIM, entity: PERSON, provenance: 'a call', visibility: 'world', request_id: randomUUID() });
    const hide = () => put(brain.engine, PERSON, 'A neighbour.', 'Alice Example', 'visibility: private\n');
    if (later) await put(brain.engine, PERSON, 'A neighbour.', 'Alice Example');
    else await hide();
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    if (later) await hide();
    await purgePage(brain.engine, PERSON);
    await replay(restored, archivedAt);
    for (const engine of [brain.engine, restored]) {
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PERSON])).toEqual([]);
      expect(await engine.executeRaw('SELECT visibility, expired_at IS NULL AS live FROM facts WHERE fact = $1', [CLAIM])).toEqual([{ visibility: 'private', live: true }]);
    }
  });

  for (const from of ['the page', 'a fact on the page'] as const) it(`a page purge replayed after a restore keeps a confirmed fact on a member's page that came from ${from} with the readers the purge left it`, async (brain, replay) => {
    const own = 'memory/members/alice-example', named = (reader: string) => `readable_by: ['member:${reader}']\n`;
    for (const id of ['alice-example', 'charlie-example']) await brain.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
    await put(brain.engine, PLAN, 'The plan.');
    await put(brain.engine, own, 'Notes.', own, named('alice-example'));
    const plan = await pageId(brain.engine, PLAN);
    const insert = async (page: string, fact: string) => Number((await brain.engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: a fact on a member's page
      "INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ('default', $1, $1, $2, 'mcp:remember', 'world') RETURNING id", [page, fact]))[0]!.id);
    const fact = await insert(own, CLAIM), input = from === 'the page' ? ['pages', plan] : ['facts', await insert(PLAN, 'The plan has a vault')];
    expect(await setRowTier(brain.engine, { table: 'facts', id: fact, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
    await brain.engine.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, $2, $3, 'default')", [String(fact), input[0], String(input[1])]);
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await put(brain.engine, PLAN, 'The plan.', PLAN, named('charlie-example'));
    await brain.engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [fact]);
    await purgePage(brain.engine, PLAN);
    await replay(restored, archivedAt);
    for (const engine of [brain.engine, restored]) {
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PLAN])).toEqual([]);
      expect(await engine.executeRaw('SELECT visibility, expired_at IS NULL AS live FROM facts WHERE id = $1', [fact])).toEqual([{ visibility: 'private', live: true }]);
    }
    if (from === 'the page') expect(await readForgetTarget(brain.engine, fact, 'default', true, true, false, own)).toBeNull();
    expect(await readForgetTarget(restored, fact, 'default', true, true, false, own)).toBeNull();
    expect(await readForgetTarget(restored, fact, 'default', false, false)).not.toBeNull();
  });

  it('a page purge replayed after a restore keeps the copy of another page that was given the name since', async (brain, replay) => {
    // Both pages start from the same text.
    await put(brain.engine, LIST, 'Agenda.', 'Meeting');
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await put(brain.engine, PLAN, 'Agenda.', 'Meeting');
    await put(brain.engine, PLAN, 'The old plan.');
    await purgePage(brain.engine, PLAN);

    await restored.updateSlug(LIST, PLAN, { sourceId: 'default' });
    await put(restored, PLAN, 'The new plan.');
    await night(restored, PLAN);
    await replay(restored, archivedAt);
    expect((await copies(restored)).map(copy => String(copy.rows.pages![0]!.compiled_truth).trim())).toEqual(['The new plan.']);
  });

  for (const back of [true, false]) it(`a page purge replayed after a restore drops the purged page's copy, ${back ? 'also when the page is back' : 'made since,'} and keeps a newer one`, async (brain, replay) => {
    await put(brain.engine, PLAN, 'The old plan.');
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);

    // Entries a table repair set aside, one of each page.
    await restored.transaction(async tx => openSetAside(tx));
    const aside = async (summary: string) => restored.executeRaw("INSERT INTO gbrain_repair.set_aside (table_name, why, row_data, source_ids, page_ids) VALUES ('timeline_entries', 'taken_out_of_page', jsonb_build_object('summary', $2::text), '{default}', ARRAY[$1::bigint])", [await pageId(restored, PLAN), summary]);
    await aside('Of the old plan');
    await night(restored, PLAN);
    const [old] = await listKeptPages(restored);
    await put(restored, PLAN, 'The new plan.');
    await aside('Of the new plan');
    await night(restored, PLAN);
    if (back) await bringBack(restored, old!.id);
    expect(await copies(restored)).toHaveLength(2);
    await replay(restored, archivedAt);
    expect((await copies(restored)).map(copy => String(copy.rows.pages![0]!.compiled_truth).trim())).toEqual(['The new plan.']);
    expect(await restored.executeRaw("SELECT row_data->>'summary' AS summary FROM gbrain_repair.set_aside")).toEqual([{ summary: 'Of the new plan' }]);
    expect(await restored.executeRaw('SELECT slug FROM pages WHERE slug = $1', [PLAN])).toEqual([]);
  });

  it('a page purge replayed after a restore keeps the copy of a newer page with that name made before the purge ran', async (brain, replay) => {
    await put(brain.engine, PLAN, 'The old plan.');
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await night(restored, PLAN);
    await put(restored, PLAN, 'The new plan.');
    await night(restored, PLAN);
    await purgePage(brain.engine, PLAN);
    await replay(restored, archivedAt);
    expect((await copies(restored)).map(copy => String(copy.rows.pages![0]!.compiled_truth).trim())).toEqual(['The new plan.']);
  });

  it('a page purge replayed after a restore keeps the copy of the purged page when it was edited since, and says so', async (brain, replay) => {
    await put(brain.engine, PLAN, 'The old plan.');
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);
    await put(restored, PLAN, 'The old plan, edited.');
    await night(restored, PLAN);
    const [copy] = await listKeptPages(restored), { edited_copies, notes } = await replay(restored, archivedAt);
    expect((await copies(restored)).map(({ rows }) => String(rows.pages![0]!.compiled_truth).trim())).toEqual(['The old plan, edited.']);
    expect(edited_copies).toEqual([{ id: copy!.id, slug: PLAN, source_id: 'default' }]);
    expect(notes!.join('\n')).toContain(`gbrain pages kept erase ${copy!.id}`);
  });

  const since: Record<string, { edited: boolean; erased: boolean }> = { 'edited': { edited: true, erased: false }, 'edited and erased': { edited: true, erased: true }, 'erased as it was': { edited: false, erased: true } };
  for (const [what, { edited, erased }] of Object.entries(since)) it(`a page purge replayed after a restore, with the page here ${what}, ${edited ? 'names' : 'cleans'} the copy of another page that has its sentence`, async (brain, replay) => {
    await put(brain.engine, PLAN, 'The old plan.');
    await put(brain.engine, PERSON, 'Alice.');
    await put(brain.engine, LIST, 'A list.');
    await brain.engine.addLink(PLAN, PERSON, 'Known to Alice only', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);
    if (edited) await put(restored, PLAN, 'The old plan. Written since.');
    for (const slug of [PERSON, LIST, ...(erased ? [PLAN] : [])]) await night(restored, slug);
    const { edited_copies = [], notes = [] } = await replay(restored, archivedAt), left = await listKeptPages(restored), stays = edited && erased ? [PLAN] : [];
    expect(left.map(copy => copy.slug).sort()).toEqual([LIST, PERSON, ...stays].sort());
    expect(edited_copies.map(copy => copy.slug).sort()).toEqual(edited ? [PERSON, ...stays].sort() : []);
    const person = left.find(copy => copy.slug === PERSON)!;
    expect(JSON.stringify(await readKeptRows(restored, person.id)).includes('Known to Alice only')).toBe(edited);
    if (edited) expect(notes.join('\n')).toContain(`gbrain pages kept show ${person.id}`);
  });

  for (const restoredAgain of [false, true]) it(`a page purge replayed after a restore keeps the copy of another page that had its number before a move${restoredAgain ? ', brought back and erased again' : ''}`, async (brain, replay) => {
    await put(brain.engine, LIST, 'Agenda.', 'Meeting');
    await put(brain.engine, PLAN, 'Agenda.', 'Meeting');
    await brain.engine.addTimelineEntry(LIST, { date: '2026-04-20', summary: 'A meeting of its own', source: 'test' }, { sourceId: 'default' });
    // Saved in one call, two pages have one creation time.
    await brain.engine.executeRaw("UPDATE pages SET created_at = '2026-04-01T00:00:00Z'");
    await night(brain.engine, LIST);
    await moveCopies(brain.engine);
    await brain.engine.executeRaw("UPDATE kept_page_rows SET data = data || jsonb_build_object('id', $1::int) WHERE tbl = 'pages'", [await pageId(brain.engine, PLAN)]);
    if (restoredAgain) {
      await bringBack(brain.engine, (await listKeptPages(brain.engine))[0]!.id);
      await night(brain.engine, LIST);
    }
    const before = (await listKeptPages(brain.engine)).length, archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);
    expect((await listKeptPages(brain.engine)).length).toBe(before);
    const { edited_copies } = await replay(restored, archivedAt);
    if (!restoredAgain) expect(edited_copies).toBeUndefined();
    expect((await listKeptPages(restored)).length).toBe(before);
    expect(JSON.stringify(await copies(restored))).toContain('A meeting of its own');
  });

  it('a page purge replayed after a restore keeps a new link to another page now at that name in a copy made since', async (brain, replay) => {
    await put(brain.engine, LIST, 'A list.');
    await put(brain.engine, PLAN, 'The old plan.');
    const link = async (engine: BrainEngine, context: string) => engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', $3)", [await pageId(engine, LIST), await pageId(engine, PLAN), context]);
    await link(brain.engine, 'See the old plan');
    await night(brain.engine, LIST);
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);
    expect((await copies(brain.engine))[0]!.rows.links ?? []).toEqual([]);

    // The purged page has another name here, and a new one has its old name.
    await restored.updateSlug(PLAN, 'notes/moved', { sourceId: 'default' });
    await put(restored, PLAN, 'Another plan.');
    await put(restored, LIST, 'A new list.');
    await link(restored, 'See another plan');
    await night(restored, LIST);
    await replay(restored, archivedAt);
    expect((await copies(restored)).map(({ rows }) => (rows.links ?? []).map(row => row.context))).toEqual([['See another plan'], []]);
  });

  it('a page purge replayed after a restore drops the copy the purged page has under an earlier name', async (brain, replay) => {
    await put(brain.engine, LIST, 'The first plan.');
    await night(brain.engine, LIST);
    await bringBack(brain.engine, (await listKeptPages(brain.engine))[0]!.id);
    await brain.engine.updateSlug(LIST, PLAN, { sourceId: 'default' });
    await put(brain.engine, PLAN, 'The old plan.');
    // Only the copy still has the first text: the history was pruned.
    await brain.engine.executeRaw('DELETE FROM page_versions WHERE page_id = $1', [await pageId(brain.engine, PLAN)]);
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);
    expect((await copies(brain.engine)).length).toBe(0);
    await replay(restored, archivedAt);
    expect((await copies(restored)).length).toBe(0);
  });

  it('a page purge replayed after a restore drops or names a copy the purge dropped, also once it was brought back twice', async (brain, replay) => {
    await put(brain.engine, LIST, 'The first plan.');
    await night(brain.engine, LIST);
    await bringBack(brain.engine, (await listKeptPages(brain.engine))[0]!.id);
    await brain.engine.updateSlug(LIST, PLAN, { sourceId: 'default' });
    await put(brain.engine, PLAN, 'The old plan.');
    await brain.engine.executeRaw('DELETE FROM page_versions WHERE page_id = $1', [await pageId(brain.engine, PLAN)]);
    const archivedAt = new Date().toISOString(), restored = await brain.copy(), [copy] = await listKeptPages(restored);
    await bringBack(restored, copy!.id, 'notes/second');
    expect((await listKeptPages(restored))[0]!.page_id).not.toBe(copy!.page_id);
    await put(restored, 'notes/second', 'Written since.');
    await purgePage(brain.engine, PLAN);
    expect((await copies(brain.engine)).length).toBe(0);
    const { edited_copies = [] } = await replay(restored, archivedAt), left = await listKeptPages(restored);
    // The original database has no list of the copies the purge dropped, so the owner is told about this one.
    expect(left.length).toBe(from === 'record' ? 0 : 1);
    expect(edited_copies.map(one => one.id)).toEqual(left.map(one => one.id));
    expect((await call(restored, 'get_page', { slug: 'notes/second' })).compiled_truth).toContain('Written since.');
  });

  it('a page purge replayed after a restore takes the link of a page renamed before the backup out of a copy', async (brain, replay) => {
    await put(brain.engine, LIST, 'The plan.');
    await put(brain.engine, PERSON, 'Alice.');
    await brain.engine.addLink(LIST, PERSON, 'Known to Alice only', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
    await night(brain.engine, PERSON);
    await brain.engine.updateSlug(LIST, PLAN, { sourceId: 'default' });
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgePage(brain.engine, PLAN);
    // The page itself stays here, because it was edited since.
    await put(restored, PLAN, 'The plan, edited.');
    expect(JSON.stringify(await copies(restored))).toContain('Known to Alice only');
    await replay(restored, archivedAt);
    expect(JSON.stringify(await copies(restored))).not.toContain('Known to Alice only');
    expect((await call(restored, 'get_page', { slug: PLAN })).compiled_truth).toContain('The plan, edited.');
  });

  for (const edited of [false, true]) it(`a page purge replayed after a restore names the copy of a page that was moved into the purged one, ${edited ? 'also when that one was edited since' : 'under any name'}`, async (brain, replay) => {
    await put(brain.engine, LIST, 'The moved text.');
    await put(brain.engine, PLAN, 'The plan.');
    const movedOn = await carryRenameIdentity(brain.engine, 'default', LIST, PLAN);
    await softDeleteSyncPages(brain.engine, [LIST], { sourceId: 'default', movedOn });
    const archivedAt = new Date().toISOString(), restored = await brain.copy();
    await restored.executeRaw(`WITH aged AS (UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE slug = $1 RETURNING id, deleted_at)
      UPDATE op_checkpoints o SET completed_keys = jsonb_set(o.completed_keys, '{0,deleted_at}', to_jsonb(aged.deleted_at)) FROM aged WHERE o.op = 'page-moved-on' AND o.fingerprint = aged.id::text`, [LIST]);
    await purgeDeletedPagesCoordinated(restored, 72, { automatic: true });
    if (edited) await put(restored, PLAN, 'Something else.');
    await brain.engine.updateSlug(PLAN, 'notes/final', { sourceId: 'default' });
    await purgePage(brain.engine, 'notes/final');
    expect((await copies(brain.engine)).length).toBe(0);
    const { edited_copies = [] } = await replay(restored, archivedAt), left = await listKeptPages(restored);
    expect(left.map(one => one.slug)).toEqual([LIST]);
    expect(edited_copies.map(one => one.id)).toEqual(left.map(one => one.id));
    if (edited) expect((await call(restored, 'get_page', { slug: PLAN })).compiled_truth).toContain('Something else.');
  });

  it('a page purge replayed after a restore keeps the copy of a page with its number that was made since', async (brain, replay) => {
    await put(brain.engine, PERSON, 'Alice.');
    const archivedAt = new Date().toISOString(), restored = await brain.copy(), label = 'trust_tier: agent_written\n';
    await put(brain.engine, PLAN, 'Agenda.', 'Meeting', label);
    await put(restored, LIST, 'A list.', 'Meeting');
    expect(await pageId(restored, LIST)).toBe(await pageId(brain.engine, PLAN));
    await restored.addTimelineEntry(LIST, { date: '2026-04-20', summary: 'Written since', source: 'test' }, { sourceId: 'default' });
    await night(restored, LIST);
    await bringBack(restored, (await listKeptPages(restored))[0]!.id);
    await put(restored, LIST, 'Agenda.', 'Meeting', label);
    await purgePage(brain.engine, PLAN);
    await replay(restored, archivedAt);
    expect((await copies(restored)).map(copy => copy.rows.timeline_entries!.map(entry => entry.summary))).toEqual([['Written since']]);
  });

  it('a page purge replayed after a restore drops the second copy of a page brought back unchanged', async (brain, replay) => {
    const { restored, archivedAt } = await broughtBack(brain);
    await night(restored, PLAN);
    expect((await copies(restored)).map(copy => copy.slug)).toEqual([PLAN, PLAN]);
    await replay(restored, archivedAt);
    expect((await copies(restored)).length).toBe(0);
  });

  const writing: Record<string, (engine: BrainEngine) => Promise<unknown>> = {
    'a timeline entry': engine => engine.addTimelineEntry(PLAN, { date: '2026-04-20', summary: 'Written since', source: 'test' }, { sourceId: 'default' }),
    'raw data': engine => engine.putRawData(PLAN, 'crm', { change_reason: 'Written since' }, { sourceId: 'default' }),
    'a link': async engine => { await put(engine, LIST, 'A list.'); await engine.addLink(PLAN, LIST, 'Written since', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' }); },
  };
  for (const [what, write] of Object.entries(writing)) it(`a page purge replayed after a restore keeps the second copy of a page brought back and given ${what}`, async (brain, replay) => {
    // Labelled like this before, the page comes back exactly as it was.
    const { restored, archivedAt } = await broughtBack(brain, 'trust_tier: agent_written\n');
    await write(restored);
    await night(restored, PLAN);
    const { edited_copies } = await replay(restored, archivedAt), left = await copies(restored);
    expect(left).toHaveLength(1);
    expect(JSON.stringify(left[0]!.rows)).toContain('Written since');
    // It also has the text of the copy that went.
    expect(edited_copies).toEqual([{ id: (await listKeptPages(restored))[0]!.id, slug: PLAN, source_id: 'default' }]);
  });

  it('a fact purge takes its linked timeline entry out of a copy', async ({ engine }) => {
    await purgeFact(engine, await linkedCopy(engine));
    expect((await copies(engine)).map(copy => copy.rows.timeline_entries!.map(entry => entry.summary))).toEqual([['The plan was made']]);
  });

  it('a fact purge replayed after a restore takes its linked timeline entry out of a copy', async (brain, replay) => {
    const fact = await linkedCopy(brain.engine), archivedAt = new Date().toISOString(), restored = await brain.copy();
    await purgeFact(brain.engine, fact);
    await replay(restored, archivedAt);
    expect((await copies(restored)).map(copy => copy.rows.timeline_entries!.map(entry => entry.summary))).toEqual([['The plan was made']]);
  });
}
