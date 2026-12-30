import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ENTITY_IDENTITY_UNION_CONFIG_KEY, linkEntityIdentity } from '../src/core/entity-identity.ts';
import { recordRenameAlias } from '../src/core/page-state/rename-alias.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { mentionBrain, page } from './helpers/mention-brain.ts';

let engine: PGLiteEngine;
const old = 'notes/earlier';
const current = 'notes/current';
const config = { engine: 'pglite' } as const;
const local = { remote: false, sourceId: 'default', config };
const remote = { ...local, remote: true, transport: 'stdio' as const, takesHoldersAllowList: ['world'] };
const mentions = ['notes/first', 'notes/second'];
const privateNote = 'notes/private';

beforeAll(async () => {
  engine = await mentionBrain();
  for (const slug of [old, ...mentions, privateNote]) {
    await page(engine, slug, 'note', slug, 'Example text.', {
      frontmatter: slug === privateNote ? { visibility: 'private' } : {},
    });
  }
  for (const slug of [...mentions, privateNote]) await engine.addLink(slug, old, 'Reference', 'mentions', 'manual');
  await engine.addLink(old, mentions[0], 'Source', 'cites', 'manual');
  await engine.updateSlug(old, current, { sourceId: 'default' });
  await engine.updateSlug(privateNote, 'notes/restricted', { sourceId: 'default' });
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second', 'Second')");
  await page(engine, current, 'note', 'Other page', 'Separate source.', { sourceId: 'second' });
  await engine.addLink(mentions[0], current, 'Unrelated', 'mentions', 'manual', undefined, undefined,
    { fromSourceId: 'default', toSourceId: 'second' });
}, 120_000);

afterAll(async () => { await engine?.disconnect(); }, 60_000);

async function call(tool: string, slug: string, opts: DispatchOpts, args: Record<string, unknown> = {}) {
  const result = await dispatchToolCall(engine, tool, { slug, ...args }, opts);
  expect(result.isError, result.content[0].text).toBeFalsy();
  return JSON.parse(result.content[0].text);
}

for (const caller of [local, remote]) {
  test(`link listings follow the renamed page (${caller.remote ? 'remote' : 'local'})`, async () => {
    const refs = caller.remote ? mentions : [...mentions, 'notes/restricted'];
    const rows = await call('get_backlinks', current, caller);
    expect(rows.map((row: { from_slug: string }) => row.from_slug)).toEqual(refs);
    expect(await call('get_backlinks', old, caller)).toEqual(rows);
    const grouped = await call('get_backlinks', current, caller, { group: 'page', type: 'note' });
    expect(grouped.total).toBe(refs.length);
    expect(await call('get_backlinks', old, caller, { group: 'page', type: 'note' })).toEqual(grouped);
    const outgoing = await call('get_links', current, caller);
    expect(outgoing).toHaveLength(1);
    expect(await call('get_links', old, caller)).toEqual(outgoing);
  });
}

test('an alias cursor continues in its owning source inside a wider grant', async () => {
  const caller = { ...remote, auth: { token: '', clientId: 'test', scopes: ['read'], allowedSources: ['default', 'second'] } };
  const first = await call('get_backlinks', old, caller, { limit: 1 });
  expect(first).toHaveLength(1);
  expect(first[0].from_slug).toBe(mentions[0]);
  expect(typeof first[0].next_cursor).toBe('string');
  const second = await call('get_backlinks', old, caller, { limit: 1, cursor: first[0].next_cursor });
  expect(second).toHaveLength(1);
  expect(second[0]).toMatchObject({ from_slug: mentions[1], to_source_id: 'default' });
  expect(second[0].next_cursor).toBeUndefined();
  const grouped = await call('get_backlinks', old, caller, { group: 'page' });
  expect(grouped.rows.map((row: { slug: string }) => row.slug).sort()).toEqual(mentions);
  expect(await call('get_backlinks', old, caller, { source_id: 'second' })).toEqual([]);
});

test('an exact page wins and hidden or missing targets keep their empty listings', async () => {
  const held = 'notes/occupied';
  await page(engine, held, 'note', 'Occupied', 'No edges.');
  await recordRenameAlias(engine, 'default', held, current);
  expect(await call('get_links', privateNote, local)).toHaveLength(1);
  for (const slug of [held, privateNote, 'notes/absent']) {
    expect(await call('get_links', slug, remote)).toEqual([]);
    expect(await call('get_backlinks', slug, remote)).toEqual([]);
    expect((await call('get_backlinks', slug, remote, { group: 'page' })).total).toBe(0);
  }
  await engine.softDeletePage(held, { sourceId: 'default' });
  expect(await call('get_backlinks', held, remote)).toEqual(await call('get_backlinks', current, remote));
});

test('pinning the alias target keeps co-member links in an all-source listing', async () => {
  const member = 'notes/related';
  await page(engine, member, 'note', 'Related', 'Another source.', { sourceId: 'second' });
  await engine.addLink(member, mentions[1], 'Source', 'cites', 'manual', undefined, undefined,
    { fromSourceId: 'second', toSourceId: 'default' });
  await linkEntityIdentity(engine, { entityId: 'thing/shared', slug: current, sourceId: 'default' });
  await linkEntityIdentity(engine, { entityId: 'thing/shared', slug: member, sourceId: 'second' });
  await engine.setConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY, 'true');
  const direct = await call('get_links', current, local, { all_sources: true });
  expect(direct.map((row: { from_slug: string }) => row.from_slug)).toEqual([current, member]);
  expect(await call('get_links', old, local, { all_sources: true })).toEqual(direct);
});
