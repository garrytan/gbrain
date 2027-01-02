/**
 * A member's key may add readers to a page and take itself out; it takes nobody else out.
 *
 * 1. Protects: a remote member write that drops a named reader, or names readers on a page that named none, is refused and the
 *    others go on reading. The brain owner's key, and a member in a source bound to that member, take readers away as before.
 * 2. Fails when: someone else loses a page through a member's put_page, or one of the allowed changes is refused.
 * 3. Real tokens, dispatched as serve --http does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { mintMemberToken } from './helpers/token-caller.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const MEMBERS = ['alice-example', 'bob-example', 'charlie-example'] as const;
const page = (readers?: string, body = 'How we do it.') => `---\ntitle: Method\ntype: note\n${readers === undefined ? '' : `readable_by: [${readers}]\n`}---\n${body}\n`;

for (const backend of testBackends()) describe(`[${backend}] readers stay`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const home = emptyHome(), tokens: Record<string, string> = {};
  const call = async (who: string, tool: string, params: Record<string, unknown>, onBehalfOf?: string) => {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'],
      ...(onBehalfOf ? { onBehalfOf: { header: onBehalfOf } } : {}) });
    return { isError: out.isError === true, body: JSON.parse(out.content[0]!.text) as Record<string, any> }; // a notice may follow
  };
  const seed = (slug: string, content: string, sourceId = 'team') => importFromContent(engine, slug, content, { sourceId, noEmbed: true });
  const readers = async (slug: string, source_id = 'team') => {
    const out = [];
    for (const who of MEMBERS) if (!(await call(who, 'get_page', { slug, source_id })).isError) out.push(who.split('-')[0]);
    return out;
  };
  const put = async (who: string, slug: string, content: string, source_id = 'team') => {
    const seen = await call(who, 'get_page', { slug, source_id });
    return call(who, 'put_page', { slug, source_id, content, request_id: randomUUID(), wait_ms: 30_000, ...(seen.isError ? {} : { expected_revision: seen.body.revision }) });
  };

  beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    for (const id of ['team', 'bobs']) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}'::jsonb)`, [id]);
    for (const id of MEMBERS) await addMember(engine, id);
    await addGroup(engine, 'staff', ['bob-example', 'charlie-example']);
    for (const id of MEMBERS) tokens[id] = await mintMemberToken(engine, id, id, ['team', 'bobs']);
    const bot = await mintLegacyToken(engine, { name: 'bot', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['team'] });
    await bindCredential(engine, { kind: 'token', id: bot.id }, { mayActFor: ['guest', 'member:bob-example'] });
    tokens.bot = bot.token;
    tokens['bob-at-home'] = await mintMemberToken(engine, 'bob-at-home', 'bob-example', ['bobs']);
  }), 120_000);
  afterAll(() => close?.());

  test('a member takes no other reader away', () => withEnv({ GBRAIN_HOME: home }, async () => {
    await seed('notes/named', page('alice-example, group:staff')); await seed('notes/open', page());
    for (const [slug, attempts] of [['notes/named', ['bob-example', 'group:staff', 'alice-example, bob-example']], ['notes/open', ['bob-example', 'alice-example, bob-example, charlie-example']]] as const) {
      for (const to of attempts) {
        const out = await put('bob-example', slug, page(to));
        expect([slug, to, out.isError, out.body.code]).toEqual([slug, to, true, 'readable_by_invalid']);
        expect(out.body.message).toContain('Only the owner can take readers away: ask');
      }
      expect(await readers(slug)).toEqual(['alice', 'bob', 'charlie']);
    }
    expect((await put('bob-example', 'notes/open', page(undefined, 'Better.'))).isError).toBe(false);
    expect((await put('bob-example', 'notes/named', page('alice-example, group:staff', 'Better.'))).isError).toBe(false);
  }), 120_000);

  test('a member who deletes a page takes no other reader away by writing it anew under its name', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const anew = async (who: string, slug: string, content: string) => {
      const live = await call(who, 'get_page', { slug, source_id: 'team' });
      const out = await call(who, 'delete_page', { slug, source_id: 'team', expected_revision: live.body.revision, request_id: randomUUID() });
      expect([out.isError, out.body.message]).toEqual([false, undefined]);
      const gone = await call(who, 'get_page', { slug, source_id: 'team', include_deleted: true });
      return call(who, 'put_page', { slug, source_id: 'team', content, request_id: randomUUID(), wait_ms: 30_000, expected_revision: gone.body.revision });
    };
    await seed('notes/shared-draft', page('alice-example, group:staff'));
    for (const content of [page('bob-example'), page('alice-example, group:staff').replace('type: note', 'type: note\nvisibility: private')]) {
      expect((await anew('bob-example', 'notes/shared-draft', content)).body.code).toBe('readable_by_invalid');
      const gone = await call('alice-example', 'get_page', { slug: 'notes/shared-draft', source_id: 'team', include_deleted: true });
      const restored = await call('alice-example', 'restore_page', { slug: 'notes/shared-draft', source_id: 'team', expected_revision: gone.body.revision, request_id: randomUUID() });
      expect([restored.isError, restored.body.message]).toEqual([false, undefined]);
      expect(await readers('notes/shared-draft')).toEqual(['alice', 'bob', 'charlie']);
    }
    expect((await anew('bob-example', 'notes/shared-draft', page('alice-example, group:staff', 'Better.'))).isError).toBe(false);
    expect(await readers('notes/shared-draft')).toEqual(['alice', 'bob', 'charlie']);
    await seed('notes/open-draft', page());
    expect((await anew('bob-example', 'notes/open-draft', page())).isError).toBe(false);
    await seed('notes/own-draft', page('bob-example'));
    expect((await anew('bob-example', 'notes/own-draft', page('bob-example', 'Better.'))).isError).toBe(false);
  }), 120_000);

  test('a member adds readers, takes itself out, and names the readers of a page it makes', () => withEnv({ GBRAIN_HOME: home }, async () => {
    expect((await put('alice-example', 'notes/new', page('alice-example'))).isError).toBe(false);
    expect(await readers('notes/new')).toEqual(['alice']);
    expect((await put('alice-example', 'notes/new', page('alice-example, bob-example, group:staff'))).isError).toBe(false);
    expect((await put('bob-example', 'notes/new', page('alice-example, group:staff'))).isError).toBe(false);
    expect(await readers('notes/new')).toEqual(['alice', 'bob', 'charlie']);
  }), 120_000);

  test('the brain owner, and a member in its own source, take readers away', () => withEnv({ GBRAIN_HOME: home }, async () => {
    await seed('notes/mine', page('bob-example, charlie-example'), 'bobs'); await seed('notes/owned', page('alice-example, group:staff'));
    await bindMemberSource(engine, 'bob-example', 'bobs');
    expect((await put('bob-at-home', 'notes/mine', page('bob-example'), 'bobs')).isError).toBe(false);
    expect((await put('alice-example', 'notes/owned', page('alice-example'))).body.code).toBe('readable_by_invalid');
    await engine.setConfig('access.owner_member', 'alice-example');
    try {
      expect((await put('alice-example', 'notes/owned', page('alice-example'))).isError).toBe(false);
      expect(await readers('notes/owned')).toEqual(['alice']);
    } finally { await engine.setConfig('access.owner_member', ''); }
  }), 120_000);

  test('a member makes no page private that others read', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const hidden = (readers?: string) => page(readers).replace('type: note', 'type: note\nvisibility: private');
    await seed('notes/shared', page()); await seed('notes/listed', page('alice-example, group:staff'));
    for (const [slug, content] of [['notes/shared', hidden()], ['notes/listed', hidden('alice-example, group:staff')]] as const) {
      expect((await put('bob-example', slug, content)).body.code).toBe('readable_by_invalid');
      expect(await readers(slug)).toEqual(['alice', 'bob', 'charlie']);
    }
    expect((await put('bob-example', 'notes/secret', hidden())).isError).toBe(false);
  }), 60_000);

  test('a type that is private by itself takes the others away too', () => withEnv({ GBRAIN_HOME: home }, async () => {
    await seed('notes/typed', page());
    for (const type of ['question', 'atom', 'concept\nsynthesized_by: manual']) {
      expect([type, (await put('bob-example', 'notes/typed', page().replace('type: note', `type: ${type}`))).body.code]).toEqual([type, 'readable_by_invalid']);
      expect(await readers('notes/typed')).toEqual(['alice', 'bob', 'charlie']);
    }
  }), 60_000);

  test('a shared agent that acts for a guest or a member makes no page private that others read', () => withEnv({ GBRAIN_HOME: home }, async () => {
    await seed('notes/lobby', page());
    for (const who of ['guest', 'member:bob-example']) {
      const { revision } = (await call('alice-example', 'get_page', { slug: 'notes/lobby', source_id: 'team' })).body;
      const out = await call('bot', 'put_page', { slug: 'notes/lobby', source_id: 'team', content: page().replace('type: note', 'type: note\nvisibility: private'), request_id: randomUUID(), wait_ms: 30_000, expected_revision: revision }, who);
      expect([who, out.body.code]).toEqual([who, 'readable_by_invalid']);
      expect(await readers('notes/lobby')).toEqual(['alice', 'bob', 'charlie']);
    }
  }), 60_000);
});
