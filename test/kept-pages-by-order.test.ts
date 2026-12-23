/**
 * What a purge by order takes out of the owner's kept copies, and what a restored copy keeps hidden (kept-pages.test.ts has the rest).
 *
 * 1. Protects: a purged page's sentences, events and derived claims leave the copies of other pages too; a claim cut in two
 *    by a segment boundary is found; a row other readers couldn't see before the delete isn't shown to them by a restore;
 *    the command line erases only the copies it was given; nothing is erased while rows can be hidden from the copy.
 * 2. Fails when: an ordered purge leaves text in any copy, a restore shows a member a hidden take or event, or an option is
 *    read as the number of a copy.
 * 3. Real seams: delete_page, purge_fact, purge-deleted, runCycle, a member's token through MCP dispatch, the gbrain
 *    executable; managed writing on and off, PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { recordDerivationInputs, type DerivationRef } from '../src/core/facts/derivation-inputs.ts';
import { SEGMENT_MAX_BYTES } from '../src/core/page-body/limits.ts';
import { keepPages } from '../src/core/persistence/kept-pages.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { beliefPage, withFileBeliefBrain } from './helpers/belief-ledger.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { CLAIM, fill, keptBrain, note, OTHER, PAGE, PERSON, type KeptBrain } from './helpers/kept-brain.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { testBackends } from './helpers/test-backends.ts';

const EVENT = 'events/launch';
for (const backend of testBackends()) for (const managed of [true, false]) {
  const it = (name: string, run: (at: KeptBrain) => Promise<void>) => test(`${backend}, managed writing ${managed ? 'on' : 'off'}: ${name}`, () => keptBrain(backend, managed, run), 240_000);
  const event = async (at: KeptBrain, page: number, ...labels: string[]) => {
    await at.put(EVENT, note('The launch.', ...labels));
    await at.raw(async () => at.engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, event_page_id) VALUES ($1, '2026-05-01', 'life-chronicle:event:launch', 'Canary launch', $2)`, [page, await at.id(EVENT)]));
  };
  const made = (at: KeptBrain, derived: DerivationRef, ...from: DerivationRef[]) => at.raw(() => recordDerivationInputs(at.engine, { ...derived, sourceId: 'default' }, from));
  const orders: Record<string, (at: KeptBrain, slug: string) => Promise<unknown>> = {
    'gbrain delete --purge': (at, slug) => at.call('delete_page', { slug, purge: true }),
    'gbrain pages purge-deleted': async (at, slug) => { await at.remove(slug); await at.cli('purge-deleted', '--yes'); },
  };

  for (const [name, gone] of Object.entries({ ...orders, 'the nightly cleanup': async (at: KeptBrain, slug: string) => { await at.remove(slug); await at.night(); } })) it(`an entry of a private event page erased by ${name} stays hidden after a restore`, async at => {
    await event(at, await fill(at), 'visibility: private');
    const timeline = () => at.member('get_timeline', { slug: PAGE });
    expect(await timeline()).toContain('The plan was made');
    expect(await timeline()).not.toContain('Canary launch');
    await at.remove(PAGE);
    await at.night();
    await gone(at, EVENT);
    await at.cli('kept', 'restore', String((await at.copies(PAGE))[0]!.id));
    expect(await timeline()).toContain('The plan was made');
    expect(await timeline()).not.toContain('Canary launch');
  });

  it('a take hidden from others stays in the copy, and one made from a page still depends on it', async at => {
    const id = await fill(at);
    await at.put('notes/origin', note('The origin.'));
    const [, , third] = await at.raw(async () => {
      await at.engine.addTakesBatch([2, 3].map(row_num => ({ page_id: id, row_num, claim: `World take ${row_num}`, kind: 'take', holder: 'world', weight: 0.7 })));
      return await at.engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1 ORDER BY row_num', [id]);
    });
    const [second] = (await at.engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1 AND row_num = 2', [id]));
    await at.raw(() => at.engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('takes', $1, 'page purge')`, [String(second!.id)]));
    await made(at, { table: 'takes', id: Number(third!.id) }, { table: 'pages', id: await at.id('notes/origin') });
    const takes = () => at.member('takes_list', { page_slug: PAGE });
    expect(await takes()).not.toContain('World take 2');
    expect(await takes()).toContain('World take 3');
    await at.remove(PAGE);
    await at.night();
    const [copy] = await at.copies(PAGE);
    await at.cli('kept', 'restore', String(copy!.id));
    expect(await takes()).not.toContain('World take 2');
    expect(await takes()).toContain('World take 3');
    expect(await at.engine.executeRaw(`SELECT d.input_id FROM derivation_inputs d JOIN takes t ON d.derived_table = 'takes' AND d.derived_id = t.id::text JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 AND t.row_num = 3`, [PAGE]))
      .toEqual([{ input_id: String(await at.id('notes/origin')) }]);

    await at.remove(PAGE);
    await at.night();
    await at.call('delete_page', { slug: 'notes/origin', purge: true });
    const again = (await at.copies(PAGE)).find(kept => kept.id !== copy!.id)!;
    expect(again).toMatchObject({ closed: false, limited: false });
    await at.cli('kept', 'restore', String(again.id));
    expect(await takes()).not.toContain('World take 3');
    expect(await at.member('get_page', { slug: PAGE })).toContain('The plan.');
  });

  for (const [name, order] of Object.entries(orders)) {
    it(`${name} takes a page's sentences and events out of the copies of other pages`, async at => {
      await event(at, await fill(at));
      await at.raw(async () => at.engine.executeRaw(`UPDATE links SET context = 'Canary sentence' WHERE from_page_id = $1`, [await at.id(OTHER)]));
      await at.remove(PAGE);
      await at.night();
      const text = async () => JSON.stringify(await at.copies(PAGE));
      expect(await text()).toContain('Canary sentence');
      expect(await text()).toContain('Canary launch');
      for (const slug of [OTHER, EVENT]) await order(at, slug);
      expect(await text()).not.toContain('Canary');
      expect(await text()).toContain('The plan was made');
    });

    it(`${name} closes copies made from the page, and cuts what was derived from it`, async at => {
      await fill(at);
      await at.put('notes/origin', note('The origin.'));
      await at.put(PERSON, beliefPage({ title: 'Alice', type: 'person', facts: [CLAIM] }));
      const [fact] = await at.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1 AND source_markdown_slug = $2', [CLAIM, PERSON]);
      const origin: DerivationRef = { table: 'pages', id: await at.id('notes/origin') };
      await made(at, { table: 'pages', id: await at.id(PAGE) }, origin);
      await made(at, { table: 'facts', id: Number(fact!.id) }, origin);
      await at.remove(PAGE);
      await at.night();
      expect(await at.copies(PAGE)).toMatchObject([{ closed: false, limited: false }]);
      await order(at, 'notes/origin');
      const [copy] = await at.copies(PAGE);
      expect(copy).toMatchObject({ closed: true, limited: true });
      expect(JSON.stringify(copy)).not.toContain('7731');
      await at.cli('kept', 'restore', String(copy!.id));
      expect(await at.member('get_page', { slug: PAGE })).not.toContain('The plan.');
    });
  }

  it('a claim cut in two by a segment boundary is purged from a copy', async at => {
    const { engine } = at, max = SEGMENT_MAX_BYTES, line = `${'x'.repeat(max - 10)}${CLAIM}${'é'.repeat(max / 4)}`;
    await at.raw(() => createSegmentedPage(engine, { slug: PAGE, truth: `${line}\nThe end.\n`, meta: { title: 'Plan' } }));
    expect((await engine.executeRaw(`SELECT 1 FROM page_segment_texts WHERE strpos(convert_from(body, 'UTF8'), $1) > 0`, [CLAIM])).length).toBe(0);
    await at.remove(PAGE);
    await at.night();
    await at.put(PERSON, '---\ntitle: Alice\ntype: person\n---\n# Alice');
    const fact = await at.raw(() => engine.insertFact({ fact: CLAIM, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' }));
    const dry = await at.call('purge_fact', { id: fact.id, dry_run: true });
    expect(dry.stores.find((store: { store: string }) => store.store === 'kept_page_rows')).toMatchObject({ status: 'would_remove' });
    const receipt = await at.call('purge_fact', { id: fact.id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(receipt.stores.find((store: { store: string }) => store.store === 'kept_page_rows')).toMatchObject({ status: 'deleted' });
    const [copy] = await at.copies(PAGE), segments = new Map(copy!.rows.page_segment_texts!.map(row => [row.sha256, String(row.body)]));
    const text = copy!.rows.page_body_manifest!.sort((a, b) => Number(a.seq) - Number(b.seq)).map(row => segments.get(String(row.sha256))).join('');
    expect(text).toBe(`${line.replace(CLAIM, '*'.repeat(CLAIM.length))}\nThe end.\n`);
  });

  if (managed) it('an ordered purge that a nightly cleanup got ahead of leaves no copy', async at => {
    await fill(at);
    await at.remove(PAGE);
    const { revision } = (await at.engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!;
    let nightly: Promise<unknown> | undefined;
    const only = () => { nightly ??= submitPageMutation(at.ctx, { operation: 'delete_page', params: { slug: PAGE, source_id: 'default', purge: true, retention: true, expected_revision: revision, request_id: crypto.randomUUID() } } as never); return true; };
    await purgeDeletedPagesCoordinated(at.engine, 72, { byOrder: true, allowBulkPurge: true, only });
    await nightly;
    expect((await at.engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).length).toBe(0);
    expect(await at.copies()).toEqual([]);
  });

  it('a database role that some rows can be hidden from erases nothing', async at => {
    const { engine } = at, id = await fill(at), role = `kept_reader_${crypto.randomUUID().slice(0, 8)}`;
    await at.remove(PAGE);
    await at.raw(async () => {
      await engine.executeRaw(`CREATE ROLE ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      const guarded = (await engine.executeRaw<{ name: string }>(`SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity AND relname <> 'page_versions'`)).map(row => row.name);
      const as = (setup: () => Promise<unknown>, hide: boolean) => engine.transaction(async tx => {
        await setup();
        for (const name of guarded) await tx.executeRaw(`ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY`);
        await tx.executeRaw(`ALTER TABLE page_versions ${hide ? 'ENABLE' : 'DISABLE'} ROW LEVEL SECURITY`);
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        let said = 'copied';
        await keepPages(tx, [id]).catch((error: Error) => { said = error.message; });
        throw new Error(said);
      }).catch((error: Error) => error.message);
      try {
        expect(await as(async () => {}, false)).toBe('copied');
        expect(await as(async () => {}, true)).toContain('nothing was erased');
      } finally { await engine.executeRaw(`DROP OWNED BY ${role}`); await engine.executeRaw(`DROP ROLE ${role}`); }
    });
  });
}

test('the command line restores under another name and erases only the copies it was given', () => withFileBeliefBrain('kept-cli', async fb => {
  await fb.open(async b => {
    for (const slug of ['notes/one', 'notes/two']) {
      await b.put(slug, note(`Text of ${slug}.`));
      await b.op('delete_page', { slug, expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId }))!.revision });
    }
    await b.engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours'");
    await purgeDeletedPagesCoordinated(b.engine, 72, { automatic: true, allowBulkPurge: true });
    await b.put('notes/one', note('Somebody else wrote this.'));
  });
  const cli = async (...args: string[]) => {
    const { stdout, stderr, exitCode } = await runCli(['pages', 'kept', ...args], { env: { GBRAIN_HOME: fb.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined } as never });
    return { exitCode, out: stdout + stderr, stdout };
  };
  const ids = async () => Object.fromEntries((JSON.parse((await cli('--json')).stdout) as { kept: Array<{ id: number; slug: string }> }).kept.map(copy => [copy.slug, copy.id]));
  const before = await ids();
  expect(Object.keys(before).sort()).toEqual(['notes/one', 'notes/two']);
  for (const more of [['--limit', String(before['notes/two'])], ['--id', String(before['notes/two'])], ['--limit=2']]) {
    const refused = await cli('erase', String(before['notes/one']), ...more, '--yes');
    expect(refused.exitCode).not.toBe(0);
    expect(refused.out).toContain(more[0]!.split('=')[0]!);
  }
  expect(await ids()).toEqual(before);
  expect((await cli('restore', String(before['notes/one']))).out).toContain('--to <new name>');
  expect(await cli('restore', String(before['notes/one']), '--to', 'notes/one-back')).toMatchObject({ exitCode: 0 });
  expect((await cli('erase', String(before['notes/two']), '--yes')).exitCode).toBe(0);
  expect(await ids()).toEqual({ 'notes/one': before['notes/one'] });
  await fb.open(async b => { expect((await b.engine.readPageSnapshot('notes/one-back', { sourceId: b.sourceId }))!.page.compiled_truth).toContain('Text of notes/one.'); });
}), 300_000);
