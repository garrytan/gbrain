import { describe, expect, test } from 'bun:test';
import {
  LINKS_FENCE_BEGIN, LINKS_FENCE_END, maskLinksFence, parseLinksFence, readPageLinksFence, removeLinksFenceRows,
  renderLinksFence, replaceOrInsertLinksFence, upsertLinksFenceRow, LinksFenceRewriteRefusal, type LinksFenceRow,
} from '../src/core/links-fence.ts';
import { oldNameLinks } from '../src/core/links-fence-projection.ts';
import { extractPageLinks } from '../src/core/link-extraction.ts';

const acme: LinksFenceRow = { to: 'companies/acme-example', type: 'works_at', source: 'manual', validFrom: '2025-03-01', context: 'met at a conference' };
const beta: LinksFenceRow = { to: 'companies/beta-example', type: '', source: 'citation-graph', context: '' };

describe('links fence', () => {
  test('renders deterministically, sorted by (to, type, source), and parses back to the same rows', () => {
    const block = renderLinksFence([beta, acme]);
    expect(block).toBe(renderLinksFence([acme, beta]));
    expect(block).toBe([
      LINKS_FENCE_BEGIN,
      '| to | type | source | valid_from | valid_until | context |',
      '|---|---|---|---|---|---|',
      '| companies/acme-example | works_at | manual | 2025-03-01 |  | met at a conference |',
      '| companies/beta-example |  | citation-graph |  |  |  |',
      LINKS_FENCE_END,
    ].join('\n'));
    const parsed = parseLinksFence(block);
    expect(parsed).toEqual({ state: 'parsed', rows: [acme, beta], warnings: [] });
    expect(renderLinksFence(parsed.rows)).toBe(block);
  });

  test('cells holding pipes, newlines and the fence markers round-trip', () => {
    const tricky: LinksFenceRow = { to: 'people/alice-example', type: 'knows', source: 'manual',
      context: `a | b\nnext line ${LINKS_FENCE_END} and gbrain&#58;links:begin` };
    const block = renderLinksFence([tricky]);
    expect(block.split('\n')).toHaveLength(5);
    expect(block.indexOf(LINKS_FENCE_END)).toBe(block.lastIndexOf(LINKS_FENCE_END));
    expect(parseLinksFence(block).rows).toEqual([tricky]);
  });

  test('the source defaults to manual, the header may reorder columns, and an absent fence is absent', () => {
    const body = ['Intro.', '', LINKS_FENCE_BEGIN, '| type | to |', '|---|---|', '| works_at | Companies/Acme-Example |', LINKS_FENCE_END].join('\n');
    expect(parseLinksFence(body).rows).toEqual([{ to: 'companies/acme-example', type: 'works_at', source: 'manual', context: '' }]);
    expect(parseLinksFence('No fence here.')).toEqual({ state: 'absent', rows: [], warnings: [] });
    expect(parseLinksFence(`${LINKS_FENCE_BEGIN}\n| to |`).state).toBe('malformed');
    expect(parseLinksFence(`${LINKS_FENCE_BEGIN}\n| to | colour |\n${LINKS_FENCE_END}`).state).toBe('malformed');
  });

  test('invalid and duplicate rows are skipped with a warning; reconciliation-managed provenances are refused', () => {
    const body = [LINKS_FENCE_BEGIN, '| to | type | source | valid_from |', '|---|---|---|---|',
      '| companies/acme-example | works_at | manual | 2025-02-30 |', '| companies/acme-example | works_at | markdown |  |',
      '| companies/beta-example |  |  |  |', '| companies/beta-example |  | manual |  |', LINKS_FENCE_END].join('\n');
    const parsed = parseLinksFence(body);
    expect(parsed.rows).toEqual([{ to: 'companies/beta-example', type: '', source: 'manual', context: '' }]);
    expect(parsed.warnings.map(w => w.split(':')[0])).toEqual(['LINKS_ROW_INVALID', 'LINKS_ROW_INVALID', 'LINKS_ROW_DUPLICATE']);
    expect(() => upsertLinksFenceRow(body, acme)).toThrow(LinksFenceRewriteRefusal);
  });

  test('a fence quoted in code is not read', () => {
    const quoted = ['```', renderLinksFence([acme]), '```'].join('\n');
    expect(parseLinksFence(quoted).state).toBe('absent');
  });

  test('upsert appends a ## Links section, updates in place, keeps omitted fields, and is idempotent', () => {
    const first = upsertLinksFenceRow('Alice works on widgets.', acme);
    expect(first.changed).toBe(true);
    expect(first.body).toBe(`Alice works on widgets.\n\n## Links\n\n${renderLinksFence([acme])}\n`);
    expect(upsertLinksFenceRow(first.body, acme)).toEqual({ body: first.body, changed: false, row: acme });
    const ended = upsertLinksFenceRow(first.body, { to: acme.to, type: acme.type, source: 'manual', context: '', validUntil: '2026-01-01' });
    expect(ended.row).toEqual({ ...acme, validUntil: '2026-01-01' });
    expect(parseLinksFence(ended.body).rows).toEqual([{ ...acme, validUntil: '2026-01-01' }]);
    expect(ended.body.startsWith('Alice works on widgets.\n\n## Links\n\n')).toBe(true);
    const second = upsertLinksFenceRow(ended.body, beta);
    expect(parseLinksFence(second.body).rows).toEqual([{ ...acme, validUntil: '2026-01-01' }, beta]);
    expect(second.body.match(/## Links/g)).toHaveLength(1);
  });

  test('a new fence goes above an unclosed code block, and into an empty body', () => {
    const body = replaceOrInsertLinksFence('Intro.\n\n```ts\nconst x = 1;', renderLinksFence([acme]));
    expect(body.indexOf('## Links')).toBeLessThan(body.indexOf('```ts'));
    expect(parseLinksFence(body).rows).toEqual([acme]);
    expect(replaceOrInsertLinksFence('', renderLinksFence([]))).toBe(`## Links\n\n${renderLinksFence([])}\n`);
  });

  test('remove drops the matching rows (by type or source when given) and leaves an empty fence', () => {
    const body = upsertLinksFenceRow(upsertLinksFenceRow('Text.', acme).body, { ...acme, source: 'citation-graph' }).body;
    const bySource = removeLinksFenceRows(body, { to: acme.to, source: 'citation-graph' });
    expect(bySource.removed).toEqual([{ ...acme, source: 'citation-graph' }]);
    expect(parseLinksFence(bySource.body).rows).toEqual([acme]);
    const all = removeLinksFenceRows(body, { to: acme.to });
    expect(all.removed).toHaveLength(2);
    expect(parseLinksFence(all.body)).toEqual({ state: 'parsed', rows: [], warnings: [] });
    expect(removeLinksFenceRows('Text.', { to: acme.to })).toEqual({ body: 'Text.', removed: [] });
    expect(removeLinksFenceRows(body, { to: 'companies/other-example' }).body).toBe(body);
  });

  test('upsert coalesces onto alias rows (and collapses duplicate alias+canonical rows) and remove clears aliases too', () => {
    const renamed = 'companies/acme-labs-example';
    const initial = upsertLinksFenceRow('Text.', { ...acme, validFrom: '2025-03-01', context: 'initial note' }).body;
    const coalesced = upsertLinksFenceRow(initial, { to: renamed, type: acme.type, source: acme.source, validUntil: '2026-01-01', context: '' }, [acme.to]);
    expect(coalesced.changed).toBe(true);
    expect(parseLinksFence(coalesced.body).rows).toEqual([
      { to: renamed, type: acme.type, source: acme.source, validFrom: '2025-03-01', validUntil: '2026-01-01', context: 'initial note' },
    ]);
    // Collapsing pre-existing duplicate alias + canonical rows keeps canonical precedence and compatible dates.
    const dupBody = replaceOrInsertLinksFence('Text.', renderLinksFence([
      { to: acme.to, type: acme.type, source: acme.source, validFrom: '2024-01-01', context: '' },
      { to: renamed, type: acme.type, source: acme.source, validUntil: '2026-02-01', context: 'canonical context' },
    ]));
    const collapsed = upsertLinksFenceRow(dupBody, { to: renamed, type: acme.type, source: acme.source, context: '' }, [acme.to]);
    expect(collapsed.changed).toBe(true);
    expect(parseLinksFence(collapsed.body).rows).toEqual([
      { to: renamed, type: acme.type, source: acme.source, validFrom: '2024-01-01', validUntil: '2026-02-01', context: 'canonical context' },
    ]);
    const cleared = removeLinksFenceRows(initial, { to: renamed, aliases: [acme.to], type: acme.type });
    expect(cleared.removed).toHaveLength(1);
    expect(parseLinksFence(cleared.body).rows).toEqual([]);
    // Collapsing >=3 chained-rename rows (v1 -> v2 -> v3) folds dates and context across every match.
    const chainedBody = replaceOrInsertLinksFence('Text.', renderLinksFence([
      { to: 'companies/acme-v1-example', type: acme.type, source: acme.source, context: '' },
      { to: 'companies/acme-v2-example', type: acme.type, source: acme.source, validFrom: '2024-01-01', context: 'v2 note' },
      { to: 'companies/acme-v3-example', type: acme.type, source: acme.source, validUntil: '2026-01-01', context: '' },
    ]));
    const chained = upsertLinksFenceRow(
      chainedBody,
      { to: 'companies/acme-v3-example', type: acme.type, source: acme.source, context: '' },
      ['companies/acme-v1-example', 'companies/acme-v2-example'],
    );
    expect(chained.changed).toBe(true);
    expect(parseLinksFence(chained.body).rows).toEqual([
      { to: 'companies/acme-v3-example', type: acme.type, source: acme.source, validFrom: '2024-01-01', validUntil: '2026-01-01', context: 'v2 note' },
    ]);
  });

  test('upsert keeps an old-name row whole when its dates or note do not fit the row it updates', () => {
    const current = 'companies/acme-labs-example';
    const row = (to: string, validFrom: string | undefined, validUntil: string | undefined, context: string) => ({
      to, type: acme.type, source: acme.source, ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}), context });
    const body = (...rows: Parameters<typeof renderLinksFence>[0]) => replaceOrInsertLinksFence('Text.', renderLinksFence(rows));
    const update = (text: string, validFrom?: string, context = '', aliases = [acme.to]) => upsertLinksFenceRow(text, row(current, validFrom, undefined, context), aliases);
    const old = row(acme.to, '2019-01-01', '2020-01-01', 'first period');

    const periods = body(old, row(current, '2022-01-01', '2023-01-01', 'second period'));
    expect(parseLinksFence(update(periods, undefined, 'corrected').body).rows).toEqual([old, row(current, '2022-01-01', '2023-01-01', 'corrected')]);
    expect(update(periods)).toMatchObject({ body: periods, changed: false });

    const notes = body(row(acme.to, '2022-01-01', undefined, 'old note'), row(current, '2022-01-01', undefined, 'new note'));
    expect(update(notes)).toMatchObject({ body: notes, changed: false });

    // Nothing is taken from a row that stays: its start would otherwise be stated by both rows.
    const partial = body(row(acme.to, '2019-01-01', undefined, 'old note'), row(current, undefined, '2023-01-01', 'new note'));
    expect(update(partial)).toMatchObject({ body: partial, changed: false });

    const same = body(row(acme.to, '2022-01-01', undefined, 'note'), row(current, '2022-01-01', undefined, 'note'));
    expect(parseLinksFence(update(same).body).rows).toEqual([row(current, '2022-01-01', undefined, 'note')]);

    // One old name and no current one: a period that fits is completed, another period is a row of its own.
    const open = body(row(acme.to, '2019-01-01', undefined, 'first period'));
    expect(parseLinksFence(upsertLinksFenceRow(open, row(current, undefined, '2020-01-01', ''), [acme.to]).body).rows).toEqual([row(current, '2019-01-01', '2020-01-01', 'first period')]);
    expect(parseLinksFence(update(body(old), '2022-01-01', 'second period').body).rows).toEqual([old, row(current, '2022-01-01', undefined, 'second period')]);

    // Two old names and no current one: the new date updates the row it fits, and is a row of its own when it fits none.
    const older = row('companies/acme-inc-example', '2015-01-01', undefined, '');
    const two = body(old, older), names = [acme.to, older.to];
    expect(parseLinksFence(update(two, '2019-01-01', '', names).body).rows).toEqual([older, row(current, '2019-01-01', '2020-01-01', 'first period')]);
    expect(parseLinksFence(update(two, '2022-01-01', '', names).body).rows).toEqual([old, older, row(current, '2022-01-01', undefined, '')]);
  });

  test('an old-name row is a stored link only when the replaced body shows that it, and no other row, put it there', () => {
    const row = (to: string, dates: { validFrom?: string; validUntil?: string } = {}, source = 'manual'): LinksFenceRow => ({ to, type: 'works_at', source, context: '', ...dates });
    const targets = new Map([['companies/old-example', { id: 1 }], ['companies/new-example', { id: 1 }], ['companies/beta-example', { id: 2 }]]);
    const edge = (source = 'manual', to_page_id = 1) => ({ to_page_id, link_type: 'works_at', link_source: source });
    const on = (occurred_on: string, link_source: string | null = 'manual', kind = 'start') => ({ to_page_id: 1, link_type: 'works_at', link_source, kind, occurred_on });
    const old = row('companies/old-example', { validFrom: '2022-01-01' }), kept = row('companies/new-example', { validFrom: '2022-01-01', validUntil: '2023-01-01' });
    const linked = (prior: LinksFenceRow[], edges: ReturnType<typeof edge>[], dates: ReturnType<typeof on>[] = []) => oldNameLinks(prior, targets, edges, dates)(old);

    expect(linked([old], [edge()])).toBe(true);
    expect(linked([row('companies/old-example'), row('companies/beta-example')], [edge(), edge('manual', 2)])).toBe(true);
    // Not in the replaced body, no stored edge, or one of another source.
    expect(linked([], [edge()])).toBe(false);
    expect(linked([old], [])).toBe(false);
    expect(linked([old], [edge('crm')])).toBe(false);
    // Beside a current-name row, only a stored date that row does not state shows it.
    expect(linked([old, kept], [edge()], [on('2022-01-01'), on('2023-01-01', 'manual', 'end')])).toBe(false);
    expect(linked([row('companies/old-example'), kept], [edge()], [on('2022-01-01')])).toBe(false);
    expect(linked([old, row('companies/new-example')], [edge()], [on('2022-01-01')])).toBe(true);
    // A statement stored without a source may belong to any row.
    expect(linked([old, row('companies/new-example')], [edge(), edge('crm')], [on('2022-01-01', null)])).toBe(false);
  });

  test('the fence is read from the timeline when only the timeline holds one', () => {
    const block = renderLinksFence([acme]);
    expect(readPageLinksFence({ compiled_truth: 'Body.', timeline: `- **2025-01-01** | Met\n\n${block}` }).rows).toEqual([acme]);
    expect(readPageLinksFence({ compiled_truth: 'Body.', timeline: '' }).state).toBe('absent');
  });

  test('masking keeps offsets and newlines, and body link extraction ignores the fence cells', async () => {
    const body = `See [[companies/beta-example]].\n\n## Links\n\n${renderLinksFence([acme])}\n`;
    const masked = maskLinksFence(body);
    expect(masked).toHaveLength(body.length);
    expect(masked.split('\n')).toHaveLength(body.split('\n').length);
    expect(masked).not.toContain('acme-example');
    const resolver = { async resolve() { return null; } };
    const { candidates } = await extractPageLinks('people/alice-example', body, {}, 'person' as never, resolver as never);
    expect(candidates.map(c => c.targetSlug)).toEqual(['companies/beta-example']);
  });
});
