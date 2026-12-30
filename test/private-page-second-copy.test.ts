/**
 * An agent that reads a private page in one source and saves it back over MCP without naming the source must not make a
 * second page in the source its connection writes to: that copy would be open unless the mark is sent along (#295631).
 * The save is refused and names the source (`slug_in_other_source`), as the command line does for every page. Only a page
 * the caller can read itself is named, so a colleague's save works as before and tells nothing.
 * Tokens as the token service mints them, dispatched as serve --http does. PGLite, and with DATABASE_URL also Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { setOwner } from '../src/core/access/owner.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { callWithToken, mintMemberToken } from './helpers/token-caller.ts';

const PRIVATE = 'private-notes', OWNER = 'owner-example', COLLEAGUE = 'alice-example';
const page = (title: string, body: string, extra = '') => `---\ntype: note\ntitle: ${title}\n${extra}---\n\n${body}\n`;
const MARKED = 'notes/marked', UNMARKED = 'notes/unmarked', OPEN = 'notes/open-elsewhere';

for (const backend of testBackends()) describe(`[${backend}] a private page saved back without its source`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const tokens: Record<string, string> = {};

  const call = (who: string, tool: string, params: Record<string, unknown>) => callWithToken(engine, tokens[who]!, tool, params);
  const inMain = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))?.page.compiled_truth ?? null;
  const inPrivate = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: PRIVATE }))!;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ($1, $1, '{"private_to":"owner"}'), ('team', 'team', '{}')`, [PRIVATE]);
    const seed = (sourceId: string, slug: string, content: string) => dispatchToolCall(engine, 'put_page', { slug, content, source_id: sourceId }, { remote: false, sourceId })
      .then(out => { if (out.isError) throw new Error(out.content.map(part => part.text).join(' ')); });
    await seed(PRIVATE, MARKED, page('Marked', 'The marigold plan.', 'visibility: private\n'));
    await seed(PRIVATE, UNMARKED, page('Unmarked', 'Nobody marked the thistle plan.'));
    await seed('team', OPEN, page('Open', 'An open page of the team.'));
    for (const id of [OWNER, COLLEAGUE]) await engine.executeRaw('INSERT INTO access_members(id) VALUES ($1)', [id]);
    for (const [name, member, sources] of [['owner', OWNER, ['default', PRIVATE, 'team']], ['owner-private', OWNER, [PRIVATE, 'default']], ['colleague', COLLEAGUE, ['default', PRIVATE]], ['outside', COLLEAGUE, ['default']]] as const) {
      tokens[name] = await mintMemberToken(engine, name, member, sources);
    }
    await setOwner(engine, OWNER);
  }, 240_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('put_page, put_pages, capture and an upload are refused, name the source, and write nothing', async () => {
    expect((await call('owner', 'get_page', { slug: MARKED })).body).toMatchObject({ source_id: PRIVATE });
    for (const slug of [MARKED, UNMARKED]) {
      const content = page('Saved back', 'The marigold plan, changed.');
      const before = (await inPrivate(slug)).revision;
      const refusal = { error: 'invalid_params', detail: 'slug_in_other_source', message: expect.stringContaining(`lives in source ${PRIVATE}`) };
      expect(await call('owner', 'put_page', { slug, content })).toMatchObject({ isError: true, body: refusal });
      expect((await call('owner', 'capture', { slug, content })).body).toMatchObject(refusal);
      expect((await call('owner', 'begin_page_upload', { slug, mode: 'create', total_bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), request_id: randomUUID() })).body).toMatchObject(refusal);
      const batch = await call('owner', 'put_pages', { request_id: randomUUID(), pages: [{ slug, content }, { slug: `notes/beside-${slug.slice(6)}`, content }] });
      expect(batch.body.pages).toMatchObject([{ state: 'refused', error: { detail: 'slug_in_other_source' } }, { state: 'committed' }]);
      expect({ slug, main: await inMain(slug), revision: (await inPrivate(slug)).revision }).toEqual({ slug, main: null, revision: before });
    }
  }, 180_000);

  test('a renamed page saved back under its old name is refused with its real name', async () => {
    const seeded = await dispatchToolCall(engine, 'put_page', { slug: 'notes/old-name', content: page('Renamed', 'The lupin plan.', 'visibility: private\n'), source_id: PRIVATE }, { remote: false, sourceId: PRIVATE });
    expect(seeded.isError ?? false).toBe(false);
    await engine.updateSlug('notes/old-name', 'notes/new-name', { sourceId: PRIVATE });
    expect((await call('owner', 'get_page', { slug: 'notes/old-name' })).body).toMatchObject({ slug: 'notes/new-name', source_id: PRIVATE });
    const content = page('Renamed', 'The lupin plan, changed.');
    expect(await call('owner', 'put_page', { slug: 'notes/old-name', content })).toMatchObject({ isError: true, body: { detail: 'slug_in_other_source', message: expect.stringContaining(`notes/new-name lives in source ${PRIVATE}`) } });
    expect(await inMain('notes/old-name')).toBeNull();
    // A colleague learns nothing from the old name either.
    expect(await call('colleague', 'put_page', { slug: 'notes/old-name', content: page('Mine', 'My own page.') })).toMatchObject({ isError: false, body: { source_id: 'default' } });
  }, 120_000);

  test('a deleted page of that name in the main source, or a capture without a name, does not get round it', async () => {
    const slug = 'notes/once-in-main', content = page('Once', 'The clover plan, changed.');
    const seed = async (sourceId: string, params: Record<string, unknown>, tool = 'put_page') => {
      const out = await dispatchToolCall(engine, tool, params, { remote: false, sourceId });
      expect(out.isError ?? false).toBe(false);
      return JSON.parse(out.content.map(part => part.text).join('')) as { slug: string };
    };
    await seed('default', { slug, content: page('Once', 'An older open page.') });
    await seed('default', { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision }, 'delete_page');
    await seed(PRIVATE, { slug, content: page('Once', 'The clover plan.', 'visibility: private\n') });
    const deleted = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
    for (const extra of [{}, { expected_revision: deleted.revision }]) {
      expect((await call('owner', 'put_page', { slug, content, ...extra })).body).toMatchObject({ detail: 'slug_in_other_source' });
    }
    expect(await inMain(slug)).toContain('An older open page.');
    const text = 'A thought about the foxglove plan.';
    const captured = await seed(PRIVATE, { content: text }, 'capture');
    expect((await call('owner', 'capture', { content: text })).body).toMatchObject({ detail: 'slug_in_other_source' });
    expect(await inMain(captured.slug)).toBeNull();
  }, 120_000);

  test('the same save with the source named works, there and as a separate page', async () => {
    const { revision } = await inPrivate(MARKED);
    // A key saves into one source, so the owner's page there is saved with the key that writes to it.
    expect((await call('owner-private', 'put_page', { slug: MARKED, content: page('Marked', 'The marigold plan, changed.', 'visibility: private\n'), source_id: PRIVATE, expected_revision: revision })).body).toMatchObject({ source_id: PRIVATE });
    expect((await inPrivate(MARKED)).page.compiled_truth).toContain('changed');
    expect((await call('owner', 'put_page', { slug: UNMARKED, content: page('Own', 'A separate page.'), source_id: 'default' })).body).toMatchObject({ source_id: 'default' });
    // Once main has its own page, a save without a source goes to that page as before.
    const own = (await engine.readPageSnapshot(UNMARKED, { sourceId: 'default' }))!;
    expect((await call('owner', 'put_page', { slug: UNMARKED, content: page('Own', 'Changed again.'), expected_revision: own.revision })).isError).toBe(false);
    expect(await inMain(UNMARKED)).toContain('Changed again.');
  }, 120_000);

  test('a page that only some people may read, or only the owner, makes no open copy either', async () => {
    const seed = async (sourceId: string, slug: string, extra = '') => {
      const out = await dispatchToolCall(engine, 'put_page', { slug, content: page(slug, 'The yarrow plan.', extra), source_id: sourceId }, { remote: false, sourceId });
      expect(out.isError ?? false).toBe(false);
    };
    await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ('mail', 'mail', '{"owner_only":true}')`);
    await seed('team', 'notes/some-readers', `readable_by: [${OWNER}]\n`);
    await seed('team', 'closed/by-folder');
    await proposeRevision(engine, 'team', [{ id: 'closed', prefix: 'closed/', readable_by: [`member:${OWNER}`] }], { origin: 'cli', store: 'database' });
    await seed('mail', 'notes/of-the-owner');
    await seed('team', 'notes/made-from-it');
    await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
      SELECT 'pages', d.id::text, 'pages', i.id::text, 'mail' FROM pages d, pages i WHERE d.slug = 'notes/made-from-it' AND i.slug = 'notes/of-the-owner'`);
    tokens['owner-all'] = await mintMemberToken(engine, 'owner-all', OWNER, ['default', 'team', 'mail']);
    tokens['colleague-all'] = await mintMemberToken(engine, 'colleague-all', COLLEAGUE, ['default', 'team', 'mail']);
    for (const slug of ['notes/some-readers', 'closed/by-folder', 'notes/of-the-owner', 'notes/made-from-it']) {
      expect((await call('owner-all', 'get_page', { slug })).body).toMatchObject({ slug });
      expect((await call('colleague-all', 'get_page', { slug })).body).toMatchObject({ error: 'page_not_found' });
      const saved = await call('owner-all', 'put_page', { slug, content: page(slug, 'The yarrow plan, changed.') });
      expect({ slug, detail: saved.body.detail, copy: await inMain(slug) }).toEqual({ slug, detail: 'slug_in_other_source', copy: null });
      expect(JSON.stringify((await call('colleague-all', 'get_page', { slug })).body)).not.toContain('yarrow');
      // Somebody who can't read the page saves his own as before and learns nothing.
      const own = await call('colleague-all', 'put_page', { slug, content: page('Mine', 'My own page.') });
      expect(own).toMatchObject({ isError: false, body: { source_id: 'default' } });
      expect(JSON.stringify(own.body)).not.toMatch(/"(team|mail)"/);
    }
  }, 180_000);

  test('an open page in another source stops nobody', async () => {
    expect((await call('owner', 'put_page', { slug: OPEN, content: page('Open here', 'Main has its own.') })).body).toMatchObject({ source_id: 'default' });
  }, 120_000);

  test('a caller that cannot read the private page saves as before and learns nothing', async () => {
    for (const who of ['colleague', 'outside']) {
      const slug = `notes/hidden-from-${who}`;
      const seeded = await dispatchToolCall(engine, 'put_page', { slug, content: page('Hidden', 'The saffron plan.', 'visibility: private\n'), source_id: PRIVATE }, { remote: false, sourceId: PRIVATE });
      expect(seeded.isError ?? false).toBe(false);
      const saved = await call(who, 'put_page', { slug, content: page('Mine', 'My own page.') });
      expect(saved).toMatchObject({ isError: false, body: { source_id: 'default' } });
      expect(JSON.stringify(saved.body)).not.toContain(PRIVATE);
    }
  }, 120_000);
});
