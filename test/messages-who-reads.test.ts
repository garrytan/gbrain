/**
 * Who finds the saved chats: the owner's own agent in an ordinary search, over HTTP with a key that names no source, and
 * nobody else, also after the source was archived and restored. Made-up chats only. PGLite, and Postgres from test/e2e.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { restoreSource, softDeleteSource } from '../src/core/destructive-guard.ts';
import { BrainCollectorStore } from '../src/core/connectors/saving-brain.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { MessageQueue } from '../src/core/messages/queue.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { options } from './helpers/connector-fixture.ts';
import { message, onceSettled, saveInto } from './helpers/message-brain.ts';
import { plainBrain } from './helpers/plain-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

beforeAll(() => resetGateway());
afterAll(() => resetGateway());

describe.each(testBackends())('who reads saved chats (%s)', kind => {
  test('the owner’s agent finds them in an ordinary search, and another member doesn’t, also after archiving and restoring', async () => {
    await plainBrain(kind, async ({ engine }) => {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const store = new BrainCollectorStore(engine, options);
      const queue = new MessageQueue('whatsapp', ':memory:');
      const save = async (text: string) => { queue.receive([message({ text })]); return (await saveInto(store, queue)).source; };
      const source = await save('the harbor lease ends in march, canarychat');
      await importFromContent(engine, 'notes/harbor', '---\ntitle: Harbor\ntype: note\n---\nThe harbor lease is long, canarynote.\n', { sourceId: 'default' });
      const [{ slug }] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1', [source.id]) as [{ slug: string }];

      const tokens: Record<string, string> = {};
      for (const member of ['owner-example', 'bob-example']) {
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        const minted = await mintLegacyToken(engine, { name: member, scopes: ['read'], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        tokens[member] = minted.token;
      }
      await setOwner(engine, 'owner-example');

      const call = async (member: string, op: string, params: Record<string, unknown>) => {
        const auth = await provider.verifyAccessToken(tokens[member]!) as unknown as AuthInfo;
        const sourceId = auth.sourceId ?? 'default';
        const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
        const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'], ...(localFederated ? { localFederatedSourceIds: localFederated } : {}) } as never);
        return out.content.map(c => c.text).join('\n');
      };
      const seen = async (member: string) => {
        const said = [await call(member, 'search', { query: 'harbor lease', fields: 'full', limit: 50 }), await call(member, 'query', { query: 'harbor lease', expand: false, fields: 'full', limit: 50 }),
          await call(member, 'get_page', { slug }), await call(member, 'list_pages', { limit: 100 })];
        return { chat: said.map(text => text.includes('canarychat') || text.includes(slug)), note: said[0]!.includes('canarynote') };
      };
      const closed = async () => {
        expect(await seen('owner-example')).toMatchObject({ chat: [true, true, true, expect.any(Boolean)], note: true });
        const bob = await seen('bob-example');
        expect(bob.note).toBe(true);
        for (const op of ['search', 'query', 'list_pages']) expect(await call('bob-example', op, op === 'list_pages' ? { limit: 100 } : { query: 'harbor lease', fields: 'full' })).not.toMatch(new RegExp(`canarychat|${slug}`));
        expect(await call('bob-example', 'get_page', { slug })).not.toContain('canarychat');
      };
      await closed();

      // A group the owner hasn't written in is on no page, so nobody finds it, himself included.
      const lunch = (text: string, direction: 'in' | 'out') => message({ chat: 'lunch@g.us', chatName: 'Lunch', group: true, direction, text });
      const printed = (['log', 'error', 'warn', 'info'] as const).map(name => spyOn(console, name));
      queue.receive([lunch('the harbor lease costs too much, canarygroup', 'in')]);
      await saveInto(store, queue);
      expect(queue.heldCount()).toBe(1);
      for (const member of ['owner-example', 'bob-example']) for (const op of ['search', 'query', 'list_pages']) expect(await call(member, op, op === 'list_pages' ? { limit: 100 } : { query: 'canarygroup harbor lease', fields: 'full', limit: 50 })).not.toMatch(/canarygroup.*costs|costs.*canarygroup|Lunch/);
      expect(await engine.executeRaw("SELECT slug FROM pages WHERE compiled_truth LIKE '%canarygroup%' OR timeline LIKE '%canarygroup%' OR title LIKE '%Lunch%'")).toEqual([]);
      expect(JSON.stringify(printed.flatMap(spy => spy.mock.calls))).not.toMatch(/canarygroup|Lunch/);
      for (const spy of printed) spy.mockRestore();

      await onceSettled(() => softDeleteSource(engine, source.id));
      await expect(save('and it can be renewed, canarylater')).rejects.toThrow('archived');
      await onceSettled(() => restoreSource(engine, source.id));
      await save('once more');
      await closed();
      expect(await call('owner-example', 'get_page', { slug })).toContain('canarylater');
      expect(await call('bob-example', 'search', { query: 'renewed', fields: 'full' })).not.toContain('canarylater');
    });
  }, 120_000);
});
