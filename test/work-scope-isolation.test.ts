/**
 * A client or token granted any work_* scope can never reach memory, whatever else it was granted and
 * however its token was asked for. Every case goes through the complete `gbrain serve --http` app.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { rescopeClientGrant } from '../src/core/grants/service.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { authorizeAsOwner, TEST_PKCE_CHALLENGE, TEST_PKCE_VERIFIER } from './helpers/oauth.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const MARK = 'zanzibar-lighthouse-7731';
const CALLBACK = 'http://127.0.0.1:8989/oauth/callback';
const MIXES = ['read work_read', 'read write work_claim', 'admin work_verify', 'read write admin work_report'];

for (const kind of testBackends()) {
  describe(`work scopes never reach memory over HTTP (${kind}, repo-less)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let provider: GBrainOAuthProvider;
    let server: Server;
    let base: string;
    let n = 0;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: `Alice Example keeps the ${MARK} note.`, timeline: '', frontmatter: {} } as never);
      provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const app = express();
      await buildServeHttpApp(app, engine, { port: 0, tokenTtl: 3600, enableDcr: false, surface: 'full' } as never);
      server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }, 120_000);
    afterAll(async () => {
      server?.closeAllConnections();
      await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
      await close?.();
    }, 60_000);

    const register = (scopes: string, grants = ['client_credentials']) =>
      provider.registerClientManual(`client-${++n}`, grants, scopes, grants.includes('authorization_code') ? [CALLBACK] : []) as Promise<{ clientId: string; clientSecret: string }>;
    async function askToken(client: { clientId: string; clientSecret: string }, fields: Record<string, string>) {
      const res = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...fields }) });
      return { status: res.status, ...await res.json() as { access_token?: string; refresh_token?: string; scope?: string; error?: string } };
    }
    async function signIn(scopes: string, approved: string[]) {
      const client = await register(scopes, ['authorization_code', 'refresh_token']);
      const info = (await provider.clientsStore.getClient(client.clientId))!;
      let redirect = '';
      await authorizeAsOwner(provider, info, { codeChallenge: TEST_PKCE_CHALLENGE, redirectUri: CALLBACK, scopes: approved }, { redirect: (u: string) => { redirect = u; } } as never);
      return { client, code: new URL(redirect).searchParams.get('code')! };
    }
    const exchange = (client: { clientId: string; clientSecret: string }, code: string) =>
      askToken(client, { grant_type: 'authorization_code', code, code_verifier: TEST_PKCE_VERIFIER, redirect_uri: CALLBACK });
    async function mcp(token: string, method: string, params: unknown) {
      const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return res.text();
    }
    /** What this token gets out of, or puts into, memory. */
    async function reach(token: string) {
      const page = await mcp(token, 'tools/call', { name: 'get_page', arguments: { slug: 'people/alice-example' } });
      const pages = await mcp(token, 'tools/call', { name: 'list_pages', arguments: {} });
      const listed = await mcp(token, 'tools/list', {});
      const ingest = await fetch(`${base}/ingest`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'text/markdown' }, body: `# Note ${++n}\n\nexample` });
      return { page: page.includes(MARK), pages: pages.includes('people/alice-example'), lists: /"name":"(get_page|put_page|list_pages)"/.test(listed), ingest: ingest.status };
    }
    const NOTHING = { page: false, pages: false, lists: false, ingest: 403 };
    const FULL = { page: true, pages: true, lists: true, ingest: 202 };
    async function expectNoMemory(answer: { access_token?: string; refresh_token?: string }) {
      if (answer.access_token) expect(await reach(answer.access_token)).toEqual(NOTHING);
    }

    for (const scopes of MIXES) {
      const memory = scopes.split(' ').filter(s => !s.startsWith('work_')).join(' ');
      const work = scopes.split(' ').filter(s => s.startsWith('work_')).join(' ');

      test(`client credentials: a "${scopes}" client asking only for "${memory}" gets no token`, async () => {
        const answer = await askToken(await register(scopes), { grant_type: 'client_credentials', scope: memory });
        await expectNoMemory(answer);
        expect({ status: answer.status, error: answer.error, token: answer.access_token }).toEqual({ status: 400, error: 'invalid_scope', token: undefined });
      });

      test(`client credentials: a "${scopes}" client asking for everything gets only its work scope`, async () => {
        const answer = await askToken(await register(scopes), { grant_type: 'client_credentials' });
        await expectNoMemory(answer);
        expect(answer.scope).toBe(work);
      });

      test(`refresh: a "${scopes}" sign-in cannot be narrowed to "${memory}"`, async () => {
        const { client, code } = await signIn(scopes, scopes.split(' '));
        const first = await exchange(client, code);
        await expectNoMemory(first);
        const narrowed = await askToken(client, { grant_type: 'refresh_token', refresh_token: first.refresh_token!, scope: memory });
        await expectNoMemory(narrowed);
        expect({ status: narrowed.status, token: narrowed.access_token }).toEqual({ status: 400, token: undefined });
        const again = await askToken(client, { grant_type: 'refresh_token', refresh_token: first.refresh_token! });
        expect(again.scope).toBe(work);
        await expectNoMemory(again);
      });

      test(`sign-in: a "${scopes}" client asking to be approved only for "${memory}" gets no token`, async () => {
        const { client, code } = await signIn(scopes, memory.split(' '));
        const answer = await exchange(client, code);
        await expectNoMemory(answer);
        expect(answer.access_token).toBeUndefined();
      });

      test(`legacy token holding "${scopes}"`, async () => {
        const { token } = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: scopes.split(' '), takesHolders: ['world'] });
        expect(await reach(token)).toEqual(NOTHING);
      });
    }

    test('adding a work scope to a client cuts off the tokens, codes and refreshes it already had', async () => {
      const machine = await register('read write');
      const issued = await askToken(machine, { grant_type: 'client_credentials' });
      expect(await reach(issued.access_token!)).toEqual(FULL);
      const { client, code } = await signIn('read write', ['read', 'write']);
      const signedIn = await exchange(client, code);
      expect(await reach(signedIn.access_token!)).toEqual(FULL);

      for (const id of [machine.clientId, client.clientId]) await rescopeClientGrant(engine, id, { scopes: ['read', 'write', 'work_claim'] }, { actor: 'operator:cli' });

      expect(await reach(issued.access_token!)).toEqual(NOTHING);
      expect(await reach(signedIn.access_token!)).toEqual(NOTHING);
      const refreshed = await askToken(client, { grant_type: 'refresh_token', refresh_token: signedIn.refresh_token! });
      await expectNoMemory(refreshed);
      expect(refreshed.access_token).toBeUndefined();
    });

    test('a narrowed token stored before this rule existed reaches nothing', async () => {
      const client = await register('read write work_report');
      const issued = await askToken(client, { grant_type: 'client_credentials' });
      await engine.executeRaw(`UPDATE oauth_tokens SET scopes = '{read,write}' WHERE client_id = $1`, [client.clientId]);
      expect(await reach(issued.access_token!)).toEqual(NOTHING);
    });

    test('a client without a work scope still narrows, refreshes and reaches memory as before', async () => {
      const client = await register('read write');
      const whole = await askToken(client, { grant_type: 'client_credentials' });
      expect(whole.scope).toBe('read write');
      expect(await reach(whole.access_token!)).toEqual(FULL);
      const narrowed = await askToken(client, { grant_type: 'client_credentials', scope: 'read' });
      expect(narrowed.scope).toBe('read');
      expect(await reach(narrowed.access_token!)).toEqual({ ...FULL, ingest: 403 });
      const outside = await askToken(client, { grant_type: 'client_credentials', scope: 'sources_admin' });
      expect({ status: outside.status, scope: outside.scope }).toEqual({ status: 200, scope: '' });

      const s = await signIn('read write', ['read', 'write']);
      const first = await exchange(s.client, s.code);
      const refreshed = await askToken(s.client, { grant_type: 'refresh_token', refresh_token: first.refresh_token!, scope: 'read' });
      expect(refreshed.scope).toBe('read');
      expect(await reach(refreshed.access_token!)).toEqual({ ...FULL, ingest: 403 });

      const { token } = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: ['read', 'write'], takesHolders: ['world'] });
      expect(await reach(token)).toEqual(FULL);
    });
  });
}
