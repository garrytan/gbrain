import { describe, expect, test } from 'bun:test';
import {
  LINKS_FENCE_BEGIN, LINKS_FENCE_END, maskLinksFence, parseLinksFence, readPageLinksFence, removeLinksFenceRows,
  renderLinksFence, replaceOrInsertLinksFence, upsertLinksFenceRow, LinksFenceInvalidRowError,
  LinksFencePeriodConflictError, LinksFenceRewriteRefusal, type LinksFenceRow,
} from '../src/core/links-fence.ts';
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

  test('multi-period rows for the same (to, type, source) sort chronologically, round-trip, and catch identical duplicates', () => {
    const stint1: LinksFenceRow = { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'first' };
    const stint2: LinksFenceRow = { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'rejoined' };
    const earlierEnd: LinksFenceRow = { to: acme.to, type: 'works_at', source: 'manual', validUntil: '2019-06-30', context: 'prior' };
    const block = renderLinksFence([stint2, stint1, earlierEnd]);
    expect(block).toBe(renderLinksFence([earlierEnd, stint1, stint2]));
    const parsed = parseLinksFence(block);
    expect(parsed).toEqual({ state: 'parsed', rows: [earlierEnd, stint1, stint2], warnings: [] });
    expect(renderLinksFence(parsed.rows)).toBe(block);

    const withDup = [
      LINKS_FENCE_BEGIN, '| to | type | source | valid_from | valid_until | context |', '|---|---|---|---|---|---|',
      '| companies/acme-example | works_at | manual | 2020-01-01 | 2022-06-30 | first |',
      '| companies/acme-example | works_at | manual | 2020-01-01 | 2022-06-30 | dup |',
      LINKS_FENCE_END,
    ].join('\n');
    expect(parseLinksFence(withDup).warnings.map(w => w.split(':')[0])).toEqual(['LINKS_ROW_DUPLICATE']);
  });

  test('upsert preserves multi-period state stints, rejoins, earliest open starts, and multi-date events, and refuses ambiguous overlaps', () => {
    const s1 = upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'first' });
    const s2 = upsertLinksFenceRow(s1.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'rejoined' });
    expect(parseLinksFence(s2.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'first' },
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'rejoined' },
    ]);
    // Later sighting inside open rejoin keeps earliest valid_from 2024-01-01.
    const s3 = upsertLinksFenceRow(s2.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2025-01-01', context: 'promoted' });
    expect(parseLinksFence(s3.body).rows[1]).toEqual({ to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'promoted' });
    // Closing the open rejoin leaves stint 1 intact.
    const s4 = upsertLinksFenceRow(s3.body, { to: acme.to, type: 'works_at', source: 'manual', validUntil: '2025-06-30', context: '' });
    expect(parseLinksFence(s4.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'first' },
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2025-06-30', context: 'promoted' },
    ]);
    // Ambiguous overlap spanning both stored periods throws LinksFencePeriodConflictError, not LinksFenceRewriteRefusal.
    expect(() => upsertLinksFenceRow(s4.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2021-01-01', validUntil: '2024-06-01', context: '' }))
      .toThrow(LinksFencePeriodConflictError);
    // Invalid incoming row throws LinksFenceInvalidRowError, not LinksFenceRewriteRefusal.
    expect(() => upsertLinksFenceRow(s4.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2025-01-01', validUntil: '2024-01-01', context: '' }))
      .toThrow(LinksFenceInvalidRowError);

    // Event relation preserves both distinct event dates.
    const e1 = upsertLinksFenceRow('Alice.', { to: acme.to, type: 'invested_in', source: 'manual', validFrom: '2021-03-01', context: 'Seed' }, { semantics: 'event' });
    const e2 = upsertLinksFenceRow(e1.body, { to: acme.to, type: 'invested_in', source: 'manual', validFrom: '2023-06-01', context: 'Series A' }, { semantics: 'event' });
    expect(parseLinksFence(e2.body).rows).toEqual([
      { to: acme.to, type: 'invested_in', source: 'manual', validFrom: '2021-03-01', context: 'Seed' },
      { to: acme.to, type: 'invested_in', source: 'manual', validFrom: '2023-06-01', context: 'Series A' },
    ]);
  });

  test('upsert handles single-overlap merge, touching periods, undated multi-period updates, sibling collision, and same-day close replays idempotently', () => {
    // Single-overlap merge keeps earliest start and updates end/context; touching half-open [a,b)/[b,c) stay distinct.
    const a1 = upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'v1' });
    const merged = upsertLinksFenceRow(a1.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2021-01-01', validUntil: '2023-01-01', context: 'v2' });
    expect(parseLinksFence(merged.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2023-01-01', context: 'v2' },
    ]);
    const touching = upsertLinksFenceRow(merged.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2023-01-01', validUntil: '2024-01-01', context: 'v3' });
    expect(parseLinksFence(touching.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2023-01-01', context: 'v2' },
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2023-01-01', validUntil: '2024-01-01', context: 'v3' },
    ]);

    // Undated call on multi-period siblings updates only the latest sibling's context and keeps all dates.
    const undated = upsertLinksFenceRow(touching.body, { to: acme.to, type: 'works_at', source: 'manual', context: 'v3-updated' });
    expect(parseLinksFence(undated.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2023-01-01', context: 'v2' },
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2023-01-01', validUntil: '2024-01-01', context: 'v3-updated' },
    ]);

    // Same-day [D, D] left-boundary matching: correcting [D, D] -> [D, u), closing [D, open) -> [D, D],
    // and valid_from: D with a later stint all target [D, D] in place without leaving orphans or losing later starts.
    const sameDayOnly = upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2024-01-01', context: 'day' }).body;
    const expanded = upsertLinksFenceRow(sameDayOnly, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2024-06-01', context: 'extended' });
    expect(parseLinksFence(expanded.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2024-06-01', context: 'extended' },
    ]);
    const openDay = upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'started' }).body;
    const closedBothDates = upsertLinksFenceRow(openDay, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2024-01-01', context: 'closed same day' });
    expect(parseLinksFence(closedBothDates.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2024-01-01', context: 'closed same day' },
    ]);
    const sameDayPlusLater = upsertLinksFenceRow(sameDayOnly, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-03-01', validUntil: '2024-04-01', context: 'later' }).body;
    const resightedSameDay = upsertLinksFenceRow(sameDayPlusLater, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'confirmed' });
    expect(parseLinksFence(resightedSameDay.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2024-01-01', context: 'confirmed' },
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2024-03-01', validUntil: '2024-04-01', context: 'later' },
    ]);

    // assertNoSiblingCollision refuses shortening a touching rejoin to [D, D] (both two-date and valid_until-only)
    // and refuses extending/appending an earlier stint to end on an existing [D, D] sibling.
    const touchingRejoin = upsertLinksFenceRow(
      upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-01-01', context: 's1' }).body,
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2022-01-01', context: 's2' },
    ).body;
    expect(() => upsertLinksFenceRow(touchingRejoin, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2022-01-01', validUntil: '2022-01-01', context: 'cancel' }))
      .toThrow(LinksFencePeriodConflictError);
    expect(() => upsertLinksFenceRow(touchingRejoin, { to: acme.to, type: 'works_at', source: 'manual', validUntil: '2022-01-01', context: 'cancel' }))
      .toThrow(LinksFencePeriodConflictError);
    expect(() => upsertLinksFenceRow(sameDayOnly, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2024-01-01', context: 'touch-same-day' }))
      .toThrow(LinksFencePeriodConflictError);
    const earlierPlusSameDay = upsertLinksFenceRow(sameDayOnly, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-01-01', context: 's1' }).body;
    expect(() => upsertLinksFenceRow(earlierPlusSameDay, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2024-01-01', context: 'extend-into-same-day' }))
      .toThrow(LinksFencePeriodConflictError);

    // Same-day close replay (valid_until === valid_from) is idempotent and never corrupts an earlier stint or spawns a phantom row.
    const openRejoin = upsertLinksFenceRow(
      upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-01-01', context: 'stint 1' }).body,
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2025-03-01', context: 'stint 2' },
    ).body;
    const closedSameDay = upsertLinksFenceRow(openRejoin, { to: acme.to, type: 'works_at', source: 'manual', validUntil: '2025-03-01', context: 'canceled same day' });
    const replayedSameDay = upsertLinksFenceRow(closedSameDay.body, { to: acme.to, type: 'works_at', source: 'manual', validUntil: '2025-03-01', context: 'canceled same day' });
    expect(replayedSameDay.changed).toBe(false);
    expect(parseLinksFence(replayedSameDay.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-01-01', context: 'stint 1' },
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2025-03-01', validUntil: '2025-03-01', context: 'canceled same day' },
    ]);

    // Zero-length two-date [D, D) inside [a, c) truncates to [a, D) and replays idempotently without appending [D, D).
    const base = upsertLinksFenceRow('Alice.', { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-01-01', context: 's1' }).body;
    const trunc = upsertLinksFenceRow(base, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2021-01-01', validUntil: '2021-01-01', context: 'cut' });
    expect(parseLinksFence(trunc.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2021-01-01', context: 'cut' },
    ]);
    const truncReplay = upsertLinksFenceRow(trunc.body, { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2021-01-01', validUntil: '2021-01-01', context: 'cut' });
    expect(truncReplay.changed).toBe(false);
    expect(parseLinksFence(truncReplay.body).rows).toEqual([
      { to: acme.to, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2021-01-01', context: 'cut' },
    ]);
  });
});
