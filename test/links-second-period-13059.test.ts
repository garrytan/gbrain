/**
 * #13059: on a managed brain a row of a page's `## Links` table holds one period, and `add_link` merged every date it was
 * sent into the stored row. A second period of the same relationship (left and rejoined) replaced the first one in the
 * page, its file and link_transitions, or was refused as if the table did not parse. It now gets a row of its own.
 * PGLite, and Postgres from test/postgres-unit-arms.txt.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { parseLinksFence, upsertLinksFenceRow } from '../src/core/links-fence.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ALICE = 'people/alice-example', ACME = 'companies/acme-example';
const FIRST = { valid_from: '2020-01-01', valid_until: '2022-06-30' }, SECOND = { valid_from: '2024-01-01', valid_until: '2025-06-30' };
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const op = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, unknown>>;
const add = (ctx: OperationContext, dates: Record<string, string>, type = 'works_at') => op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: type, ...dates });
const fileRows = async (engine: BrainEngine, root: string) => {
  await settleManagedGitEffects(engine);
  return parseLinksFence(readFileSync(join(root, `${ALICE}.md`), 'utf8')).rows.map(r => `${r.source} ${r.validFrom ?? ''}..${r.validUntil ?? ''}`);
};
const statements = async (engine: BrainEngine) => (await engine.executeRaw<{ s: string }>(
  "SELECT kind || ' ' || occurred_on::text AS s FROM link_transitions WHERE producer = 'manual' ORDER BY occurred_on, kind")).map(row => row.s);
const worksAt = async (ctx: OperationContext, during: string) =>
  JSON.stringify(await op(ctx, 'get_links', { slug: ALICE, link_type: 'works_at', during })).includes(ACME);

for (const backend of testBackends()) {
  const opts = { setup, databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined };
  const withFirst = (run: (brain: { engine: BrainEngine; ctx: OperationContext; root: string }) => Promise<void>) => managedBrain(async ({ engine, ctx, root }) => {
    await op(ctx, 'put_page', { slug: ACME, content: '---\ntype: company\ntitle: Acme Example\n---\n\n# Acme Example\n\nA company.\n' });
    await op(ctx, 'put_page', { slug: ALICE, content: '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n\nA person.\n' });
    await add(ctx, FIRST);
    await run({ engine, ctx, root });
  }, opts);

  describe(`a second period of a relationship (${backend})`, () => {
    test('a later period keeps the first one in the page file, the statements and the dated reads', () => withFirst(async ({ engine, ctx, root }) => {
      const reply = await add(ctx, SECOND);
      expect(await fileRows(engine, root)).toEqual(['manual 2020-01-01..2022-06-30', 'manual-2 2024-01-01..2025-06-30']);
      expect(await statements(engine)).toEqual(['start 2020-01-01', 'end 2022-06-30', 'start 2024-01-01', 'end 2025-06-30']);
      expect([await worksAt(ctx, '2021'), await worksAt(ctx, '2023'), await worksAt(ctx, '2024')]).toEqual([true, false, true]);
      expect(reply).toMatchObject({ status: 'ok', link_source: 'manual-2' });
      expect(reply.message).toContain('remove_link');

      const before = await fileRows(engine, root);
      await add(ctx, FIRST);
      await add(ctx, SECOND);
      expect(await fileRows(engine, root)).toEqual(before);
      await op(ctx, 'remove_link', { from: ALICE, to: ACME, link_type: 'works_at', link_source: 'manual-2' });
      expect(await fileRows(engine, root)).toEqual(['manual 2020-01-01..2022-06-30']);
      expect(await statements(engine)).toEqual(['start 2020-01-01', 'end 2022-06-30']);
    }), 180_000);

    test('a rejoin with no end yet is stored, and a later end closes that period', () => withFirst(async ({ engine, ctx, root }) => {
      await add(ctx, { valid_from: '2024-01-01' });
      expect(await fileRows(engine, root)).toEqual(['manual 2020-01-01..2022-06-30', 'manual-2 2024-01-01..']);
      expect(await worksAt(ctx, '2026')).toBe(true);
      await add(ctx, { valid_until: '2025-06-30' });
      expect(await fileRows(engine, root)).toEqual(['manual 2020-01-01..2022-06-30', 'manual-2 2024-01-01..2025-06-30']);
      expect(await statements(engine)).toEqual(['start 2020-01-01', 'end 2022-06-30', 'start 2024-01-01', 'end 2025-06-30']);
    }), 180_000);

    test('a date that takes the place of a stored one is named in the reply, and adding it again puts it back', () => withFirst(async ({ engine, ctx, root }) => {
      const later = await add(ctx, { valid_from: '2021-01-01' });
      expect(later).toMatchObject({ status: 'ok', replaced_dates: { valid_from: '2020-01-01' } });
      expect(later.message).toContain('valid_from 2020-01-01');
      expect(await fileRows(engine, root)).toEqual(['manual 2021-01-01..2022-06-30']);
      expect(await add(ctx, { valid_from: '2020-01-01' })).toMatchObject({ replaced_dates: { valid_from: '2021-01-01' } });
      expect(await fileRows(engine, root)).toEqual(['manual 2020-01-01..2022-06-30']);
      expect(await add(ctx, FIRST)).toEqual({ status: 'ok' });
      expect(await add(ctx, SECOND)).not.toHaveProperty('replaced_dates');
      expect(await add(ctx, { valid_until: '2025-12-31' })).toMatchObject({ link_source: 'manual-2', replaced_dates: { valid_until: '2025-06-30' } });
      expect(await statements(engine)).toEqual(['start 2020-01-01', 'end 2022-06-30', 'start 2024-01-01', 'end 2025-12-31']);
    }), 180_000);

    test('dates that fit the stored period still correct it, and its reply names no other row', () => withFirst(async ({ engine, ctx, root }) => {
      expect(await add(ctx, { valid_until: '2023-01-01' })).not.toHaveProperty('link_source');
      expect(await fileRows(engine, root)).toEqual(['manual 2020-01-01..2023-01-01']);
      expect(await statements(engine)).toEqual(['start 2020-01-01', 'end 2023-01-01']);
    }), 180_000);

    test('a second day of an event keeps the first day', () => withFirst(async ({ engine, ctx, root }) => {
      await add(ctx, { valid_from: '2021-02-01' }, 'invested_in');
      await add(ctx, { valid_from: '2023-02-01' }, 'invested_in');
      expect((await fileRows(engine, root)).filter(row => row.endsWith('..'))).toEqual(['manual 2021-02-01..', 'manual-2 2023-02-01..']);
      expect(await statements(engine)).toEqual(['start 2020-01-01', 'start 2021-02-01', 'end 2022-06-30', 'start 2023-02-01']);
    }), 180_000);
  });
}

describe('which row add_link dates belong to', () => {
  const rowsAfter = (calls: Array<[from?: string, until?: string, source?: string]>) => {
    let body = 'Text.';
    for (const [validFrom, validUntil, source] of calls) {
      ({ body } = upsertLinksFenceRow(body, { to: ACME, type: 'works_at', source: source ?? 'manual', context: '', ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}) }));
    }
    return parseLinksFence(body).rows.map(r => `${r.source} ${r.validFrom ?? ''}..${r.validUntil ?? ''}`);
  };
  const first: [string, string] = ['2020-01-01', '2022-01-01'], third: [string, string] = ['2026-01-01', '2026-06-01'];
  test('an earlier period recorded after the current one leaves the current one open', () => {
    expect(rowsAfter([['2024-01-01'], first])).toEqual(['manual 2024-01-01..', 'manual-2 2020-01-01..2022-01-01']);
    expect(rowsAfter([['2024-01-01'], first, [undefined, '2025-01-01']])).toEqual(['manual 2024-01-01..2025-01-01', 'manual-2 2020-01-01..2022-01-01']);
    expect(rowsAfter([['2024-01-01'], first, ['2021-01-01']])).toEqual(['manual 2024-01-01..', 'manual-2 2021-01-01..2022-01-01']);
  });
  test('an end before the stored start is another period; an end on the stored start is not', () => {
    expect(rowsAfter([first, [undefined, '2019-01-01']])).toEqual(['manual 2020-01-01..2022-01-01', 'manual-2 ..2019-01-01']);
    expect(rowsAfter([first, [undefined, '2020-01-01']])).toEqual(['manual 2020-01-01..2020-01-01']);
  });
  test('a start on the day the stored period ended is a rejoin', () => {
    expect(rowsAfter([first, ['2022-01-01']])).toEqual(['manual 2020-01-01..2022-01-01', 'manual-2 2022-01-01..']);
  });
  test('further periods take the next free number, also beside a source that ends in a number of its own', () => {
    expect(rowsAfter([first, ['2024-01-01', '2025-01-01'], third])).toEqual(['manual 2020-01-01..2022-01-01', 'manual-2 2024-01-01..2025-01-01', 'manual-3 2026-01-01..2026-06-01']);
    expect(rowsAfter([[...first, 'crm-2'], [...third, 'crm-2']])).toEqual(['crm-2 2020-01-01..2022-01-01', 'crm-2-2 2026-01-01..2026-06-01']);
  });
  test('rows under an old name of a renamed target count as its periods', () => {
    const row = (to: string, source: string, validFrom?: string, validUntil?: string, context = '') => ({ to, type: 'works_at', source, context, ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}) });
    const old = 'companies/old-acme-example', write = (body: string, ...more: Parameters<typeof row>) => upsertLinksFenceRow(body, row(...more), [old]).body;
    const once = upsertLinksFenceRow('Text.', row(old, 'manual', ...first, 'first stint')).body;
    const kept = row(old, 'manual', ...first, 'first stint');
    const rejoined = write(once, ACME, 'manual', '2024-01-01');
    expect(parseLinksFence(rejoined).rows).toEqual([row(ACME, 'manual', '2024-01-01'), kept]);
    expect(parseLinksFence(write(rejoined, ACME, 'manual', undefined, '2025-01-01')).rows).toEqual([row(ACME, 'manual', '2024-01-01', '2025-01-01'), kept]);
    // The first period said again takes the current name, beside the row that has the plain source.
    const again = write(rejoined, ACME, 'manual', ...first);
    expect(parseLinksFence(again).rows).toEqual([row(ACME, 'manual', '2024-01-01'), row(ACME, 'manual-2', ...first, 'first stint')]);
    expect(write(again, ACME, 'manual', ...first)).toBe(again);
    const both = upsertLinksFenceRow(once, row(old, 'manual', '2024-01-01')).body;
    expect(parseLinksFence(write(both, ACME, 'manual', undefined, '2025-01-01')).rows).toEqual([row(ACME, 'manual-2', '2024-01-01', '2025-01-01'), kept]);
    // One period under the new name and one under the old: each keeps its own end, and a third gets a number of its own.
    const mixed = write(both, ACME, 'manual', ...first);
    expect(parseLinksFence(write(mixed, ACME, 'manual', undefined, '2025-01-01')).rows).toEqual([row(ACME, 'manual', ...first, 'first stint'), row(ACME, 'manual-2', '2024-01-01', '2025-01-01')]);
    expect(parseLinksFence(write(both, ACME, 'manual', '2019-01-01', '2020-01-01')).rows.map(r => `${r.to} ${r.source}`)).toEqual([`${ACME} manual`, `${old} manual`, `${old} manual-2`]);
    expect(parseLinksFence(write(mixed, ACME, 'manual', '2019-01-01', '2020-01-01')).rows.map(r => `${r.to} ${r.source}`)).toEqual([`${ACME} manual`, `${ACME} manual-3`, `${old} manual-2`]);
  });
  test('a rejoin on the day an old-name row ended takes neither its end nor its note, also when it is said twice', () => {
    const old = 'companies/old-acme-example', base = { type: 'works_at', source: 'manual' };
    const ended = { ...base, to: old, validUntil: '2022-01-01', context: 'first stint' }, rejoin = { ...base, to: ACME, validFrom: '2022-01-01', context: '' };
    const once = upsertLinksFenceRow(upsertLinksFenceRow('Text.', ended).body, rejoin, [old]).body;
    expect(parseLinksFence(once).rows).toEqual([rejoin, ended]);
    expect(upsertLinksFenceRow(once, rejoin, [old]).body).toBe(once);
  });
  test('a second day of an event is a row of its own, also beside a row that only has an end', () => {
    const invest = (body: string, dates: object) => upsertLinksFenceRow(body, { to: ACME, type: 'invested_in', source: 'manual', context: '', ...dates }, [], () => true, true).body;
    expect(parseLinksFence(invest(invest('Text.', { validUntil: '2021-01-01' }), { validFrom: '2023-02-01' })).rows.map(r => r.source)).toEqual(['manual', 'manual-2']);
  });
  test('an open period with a later start is still corrected in place', () => {
    expect(rowsAfter([['2020-01-01'], ['2021-01-01']])).toEqual(['manual 2021-01-01..']);
  });
});
