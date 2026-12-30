/**
 * #13053 (gbrain revert): going back to an older text of a page keeps the facts, takes, links and timeline lines saved
 * since that version. Fails when the older text's tables replace the page's.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { readPageLinksFence } from '../src/core/links-fence.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const BOB = 'people/bob-example';

for (const backend of testBackends()) {
  const brain = (name: string, run: (b: ReturnType<typeof tools>) => Promise<void>) =>
    test(`${name} (${backend})`, () => managedBrain(async b => run(tools(b)), backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), 180_000);

  brain('an undone edit takes no fact, take, link or timeline line saved after it', async b => {
    await b.start();
    await b.remember('Bob has 12 engineers');
    await b.call('takes_add', { slug: BOB, claim: 'Bob will sign in May', kind: 'bet', holder: 'brain' });
    await b.call('add_link', { from: BOB, to: 'companies/acme-example', link_type: 'works_at', valid_from: '2025-03-01' });
    await b.call('add_timeline_entry', { slug: BOB, date: '2025-04-01', summary: 'Signed the first order', source: 'notes' });
    const before = await b.edit('before nine', 'before ten');

    await b.remember('Bob has 18 engineers', { replaces: await b.factId('Bob has 12 engineers') });
    await b.remember('Bob runs the yard');
    await b.call('takes_add', { slug: BOB, claim: 'The yard will close in June', kind: 'bet', holder: 'brain' });
    await b.call('add_link', { from: BOB, to: 'companies/acme-example', link_type: 'works_at', valid_until: '2026-01-31' }); // expiry-clock-ok: the end date of a link, compared with no clock
    await b.call('add_link', { from: BOB, to: 'companies/widget-example', link_type: 'works_at', valid_from: '2026-02-01' });
    await b.call('add_timeline_entry', { slug: BOB, date: '2026-02-01', summary: 'Moved to the yard', source: 'notes' });
    const saved = await b.rows();
    expect(saved).toEqual({ facts: ['Bob has 18 engineers', 'Bob runs the yard'], takes: ['Bob will sign in May', 'The yard will close in June'],
      links: ['companies/acme-example', 'companies/widget-example'], linkDates: ['2025-03-01/2026-01-31', '2026-02-01/'], timeline: ['Moved to the yard', 'Signed the first order'] });

    const result = await b.revert(before);
    expect(result.status).toBe('reverted');
    expect((await b.page()).compiled_truth).toContain('Prefers calls before nine.');
    expect(await b.rows()).toEqual(saved);
    expect(result.saved_since_kept).toMatchObject({ facts: [2, 3], takes: [await b.takeRow('The yard will close in June')], links: 1, timeline_rows: 1 });
    // Undoing the undo is the same promise the other way round.
    await b.revert(Number((await b.engine.executeRaw<{ id: number }>('SELECT max(id) AS id FROM page_versions WHERE page_id=$1', [(await b.page()).id]))[0]!.id));
    expect((await b.page()).compiled_truth).toContain('Prefers calls before ten.');
    expect(await b.rows()).toEqual(saved);
  });

  brain('a row reworded or taken out by the undone edit comes back beside the others', async b => {
    await b.start();
    await b.remember('Bob has 12 engineers');
    await b.remember('Bob sails on Sundays');
    const { compiled_truth } = await b.page();
    const before = await b.put(compiled_truth.replace('Bob has 12', 'Bob has 13'));
    await b.put(compiled_truth.replace('Bob has 12', 'Bob has 13').split('\n').filter(line => !line.includes('sails')).join('\n'));
    await b.remember('Bob runs the yard');
    await b.revert(before);
    expect((await b.rows()).facts).toEqual(['Bob has 12 engineers', 'Bob has 13 engineers', 'Bob runs the yard', 'Bob sails on Sundays']);
  });

  brain('a fact forgotten and a take removed or resolved since stay that way', async b => {
    await b.start();
    await b.remember('Bob has 12 engineers');
    for (const claim of ['Bob will sign in May', 'Bob will leave in June']) await b.call('takes_add', { slug: BOB, claim, kind: 'bet', holder: 'brain' });
    const before = await b.edit('before nine', 'before ten');
    await b.call('forget_fact', { id: await b.factId('Bob has 12 engineers'), reason: 'wrong' });
    await b.call('takes_remove', { slug: BOB, row_num: await b.takeRow('Bob will leave in June') });
    await b.call('takes_resolve', { slug: BOB, row_num: await b.takeRow('Bob will sign in May'), quality: 'correct' });
    await b.revert(before);
    expect((await b.rows()).facts).toEqual([]);
    expect(await b.engine.executeRaw('SELECT claim, resolved_quality FROM takes WHERE page_id=$1', [(await b.page()).id]))
      .toEqual([{ claim: 'Bob will sign in May', resolved_quality: 'correct' }]);
  });

  brain('a remote caller hears of no private fact and no take, and a page limited since stays limited', async b => {
    await b.start();
    await b.remember('Bob has 12 engineers');
    const before = await b.edit('before nine', 'before ten');
    await b.remember('Bob is unwell', { visibility: 'private' });
    await b.call('takes_add', { slug: BOB, claim: 'Bob will sign in May', kind: 'bet', holder: 'brain' });
    const result = await b.revert(before, { remote: true });
    expect(result.status).toBe('reverted');
    expect(JSON.stringify(result)).not.toMatch(/unwell|saved_since_kept|will sign/);
    expect((await b.page()).compiled_truth).toMatch(/Bob is unwell[^\n]*\| private \|/);
    expect((await b.rows()).takes).toEqual(['Bob will sign in May']);

    await b.put(`---\nvisibility: private\n---\n\n${(await b.page()).compiled_truth}`);
    const limited = await b.revert(before);
    expect((await b.page()).frontmatter?.visibility).toBe('private');
    expect(limited.labels_kept).toEqual(['visibility']);
  });

  brain('a fact the undone edit opened to everyone is private again, or the revert changes nothing', async b => {
    await b.start();
    await b.remember('Bob is unwell', { visibility: 'private' });
    const cell = /(Bob is unwell[^\n]*\| )private \|/;
    const { compiled_truth } = await b.page();
    const before = await b.put(compiled_truth.replace(cell, '$1world |'));
    expect((await b.page()).compiled_truth).not.toMatch(cell);
    await b.remember('Bob runs the yard');
    await b.revert(before);
    expect((await b.page()).compiled_truth).toMatch(cell);
    expect((await b.rows()).facts).toEqual(['Bob is unwell', 'Bob runs the yard']);
    expect(await b.engine.executeRaw("SELECT visibility FROM facts WHERE fact='Bob is unwell' AND expired_at IS NULL")).toEqual([{ visibility: 'private' }]);

    // A table with a line of text in it cannot be written whole again, so nothing goes back.
    const noted = (await b.page()).compiled_truth.replace('<!--- gbrain:facts:end -->', 'Ask Bob first.\n<!--- gbrain:facts:end -->');
    await b.put(noted);
    const closed = await b.put(noted.replace(cell, '$1world |'));
    const { page: { compiled_truth: open } } = await b.snapshot();
    await expect(b.revert(closed)).rejects.toMatchObject({ code: 'invalid_params' });
    expect((await b.page()).compiled_truth).toBe(open);
    expect((await b.rows()).facts).toEqual(['Bob is unwell', 'Bob runs the yard']);
  });

  brain('timeline lines that begin with `Referenced in [` stay as any other, and so do their links', async b => {
    await b.start();
    const before = await b.edit('before nine', 'before ten');
    const lines = [['companies/acme-example', 'Referenced in [companies/acme-example](companies/acme-example) — signed the first order'],
      ['notes', 'Referenced in [Widget (old)](companies/widget-example)']] as const;
    for (const [i, [source, summary]] of lines.entries()) await b.call('add_timeline_entry', { slug: BOB, date: `2026-02-0${i + 1}`, summary, source });
    const linked = async () => (await b.engine.executeRaw<{ slug: string }>('SELECT DISTINCT p.slug FROM links l JOIN pages p ON p.id=l.to_page_id WHERE l.from_page_id=$1 ORDER BY 1', [(await b.page()).id])).map(r => r.slug);
    expect(await linked()).toEqual(['companies/acme-example', 'companies/widget-example']);
    expect((await b.revert(before)).saved_since_kept).toMatchObject({ timeline_rows: 2 });
    for (const [source, summary] of lines) expect((await b.page()).timeline).toContain(`${source} — ${summary}`);
    expect(await linked()).toEqual(['companies/acme-example', 'companies/widget-example']);
  });

  brain('a remote caller hears of no fact that only the database keeps private', async b => {
    await b.start();
    const before = await b.edit('before nine', 'before ten');
    await b.remember('Bob runs the yard');
    await b.remember('Bob is unwell');
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE facts SET visibility='private' WHERE fact='Bob is unwell'"), TEST_WRITE_ATTRIBUTION));
    expect((await b.revert(before, { remote: true })).saved_since_kept).toMatchObject({ facts: [1] });
  });

  brain('tables that stand below the timeline stay there, also when a remote caller reverts', async b => {
    await b.start();
    const before = await b.edit('before nine', 'before ten');
    await b.call('add_timeline_entry', { slug: BOB, date: '2026-02-01', summary: 'Moved to the yard', source: 'notes' });
    await b.call('takes_add', { slug: BOB, claim: 'The yard will close in June', kind: 'bet', holder: 'brain' });
    expect((await b.page()).timeline).toContain('The yard will close in June');
    const saved = await b.rows();
    expect((await b.revert(before, { remote: true })).status).toBe('reverted');
    expect(await b.page()).toMatchObject({ compiled_truth: expect.stringContaining('before nine'), timeline: expect.stringContaining('The yard will close in June') });
    expect(await b.rows()).toEqual(saved);
  });

  brain('a table that cannot be read whole stops the revert and changes nothing', async b => {
    await b.start();
    await b.remember('Bob has 12 engineers');
    const before = await b.edit('before nine', 'before ten');
    await b.remember('Bob runs the yard');
    const { page: { id, compiled_truth } } = await b.snapshot();
    await b.engine.executeRaw('UPDATE page_versions SET compiled_truth=$2 WHERE id=$1', [before, 'Prefers calls before nine.\n\n<!--- gbrain:facts:begin -->\n| # | claim |']);
    await expect(b.revert(before)).rejects.toMatchObject({ code: 'invalid_params' });
    expect((await b.page())).toMatchObject({ id, compiled_truth });
  });
}

function tools({ engine, ctx }: ManagedBrain) {
  const call = async (name: string, params: Record<string, unknown>, as: Partial<OperationContext> = {}) =>
    await operationsByName[name]!.handler({ ...ctx, ...as }, { request_id: randomUUID(), ...params }) as Record<string, unknown>;
  const snapshot = async () => (await engine.readPageSnapshot(BOB, { sourceId: 'default', includeDeleted: true }))!;
  const page = async () => (await snapshot()).page;
  const text = async (sql: string) => (await engine.executeRaw<{ v: string }>(sql, [(await page()).id])).map(r => r.v).sort();
  return {
    engine, call, page, snapshot,
    start: async () => {
      for (const [slug, content] of [['companies/acme-example', 'Makes boats.'], ['companies/widget-example', 'Rents vans.'], [BOB, 'Prefers calls before nine.']]) await call('put_page', { slug, content });
    },
    remember: (fact: string, params: Record<string, unknown> = {}) => call('remember', { fact, entity: BOB, provenance: 'chat', ...params }),
    factId: async (fact: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [fact]))[0]!.id),
    takeRow: async (claim: string) => Number((await engine.executeRaw<{ n: number }>('SELECT row_num AS n FROM takes WHERE claim=$1', [claim]))[0]!.n),
    /** Rewords the page and returns the version it had before. */
    edit: async (from: string, to: string) => {
      const { page, revision } = await snapshot();
      await call('edit_page', { slug: BOB, expected_revision: revision, edits: [{ old_text: from, new_text: to }] });
      return Number((await engine.executeRaw<{ id: number }>('SELECT max(id) AS id FROM page_versions WHERE page_id=$1', [page.id]))[0]!.id);
    },
    put: async (content: string) => {
      const { page, revision } = await snapshot();
      await call('put_page', { slug: BOB, expected_revision: revision, content });
      return Number((await engine.executeRaw<{ id: number }>('SELECT max(id) AS id FROM page_versions WHERE page_id=$1', [page.id]))[0]!.id);
    },
    revert: async (version_id: number, as: Partial<OperationContext> = {}) => call('revert_version', { slug: BOB, version_id, expected_revision: (await snapshot()).revision }, as),
    rows: async () => ({
      facts: await text("SELECT fact AS v FROM facts WHERE source_markdown_slug=(SELECT slug FROM pages WHERE id=$1) AND expired_at IS NULL AND valid_until IS NULL"),
      takes: await text('SELECT claim AS v FROM takes WHERE page_id=$1 AND active'),
      links: await text("SELECT DISTINCT p.slug AS v FROM links l JOIN pages p ON p.id=l.to_page_id WHERE l.from_page_id=$1 AND l.link_source='manual'"),
      linkDates: readPageLinksFence(await page()).rows.map(r => `${r.validFrom ?? ''}/${r.validUntil ?? ''}`),
      timeline: await text('SELECT summary AS v FROM timeline_entries WHERE page_id=$1'),
    }),
  };
}
