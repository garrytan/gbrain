/**
 * The nightly cleanup keeps the owner's copy of every page it erases, and a purge a person orders keeps none.
 *
 * 1. Protects: after the purge phase the owner still finds the page's text, older versions, facts, takes, timeline and raw
 *    data, and `gbrain pages kept restore` brings the page back with the labels, tiers and holders it had; never more open
 *    than before the delete, and never over a page that has taken the name. If the copy fails, nothing is erased. A page or
 *    fact purged by order is in no copy, older ones included.
 * 2. Fails when: a table's rows are missing from the copy, a restore widens a reader, an ordered purge leaves text behind.
 * 3. Real seams: delete_page, runCycle, the pages command, a member's token through MCP dispatch; managed writing on and
 *    off, PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { applyApproved, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { openSetAside } from '../src/core/set-aside.ts';
import { repairTableRules } from '../src/core/table-rules.ts';
import { CLAIM, fill, keptBrain, note, OTHER, PAGE, PERSON, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) for (const managed of [true, false]) {
  const on = `${backend}, managed writing ${managed ? 'on' : 'off'}`;
  const it = (name: string, run: (at: KeptBrain) => Promise<void>) => test(`${on}: ${name}`, () => keptBrain(backend, managed, run), 240_000);
  const live = (engine: BrainEngine, table: string, where: string, params: unknown[]) => engine.executeRaw<Record<string, unknown>>(`SELECT to_jsonb(t) - 'embedding' AS row FROM ${table} t WHERE ${where} ORDER BY t.id`, params)
    .then(rows => rows.map(row => row.row as Record<string, unknown>));

  it('the nightly cleanup copies a page before it erases it, and the owner brings it back as it was', async at => {
    const { engine } = at, id = await fill(at, 'readable_by: [bob-example]');
    const before = (await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
    const rows = async (page: number) => Object.fromEntries(await Promise.all(['takes', 'timeline_entries', 'raw_data', 'files'].map(async table => [table, (await live(engine, table, 't.page_id = $1', [page]))
      .map(({ id: _id, page_id: _page, updated_at: _at, ...row }) => row)] as const)));
    const attached = await rows(id);
    await at.remove(PAGE);
    const night = await at.night();
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).length).toBe(0);
    for (const table of ['page_versions', 'takes', 'timeline_entries', 'raw_data']) expect((await engine.executeRaw(`SELECT 1 FROM ${table} WHERE page_id = $1`, [id])).length).toBe(0);
    expect(JSON.stringify(night)).not.toMatch(/kept|cop(y|ies)/i);

    const [copy, ...more] = await at.copies(PAGE);
    expect(more).toEqual([]);
    expect(copy!.rows.pages![0]!.compiled_truth).toContain('The plan.');
    expect(copy!.rows.page_versions!.map(row => row.compiled_truth).join(' ')).toContain('The first draft.');
    expect(copy!.rows.facts!.map(row => row.fact)).toEqual([CLAIM]);
    expect(copy!.rows.links!.map(row => (row.named as Record<string, string>).from_page_id)).toContain(`default/${OTHER}`);
    expect(copy!.rows.takes!.map(row => [row.claim, row.holder])).toEqual([['A take on the plan', 'people/bob-example']]);

    const back = await at.cli('kept', 'restore', String(copy!.id));
    expect(back).toMatchObject({ slug: PAGE, kept_id: copy!.id });
    const after = (await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
    expect(after.page.compiled_truth).toBe(before.page.compiled_truth);
    expect(after.page.frontmatter).toEqual(before.page.frontmatter);
    expect(after.tags).toEqual(before.tags);
    expect(await rows(await at.id(PAGE))).toEqual(attached);
    expect(await at.member('get_page', { slug: PAGE })).toContain('The plan.');
    await at.put(PAGE, note('The plan goes on.', 'readable_by: [bob-example]'));
    expect((await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.compiled_truth).toContain('goes on');
  });

  it('an entry a table repair set aside stays as long as its page or a copy of it does', async at => {
    const { engine, raw } = at, id = await fill(at);
    await raw(async () => {
      await engine.transaction(async tx => openSetAside(tx));
      for (const [page, summary] of [[id, 'Price agreed'], [await at.id(OTHER), 'Another page']] as const)
        await engine.executeRaw("INSERT INTO gbrain_repair.set_aside (table_name, why, row_data, source_ids, page_ids) VALUES ('timeline_entries', 'taken_out_of_page', jsonb_build_object('page_id', $1::int, 'summary', $2::text), '{default}', ARRAY[$1::int]::bigint[])", [page, summary]);
      await engine.executeRaw(`INSERT INTO gbrain_repair.set_aside (table_name, why, row_data) VALUES ('takes', 'missing_parent', '{"page_id": 999999, "summary": "Page was gone before"}')`);
    });
    const kept = async () => (await engine.executeRaw<{ summary: string }>("SELECT row_data->>'summary' AS summary FROM gbrain_repair.set_aside ORDER BY id")).map(row => row.summary);
    const all = ['Price agreed', 'Another page', 'Page was gone before'];
    await at.remove(PAGE);
    await at.night();
    expect(await kept()).toEqual(all);
    // As in a copy a move to another engine carried over: it has no page number any more, and the row names the copy.
    const [copy] = await at.copies(PAGE);
    await raw(() => engine.executeRaw('UPDATE kept_pages SET page_id = 0'));
    await raw(() => engine.executeRaw('UPDATE gbrain_repair.set_aside SET page_ids = ARRAY[$2::bigint] WHERE page_ids = ARRAY[$1::bigint]', [id, -copy!.id]));
    await at.cli('kept', 'restore', String(copy!.id));
    expect(await engine.executeRaw("SELECT page_ids[1]::int AS page FROM gbrain_repair.set_aside WHERE row_data->>'summary' = 'Price agreed'")).toEqual([{ page: await at.id(PAGE) }]);
    await at.remove(PAGE);
    await at.night();
    expect(await kept()).toEqual(all);
    for (const copy of await at.copies(PAGE)) await at.cli('kept', 'erase', String(copy.id), '--yes');
    expect(await kept()).toEqual(all.slice(1));
  });

  it('a page brought back twice from one copy leaves the entry set aside to each until that one is erased', async at => {
    const { engine, raw } = at, id = await fill(at);
    await raw(() => engine.transaction(async tx => openSetAside(tx)));
    await raw(() => engine.executeRaw("INSERT INTO gbrain_repair.set_aside (table_name, why, row_data, source_ids, page_ids) VALUES ('timeline_entries', 'taken_out_of_page', jsonb_build_object('page_id', $1::int, 'summary', 'Price agreed'), '{default}', ARRAY[$1::int]::bigint[])", [id]));
    const pages = async () => (await engine.executeRaw<{ page: number }>('SELECT unnest(page_ids)::int AS page FROM gbrain_repair.set_aside ORDER BY 1')).map(row => row.page);
    await at.remove(PAGE);
    await at.night();
    const [copy] = await at.copies(PAGE);
    await at.cli('kept', 'restore', String(copy!.id));
    await at.cli('kept', 'restore', String(copy!.id), '--to', 'notes/plan-again');
    const first = await at.id(PAGE), second = await at.id('notes/plan-again');
    expect(await pages()).toEqual([first, second].sort((a, b) => a - b));
    await at.call('delete_page', { slug: 'notes/plan-again', purge: true });
    expect(await pages()).toEqual([first]);
  });

  it('a copy made while a table had lost its rules comes back after the repair', async at => {
    const { engine, raw } = at, id = await fill(at);
    await raw(async () => {
      await engine.executeRaw(`ALTER TABLE timeline_entries DROP CONSTRAINT timeline_entries_pkey, ALTER COLUMN id DROP DEFAULT, ALTER COLUMN id DROP NOT NULL,
        ALTER COLUMN created_at DROP DEFAULT, ALTER COLUMN created_at DROP NOT NULL`);
      await engine.executeRaw('UPDATE timeline_entries SET id = NULL, created_at = NULL WHERE page_id = $1', [id]);
    });
    await at.remove(PAGE);
    await at.night();
    expect((await raw(() => repairTableRules(engine, 'timeline_entries'))).status).toBe('repaired');
    const [copy] = await at.copies(PAGE);
    await at.cli('kept', 'restore', String(copy!.id));
    expect(await engine.executeRaw("SELECT summary, id IS NOT NULL AS numbered, created_at = '1970-01-01 00:00:00+00' AS unknown_time FROM timeline_entries WHERE page_id = $1", [await at.id(PAGE)]))
      .toEqual([{ summary: 'The plan was made', numbered: true, unknown_time: true }]);
  });

  it('in a table that lost its link to the pages the rows of an erased page go too', async at => {
    const { engine, raw } = at, id = await fill(at);
    await raw(() => engine.executeRaw('ALTER TABLE timeline_entries DROP CONSTRAINT timeline_entries_page_id_fkey'));
    const left = async () => (await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries t WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = t.page_id) ORDER BY 1')).map(row => row.summary);
    await at.remove(PAGE);
    await at.night();
    expect(await left()).toEqual([]);
    const [copy] = await at.copies(PAGE);
    expect(copy!.rows.timeline_entries!.map(row => row.summary)).toEqual(['The plan was made']);
    // What the nightly cleanup of an older release left there.
    await raw(() => engine.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary, detail) SELECT $1::int, '2026-04-20', 'test', 'The plan was made', '' FROM pages WHERE slug = $2", [id, OTHER]));
    expect(await left()).toEqual(['The plan was made']);
    await at.cli('kept', 'erase', String(copy!.id), '--yes');
    expect(await left()).toEqual([]);
  });

  it('an older version that comes back keeps who wrote it, and why it was replaced stays with its owner when the next one stays in the copy', async at => {
    const { engine } = at, save = async (text: string, reason: string, ...labels: string[]) => at.call('put_page', { slug: PAGE, content: note(text, ...labels), reason,
      expected_revision: (await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))?.revision });
    await save('The first draft.', 'It starts.');
    await save('For me alone.', 'Words for me alone.', 'visibility: private');
    await save('The plan.', 'For everybody again.', 'visibility: world');
    const versions = async () => engine.executeRaw<{ text: string | null; tier: string; origin: unknown }>('SELECT compiled_truth AS text, trust_tier AS tier, write_origin AS origin FROM page_versions WHERE page_id = $1 ORDER BY id', [await at.id(PAGE)]);
    expect(await versions()).toHaveLength(2);
    const member = await at.member('get_versions', { slug: PAGE });
    expect([member.includes('"title":"Plan"'), member.includes('for me alone')]).toEqual([true, false]);
    await at.remove(PAGE);
    await at.night();
    const [copy] = await at.copies(PAGE);
    // The page as a sync wrote it, its private version as one of a long page, and the first one as from before gbrain noted who writes one.
    await at.raw(() => engine.executeRaw(`UPDATE kept_page_rows SET data = data || '{"trust_tier":"external_untrusted","write_origin":{"channel":"connector:google"}}' WHERE kept_id = $1 AND tbl = 'pages'`, [copy!.id]));
    await at.raw(() => engine.executeRaw(`UPDATE kept_page_rows SET data = data || CASE WHEN data->'frontmatter'->>'visibility' = 'private' THEN '{"body_storage":"segmented","compiled_truth":null,"timeline":null}'::jsonb
      ELSE '{"trust_tier":null,"write_origin":null}'::jsonb END WHERE kept_id = $1 AND tbl = 'page_versions'`, [copy!.id]));
    await at.cli('kept', 'restore', String(copy!.id));
    const [oldest] = await versions();
    expect(oldest!.text).toContain('The first draft.');
    expect([oldest!.tier, oldest!.origin]).toEqual(['unknown', null]);
    expect(await at.member('get_page', { slug: PAGE })).toContain('The plan.');
    for (const ask of [{ slug: PAGE }, { slug: PAGE, include_body: true }]) expect(await at.member('get_versions', ask)).not.toContain('for me alone');
    expect(JSON.stringify(await at.call('get_versions', { slug: PAGE }))).toContain('for me alone');
  });

  it('a page saved a thousand times comes back with its older versions about as fast as it was copied', async at => {
    const { engine } = at, older = 1000;
    await at.put(PAGE, note('The plan.'));
    // Saving it that often takes minutes, so the older texts go in at once. They grow line by line to about 90 KB.
    await at.raw(async () => engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, frontmatter, knowledge_revision, timeline, title, type)
      SELECT p.id, (SELECT string_agg('- Entry ' || line || ' ' || md5(line::text) || md5('b' || line), chr(10) ORDER BY line) FROM generate_series(1, n) line), p.frontmatter, gen_random_uuid(), p.timeline, p.title, p.type
      FROM pages p, generate_series(1, $2::int) n WHERE p.id = $1 ORDER BY n`, [await at.id(PAGE), older]));
    await at.remove(PAGE);
    const nightly = Date.now();
    await at.night();
    const copying = Date.now() - nightly;
    const [copy] = await at.copies(PAGE);
    const began = Date.now();
    await at.cli('kept', 'restore', String(copy!.id));
    // About as long as the copy took. Comparing each version with every other one takes fifteen times that.
    expect(Date.now() - began).toBeLessThan(6 * copying);
    const back = await engine.executeRaw<{ last: string }>(`SELECT substring(compiled_truth FROM 'Entry (\\d+) [0-9a-f]+$') AS last FROM page_versions WHERE page_id = $1 ORDER BY id LIMIT $2`, [await at.id(PAGE), older]);
    expect(back.map(row => Number(row.last))).toEqual(Array.from({ length: older }, (_, n) => n + 1));
  });

  it('only the owner on the brain host hears about the copies', async at => {
    await fill(at);
    await at.remove(PAGE);
    await at.night();
    const ask = (name: string, params: Record<string, unknown>, remote: boolean) => at.raw(async () => {
      try { return JSON.stringify(await operations.find(op => op.name === name)!.handler({ ...at.ctx, remote, ...(remote ? { auth: { clientId: 'agent-example', scopes: ['admin', 'read', 'write'] } } : {}) } as never, params)); }
      catch (error) { return JSON.stringify([(error as Error).message, (error as { suggestion?: string }).suggestion]); }
    });
    const about = /kept|cop(y|ies)\b/i;
    for (const [name, params] of [['restore_page', { slug: PAGE, request_id: randomUUID() }], ['get_page', { slug: PAGE, include_deleted: true }], ['get_health', {}], ['get_stats', {}], ['list_page_purges', {}], ['run_doctor', {}]] as const) {
      expect(await ask(name, params, true)).not.toMatch(about);
    }
    expect(await ask('restore_page', { slug: PAGE, request_id: randomUUID() }, false)).toContain(`gbrain pages kept ${PAGE}`);
  });

  it('a failing copy erases nothing', async at => {
    await fill(at);
    await at.remove(PAGE);
    await at.raw(() => at.engine.executeRaw(`ALTER TABLE kept_page_rows ADD CONSTRAINT no_raw CHECK (tbl <> 'raw_data') NOT VALID`));
    await at.night();
    expect((await at.engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!.page.compiled_truth).toContain('The plan.');
    expect(await at.copies()).toEqual([]);
    await at.raw(() => at.engine.executeRaw('ALTER TABLE kept_page_rows DROP CONSTRAINT no_raw'));
  });

  it('a page purged by order leaves no copy, and its older copies go', async at => {
    await fill(at);
    await at.remove(PAGE);
    await at.night();
    expect((await at.copies(PAGE)).length).toBe(1);
    await at.put(PAGE, note('A new plan.'));
    await at.call('delete_page', { slug: PAGE, purge: true });
    expect(await at.copies()).toEqual([]);
    expect((await at.engine.executeRaw('SELECT 1 FROM kept_page_rows')).length).toBe(0);

    await at.put(PAGE, note('A third plan.'));
    await at.remove(PAGE);
    await at.cli('purge-deleted', '--yes');
    expect((await at.engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).length).toBe(0);
    expect(await at.copies()).toEqual([]);
  });

  it('a purged claim that a copy spells with a letter that grows in lowercase goes, and the text around it stays', async at => {
    const claim = 'the i\u0307stanbul office closed in may', ending = 'closed by the taxi';
    const body = (office: string, again: string, taxi: string) => `Quarterly plan with many other lines.\n\n${office}, said Bob.\n\nAgain: ${again}.\n\nThe street was ${taxi}!\n\nBob also owes Carol 40 dollars.`;
    await at.put(PAGE, note('The first draft.'));
    await at.put(PAGE, note(body('The \u0130stanbul office closed in May', claim, 'CLOSED BY THE TAX\u0130')));
    await at.remove(PAGE);
    await at.night();
    for (const text of [claim, ending]) {
      const fact = await at.raw(() => at.engine.insertFact({ fact: text, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' }));
      const dry = await at.call('purge_fact', { id: fact.id, dry_run: true });
      await at.call('purge_fact', { id: fact.id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    }
    const [copy] = await at.copies(PAGE);
    expect(copy!.rows.pages![0]!.compiled_truth).toContain(body('[purged]', '[purged]', '[purged]'));
    expect(JSON.stringify(copy!.rows.page_versions)).toContain('The first draft.');
  });

  it('a purged claim written as the copy writes it goes too, whatever letters it has, also from a long page', async at => {
    const claims = ['The \u0130stanbul office closed in May', 'the i\u0307zmir office opened in june', '\u039F \u039F\u0394\u039F\u03A3 is closed today'];
    const spelled = [claims[0]!, 'The \u0130zmir office opened in June', '\u03BF \u03BF\u03B4\u03BF\u03C2 is closed today'];
    const line = (texts: string[], tail = '') => `Kept before. ${texts.join('. And: ')}. Kept after.${tail}`, long = `\n\n${'Filler words for a long page. '.repeat(45_000)}`;
    await at.put(PAGE, note(line(spelled)));
    await at.put(OTHER, note(line(spelled, long)));
    await at.remove(PAGE);
    await at.remove(OTHER);
    await at.night();
    const text = async (slug: string) => {
      const { rows } = (await at.copies(slug))[0]!;
      return rows.pages![0]!.compiled_truth as string || rows.page_segment_texts!.map(row => row.body).join('');
    };
    expect((await at.copies(OTHER))[0]!.rows.pages![0]!.body_storage).toBe('segmented');
    expect(await text(OTHER)).toContain(line(spelled));
    for (const claim of claims) {
      const fact = await at.raw(() => at.engine.insertFact({ fact: claim, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' }));
      const dry = await at.call('purge_fact', { id: fact.id, dry_run: true });
      expect((dry.stores as Array<{ store: string; status: string }>).find(store => store.store === 'kept_page_rows')).toMatchObject({ status: 'would_remove' });
      await at.call('purge_fact', { id: fact.id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    }
    expect(await text(PAGE)).toContain(line(claims.map(() => '[purged]')));
    const after = await text(OTHER);
    for (const claim of spelled) expect(after).not.toContain(claim);
    expect(after).toContain('Kept before. ');
    expect(after).toContain('. Kept after.');
  });

  it('a fact purged by order is in no copy of the source any more', async at => {
    await fill(at);
    await at.remove(PAGE);
    await at.night();
    await at.put(PERSON, `---\ntitle: Alice\ntype: person\n---\n# Alice`);
    const fact = await at.raw(() => at.engine.insertFact({ fact: CLAIM, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' }));
    const dry = await at.call('purge_fact', { id: fact.id, dry_run: true });
    await at.call('purge_fact', { id: fact.id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    const [copy] = await at.copies(PAGE);
    expect(JSON.stringify(copy)).not.toContain('QX7731');
    expect(copy!.rows.pages![0]!.compiled_truth).toContain('The plan.');
    await at.cli('kept', 'restore', String(copy!.id));
    expect((await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.compiled_truth).toContain('[purged]');
  });

  it('a copy never comes back over a page that has taken its name', async at => {
    await fill(at);
    await at.remove(PAGE);
    await at.night();
    await at.put(PAGE, note('Somebody else wrote this.'));
    const [copy] = await at.copies(PAGE), restore = (...more: string[]) => at.cli('kept', 'restore', String(copy!.id), ...more).then(() => 'done', (error: { code?: string }) => error.code);
    expect(await restore()).toBe('kept_name_in_use');
    await at.call('delete_page', { slug: PAGE });
    expect(await restore()).toBe('kept_name_in_use');
    expect((await at.engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true }))!.page.compiled_truth).toContain('Somebody else');
    expect(await restore('--to', 'notes/plan-back')).toBe('done');
    expect((await at.engine.readPageSnapshot('notes/plan-back', { sourceId: 'default' }))!.page.compiled_truth).toContain('The plan.');
  });

  const reads = async (at: KeptBrain) => (await at.member('get_page', { slug: PAGE })).includes('The plan.');
  const opened = (at: KeptBrain) => at.raw(() => at.engine.executeRaw("UPDATE pages SET frontmatter = frontmatter - 'visibility' - 'readable_by' WHERE slug = 'notes/origin'"));
  const closers: Record<string, { labels?: string[]; close?: (at: KeptBrain, id: number) => Promise<unknown>; undo?: (at: KeptBrain) => Promise<unknown> }> = {
    'its own private label': { labels: ['visibility: private'] },
    'its own readers': { labels: ['readable_by: [owner-example]'] },
    'an alias of the private label': { labels: ['access: private'] },
    'a folder rule that is gone since': {
      close: at => proposeRevision(at.engine, 'default', [{ id: 'notes', prefix: 'notes/', readable_by: ['member:owner-example'] }], { origin: 'cli', store: 'database' }),
      undo: async at => { await proposeRevision(at.engine, 'default', [], { origin: 'cli', store: 'database' }); await applyApproved(at.engine, 'default', { expect: (await previewApply(at.engine, 'default')).plan_hash! }); } },
    'the private page it was made from': { labels: ['derived_from: notes/origin'], close: at => at.put('notes/origin', note('Origin.', 'visibility: private')), undo: opened },
    'the readers of the page it was made from': { labels: ['derived_from: notes/origin'], close: at => at.put('notes/origin', note('Origin.', 'readable_by: [owner-example]')), undo: opened },
  };
  for (const [name, { labels = [], close, undo }] of Object.entries(closers)) it(`a page closed by ${name} comes back closed`, async at => {
    await fill(at, ...labels);
    await close?.(at, await at.id(PAGE));
    expect(await reads(at)).toBe(false);
    await at.remove(PAGE);
    await at.night();
    await undo?.(at);
    const [copy] = await at.copies(PAGE);
    await at.cli('kept', 'restore', String(copy!.id));
    expect(await reads(at)).toBe(false);
    expect((await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.compiled_truth).toContain('The plan.');
    // So do its older versions, in their order.
    expect(JSON.stringify(await at.call('get_versions', { slug: PAGE, include_body: true }))).toContain('The first draft.');
    expect(await at.member('get_versions', { slug: PAGE, include_body: true })).not.toContain('The first draft.');
    expect((await at.engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM page_versions WHERE page_id = $1 ORDER BY id', [await at.id(PAGE)]))[0]!.text).toContain('The first draft.');
  });
}
