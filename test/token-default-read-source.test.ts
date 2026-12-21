/**
 * The per-token default read scope (`access_tokens.default_read`).
 *
 * 1. Protects: a token granted several sources and set to `write-source` reads
 *    its write source when a call names no source, and still reads any granted
 *    source it names.
 * 2. Fails when: an unnamed read spans the grant, a named read or `__all__` is
 *    narrowed, the setting admits a source outside the grant, it survives
 *    `granted-sources`, a token without it changes, or the two HTTP verifiers
 *    disagree.
 * 3. Real seams: tokens minted and rescoped through the grant code, verified by
 *    the serve --http verifier and by the bearer transport, dispatched through
 *    MCP dispatch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import { defaultReadAuth } from '../src/core/grants/model.ts';
import { federatedSearchScope, grantedSearchScope } from '../src/core/ops/context.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCES = ['dr-notes', 'dr-mail', 'dr-chat'] as const;
const OUTSIDE = 'dr-outside';
const NAME = 'agent-example';

let engine: BrainEngine;
let home: string;
let token: string;

const rescope = (...args: string[]) => rescopeLegacyToken(engine, parseRescopeTokenArgs([NAME, ...args]));
const verify = async () => await new GBrainOAuthProvider({
  sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
}).verifyAccessToken(token) as unknown as AuthInfo;

/** The sources whose page a `list_pages` call returns, or the refusal text. */
async function listed(params: Record<string, unknown> = {}): Promise<string[] | string> {
  const auth = await verify();
  const out = await dispatchToolCall(engine, 'list_pages', params, {
    remote: true, transport: 'http', auth, sourceId: auth.sourceId, takesHoldersAllowList: ['world'],
  });
  const text = out.content.map(c => (c as { text?: string }).text ?? '').join('\n');
  if (out.isError) return text;
  return [...SOURCES, OUTSIDE].filter(s => text.includes(`page-in-${s}`));
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-default-read-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const id of [...SOURCES, OUTSIDE]) {
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
    await engine.putPage(`notes/page-in-${id}`, { type: 'note', title: `Page in ${id}`, compiled_truth: 'acme-example renewal', timeline: '' }, { sourceId: id });
  }
  token = (await mintLegacyToken(engine, { name: NAME, takesHolders: ['world'], scopes: ['read', 'write'] })).token;
  await rescope('--sources', SOURCES.join(','));
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('token default read scope', () => {
  test('a token without the setting keeps reading its whole grant', async () => {
    expect((await verify()).defaultReadSourceId).toBeUndefined();
    expect(await listed()).toEqual([...SOURCES]);
  });

  test('write-source: unnamed reads stay in the write source, named reads reach the grant', async () => {
    const result = await rescope('--default-read', 'write-source');
    expect(result.after.defaultRead).toBe('write_source');
    expect(result.after.sources).toEqual([...SOURCES]);
    expect(await listed()).toEqual(['dr-notes']);
    expect(await listed({ source_id: 'dr-mail' })).toEqual(['dr-mail']);
    expect(await listed({ source_ids: ['dr-mail', 'dr-chat'] })).toEqual(['dr-mail', 'dr-chat']);
    expect(await listed({ source_id: '__all__' })).toEqual([...SOURCES]);
  });

  test('it never admits a source outside the grant', async () => {
    expect(await listed({ source_id: OUTSIDE })).toContain('permission_denied');
    const ctx = { remote: true, sourceId: OUTSIDE, auth: { allowedSources: ['dr-notes', 'dr-mail'], defaultReadSourceId: OUTSIDE } } as unknown as OperationContext;
    expect(federatedSearchScope(ctx)).toEqual({ sourceIds: ['dr-notes', 'dr-mail'] });
  });

  test('ops whose callers cannot name a source see the whole grant', async () => {
    const auth = await verify();
    const ctx = { engine, remote: true, sourceId: auth.sourceId, auth } as unknown as OperationContext;
    expect(federatedSearchScope(ctx)).toEqual({ sourceId: 'dr-notes' });
    expect(grantedSearchScope(ctx)).toEqual({ sourceIds: [...SOURCES] });
  });

  test('unnamed link reads keep the whole grant', async () => {
    for (const id of ['dr-notes', 'dr-mail']) {
      await engine.putPage('notes/link-target', { type: 'note', title: 'Link target', compiled_truth: 'x', timeline: '' }, { sourceId: id });
      await engine.addLink(`notes/page-in-${id}`, 'notes/link-target', '', 'mentions', 'manual', undefined, undefined, { fromSourceId: id, toSourceId: id });
    }
    const auth = await verify();
    const out = await dispatchToolCall(engine, 'get_backlinks', { slug: 'notes/link-target' }, {
      remote: true, transport: 'http', auth, sourceId: auth.sourceId, takesHoldersAllowList: ['world'],
    });
    const text = out.content.map(c => (c as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('page-in-dr-notes');
    expect(text).toContain('page-in-dr-mail');
  });

  test('a single-source grant carries the default, so shared reads added to it are narrowed too', () => {
    expect(defaultReadAuth({ sources: { kind: 'scalar', writeSource: 'dr-notes' }, defaultRead: 'write_source' })).toEqual({ defaultReadSourceId: 'dr-notes' });
    const ctx = { remote: true, sourceId: 'dr-notes', auth: { allowedSources: ['dr-notes', 'dr-mail'], defaultReadSourceId: 'dr-notes' } } as unknown as OperationContext;
    expect(federatedSearchScope(ctx)).toEqual({ sourceId: 'dr-notes' });
  });

  test('the bearer HTTP transport applies the same default', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const server = await startHttpTransport({ port: 0, engine });
      try {
        const call = async (args: Record<string, unknown>) => {
          const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_pages', arguments: args } }),
          });
          const text = await res.text();
          return SOURCES.filter(s => text.includes(`page-in-${s}`));
        };
        expect(await call({})).toEqual(['dr-notes']);
        expect(await call({ source_id: 'dr-mail' })).toEqual(['dr-mail']);
      } finally {
        await server.stop(true);
      }
    });
  });

  test('a later source edit keeps the setting and follows the new write source', async () => {
    await rescope('--sources', 'dr-mail,dr-notes');
    expect(await listed()).toEqual(['dr-mail']);
    await rescope('--sources', SOURCES.join(','));
  });

  test('granted-sources turns it off', async () => {
    await rescope('--default-read', 'granted-sources');
    expect(await listed()).toEqual([...SOURCES]);
  });

  test('refuses a token with no source list, and an unknown value', async () => {
    await mintLegacyToken(engine, { name: 'no-list-example', takesHolders: ['world'], scopes: ['read'] });
    await expect(rescopeLegacyToken(engine, parseRescopeTokenArgs(['no-list-example', '--default-read', 'write-source']))).rejects.toThrow('has no source list');
    expect(() => parseRescopeTokenArgs([NAME, '--default-read', 'mail'])).toThrow('--default-read must be write-source or granted-sources');
  });
});
