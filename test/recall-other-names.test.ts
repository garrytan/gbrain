/**
 * recall's page arm reads the pages that use another name of the subject asked about, as search and query do
 * (search/alias-fanout.ts, #14745's follow-up).
 *
 * Protects: a record filed only under a customer's code or nickname reaches a recall that names the customer; the
 * added rows are read under the caller's own access (no private page, no other source, no page below min_trust), stay
 * within `limit`, and are marked when superseded.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { mentionBrain, resetMentionBrain, sweep } from './helpers/mention-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`recall and other names (${backend})`, () => {
let engine: BrainEngine;
let close: () => Promise<void>;
const remote = { remote: true, transport: 'http' as const, sourceId: 'default' };

beforeAll(async () => {
  if (backend === 'pglite') { engine = await mentionBrain(); close = () => engine.disconnect(); return; }
  ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
  await engine.setConfig('schema_pack', 'gbrain-base-v2');
}, 120_000);
afterAll(async () => { await close(); });
beforeEach(async () => {
  await resetMentionBrain(engine);
  await engine.unsetConfig('search.alias_fanout_max');
});

async function put(slug: string, type: string, title: string, body: string, fm: Record<string, unknown> = {}, sourceId = 'default') {
  await importFromContent(engine, slug, serializeMarkdown(fm, body, '', { type, title, tags: [] }), { noEmbed: true, forceRechunk: true, sourceId });
}

async function recall(params: Record<string, unknown>, opts: Record<string, unknown> = remote) {
  const r = await dispatchToolCall(engine, 'recall', params, opts as never);
  expect(r.isError).toBeFalsy();
  const text = r.content.map(c => c.text ?? '').join('\n');
  return { rows: JSON.parse(r.content[0]!.text!).results as Array<{ slug: string; matched_alias?: string; superseded?: boolean; superseded_by?: string }>, text };
}

async function account() {
  await put('crm/widget-co', 'crm', 'CRM record: Widget Co', 'Account code: WGCO\nOwner: Dana Example');
  await put('accounts/widget-co', 'account', 'Account sheet: Widget Co', 'Segment: freight\nInternal nickname: Copper Fox');
  await put('contracts/a1', 'amendment', 'Amendment 1', 'For WGCO the discount moves to 12 percent, effective 2025-04-01.');
  await put('tickets/t1', 'ticket', 'Ticket 1', 'Copper Fox asked for a refund on the March invoice.');
  for (let i = 0; i < 6; i++) await put(`notes/n${i}`, 'note', `Note ${i}`, `Widget Co weekly check-in number ${i}. Discount discussed.`);
  await sweep(engine);
}

for (const [label, params] of [
  ['query', { query: 'Widget Co discount' }],
  ['question', { question: 'What discount does Widget Co have?' }],
] as const) {
  test(`recall by ${label} returns the page that uses only the customer's code, and says which name found it`, async () => {
    await account();
    const { rows, text } = await recall(params);
    expect(rows.find(r => r.slug === 'contracts/a1')?.matched_alias).toBe('WGCO');
    expect(rows.find(r => r.slug === 'tickets/t1')?.matched_alias).toBe('Copper Fox');
    expect(rows.findIndex(r => r.slug === 'contracts/a1')).toBeLessThan(8);
    expect(text).toContain('12 percent');
  });
}

test('the rows stay within limit, and at most half of them come from another name', async () => {
  await account();
  const { rows } = await recall({ query: 'Widget Co discount', limit: 4 });
  expect(rows).toHaveLength(4);
  expect(rows.filter(r => r.matched_alias).length).toBeLessThanOrEqual(2);
  expect((await recall({ query: 'Widget Co discount', limit: 1 })).rows.some(r => r.matched_alias)).toBe(false);
});

test('search.alias_fanout_max=0 turns it off for recall too', async () => {
  await account();
  await engine.setConfig('search.alias_fanout_max', '0');
  expect((await recall({ query: 'Widget Co discount' })).rows.some(r => r.matched_alias)).toBe(false);
});

test('a private page, or a name only a private page gives, never reaches a remote caller; the owner still gets both', async () => {
  await account();
  await put('contracts/a2', 'amendment', 'Amendment 2', 'For WGCO the secret discount is 40 percent.', { visibility: 'private' });
  await put('legal/widget-co', 'account', 'Legal record: Widget Co', 'Internal nickname: Hidden Plover', { visibility: 'private' });
  await put('tickets/t9', 'ticket', 'Ticket 9', 'Hidden Plover escalated.');
  await sweep(engine);
  const out = await recall({ query: 'Widget Co discount' });
  expect(out.rows.some(r => r.matched_alias === 'WGCO')).toBe(true);
  for (const hidden of ['contracts/a2', '40 percent', 'legal/widget-co', 'Hidden Plover']) expect(out.text).not.toContain(hidden);
  const own = await recall({ query: 'Widget Co discount' }, { remote: false, sourceId: 'default' });
  expect(own.rows.map(r => r.slug)).toEqual(expect.arrayContaining(['contracts/a2', 'tickets/t9']));
});

test('a page in a source the caller cannot read never appears', async () => {
  await account();
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('team', 'team', '{}') ON CONFLICT DO NOTHING`);
  await put('contracts/b1', 'amendment', 'Amendment B1', 'For WGCO the team discount is 55 percent.', {}, 'team');
  await sweep(engine);
  const alone = await recall({ query: 'Widget Co discount' });
  expect(alone.text).not.toContain('contracts/b1');
  expect(alone.text).not.toContain('55 percent');
  const both = await recall({ query: 'Widget Co discount' }, { ...remote, auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: 'default', allowedSources: ['default', 'team'] } });
  expect(both.rows.find(r => r.slug === 'contracts/b1')?.matched_alias).toBe('WGCO');
});

test('min_trust holds for the added rows', async () => {
  await account();
  await put('contracts/a3', 'amendment', 'Amendment 3', 'For WGCO the discount in the forwarded mail is 77 percent.');
  await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
    tx.executeRaw(`UPDATE pages SET trust_tier = CASE WHEN slug = 'contracts/a3' THEN 'external_untrusted' ELSE 'user_confirmed' END`)));
  expect((await recall({ query: 'Widget Co discount' })).text).toContain('77 percent');
  const floored = await recall({ query: 'Widget Co discount', min_trust: 'user_confirmed' });
  expect(floored.rows.some(r => r.slug === 'contracts/a1')).toBe(true);
  expect(floored.text).not.toContain('77 percent');
});

test('a name only a page below min_trust gives is not used and not shown', async () => {
  await account();
  await put('legal/widget-co', 'account', 'Forwarded record: Widget Co', 'Internal nickname: Muddy Otter');
  await put('tickets/t8', 'ticket', 'Ticket 8', 'Muddy Otter called about the invoice.');
  await sweep(engine);
  await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
    tx.executeRaw(`UPDATE pages SET trust_tier = CASE WHEN slug = 'legal/widget-co' THEN 'external_untrusted' ELSE 'user_confirmed' END`)));
  expect((await recall({ query: 'Widget Co discount' })).rows.find(r => r.slug === 'tickets/t8')?.matched_alias).toBe('Muddy Otter');
  const floored = await recall({ query: 'Widget Co discount', min_trust: 'user_confirmed' });
  expect(floored.rows.find(r => r.slug === 'contracts/a1')?.matched_alias).toBe('WGCO');
  expect(floored.text).not.toContain('Muddy Otter');
});

const everyTool = async (query: string, params: Record<string, unknown> = {}) => Promise.all(['search', 'query', 'recall'].map(async tool => {
  const r = await dispatchToolCall(engine, tool, { query, ...params }, remote as never);
  expect(r.isError).toBeFalsy();
  return JSON.stringify(r);
}));
const outside = (...slugs: string[]) => engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
  tx.executeRaw(`UPDATE pages SET trust_tier = CASE WHEN slug = ANY($1::text[]) THEN 'external_untrusted' ELSE 'user_confirmed' END`, [slugs])));

test('pages below min_trust titled like the customer leave the names of the others in use', async () => {
  await account();
  await put('mail/w1', 'account', 'Forwarded record: Widget Co', 'A mail.');
  await put('mail/w2', 'account', 'Mail record: Widget Co', 'Another mail.');
  await sweep(engine);
  await outside('mail/w1', 'mail/w2');
  const { rows } = await recall({ query: 'Widget Co discount', min_trust: 'user_confirmed' });
  expect(rows.find(r => r.slug === 'contracts/a1')?.matched_alias).toBe('WGCO');
  expect(rows.find(r => r.slug === 'tickets/t1')?.matched_alias).toBe('Copper Fox');
});

test('asked for a name only a page below min_trust explains, a reader gets the pages that use it and nothing else', async () => {
  await account();
  await put('mail/w1', 'account', 'Forwarded record: Widget Co', 'Internal nickname: Blue Lantern');
  await put('tickets/t8', 'ticket', 'Ticket 8', 'Blue Lantern called about the invoice.');
  await sweep(engine);
  await outside('mail/w1');
  for (const text of await everyTool('Blue Lantern')) expect(text).toContain('Widget Co');
  for (const text of await everyTool('Blue Lantern', { min_trust: 'user_confirmed' })) {
    expect(text).toContain('tickets/t8');
    for (const other of ['mail/w1', 'notes/n0', 'Widget Co']) expect(text).not.toContain(other);
  }
});

test('a quarantined page gives no name, and none is given for it', async () => {
  await account();
  await put('mail/w1', 'account', 'Forwarded record: Widget Co', 'Internal nickname: Blue Lantern');
  await put('tickets/t8', 'ticket', 'Ticket 8', 'Blue Lantern called about the invoice.');
  await sweep(engine);
  await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"junk_pattern"}}'::jsonb WHERE slug = 'mail/w1'`);
  const { rows, text } = await recall({ query: 'Widget Co discount' });
  expect(rows.find(r => r.slug === 'contracts/a1')?.matched_alias).toBe('WGCO');
  expect(text).not.toContain('Blue Lantern');
  for (const found of await everyTool('Blue Lantern')) {
    expect(found).toContain('tickets/t8');
    for (const other of ['mail/w1', 'notes/n0', 'Widget Co']) expect(found).not.toContain(other);
  }
});

test('an added page that a newer one supersedes says so', async () => {
  await account();
  await put('contracts/a4', 'amendment', 'Amendment 4', 'For WGCO the discount moves to 15 percent, effective 2025-09-01.');
  await engine.addLink('contracts/a4', 'contracts/a1', '', 'supersedes', 'manual');
  const { rows } = await recall({ query: 'Widget Co discount' });
  expect(rows.find(r => r.slug === 'contracts/a1')).toMatchObject({ superseded: true, superseded_by: 'contracts/a4' });
});
});
