/**
 * A client or token granted any work_* scope can never reach memory, whatever else it was granted and
 * however its token was asked for. Every case goes through the complete `gbrain serve --http` app.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provisionHarnessGrant, type ProvisionGrantInput } from '../src/commands/mcp-provision.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import { mutateClientLifecycle } from '../src/core/grants/lifecycle.ts';
import { readClientGrant, rescopeClientGrant, resolveGrantProfile, type GrantPatch } from '../src/core/grants/service.ts';
import { deliveryPath } from '../src/core/harness/delivery.ts';
import { MIGRATIONS, runMigrations } from '../src/core/migrate.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { operations } from '../src/core/operations.ts';
import { isCallable } from '../src/core/ops/callable.ts';
import { opAllowedForBoundClient } from '../src/core/ops/context.ts';
import type { AuthInfo, Operation } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isWorkOperation } from '../src/core/scope.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { drainWakes } from '../src/core/wakeshift/drain.ts';
import { WRITE_SETTLED } from '../src/core/wakeshift/events.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { authorizeAsOwner, TEST_PKCE_CHALLENGE, TEST_PKCE_VERIFIER } from './helpers/oauth.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { envForFile, withEnv } from './helpers/with-env.ts';

const MARK = 'zanzibar-lighthouse-7731';
const IDENTITY = 'Example Works deployment 4417';
const CALLBACK = 'http://127.0.0.1:8989/oauth/callback';
const MIXES = ['read work_read', 'read write work_claim', 'admin work_verify', 'read write admin work_report'];

envForFile({ GBRAIN_MCP_INSTRUCTIONS: IDENTITY, GBRAIN_OAUTH_TOKEN_RATE_LIMIT_MAX: '500' });

for (const kind of testBackends()) {
  describe(`work scopes never reach memory over HTTP (${kind}, repo-less)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let provider: GBrainOAuthProvider;
    let server: Server;
    let base: string;
    let bearerServer: Awaited<ReturnType<typeof startHttpTransport>>;
    let bearerBase: string;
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
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('board-example', 'Board Example', '{"federated": true}'::jsonb) ON CONFLICT DO NOTHING`);
      bearerServer = await startHttpTransport({ port: 0, engine, surface: 'full' } as never);
      bearerBase = `http://127.0.0.1:${bearerServer.port}`;
    }, 120_000);
    afterAll(async () => {
      bearerServer?.stop(true);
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
    async function mcp(token: string, method: string, params: unknown, at = base) {
      const res = await fetch(`${at}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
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
    const REVOKED = { ...NOTHING, ingest: 401 };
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

      expect(await reach(issued.access_token!)).toEqual(REVOKED);
      expect(await reach(signedIn.access_token!)).toEqual(REVOKED);
      const refreshed = await askToken(client, { grant_type: 'refresh_token', refresh_token: signedIn.refresh_token! });
      await expectNoMemory(refreshed);
      expect(refreshed.access_token).toBeUndefined();
    });

    test('moving a client between memory and work, either way, removes every token and code it held', async () => {
      const held = async (id: string) => (await engine.executeRaw<{ n: number }>(`SELECT ((SELECT count(*) FROM oauth_tokens WHERE client_id = $1) + (SELECT count(*) FROM oauth_codes WHERE client_id = $1)
        + (SELECT count(*) FROM oauth_refresh_rotations WHERE client_id = $1))::int AS n`, [id]))[0]!.n;
      for (const [from, to] of [['read write', 'work_read'], ['work_read', 'read write'], ['work_read', 'read write admin']] as const) {
        const { client, code } = await signIn(from, from.split(' '));
        const first = await exchange(client, code);
        const second = await askToken(client, { grant_type: 'refresh_token', refresh_token: first.refresh_token! });
        expect(await held(client.clientId)).toBeGreaterThan(3);
        await rescopeClientGrant(engine, client.clientId, { scopes: to.split(' ') }, { actor: 'operator:cli' });
        expect(await held(client.clientId)).toBe(0);
        for (const token of [first, second]) {
          expect(await reach(token.access_token!)).toEqual(REVOKED);
          expect((await askToken(client, { grant_type: 'refresh_token', refresh_token: token.refresh_token! })).access_token).toBeUndefined();
        }
      }
    });

    describe('what limited a client on memory still limits it after a move to work and back', () => {
      const WORK: GrantPatch = { scopes: ['work_read'] };
      const MEMORY: GrantPatch = { scopes: ['read', 'write'], sourceId: 'default', federatedRead: ['default'] };
      const change = (id: string, patch: GrantPatch, dryRun = false) => rescopeClientGrant(engine, id, patch, { actor: 'operator:cli', dryRun });
      const paths = async (id: string) => (await readClientGrant(engine, id)).boundSlugPrefixes;
      const applyProfile = (clientId: string, profile: 'memory-writer' | 'coding-agent', more: { sourceId?: string } = { sourceId: 'default' }) => provisionHarnessGrant(engine,
        { name: 'example-agent', harness: 'claude-code', url: 'http://127.0.0.1:8787/mcp', clientId, profile, patch: { federatedRead: ['default'] }, ...more }, 'operator:cli');
      const dropNewestRecord = (id: string) => engine.executeRaw(`DELETE FROM oauth_grant_audit WHERE id = (SELECT max(id) FROM oauth_grant_audit WHERE client_id = $1)`, [id]);
      async function limited(patch: GrantPatch = { boundSlugPrefixes: ['people/'] }) {
        const client = await register('read write');
        await change(client.clientId, patch);
        return client;
      }

      test('it can write only inside its paths, before and after', async () => {
        const client = await limited();
        const writes = async () => {
          const token = (await askToken(client, { grant_type: 'client_credentials' })).access_token!;
          const write = async (slug: string) => !(await mcp(token, 'tools/call', { name: 'put_page', arguments: { slug, content: '---\ntype: note\ntitle: Limit check\n---\n\nLimit check.' } })).includes('"isError":true');
          return { inside: await write(`people/limit-${++n}`), outside: await write(`companies/limit-${++n}`) };
        };
        expect(await writes()).toEqual({ inside: true, outside: false });
        await change(client.clientId, WORK);
        expect(await paths(client.clientId)).toBeNull();
        await change(client.clientId, { scopes: ['work_read', 'work_claim'] });
        expect((await change(client.clientId, MEMORY, true)).after.boundSlugPrefixes).toEqual(['people/']);
        await change(client.clientId, MEMORY);
        expect(await writes()).toEqual({ inside: true, outside: false });
      });

      for (const list of [[], ['search']]) {
        test(`asking for shared skills on the way to work adds nothing to ${list.length ? 'its list of operations' : 'an empty list'}`, async () => {
          const client = await limited({ allowedOperations: list });
          const listsSkills = async () => !/"isError":true|"error":/.test(await mcp((await askToken(client, { grant_type: 'client_credentials' })).access_token!, 'tools/call', { name: 'list_skills', arguments: {} }));
          expect(await listsSkills()).toBe(false);
          const res = await provisionHarnessGrant(engine, { name: 'example-agent', harness: 'claude-code', url: 'http://127.0.0.1:8787/mcp', clientId: client.clientId, sourceId: 'default', sharedSkills: 'follow', patch: WORK }, 'operator:cli');
          expect(res.grant.allowedOperations).toEqual(list.length ? null : []);
          await change(client.clientId, MEMORY);
          expect((await readClientGrant(engine, client.clientId)).allowedOperations).toEqual(list);
          expect(await listsSkills()).toBe(false);
        });
      }

      test('its delegation limits and its other brain come back too', async () => {
        const limits = { boundSlugPrefixes: ['people/'], boundTools: ['search'], boundSourceId: 'default', boundBrainId: 'other-brain', delegatedSlugPrefixes: ['people/drafts/'], delegatedNamespace: 'prefixes' } as const;
        const client = await limited(structuredClone(limits) as unknown as GrantPatch);
        await change(client.clientId, WORK);
        await expect(change(client.clientId, { ...MEMORY, scopes: ['read', 'write', 'agent'] })).rejects.toThrow('delegated_brain_unavailable');
        await change(client.clientId, MEMORY);
        expect(await readClientGrant(engine, client.clientId)).toMatchObject(limits);
      });

      test('a profile applied on the way back keeps them, and its operations fit them', async () => {
        const limits = { boundSlugPrefixes: ['people/'], boundBrainId: 'other-brain', delegatedSlugPrefixes: ['people/drafts/'], delegatedNamespace: 'prefixes' } as const;
        const client = await limited(structuredClone(limits) as unknown as GrantPatch);
        const stayed = await limited();
        await change(client.clientId, WORK);
        const { grant } = await applyProfile(client.clientId, 'memory-writer');
        expect(grant).toMatchObject({ ...limits, profile: 'memory-writer' });
        expect(grant.allowedOperations).toEqual((await applyProfile(stayed.clientId, 'memory-writer')).grant.allowedOperations);
      });

      test('the coding-agent profile does not replace its paths, and a source has to be named', async () => {
        const client = await limited();
        await change(client.clientId, WORK);
        await expect(applyProfile(client.clientId, 'coding-agent', { sourceId: undefined })).rejects.toThrow('State which one it should use on memory: --source');
        expect((await applyProfile(client.clientId, 'coding-agent')).grant.boundSlugPrefixes).toEqual(['people/']);
        const unknown = await limited();
        await change(unknown.clientId, WORK);
        await dropNewestRecord(unknown.clientId);
        await expect(applyProfile(unknown.clientId, 'coding-agent')).rejects.toThrow('coding-agent requires an explicit isolated write namespace');
      });

      test('a repair on a work client fills nothing over its limits', async () => {
        const limits = { boundSlugPrefixes: ['people/'], boundTools: ['search'], boundBrainId: 'other-brain', delegatedSlugPrefixes: ['people/drafts/'] };
        const client = await limited({ ...structuredClone(limits), delegatedNamespace: 'prefixes' });
        await change(client.clientId, WORK);
        await rescopeClientGrant(engine, client.clientId, { boundSlugPrefixes: null, boundTools: ['search', 'put_page'], boundBrainId: null, delegatedSlugPrefixes: null }, { actor: 'operator:cli', repair: true });
        await change(client.clientId, MEMORY);
        expect(await readClientGrant(engine, client.clientId)).toMatchObject(limits);
      });

      test('ending its tokens while it is on work keeps the record', async () => {
        const client = await limited();
        await change(client.clientId, WORK);
        await mutateClientLifecycle(engine, client.clientId, 'invalidate-tokens', { actor: 'operator:cli', dryRun: false, yes: true, expectedRevision: (await readClientGrant(engine, client.clientId)).revision });
        await change(client.clientId, MEMORY);
        expect(await paths(client.clientId)).toEqual(['people/']);
      });

      test('a limit the operator states in the change wins, and none has to be said', async () => {
        for (const [stated, stored] of [[['companies/'], ['companies/']], [null, null]] as const) {
          const client = await limited();
          await change(client.clientId, WORK);
          await change(client.clientId, { ...MEMORY, boundSlugPrefixes: stated ? [...stated] : null });
          expect(await paths(client.clientId)).toEqual(stored ? [...stored] : null);
        }
      });

      test('a path limit given to a work client applies once it moves to memory', async () => {
        const born = await provider.registerClientManual(`client-${++n}`, ['client_credentials'], 'read work_read', [], 'default', ['default'], undefined, { boundSlugPrefixes: ['people/'] }) as { clientId: string };
        const later = await limited();
        await change(later.clientId, WORK);
        await change(later.clientId, { boundSlugPrefixes: ['companies/'] });
        for (const [id, limit] of [[born.clientId, 'people/'], [later.clientId, 'companies/']] as const) {
          expect(await paths(id)).toBeNull();
          await change(id, MEMORY);
          expect(await paths(id)).toEqual([limit]);
        }
      });

      describe('without a sure record of its limits it cannot come back until they are stated', () => {
        const REFUSAL = 'state them in this change: --bound-slug-prefixes <prefix/,...|none> --bound-brain <id|current> --delegated-slug-prefixes <prefix/,...|none> --operations <op,...|all|none> --takes-holders <world|holder,...|none>';
        const STATED: GrantPatch = { boundSlugPrefixes: ['people/'], boundBrainId: null, delegatedSlugPrefixes: null, allowedOperations: ['search'], takesHolders: ['alice-example'] };
        /** Free on memory, then limited to people/, so an older record would lift the limit. */
        async function limitedLater() {
          const client = await register('read write');
          await change(client.clientId, WORK);
          await change(client.clientId, MEMORY);
          await change(client.clientId, { boundSlugPrefixes: ['people/'], allowedOperations: ['search'], takesHolders: ['alice-example'] });
          await change(client.clientId, WORK);
          return client.clientId;
        }
        const edit = (id: string, set: string, back = 0) => engine.executeRaw(
          `UPDATE oauth_grant_audit SET after_grant = ${set} WHERE client_id = $1 AND revision = (SELECT max(revision) - ${back} FROM oauth_grant_audit WHERE client_id = $1)`, [id]);
        const LOST: Array<[string, (id: string) => Promise<unknown>]> = [
          ['the record of the move is gone', dropNewestRecord],
          ['it is gone and the client was changed on work since', async id => { await dropNewestRecord(id); await change(id, { scopes: ['work_read', 'work_claim'] }); }],
          ['it is gone and the row before it is damaged', async id => { await dropNewestRecord(id); await edit(id, `after_grant - 'scopes'`); }],
          ['the record of a limit set on work is gone', async id => { await change(id, { boundSlugPrefixes: ['companies/'] }); await dropNewestRecord(id); }],
          ['the record of a limit set on work was cut out', async id => { await change(id, { boundSlugPrefixes: ['companies/'] }); await edit(id, `after_grant - 'memoryLimits'`); }],
          ['the record of a limit set on work is null', async id => { await change(id, { boundSlugPrefixes: ['companies/'] }); await edit(id, `jsonb_set(after_grant, '{memoryLimits}', 'null')`); }],
          ['a repair was asked to fill it with no limits', async id => {
            await dropNewestRecord(id);
            await rescopeClientGrant(engine, id, { boundSlugPrefixes: null, boundBrainId: null, delegatedSlugPrefixes: null, allowedOperations: ['search', 'put_page'], takesHolders: ['world'], profile: 'memory-writer' }, { actor: 'operator:cli', repair: true });
          }],
          ['the record is not a set of limits', id => edit(id, `jsonb_set(after_grant, '{memoryLimits}', '"damaged"')`)],
          ['the record lacks one limit', id => edit(id, `after_grant #- '{memoryLimits,boundBrainId}'`)],
          ['the record is from a version that kept no operation list', id => edit(id, `after_grant #- '{memoryLimits,allowedOperations}'`)],
          ['its operation list is damaged', id => edit(id, `jsonb_set(after_grant, '{memoryLimits,allowedOperations}', '"all"')`)],
          ['its holders are damaged', id => edit(id, `jsonb_set(after_grant, '{memoryLimits,takesHolders}', '[1]')`)],
        ];
        for (const [name, lose] of LOST) {
          test(name, async () => {
            const id = await limitedLater();
            await lose(id);
            const { scopes } = await readClientGrant(engine, id);
            const { allowedOperations: _list, ...noList } = STATED;
            const { takesHolders: _holders, ...noHolders } = STATED;
            for (const patch of [MEMORY, { ...MEMORY, boundSlugPrefixes: ['people/'] }, { ...MEMORY, ...noList }, { ...MEMORY, ...noHolders }]) {
              for (const dryRun of [true, false]) await expect(change(id, patch, dryRun)).rejects.toMatchObject({ reasons: ['memory_limits_unknown'] });
            }
            await expect(change(id, MEMORY)).rejects.toThrow(REFUSAL);
            await expect(applyProfile(id, 'memory-writer')).rejects.toMatchObject({ reasons: ['memory_limits_unknown'] });
            expect((await readClientGrant(engine, id)).scopes).toEqual(scopes);
            await change(id, { ...MEMORY, ...STATED });
            expect(await readClientGrant(engine, id)).toMatchObject({ boundSlugPrefixes: ['people/'], allowedOperations: ['search'], takesHolders: ['alice-example'] });
          });
        }

        test('stating them while it is on work makes a new record, and stating only one is refused', async () => {
          const id = await limitedLater();
          await dropNewestRecord(id);
          await expect(change(id, { boundSlugPrefixes: ['people/'] })).rejects.toMatchObject({ reasons: ['memory_limits_unknown'] });
          await change(id, { ...STATED, boundBrainId: 'other-brain' });
          await change(id, MEMORY);
          expect(await readClientGrant(engine, id)).toMatchObject({ ...STATED, boundBrainId: 'other-brain' });
        });

        test('a list of work tools does not count as its memory list', async () => {
          const id = await limitedLater();
          await dropNewestRecord(id);
          await expect(change(id, { ...STATED, allowedOperations: ['work_get_status'] })).rejects.toThrow('--operations <op,...|all|none>');
          await change(id, { allowedOperations: ['work_get_status'] });
          await expect(change(id, { ...MEMORY, ...STATED, allowedOperations: undefined })).rejects.toThrow('--operations <op,...|all|none>');
          await change(id, { ...MEMORY, ...STATED });
          expect((await readClientGrant(engine, id)).allowedOperations).toEqual(['search']);
        });

        test('a list and holders the work client has of its own need not be said again', async () => {
          const id = await limitedLater();
          await change(id, { allowedOperations: ['get_page'], takesHolders: ['world'] });
          await dropNewestRecord(id);
          await expect(change(id, MEMORY)).rejects.toThrow('--delegated-slug-prefixes <prefix/,...|none>');
          await change(id, { ...MEMORY, boundSlugPrefixes: ['people/'], boundBrainId: null, delegatedSlugPrefixes: null });
          expect(await readClientGrant(engine, id)).toMatchObject({ boundSlugPrefixes: ['people/'], allowedOperations: ['get_page'], takesHolders: ['world'] });
        });
      });

      test('an access token keeps its operation list and holders, and gets no source or private read back', async () => {
        const minted = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: ['read', 'write'], takesHolders: ['alice-example'], sourceGrant: ['default', 'board-example'], readShared: true });
        const rescope = (more: Partial<Parameters<typeof rescopeLegacyToken>[1]>) => rescopeLegacyToken(engine, { target: { id: minted.id }, reset: [], refreshOperations: false, allNew: false, dryRun: false, json: false, ...more });
        await rescope({ operations: ['search', 'get_page'], privatePages: 'granted_sources', privateFacts: 'granted_sources' });
        await expect(rescope({ operations: ['work_get_status'] })).rejects.toThrow('Unknown remote operation: work_get_status');
        expect((await rescope({ scopes: ['work_read'], operations: ['work_get_status'], dryRun: true })).after.operations).toEqual(['work_get_status']);
        await rescope({ scopes: ['work_read'] });
        expect((await rescope({ operations: ['work_get_status'], dryRun: true })).after.operations).toEqual(['work_get_status']);
        const { after } = await rescope({ scopes: ['read', 'write'] });
        expect(after).toEqual({ sources: [], takesHolders: ['alice-example'], operations: ['search', 'get_page'] });
        expect(await reach(minted.token)).toMatchObject({ page: false });
      });
    });

    test('a narrowed token stored before this rule existed reaches nothing', async () => {
      const client = await register('read write work_report');
      const issued = await askToken(client, { grant_type: 'client_credentials' });
      await engine.executeRaw(`UPDATE oauth_tokens SET scopes = '{read,write}' WHERE client_id = $1`, [client.clientId]);
      expect(await reach(issued.access_token!)).toEqual(NOTHING);
    });

    /** What this token learns about its own grant and the brain from the resource and handshake methods. */
    async function describes(token: string, at = base) {
      const listed = await mcp(token, 'resources/list', {}, at);
      const read = await mcp(token, 'resources/read', { uri: 'gbrain://capabilities' }, at);
      const start = await mcp(token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } }, at);
      return { lists: listed.includes('gbrain://capabilities'), capabilities: read.includes('"contents"'), source: (listed + read + start).includes('board-example'), identity: start.includes(IDENTITY) };
    }
    const SILENT = { lists: false, capabilities: false, source: false, identity: false };

    test('a work grant is stored with no memory scope, source or private read, so an older server has nothing to grant or describe', async () => {
      const memory = 'source_id, federated_read, source_grant, private_pages, private_facts, read_shared_revision, bound_slug_prefixes';
      const none = { source_id: null, federated_read: [], source_grant: 'none', private_pages: 'none', private_facts: 'none', read_shared_revision: null };
      const stored = async (id: string) => (await engine.executeRaw<Record<string, unknown>>(`SELECT scope, ${memory} FROM oauth_clients WHERE client_id = $1`, [id]))[0]!;
      const token = async (id: string) => (await engine.executeRaw<Record<string, unknown>>(`SELECT scopes, ${memory.replace(', bound_slug_prefixes', '')} FROM access_tokens WHERE id = $1::uuid`, [id]))[0]!;
      const wide = { federatedRead: ['default', 'board-example'], privatePages: 'granted_sources', privateFacts: 'granted_sources', readShared: true, boundSlugPrefixes: ['people/'] } as const;
      for (const scopes of MIXES) {
        const work = scopes.split(' ').filter(s => s.startsWith('work_'));
        const born = await register(scopes);
        expect(await stored(born.clientId)).toEqual({ scope: work.join(' '), ...none, bound_slug_prefixes: null });
        const later = await register('read write');
        await rescopeClientGrant(engine, later.clientId, { ...wide, federatedRead: [...wide.federatedRead], boundSlugPrefixes: [...wide.boundSlugPrefixes] }, { actor: 'operator:cli' });
        const change = await rescopeClientGrant(engine, later.clientId, { scopes: scopes.split(' ') }, { actor: 'operator:cli' });
        expect(change.after.scopes).toEqual(work);
        expect(await stored(later.clientId)).toEqual({ scope: work.join(' '), ...none, bound_slug_prefixes: null });
        const minted = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: scopes.split(' '), takesHolders: ['world'], sourceGrant: ['default', 'board-example'], readShared: true });
        expect(minted.scopes).toEqual(work);
        expect(await token(minted.id)).toEqual({ scopes: work, ...none });
        const plain = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default', 'board-example'], readShared: true });
        await rescopeLegacyToken(engine, { privatePages: 'granted_sources', privateFacts: 'granted_sources', target: { id: plain.id }, reset: [], refreshOperations: false, allNew: false, dryRun: false, json: false, scopes: scopes.split(' ') });
        expect(await token(plain.id)).toEqual({ scopes: work, ...none });
        expect(await reach(plain.token)).toEqual(NOTHING);
      }
      expect(await stored((await register('read write admin')).clientId)).toMatchObject({ scope: 'read write admin', source_id: 'default', federated_read: ['default'], source_grant: null });
    });

    describe('what limited a memory client does not follow it to work', () => {
      const change = (id: string, patch: GrantPatch) => rescopeClientGrant(engine, id, patch, { actor: 'operator:cli' });
      const WORK = { scopes: ['work_read', 'work_claim'] };
      const limits = async (id: string) => { const { allowedOperations, profile, takesHolders } = await readClientGrant(engine, id); return { allowedOperations, profile, takesHolders }; };
      const NONE = { allowedOperations: null, profile: null, takesHolders: null };
      const PROFILE = resolveGrantProfile({ profile: 'memory-writer', sourceId: 'default' });
      async function memoryClient(patch: GrantPatch = {}) {
        const client = await register('read write');
        await change(client.clientId, { ...PROFILE, takesHolders: ['alice-example'], ...patch });
        return client;
      }
      async function expectNoMemoryTool(client: { clientId: string; clientSecret: string }) {
        const token = await askToken(client, { grant_type: 'client_credentials' });
        expect(token.status).toBe(200);
        expect(await reach(token.access_token!)).toEqual(NOTHING);
        const auth = await provider.verifyAccessToken(token.access_token!) as unknown as AuthInfo;
        const callable = operations.filter((op) => isCallable(op, { transport: 'http', surface: 'full', scopes: auth.scopes, publishGates: {} }) && !isWorkOperation(op.name));
        expect(callable.map((op) => op.name)).toEqual([]);
        return auth;
      }

      test('its list, profile and holders are cleared, and it still reaches no memory tool', async () => {
        const client = await memoryClient();
        const preview = await rescopeClientGrant(engine, client.clientId, WORK, { actor: 'operator:cli', dryRun: true });
        await change(client.clientId, WORK);
        expect(await limits(client.clientId)).toEqual(NONE);
        expect(preview.after).toEqual(await readClientGrant(engine, client.clientId));
        const auth = await expectNoMemoryTool(client);
        expect([auth.allowedOperations, opAllowedForBoundClient(auth, { name: 'work_claim' } as Operation)]).toEqual([null, true]);
      });

      test('a list set in the same change applies', async () => {
        for (const list of [['search'], []]) {
          const client = await memoryClient();
          await change(client.clientId, { ...WORK, allowedOperations: list, takesHolders: [] });
          expect(await limits(client.clientId)).toEqual({ allowedOperations: list, profile: null, takesHolders: [] });
          expect(opAllowedForBoundClient(await expectNoMemoryTool(client), { name: 'work_claim' } as Operation)).toBe(false);
        }
      });

      test('a list set later applies, also when the work scopes change after it', async () => {
        for (const list of [['search'], []]) {
          const client = await memoryClient();
          await change(client.clientId, WORK);
          await change(client.clientId, { allowedOperations: list });
          await change(client.clientId, { scopes: ['work_read'] });
          expect((await limits(client.clientId)).allowedOperations).toEqual(list);
          expect(opAllowedForBoundClient(await expectNoMemoryTool(client), { name: 'work_get_status' } as Operation)).toBe(false);
        }
      });

      test('an empty list set before the move still allows nothing', async () => {
        const client = await memoryClient({ allowedOperations: [], takesHolders: [] });
        await change(client.clientId, WORK);
        expect(await limits(client.clientId)).toEqual({ allowedOperations: [], profile: null, takesHolders: [] });
        expect(opAllowedForBoundClient(await expectNoMemoryTool(client), { name: 'work_claim' } as Operation)).toBe(false);
      });

      test('a client moved back to memory is held to its old list and holders again, not to none', async () => {
        const client = await memoryClient({ allowedOperations: ['search', 'get_page'] });
        const before = await limits(client.clientId);
        await change(client.clientId, WORK);
        await change(client.clientId, { scopes: ['work_read'] });
        const preview = await rescopeClientGrant(engine, client.clientId, { scopes: ['read', 'write'] }, { actor: 'operator:cli', dryRun: true });
        await change(client.clientId, { scopes: ['read', 'write'] });
        expect([await limits(client.clientId), preview.after.allowedOperations]).toEqual([before, ['search', 'get_page']]);

        await change(client.clientId, WORK);
        await change(client.clientId, { scopes: ['read', 'write'], allowedOperations: ['get_page'] });
        expect(await limits(client.clientId)).toEqual({ ...before, allowedOperations: ['get_page'] });
      });

      test('a list of work tools limits it on work, and its old memory list returns after', async () => {
        const client = await memoryClient({ allowedOperations: ['search'] });
        const before = await limits(client.clientId);
        await change(client.clientId, WORK);
        await expect(change(client.clientId, { allowedOperations: ['work_invented'] })).rejects.toThrow('operations_unavailable');
        await change(client.clientId, { allowedOperations: ['work_get_status'] });
        await rescopeClientGrant(engine, client.clientId, { allowedOperations: ['work_claim'] }, { actor: 'operator:cli', repair: true });
        const auth = await expectNoMemoryTool(client);
        expect(['work_get_status', 'work_claim'].map((name) => opAllowedForBoundClient(auth, { name } as Operation))).toEqual([true, false]);
        await expect(change(client.clientId, { scopes: ['read', 'write'], allowedOperations: ['work_get_status'] })).rejects.toThrow('operations_unavailable');
        await change(client.clientId, { scopes: ['read', 'write'] });
        expect(await limits(client.clientId)).toEqual(before);
        await expect(change(client.clientId, { allowedOperations: ['work_get_status'] })).rejects.toThrow('operations_unavailable');
      });

      test('a repair on work replaces neither its old list nor its old holders', async () => {
        const client = await memoryClient({ allowedOperations: ['search'] });
        const before = await limits(client.clientId);
        await change(client.clientId, WORK);
        await rescopeClientGrant(engine, client.clientId, { allowedOperations: ['search', 'put_page'], takesHolders: ['world'], profile: 'coding-agent' }, { actor: 'operator:cli', repair: true });
        await change(client.clientId, { scopes: ['read', 'write'] });
        expect(await limits(client.clientId)).toEqual(before);
      });

      test('a client that had no limits gets none on the way back', async () => {
        const client = await register('read write');
        await change(client.clientId, WORK);
        await change(client.clientId, { scopes: ['read', 'write'] });
        expect(await limits(client.clientId)).toEqual(NONE);
      });

      test('a change that leaves a client in memory keeps its limits', async () => {
        const client = await memoryClient();
        const before = await limits(client.clientId);
        await change(client.clientId, { scopes: ['read'] });
        expect(await limits(client.clientId)).toEqual(before);
      });
    });

    describe('mcp grant shows what is stored', () => {
      const home = mkdtempSync(join(tmpdir(), 'work-provision-'));
      afterAll(() => rmSync(home, { recursive: true, force: true }));
      const provision = (input: Partial<ProvisionGrantInput>) => withEnv({ GBRAIN_HOME: home }, () =>
        provisionHarnessGrant(engine, { name: `granted-${n}`, harness: 'muse', url: 'https://brain.example.com/mcp', ...input }, 'test'));
      const handoff = (clientId: string) => withEnv({ GBRAIN_HOME: home }, async () => JSON.parse(readFileSync(deliveryPath(clientId), 'utf8')) as Record<string, unknown>);
      const asked = { sourceId: 'board-example', sharedSkills: 'follow' } as const;
      const facts = (grant: Awaited<ReturnType<typeof readClientGrant>>) => [grant.scopes.toSorted(), grant.sourceId, grant.federatedRead, grant.allowedOperations, grant.profile];
      const places = (credentials: unknown) => { const { source_id, shared_skills } = credentials as Record<string, unknown>; return { source_id, shared_skills }; };

      for (const [what, scopes, sources, follow] of [
        ['a work client, which has no source and no shared skills', ['work_claim', 'work_read'], [], false],
        ['a memory client, which has what was asked for', ['read', 'write'], ['board-example'], true],
      ] as const) {
        const stored = [follow ? ['read', 'skills_member_self', 'write'] : [...scopes], sources[0] ?? null, [...sources]];
        const told = { source_id: sources[0], shared_skills: { follow, source_ids: [...sources] } };

        test(`new: ${what}`, async () => {
          n++;
          const input = { ...asked, patch: { scopes: [...scopes] } };
          const preview = await provision({ ...input, dryRun: true });
          expect(facts(preview.grant).slice(0, 3)).toEqual(stored);
          const made = await provision(input);
          expect(facts(made.grant)).toEqual(facts(preview.grant));
          expect(facts(await readClientGrant(engine, made.grant.clientId))).toEqual(facts(preview.grant));
          expect(places(made.credentials)).toEqual(told);
          expect(places(await handoff(made.grant.clientId))).toEqual(told);
        });

        test(`existing: ${what}`, async () => {
          n++;
          const { grant } = await provision({});
          const input = { ...asked, clientId: grant.clientId, patch: { scopes: [...scopes], federatedRead: ['board-example'] } };
          const preview = await provision({ ...input, dryRun: true });
          expect(facts(preview.grant).slice(0, 3)).toEqual(stored);
          expect(facts((await provision(input)).grant)).toEqual(facts(preview.grant));
          expect(facts(await readClientGrant(engine, grant.clientId))).toEqual(facts(preview.grant));
        });

        test(`recovered: ${what}`, async () => {
          n++;
          const { grant } = await provision({ ...asked, patch: { scopes: [...scopes] } });
          const recovered = await provision({ clientId: grant.clientId, resume: true });
          expect([facts(recovered.grant).slice(0, 3), places(recovered.credentials)]).toEqual([stored, told]);
        });
      }

      for (const sharedSkills of [undefined, 'follow', 'memory-only'] as const) {
        test(`shared skills ${sharedSkills ?? 'left out'}: created for work and then moved, a client has what one created for memory has`, async () => {
          const create = async (scopes: string[]) => { n++; return (await provision({ sourceId: 'default', sharedSkills, patch: { scopes, federatedRead: ['default'] } })).grant; };
          const direct = await create(['read', 'write']);
          const born = await create(['work_read']);
          expect(born.allowedOperations).toBeNull();
          await rescopeClientGrant(engine, born.clientId, { allowedOperations: ['work_get_status'] }, { actor: 'operator:cli' });
          await rescopeClientGrant(engine, born.clientId, { scopes: direct.scopes, sourceId: 'default', federatedRead: ['default'] }, { actor: 'operator:cli' });
          const same = ({ clientId: _id, clientName: _name, revision: _revision, ...rest }: Awaited<ReturnType<typeof readClientGrant>>) => rest;
          expect(same(await readClientGrant(engine, born.clientId))).toEqual(same(await readClientGrant(engine, direct.clientId)));
          expect(direct.allowedOperations?.length).toBeGreaterThan(50);
        });
      }

      const STATED: Array<[string, 'memory-reader' | undefined, GrantPatch]> = [
        ['a profile', 'memory-reader', {}],
        ['a list', undefined, { allowedOperations: ['search'] }],
        ['an empty list', undefined, { allowedOperations: [] }],
        ['a profile, a list and holders', 'memory-reader', { allowedOperations: ['search', 'get_page'], takesHolders: [] }],
      ];
      for (const [what, profile, stated] of STATED) {
        for (const [how, create] of [
          ['mcp grant', async (scopes: string[]) => { n++; return (await provision({ sourceId: 'default', profile, patch: { scopes, federatedRead: ['default'], ...stated } })).grant.clientId; }],
          ['registration', async (scopes: string[]) => (await provider.registerClientManual(`client-${++n}`, ['client_credentials'], scopes.join(' '), [], 'default', ['default'], undefined, undefined,
            { ...profile ? resolveGrantProfile({ profile, sourceId: 'default' }) : {}, scopes, ...stated })).clientId],
        ] as const) {
          test(`${how}: created for work with ${what}, a client that moves to memory has it there, whatever its list on work was`, async () => {
            const direct = await readClientGrant(engine, await create(['read', 'write']));
            for (const onWork of [[], [['work_get_status']], [null, ['work_get_status']]]) {
              const id = await create(['work_read']);
              for (const allowedOperations of onWork) await rescopeClientGrant(engine, id, { allowedOperations, ...allowedOperations ? {} : { profile: null } }, { actor: 'operator:cli' });
              await rescopeClientGrant(engine, id, { scopes: ['read', 'write'], sourceId: 'default', federatedRead: ['default'] }, { actor: 'operator:cli' });
              const got = await readClientGrant(engine, id);
              expect([onWork, got.profile, got.allowedOperations, got.takesHolders]).toEqual([onWork, direct.profile, direct.allowedOperations, direct.takesHolders]);
            }
            expect(direct.allowedOperations).toEqual(stated.allowedOperations ?? expect.arrayContaining(['search', 'get_page']));
            expect(direct.takesHolders).toEqual(stated.takesHolders ?? null);
          });
        }
      }

      test('shared skills change no list on the way to work, and add to the memory list on the way back', async () => {
        const move = (clientId: string, scopes: string[], sharedSkills?: 'follow' | 'memory-only') => provision({ clientId, sourceId: 'default', sharedSkills, patch: { scopes, federatedRead: ['default'] } });
        for (const sharedSkills of ['follow', 'memory-only'] as const) {
          for (const [list, onWork] of [[[], []], [['search'], null]] as const) {
            const client = await register('read write');
            await rescopeClientGrant(engine, client.clientId, { allowedOperations: [...list] }, { actor: 'operator:cli' });
            expect((await move(client.clientId, ['work_read'], sharedSkills)).grant.allowedOperations).toEqual(onWork ? [...onWork] : null);
            expect((await move(client.clientId, ['read', 'write'])).grant.allowedOperations).toEqual([...list]);
          }
          const client = await register('read write');
          await rescopeClientGrant(engine, client.clientId, { allowedOperations: ['search'] }, { actor: 'operator:cli' });
          await move(client.clientId, ['work_read']);
          await rescopeClientGrant(engine, client.clientId, { allowedOperations: ['work_get_status'] }, { actor: 'operator:cli' });
          const back = (await move(client.clientId, ['read', 'write'], sharedSkills)).grant.allowedOperations!;
          expect([back.includes('search'), back.includes('work_get_status'), back.includes('list_skills')]).toEqual([true, false, sharedSkills === 'follow']);
        }
      });

      test('a list stated together with shared skills is the whole list of a work client', async () => {
        const client = await register('read write');
        await rescopeClientGrant(engine, client.clientId, { allowedOperations: ['search'] }, { actor: 'operator:cli' });
        await rescopeClientGrant(engine, client.clientId, { scopes: ['work_read'] }, { actor: 'operator:cli' });
        for (const list of [['work_get_status'], []]) {
          expect((await provision({ clientId: client.clientId, sharedSkills: 'follow', patch: { scopes: ['work_read'], allowedOperations: list } })).grant.allowedOperations).toEqual(list);
        }
      });

      test('a new work client gets no memory profile or list unless one is asked for', async () => {
        n++;
        const plain = await provision({ patch: { scopes: ['work_claim', 'work_read'] } });
        expect([plain.grant.profile, plain.grant.allowedOperations, (plain.credentials as { profile?: string }).profile]).toEqual([null, null, undefined]);
        n++;
        const listed = await provision({ patch: { scopes: ['work_read'], allowedOperations: ['work_get_status'] } });
        expect(listed.grant.allowedOperations).toEqual(['work_get_status']);
        n++;
        expect((await provision({ patch: { scopes: ['read'] } })).grant.profile).toBe('memory-writer');
      });
    });

    test('work logins, and tokens a work-limited client emptied, learn nothing from resources or the handshake', async () => {
      const older = await provider.registerClientManual(`client-${++n}`, ['client_credentials'], 'read write', [], 'board-example', ['board-example']) as { clientId: string; clientSecret: string };
      const emptied = (await askToken(older, { grant_type: 'client_credentials' })).access_token!;
      expect(await describes(emptied)).toEqual({ lists: true, capabilities: true, source: true, identity: true });
      await engine.executeRaw(`UPDATE oauth_clients SET scope = 'work_read', private_pages = 'granted_sources' WHERE client_id = $1`, [older.clientId]);
      const work = (await askToken(older, { grant_type: 'client_credentials' })).access_token!;
      const bearer = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: ['read', 'work_read'], takesHolders: ['world'], sourceGrant: ['board-example'] });
      expect(await describes(emptied)).toEqual(SILENT);
      expect(await describes(work)).toEqual(SILENT);
      expect(await describes(bearer.token)).toEqual(SILENT);
      expect(await describes(bearer.token, bearerBase)).toEqual(SILENT);
      expect(await mcp(bearer.token, 'tools/call', { name: 'get_page', arguments: { slug: 'people/alice-example' } }, bearerBase)).not.toContain(MARK);

      const plain = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['board-example'] });
      for (const at of [base, bearerBase]) expect(await describes(plain.token, at)).toEqual({ lists: true, capabilities: true, source: true, identity: true });
      const ordinary = await register('read write');
      const empty = await askToken(ordinary, { grant_type: 'client_credentials', scope: 'sources_admin' });
      expect(empty.scope).toBe('');
      expect(await describes(empty.access_token!)).toMatchObject({ lists: true, capabilities: true });
    });

    test('a token emptied by a work limit is refused every remote operation and lists none', async () => {
      const client = await register('read write admin');
      const emptied = (await askToken(client, { grant_type: 'client_credentials' })).access_token!;
      await engine.executeRaw(`UPDATE oauth_clients SET scope = 'work_claim' WHERE client_id = $1`, [client.clientId]);
      expect(await mcp(emptied, 'tools/list', {})).not.toContain('"inputSchema"');
      const allowed: string[] = [];
      for (const op of operations.filter(o => !o.localOnly)) if (!(await mcp(emptied, 'tools/call', { name: op.name, arguments: {} })).includes('"isError":true')) allowed.push(op.name);
      expect(allowed).toEqual([]);
    }, 120_000);

    test('a token issued with a work scope stays out of memory after its client loses that scope', async () => {
      for (const [issued, current] of [['read,work_read', 'read'], ['read,write,work_claim', 'read write'], ['admin,work_verify', 'admin']] as const) {
        const client = await register(current);
        const token = (await askToken(client, { grant_type: 'client_credentials' })).access_token!;
        expect((await reach(token)).page).toBe(true);
        await engine.executeRaw('UPDATE oauth_tokens SET scopes = $2::text[] WHERE client_id = $1', [client.clientId, `{${issued}}`]);
        expect(await reach(token)).toEqual(NOTHING);
        expect(await describes(token)).toEqual(SILENT);
      }
    });

    test('a watch opened before its login was limited to work ends without a notification', async () => {
      const client = await register('read write');
      const minted = await mintLegacyToken(engine, { name: `token-${++n}`, scopes: ['read', 'write'], takesHolders: ['world'] });
      const kept = await register('read write');
      const user: Record<string, string> = {};
      for (const [kindOf, id] of [['oauth_client', client.clientId], ['legacy_token', minted.id], ['oauth_client', kept.clientId]] as const) {
        user[id] = crypto.randomUUID().replaceAll('-', '');
        await engine.executeRaw(`INSERT INTO wake_subscriptions (event, target, target_ref, principal_kind, principal_id, wake_user, ws_subscription_id, state, expires_at, next_attempt_at)
          VALUES ($1, $2, $2, $3, $4, $5, $5, 'open', now() + interval '1 hour', now() - interval '1 minute')`, [WRITE_SETTLED, crypto.randomUUID(), kindOf, id, user[id]]);
      }
      await engine.executeRaw(`UPDATE oauth_clients SET scope = 'work_read' WHERE client_id = $1`, [client.clientId]);
      await engine.executeRaw(`UPDATE access_tokens SET scopes = '{work_read}' WHERE id = $1::uuid`, [minted.id]);
      const sent: string[] = [];
      await drainWakes(engine, { runtime: { file: {}, api: {
        emit: async (e: { to: Array<{ user: string }> }) => { sent.push(e.to[0]!.user); return { matched: 1, duplicate: false }; },
        end: async () => ({ ended: true }), forget: async () => ({ forgotten: true }) } } as never });
      expect(sent).toEqual([user[kept.clientId]!]);
      const rows = await engine.executeRaw<{ principal_id: string; state: string }>('SELECT principal_id, state FROM wake_subscriptions');
      expect(Object.fromEntries(rows.map(r => [r.principal_id, r.state]))).toEqual({ [client.clientId]: 'ended', [minted.id]: 'ended', [kept.clientId]: 'delivered' });
    });

    test('the upgrade changes no existing client\'s takes holders: one with none stored still has none and reads only world takes', async () => {
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'people/alice-example'`);
      await engine.addTakesBatch(['world', 'alice-example'].map((holder, i) => ({ page_id: page!.id, row_num: i + 1, claim: `${holder} says the ${MARK} lamp is lit`, kind: 'take' as const, holder, weight: 0.7 })));
      const says = async (client: { clientId: string; clientSecret: string }) => {
        const token = (await askToken(client, { grant_type: 'client_credentials' })).access_token!;
        const listed = await mcp(token, 'tools/call', { name: 'takes_list', arguments: {} });
        return ['world', 'alice-example'].filter(holder => listed.includes(`${holder} says the ${MARK} lamp is lit`));
      };
      const named = async () => await provider.registerClientManual(`client-${++n}`, ['client_credentials'], 'read', [], 'default', ['default'], undefined, undefined,
        { scopes: ['read'], takesHolders: ['alice-example'] }) as { clientId: string; clientSecret: string };
      const never = await register('read');
      const dropped = await named();
      await engine.executeRaw('UPDATE oauth_clients SET takes_holders = NULL WHERE client_id = $1', [dropped.clientId]);
      const stored = () => engine.executeRaw('SELECT client_id, takes_holders, allowed_operations, grant_profile, grant_revision FROM oauth_clients ORDER BY client_id');
      const before = await stored();

      const { version } = MIGRATIONS.find(m => m.name === 'work_graph')!;
      const tables = await engine.executeRaw<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'work\\_%'`);
      expect(tables).toHaveLength(10);
      await engine.executeRaw(`DROP TABLE ${tables.map(t => t.tablename).join(', ')} CASCADE`);
      await engine.executeRaw(`UPDATE config SET value = $1 WHERE key = 'version'`, [String(version - 1)]);
      await runMigrations(engine);
      await engine.initSchema();
      expect(await engine.executeRaw(`SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'work\\_%'`)).toHaveLength(10);

      expect(await stored()).toEqual(before);
      for (const client of [never, dropped]) {
        expect((await readClientGrant(engine, client.clientId)).takesHolders).toBeNull();
        expect(await says(client)).toEqual(['world']);
      }
      expect(await says(await named())).toEqual(['alice-example']);
    }, 120_000);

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
