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
import { randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { recordDerivationInputs, type DerivationRef } from '../src/core/facts/derivation-inputs.ts';
import { SEGMENT_MAX_BYTES } from '../src/core/page-body/limits.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { keepPages } from '../src/core/persistence/kept-pages.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { admitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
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
      expect(JSON.stringify(copy)).not.toContain('QX7731');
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

  for (const [name, order] of Object.entries({
    'gbrain pages purge-deleted': (at: KeptBrain, first: () => void) => purgeDeletedPagesCoordinated(at.engine, 72, { byOrder: true, allowBulkPurge: true, only: () => { first(); return true; } }),
    // Without a write owner a single purge is one transaction, so there is nothing to get ahead of.
    ...(managed ? { 'gbrain delete --purge': (at: KeptBrain) => at.call('delete_page', { slug: PAGE, purge: true }).catch((error: { code?: string }) => { expect(error.code).toBe('revision_conflict'); }) } : {}),
  })) it(`${name} leaves no copy when a nightly cleanup gets ahead of it, and nothing it made open`, async at => {
    const { engine } = at, dependent = 'notes/made', id = await fill(at);
    await at.put(dependent, note(`Made from the plan. ${CLAIM}.`));
    await at.put(PERSON, beliefPage({ title: 'Alice', type: 'person', facts: [CLAIM] }));
    const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1 AND source_markdown_slug = $2', [CLAIM, PERSON]);
    await made(at, { table: 'pages', id: await at.id(dependent) }, { table: 'pages', id });
    await made(at, { table: 'facts', id: Number(fact!.id) }, { table: 'pages', id });
    // A page that stands on its own stays open when a cleanup erases what it was made from. A purge of that one page hides it, whoever erases first.
    const live = 'notes/made-live', viaLive = 'notes/made-from-live';
    for (const slug of [live, viaLive]) await at.put(slug, note(`Also made from the plan, as ${slug}.`));
    await made(at, { table: 'pages', id: await at.id(live) }, { table: 'pages', id });
    await made(at, { table: 'pages', id: await at.id(viaLive) }, { table: 'pages', id: await at.id(live) });
    const loose = await at.raw(() => engine.insertFact({ fact: 'The plan has a stage two', kind: 'fact', source: 'test', entity_slug: '/stage/two' } as never, { source_id: 'default' }));
    await made(at, { table: 'facts', id: Number(loose.id) }, { table: 'pages', id: await at.id(live) });
    const [{ trust_tier: tier }] = await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE slug = $1', [live]) as [{ trust_tier: string }];
    for (const slug of [dependent, viaLive]) await at.remove(slug);
    await at.night();
    expect(await at.copies(dependent)).toMatchObject([{ closed: false, limited: false }]);
    await at.remove(PAGE);
    let nightly: Promise<unknown> | undefined;
    const run = async () => {
      if (managed) {
        const { revision } = (await engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!;
        await admitPageMutation(at.ctx, { operation: 'delete_page', waitMs: 1, params: { slug: PAGE, source_id: 'default', purge: true, retention: true, expected_revision: revision, request_id: randomUUID() } } as never);
      }
      await order(at, () => { if (!managed) nightly ??= purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true }); });
      await nightly;
    };
    await (managed ? run() : at.raw(run));
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).length).toBe(0);
    const copies = await at.copies();
    const single = name === 'gbrain delete --purge';
    expect(copies.find(copy => copy.slug === dependent)).toMatchObject({ closed: true, limited: true });
    expect(copies.find(copy => copy.slug === viaLive)).toMatchObject({ closed: single, limited: single });
    expect(copies).toHaveLength(2);
    expect(await engine.executeRaw('SELECT p.deleted_at IS NOT NULL AS hidden, p.trust_tier, n.reason FROM pages p LEFT JOIN needs_rederive n ON n.derived_table = $2 AND n.derived_id = p.id::text WHERE p.slug = $1', [live, 'pages']))
      .toEqual([{ hidden: single, trust_tier: tier, reason: single ? 'explicit page purge' : null }]);
    if (single) expect((await engine.executeRaw('SELECT 1 FROM facts WHERE id = $1 AND expired_at IS NOT NULL', [loose.id])).length).toBe(1);
    expect(JSON.stringify(copies)).not.toContain('QX7731');
  });

  if (managed) for (const [first, order] of [['a nightly cleanup', {}], ['a purge of all deleted pages', { by_order: true }]] as const) it(`an ordered purge waiting behind ${first} also takes out a fact made from a page that stands on its own`, async at => {
    const { engine } = at, live = 'notes/made-live', id = await fill(at);
    await at.put(live, note('Also made from the plan.'));
    await at.put(PERSON, beliefPage({ title: 'Alice', type: 'person', facts: [CLAIM] }));
    const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1 AND source_markdown_slug = $2', [CLAIM, PERSON]);
    await made(at, { table: 'pages', id: await at.id(live) }, { table: 'pages', id });
    await made(at, { table: 'facts', id: Number(fact!.id) }, { table: 'pages', id: await at.id(live) });
    await at.remove(PAGE);
    const { revision } = (await engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!;
    await admitPageMutation(at.ctx, { operation: 'delete_page', waitMs: 1, params: { slug: PAGE, source_id: 'default', purge: true, retention: true, ...order, expected_revision: revision, request_id: randomUUID() } } as never);
    expect(await at.call('delete_page', { slug: PAGE, purge: true })).toMatchObject({ status: 'purged' });
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).length).toBe(0);
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1 AND deleted_at IS NOT NULL', [live])).length).toBe(1);
    expect((await engine.readPageSnapshot(PERSON, { sourceId: 'default' }))!.page.compiled_truth).not.toContain('QX7731');
    expect(await at.copies(PAGE)).toEqual([]);
  });

  if (managed) for (const labels of [[], ['visibility: private'], ['readable_by: [bob-example]']]) it(`an ordered purge of a page a cleanup erased first keeps the confirmed facts read from it${labels.length ? `, of a page with ${labels[0]} only the private ones` : ''} (#13276)`, async at => {
    const { engine } = at, id = await fill(at, ...labels), facts: Record<string, number> = {};
    const live = 'notes/made-live', viaLive = 'Alice owns the green mug';
    await at.put(PERSON, '---\ntitle: Alice\ntype: person\n---\n# Alice');
    await at.put(live, note('Also made from the plan.'));
    const livePage = await at.id(live);
    await made(at, { table: 'pages', id: livePage }, { table: 'pages', id });
    for (const [fact, visibility] of [['Alice keeps the blue folder', 'world'], ['Alice kept the red folder', 'private'], ['Alice drinks green tea', 'world'], [viaLive, 'world']] as const) {
      facts[fact] = Number((await at.raw(() => engine.insertFact({ fact, kind: 'fact', visibility, source: 'mcp:put_page', entity_slug: PERSON } as never, { source_id: 'default' }))).id);
      await made(at, { table: 'facts', id: facts[fact]! }, { table: 'pages', id: fact === viaLive ? livePage : id });
      if (fact !== 'Alice drinks green tea') expect(await at.raw(() => setRowTier(engine, { table: 'facts', id: facts[fact]!, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }))).toBe(true);
    }
    await at.remove(PAGE);
    const { revision } = (await engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!, request = randomUUID();
    await admitPageMutation(at.ctx, { operation: 'delete_page', waitMs: 1, params: { slug: PAGE, source_id: 'default', purge: true, expected_revision: revision, request_id: request } } as never);
    await at.raw(() => purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true }));
    const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = ANY($1::int[]) AND expired_at IS NULL ORDER BY fact', [Object.values(facts)])).map(row => row.fact);
    const kept = labels.length ? ['Alice kept the red folder', viaLive] : ['Alice keeps the blue folder', 'Alice kept the red folder', viaLive];
    expect(await active()).toEqual(kept);
    await at.put(OTHER, note('Another write takes the queue along.'));
    expect(await engine.executeRaw('SELECT state FROM persistence_requests WHERE request_id = $1', [request])).toEqual([{ state: 'conflict' }]);
    expect(await active()).toEqual(labels.length ? ['Alice kept the red folder'] : kept);
    const seen = await at.member('recall', { entity: PERSON });
    expect(['Alice keeps the blue folder', 'Alice kept the red folder', 'Alice drinks green tea', viaLive].filter(fact => seen.includes(fact))).toEqual(labels.length ? [] : ['Alice keeps the blue folder']);
  });

  if (managed) it('an ordered purge whose page a cleanup erased all the same still hides what was made from it', async at => {
    const { engine } = at, live = 'notes/made-live', viaLive = 'notes/made-from-live', id = await fill(at);
    for (const slug of [live, viaLive]) await at.put(slug, note(`Also made from the plan, as ${slug}.`));
    await made(at, { table: 'pages', id: await at.id(live) }, { table: 'pages', id });
    await made(at, { table: 'pages', id: await at.id(viaLive) }, { table: 'pages', id: await at.id(live) });
    await at.remove(PAGE);
    const { revision } = (await engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!, request = randomUUID();
    await admitPageMutation(at.ctx, { operation: 'delete_page', waitMs: 1, params: { slug: PAGE, source_id: 'default', purge: true, expected_revision: revision, request_id: request } } as never);
    await at.raw(() => purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true }));
    const hidden = () => engine.executeRaw('SELECT p.slug, p.deleted_at IS NOT NULL AS hidden, n.reason FROM pages p LEFT JOIN needs_rederive n ON n.derived_table = $2 AND n.derived_id = p.id::text WHERE p.slug = ANY($1::text[]) ORDER BY p.slug', [[live, viaLive], 'pages']);
    expect(await hidden()).toEqual([viaLive, live].map(slug => ({ slug, hidden: false, reason: null })));
    expect(await at.copies(PAGE)).toHaveLength(1);
    await at.put(OTHER, note('Another write takes the queue along.'));
    expect(await engine.executeRaw('SELECT state, error_code FROM persistence_requests WHERE request_id = $1', [request])).toEqual([{ state: 'conflict', error_code: 'revision_conflict' }]);
    expect(await hidden()).toEqual([viaLive, live].map(slug => ({ slug, hidden: true, reason: 'explicit page purge' })));
    expect(await at.copies(PAGE)).toEqual([]);
  });

  it('a refused purge of an older revision leaves the copy of the page as it was deleted', async at => {
    await at.put(PAGE, note('The old draft.'));
    const { revision } = (await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
    await at.put(PAGE, note('The new draft.'));
    await at.remove(PAGE);
    const order = () => at.call('delete_page', { slug: PAGE, purge: true, expected_revision: revision }).then(() => 'purged', (error: { code?: string }) => String(error.code));
    expect(await order()).toBe('revision_conflict');
    await at.night();
    expect(['page_not_found', 'revision_conflict']).toContain(await order());
    expect(JSON.stringify(await at.copies(PAGE))).toContain('The new draft.');
  });

  it('a bulk purge the breaker refuses leaves the copy a nightly cleanup made meanwhile', async at => {
    const { engine } = at;
    await fill(at);
    await at.remove(PAGE);
    await at.raw(() => engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, deleted_at)
      SELECT 'default', 'notes/draft-' || n, 'note', 'Draft', 'Draft.', CASE WHEN n <= 8 THEN now() - interval '2 hours' END FROM generate_series(1, 11) n`));
    const read = engine.executeRaw;
    let chosen = false;
    engine.executeRaw = (async function (this: typeof engine, sql: string, ...rest: never[]) {
      const rows = await read.call(this, sql, ...rest);
      if (!chosen && sql.includes('AS store_pages')) { chosen = true; await at.night(); }
      return rows;
    }) as typeof read;
    const order = async () => expect(purgeDeletedPagesCoordinated(engine, 1, { byOrder: true })).rejects.toMatchObject({ code: 'bulk_purge_aborted' });
    try { await (managed ? order() : at.raw(order)); } finally { engine.executeRaw = read; }
    expect(chosen).toBe(true);
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).length).toBe(0);
    expect(await at.copies(PAGE)).toHaveLength(1);
  });

  it('a refused purge that names a page erased long ago leaves every copy at that name', async at => {
    const erase = async (text: string) => {
      await at.put(PAGE, note(text));
      await at.remove(PAGE);
      const { revision } = (await at.engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!;
      await at.night();
      return revision;
    };
    const first = await erase('The first plan.');
    await erase('The second plan.');
    await at.put(PAGE, note('The third plan.'));
    const id = await at.id(PAGE);
    await at.put(OTHER, note('Another page.'));
    await at.raw(async () => at.engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'See the third plan')`, [await at.id(OTHER), id]));
    await at.remove(OTHER);
    await at.night();
    await expect(at.call('delete_page', { slug: PAGE, purge: true, expected_revision: first })).rejects.toMatchObject({ code: 'revision_conflict' });
    const copies = JSON.stringify(await at.copies());
    for (const text of ['The first plan.', 'The second plan.', 'See the third plan']) expect(copies).toContain(text);
  });

  it('a bulk purge drops no copy of a page the breaker did not count', async at => {
    const { engine } = at;
    await at.raw(() => engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, deleted_at) SELECT 'default', 'notes/draft-' || n, 'note', 'Draft', 'Draft.',
      CASE WHEN n <= 4 THEN now() - interval '100 hours' WHEN n <= 9 THEN now() - interval '2 hours' END FROM generate_series(1, 16) n`));
    const read = engine.executeRaw;
    let nightly = false;
    engine.executeRaw = (async function (this: typeof engine, sql: string, ...rest: never[]) {
      const rows = await read.call(this, sql, ...rest);
      if (!nightly && /FROM pages\b[^]*deleted_at/.test(sql)) { nightly = true; await at.night(); }
      return rows;
    }) as typeof read;
    const order = () => purgeDeletedPagesCoordinated(engine, 1, { byOrder: true }).catch((error: { code?: string }) => { expect(error.code).toBe('bulk_purge_aborted'); });
    try { await (managed ? order() : at.raw(order)); } finally { engine.executeRaw = read; }
    expect(nightly).toBe(true);
    expect(await at.copies()).toHaveLength(4);
  });

  it('a bulk purge takes no copy of a page written while it ran', async at => {
    for (const slug of [PAGE, OTHER]) { await at.put(slug, note(`The plan of ${slug}.`)); await at.remove(slug); }
    const nightly = (slug: string) => purgeDeletedPagesCoordinated(at.engine, 72, { automatic: true, allowBulkPurge: true, only: page => page.slug === slug });
    let between = false;
    installFaultHook(async point => {
      if (point !== 'purge:after_carry' || between) return;
      between = true;
      await nightly(PAGE);
      await at.put(PAGE, note('The new plan.'));
      await at.remove(PAGE);
      await nightly(PAGE);
      await nightly(OTHER);
    });
    const order = () => purgeDeletedPagesCoordinated(at.engine, 72, { byOrder: true, allowBulkPurge: true, only: page => !between || page.slug !== PAGE });
    try { await (managed ? order() : at.raw(order)); } finally { installFaultHook(undefined); }
    const copies = await at.copies();
    expect(copies).toMatchObject([{ slug: PAGE }]);
    expect(JSON.stringify(copies)).toContain('The new plan.');
  });

  for (const [name, order, renamed] of [...Object.entries(orders), ['gbrain delete --purge of a renamed page', orders['gbrain delete --purge']!, 'people/alice-renamed'] as const]) it(`${name} takes a claim out of the copy that notes it was withdrawn with its page`, async at => {
    await at.put(PAGE, note('The plan.'));
    await at.put(PERSON, beliefPage({ title: 'Alice', type: 'person', facts: [CLAIM] }));
    const [fact] = await at.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [CLAIM]);
    await made(at, { table: 'facts', id: Number(fact!.id) }, { table: 'pages', id: await at.id(PAGE) });
    await at.remove(PAGE);
    await at.night();
    expect(JSON.stringify(await at.copies(PAGE))).toContain('QX7731');
    if (renamed) {
      await at.raw(() => at.engine.updateSlug(PERSON, renamed, { sourceId: 'default' }));
      const file = (slug: string) => join(at.root, `${slug}.md`);
      if (existsSync(file(PERSON))) renameSync(file(PERSON), file(renamed));
    }
    await order(at, renamed ?? PERSON);
    const copies = await at.copies();
    expect(copies).toMatchObject([{ slug: PAGE }]);
    expect(JSON.stringify(copies)).not.toContain('QX7731');
  });

  it('a source deleted for good takes its sentences out of the copies of other sources', async at => {
    const { engine } = at, id = await fill(at);
    await at.raw(async () => {
      await engine.executeRaw("INSERT INTO sources (id, name, archived, archived_at) VALUES ('other', 'other', true, now())");
      const [page] = await engine.executeRaw<{ id: number }>("INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('other', 'notes/far', 'note', 'Far', 'Far.') RETURNING id");
      await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'Canary sentence')", [page!.id, id]);
    });
    await at.remove(PAGE);
    await at.night();
    expect(JSON.stringify(await at.copies(PAGE))).toContain('Canary sentence');
    await (managed ? runManagedSourceLifecycle(engine, { operation: 'purge', sourceId: 'other', confirmDestructive: true }) : at.raw(() => engine.transaction(tx => deleteSourceRow(tx, 'other'))));
    expect(JSON.stringify(await at.copies(PAGE))).not.toContain('Canary sentence');
    expect(JSON.stringify(await at.copies(PAGE))).toContain('See the plan');
  });

  it('a database role that some rows can be hidden from erases nothing', async at => {
    const { engine } = at, id = await fill(at), role = `kept_reader_${crypto.randomUUID().slice(0, 8)}`;
    await at.remove(PAGE);
    await at.raw(async () => {
      await engine.executeRaw(`CREATE ROLE ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      const guarded = (await engine.executeRaw<{ name: string }>(`SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity AND relname <> 'page_versions'`)).map(row => row.name);
      const as = (hide: boolean, policy?: string) => engine.transaction(async tx => {
        for (const name of guarded) await tx.executeRaw(`ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY`);
        await tx.executeRaw(`ALTER TABLE page_versions ${hide ? 'ENABLE' : 'DISABLE'} ROW LEVEL SECURITY`);
        if (policy) await tx.executeRaw(`CREATE POLICY some_rows ON page_versions FOR SELECT TO ${role} USING (${policy})`);
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        let said = 'copied';
        await keepPages(tx, [id]).catch((error: Error) => { said = error.message; });
        throw new Error(said);
      }).catch((error: Error) => error.message);
      try {
        expect(await as(false)).toBe('copied');
        for (const policy of [undefined, 'false', 'page_id = 0']) expect(await as(true, policy)).toContain('nothing was erased');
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
