/**
 * Who may read archive text, checked on PGLite and Postgres through the same dispatch and token verifier a remote
 * caller goes through: access lost while a request runs, tokens that share a name, an owner's connection limited to
 * part of the brain, room answers that go out without their marks, errors after access is gone, and a member's doctor.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { readLibraryAccessDigests, readLibraryCredentialLive } from '../../src/core/engine-sql/libraries.ts';
import { hashToken } from '../../src/core/utils.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { assessRoom, readRoomDeclaration } from '../../src/core/access/room.ts';
import { encodedFrameBytes, EGRESS_CAP_MIN } from '../../src/core/egress-budget.ts';
import { currentCallerAccess } from '../../src/core/search/private-visibility.ts';
import { librariesDoctorCheck } from '../../src/commands/doctor/checks/libraries.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { attachLibraryHost, grantLibraryHost, indexLibraryHost, revokeLibraryHost } from '../../src/libraries/runtime.ts';
import { writeSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const SHARED = 'harbor-archive';
const GRANT_ONLY = 'vault-archive';
const WORDS = 'relief committees';

for (const backend of testBackends()) {
  describe(`who may read archive text (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    let home: string;
    let archives: string[];

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
      home = mkdtempSync(join(tmpdir(), 'gbrain-lib-access-'));
      archives = [];
      for (const [slug, scope] of [[SHARED, 'shared'], [GRANT_ONLY, 'grant_only']] as const) {
        const archive = mkdtempSync(join(home, 'archive-'));
        archives.push(archive);
        writeSyntheticNewspaperCorpus(archive);
        const manifestPath = join(archive, 'library.manifest.json');
        writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), library_slug: slug }));
        await attachLibraryHost(engine, {
          librarySlug: slug, title: slug, adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: archive,
          visibilityScope: scope, configuredBackupBucket: null, gbrainHome: home,
        });
        await indexLibraryHost(engine, { librarySlug: slug, gbrainHome: home });
      }
    }, 240_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    beforeEach(async () => {
      for (const table of ['library_grants', 'access_tokens', 'access_group_members', 'access_member_sources', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.executeRaw("DELETE FROM config WHERE key IN ('access.owner_member', 'access.restrictions_present', 'mcp.stdio_member', 'mcp.max_result_bytes_http')");
      for (const id of ['owner-example', 'alice-example', 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
      await engine.executeRaw("INSERT INTO access_groups (id) VALUES ('team-a') ON CONFLICT DO NOTHING");
      await engine.executeRaw("INSERT INTO access_group_members (group_id, member_id) VALUES ('team-a', 'alice-example')");
      await engine.setConfig('access.owner_member', 'owner-example');
    });

    const mint = async (secret: string, name: string, member: string | null): Promise<string> => (await engine.executeRaw<{ id: string }>(
      "INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ($1, $2, ARRAY['read']::text[], $3) RETURNING id::text AS id", [name, hashToken(secret), member]))[0]!.id;
    const verify = async (secret: string) => await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) }).verifyAccessToken(secret) as unknown as AuthInfo;
    const call = async (auth: unknown, op: string, params: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
      const res = await withEnv({ GBRAIN_HOME: home }, () =>
        dispatchToolCall(engine, op, params, { remote: true, transport: 'http', sourceId: 'default', auth, includeMeta: true, ...opts } as Parameters<typeof dispatchToolCall>[3]));
      return { ...res, all: JSON.stringify(res) };
    };
    const find = (auth: unknown, slug: string, opts?: Record<string, unknown>) => call(auth, 'search', { query: WORDS, libraries: [slug] }, opts);
    const reads = (out: { all: string }) => out.all.includes('cit:v1:');
    const citation = (out: { all: string }) => /cit:v1:[^"\\\s\]]+/.exec(out.all)![0];

    /** Runs `change` once, right after the request first looked up what its caller may read. */
    const during = async <T>(change: () => Promise<unknown>, run: () => Promise<T>): Promise<T> => {
      const real = engine.executeRaw;
      let done = false;
      (engine as { executeRaw: unknown }).executeRaw = async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        const rows = await real.apply(engine, args);
        if (!done && /FROM\s+library_grants/i.test(String(args[0]))) { done = true; await change(); }
        return rows;
      };
      try { const out = await run(); expect(done).toBe(true); return out; } finally { delete (engine as { executeRaw?: unknown }).executeRaw; }
    };

    const losses: Array<[string, string, (tokenId: string) => Promise<unknown>]> = [
      ['the member leaves the group', 'group:team-a', () => engine.executeRaw("DELETE FROM access_group_members WHERE member_id = 'alice-example'")],
      ['the member is disabled', 'member:alice-example', () => engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'")],
      ['the token is bound to another member', 'member:alice-example', id => engine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE id::text = $1", [id])],
      ['the member behind a token with its own grant is disabled', 'client:token', () => engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'")],
      ['a token with its own grant is bound to another member', 'client:token', id => engine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE id::text = $1", [id])],
      ['the token is revoked', 'member:alice-example', id => engine.executeRaw('UPDATE access_tokens SET revoked_at = now() WHERE id::text = $1', [id])],
    ];
    for (const [what, principal, change] of losses) {
      test(`nothing goes out when ${what} while the search or reopen runs`, async () => {
        const id = await mint('alice-secret', 'alice-key', 'alice-example');
        await grantLibraryHost(engine, GRANT_ONLY, principal === 'client:token' ? `client:${id}` : principal);
        const auth = await verify('alice-secret');
        const before = await find(auth, GRANT_ONLY);
        expect(reads(before)).toBe(true);
        const cited = await call(auth, 'library_cite', { citation_id: citation(before) });
        expect(cited.isError).toBeFalsy();

        const undo = async () => {
          await engine.executeRaw("UPDATE access_members SET disabled_at = NULL WHERE id = 'alice-example'");
          await engine.executeRaw("INSERT INTO access_group_members (group_id, member_id) VALUES ('team-a', 'alice-example') ON CONFLICT DO NOTHING");
          await engine.executeRaw("UPDATE access_tokens SET member_id = 'alice-example', revoked_at = NULL WHERE id::text = $1", [id]);
        };
        expect(reads(await during(() => change(id), () => find(auth, GRANT_ONLY)))).toBe(false);
        await undo();
        const reopened = await during(() => change(id), () => call(auth, 'library_cite', { citation_id: citation(before) }));
        expect(reopened.isError).toBe(true);
        expect(reopened.all).toContain('library_citation_not_found');
        await undo();
        expect(reads(await find(auth, GRANT_ONLY))).toBe(true);
      }, 120_000);
    }

    test('the digests cover every setting that decides whether a connection may read', async () => {
      const lost = async (change: () => Promise<unknown>) => {
        const before = await readLibraryAccessDigests(engine);
        await change();
        const after = await readLibraryAccessDigests(engine);
        return Object.keys(before).some((scope) => before[scope]!.some((digest) => !after[scope]?.includes(digest)));
      };
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      const set = (key: string, value: string) => () => engine.setConfig(key, value);
      const addSource = (id: string) => () => engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
      try {
        await engine.executeRaw("INSERT INTO access_member_links (system, external_id, member_id) VALUES ('qm', 'U0BOB', 'bob-example')");
        expect(await lost(() => engine.executeRaw("DELETE FROM access_member_links WHERE external_id = 'U0BOB'"))).toBe(true);

        // A credential bound to nobody keeps reading for 14 days after the brain starts serving several people, if it is older than that.
        const unbound: Array<[string, () => Promise<unknown>]> = [
          ['digest-unbound', () => engine.executeRaw("INSERT INTO access_tokens (name, token_hash, created_at) VALUES ('digest-unbound', 'digest-unbound-hash', $1)", [daysAgo(20)])],
          ['digest-shared', () => engine.executeRaw("INSERT INTO access_tokens (name, token_hash, created_at, may_act_for) VALUES ('digest-shared', 'digest-shared-hash', $1, ARRAY['member:alice-example'])", [daysAgo(20)])],
          ['digest-client', () => engine.executeRaw("INSERT INTO oauth_clients (client_id, client_name, client_id_issued_at) VALUES ('digest-client', 'Digest client', $1)", [Math.floor(Date.now() / 1000) - 20 * 86_400])],
        ];
        for (const [name, create] of unbound) {
          await engine.setConfig('access.serves', 'one');
          await engine.setConfig('access.serves_since', daysAgo(1));
          await create();
          expect([name, await lost(set('access.serves', 'several'))]).toEqual([name, false]);
          expect([name, await lost(set('access.serves_since', daysAgo(15)))]).toEqual([name, true]);
          expect([name, await lost(set('access.requester_scope_enforce', 'false'))]).toEqual([name, false]);
          expect([name, await lost(set('access.requester_scope_enforce', 'true'))]).toEqual([name, true]);

          // Made after an earlier switch to several people, while the brain served one again: no grace.
          await engine.setConfig('access.serves', 'one');
          await engine.setConfig('access.serves_since', daysAgo(1));
          await engine.executeRaw('UPDATE access_tokens SET created_at = now() WHERE name = $1', [name]);
          await engine.executeRaw('UPDATE oauth_clients SET client_id_issued_at = extract(epoch FROM now())::bigint WHERE client_id = $1', [name]);
          expect([name, await lost(set('access.serves', 'several'))]).toEqual([name, true]);
          await engine.executeRaw('DELETE FROM access_tokens WHERE name = $1', [name]);
          await engine.executeRaw('DELETE FROM oauth_clients WHERE client_id = $1', [name]);
        }

        await engine.setConfig('access.owner_member', 'owner-example');
        expect(await lost(addSource('digest-one'))).toBe(false);
        await engine.executeRaw("INSERT INTO access_tokens (name, token_hash, member_id, source_grant, source_id, federated_read) VALUES ('digest-key', 'digest-hash', 'owner-example', 'federated', 'default', ARRAY['default', 'digest-one'])");
        expect(await lost(addSource('digest-two'))).toBe(true);
      } finally {
        for (const key of ['access.serves', 'access.serves_since', 'access.requester_scope_enforce', 'access.owner_member']) await engine.unsetConfig(key);
        await engine.executeRaw("DELETE FROM access_tokens WHERE name LIKE 'digest-%'");
        await engine.executeRaw("DELETE FROM oauth_clients WHERE client_id = 'digest-client'");
        await engine.executeRaw("DELETE FROM sources WHERE id LIKE 'digest-%'");
        await engine.executeRaw("DELETE FROM access_member_links WHERE external_id = 'U0BOB'");
      }
    }, 120_000);

    test('an excerpt says when it was read over a connection, and digests of who may read it hold no name or secret', async () => {
      const marked = (out: { all: string }) => out.all.includes('reader=connection]');
      const id = await mint('plain-secret', 'plain-key', 'bob-example');
      const auth = await verify('plain-secret');
      await grantLibraryHost(engine, SHARED, `client:${id}`);
      const found = await find(auth, SHARED);
      expect([reads(found), marked(found)]).toEqual([true, true]);
      expect(marked(await call(auth, 'library_cite', { citation_id: citation(found) }))).toBe(true);
      await engine.setConfig('mcp.stdio_member', 'owner-example');
      const local = await find(undefined, SHARED, { transport: 'stdio' });
      expect([reads(local), marked(local)]).toEqual([true, false]);

      const digests = await readLibraryAccessDigests(engine);
      expect(Object.keys(digests).sort()).toEqual(['', SHARED, GRANT_ONLY].sort());
      expect(Object.values(digests).flat().every((d) => /^[0-9a-f]{12}$/.test(d))).toBe(true);
    }, 120_000);

    test('someone the caller speaks for losing access during the search stops the answer', async () => {
      await mint('owner-secret', 'owner-key', 'owner-example');
      await engine.executeRaw("UPDATE access_tokens SET may_act_for = ARRAY['member:alice-example']::text[]");
      await grantLibraryHost(engine, GRANT_ONLY, 'member:owner-example');
      await grantLibraryHost(engine, GRANT_ONLY, 'group:team-a');
      const auth = await verify('owner-secret');
      const forAlice = () => call(auth, 'search', { query: WORDS, libraries: [GRANT_ONLY] }, { onBehalfOf: { header: 'alice-example' } });
      const allowed = await forAlice();
      expect(allowed.isError).toBeFalsy();
      expect(reads(allowed)).toBe(true);
      expect(reads(await during(() => engine.executeRaw("DELETE FROM access_group_members WHERE member_id = 'alice-example'"), forAlice))).toBe(false);
    }, 120_000);

    test('the brain getting another owner, or the stdio member being disabled, during the search stops the answer', async () => {
      await mint('owner-secret', 'owner-key', 'owner-example');
      const auth = await verify('owner-secret');
      await grantLibraryHost(engine, GRANT_ONLY, 'member:owner-example');
      expect(reads(await find(auth, SHARED))).toBe(true);
      const both = (o: unknown) => call(o, 'search', { query: WORDS, libraries: [SHARED, GRANT_ONLY] });
      const kept = await during(() => engine.setConfig('access.owner_member', 'bob-example'), () => both(auth));
      expect(kept.all).toContain(`cit:v1:${GRANT_ONLY}`);
      expect(kept.all).not.toContain(`cit:v1:${SHARED}`);

      await engine.setConfig('access.owner_member', 'owner-example');
      await engine.setConfig('mcp.stdio_member', 'alice-example');
      await grantLibraryHost(engine, GRANT_ONLY, 'member:alice-example');
      const stdio = () => find(undefined, GRANT_ONLY, { transport: 'stdio' });
      expect(reads(await stdio())).toBe(true);
      expect(reads(await during(() => engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'"), stdio))).toBe(false);
    }, 120_000);

    test('an OAuth client deleted, or its token expired, during the search gets nothing', async () => {
      const oauth = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const { clientId, clientSecret } = await oauth.registerClientManual('library-client', ['client_credentials'], 'read', []);
      await engine.executeRaw("UPDATE oauth_clients SET member_id = 'alice-example' WHERE client_id = $1", [clientId]);
      await grantLibraryHost(engine, GRANT_ONLY, `client:${clientId}`);
      const { access_token: secret } = await oauth.exchangeClientCredentials(clientId, clientSecret!, 'read');
      const auth = await verify(secret);
      const run = () => find(auth, GRANT_ONLY);
      expect(reads(await run())).toBe(true);
      expect(reads(await during(() => engine.executeRaw('UPDATE oauth_tokens SET expires_at = 1 WHERE client_id = $1', [clientId]), run))).toBe(false);
      await engine.executeRaw('UPDATE oauth_tokens SET expires_at = extract(epoch FROM now())::bigint + 3600 WHERE client_id = $1', [clientId]);
      expect(reads(await run())).toBe(true);
      expect(reads(await during(() => engine.executeRaw('UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1', [clientId]), run))).toBe(false);
    }, 120_000);

    test('nothing goes out when the member behind an OAuth client is disabled, removed or replaced while the search or reopen runs', async () => {
      const oauth = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const { clientId, clientSecret } = await oauth.registerClientManual('member-client', ['client_credentials'], 'read', []);
      const bind = (member: string) => engine.executeRaw('UPDATE oauth_clients SET member_id = $2 WHERE client_id = $1', [clientId, member]);
      await bind('alice-example');
      await grantLibraryHost(engine, GRANT_ONLY, `client:${clientId}`);
      const { access_token: secret } = await oauth.exchangeClientCredentials(clientId, clientSecret!, 'read');
      const auth = await verify(secret);
      const search = () => find(auth, GRANT_ONLY);
      const before = await search();
      expect(reads(before)).toBe(true);
      const cite = () => call(auth, 'library_cite', { citation_id: citation(before) });
      expect((await cite()).isError).toBeFalsy();
      const member = (column: string, value: string) => () => engine.executeRaw(`UPDATE access_members SET ${column} = ${value} WHERE id = 'alice-example'`);
      for (const [change, undo] of [
        [member('disabled_at', 'now()'), member('disabled_at', 'NULL')],
        [member('tombstoned_at', 'now()'), member('tombstoned_at', 'NULL')],
        [() => bind('bob-example'), () => bind('alice-example')],
      ] as const) {
        expect(reads(await during(change, search))).toBe(false);
        await undo();
        const reopened = await during(change, cite);
        expect(reopened.isError).toBe(true);
        expect(reopened.all).toContain('library_citation_not_found');
        await undo();
        expect(reads(await search())).toBe(true);
      }
    }, 120_000);

    test('a token or OAuth client counts as working only while the member it is bound to is enabled', async () => {
      const oauth = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const { clientId, clientSecret } = await oauth.registerClientManual('live-client', ['client_credentials'], 'read', []);
      await engine.executeRaw("UPDATE oauth_clients SET member_id = 'alice-example' WHERE client_id = $1", [clientId]);
      const { access_token: secret } = await oauth.exchangeClientCredentials(clientId, clientSecret!, 'read');
      const id = await mint('live-secret', 'live-key', 'alice-example');
      const live = async () => [
        await readLibraryCredentialLive(engine, { kind: 'legacy_token', id, tokenHash: hashToken('live-secret') }),
        await readLibraryCredentialLive(engine, { kind: 'oauth_client', id: clientId, tokenHash: hashToken(secret) }),
      ];
      expect(await live()).toEqual([true, true]);
      for (const column of ['disabled_at', 'tombstoned_at']) {
        await engine.executeRaw(`UPDATE access_members SET ${column} = now() WHERE id = 'alice-example'`);
        expect(await live()).toEqual([false, false]);
        await engine.executeRaw(`UPDATE access_members SET ${column} = NULL WHERE id = 'alice-example'`);
        expect(await live()).toEqual([true, true]);
      }
    }, 120_000);

    test('a caller with a grant that did not change keeps the answer', async () => {
      await mint('alice-secret', 'alice-key', 'alice-example');
      await grantLibraryHost(engine, GRANT_ONLY, 'group:team-a');
      const auth = await verify('alice-secret');
      expect(reads(await during(async () => {}, () => find(auth, GRANT_ONLY)))).toBe(true);
    }, 120_000);

    test('a token is granted by its id, so another token with the same name gets nothing', async () => {
      await engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id <> 'owner-example'");
      const first = await mint('first-secret', 'laptop', null);
      await engine.executeRaw('UPDATE access_tokens SET revoked_at = now() WHERE id::text = $1', [first]);
      await mint('second-secret', 'laptop', null);
      const auth = await verify('second-secret');
      expect(auth.clientId).toBe('laptop');
      await grantLibraryHost(engine, GRANT_ONLY, `client:${first}`);
      expect(reads(await find(auth, GRANT_ONLY))).toBe(false);
      await grantLibraryHost(engine, GRANT_ONLY, 'client:laptop');
      expect(reads(await find(auth, GRANT_ONLY))).toBe(false);
      await grantLibraryHost(engine, GRANT_ONLY, `client:${auth.principal!.id}`);
      expect(reads(await find(auth, GRANT_ONLY))).toBe(true);
    }, 120_000);

    test("an owner's connection limited to part of the brain needs a grant, and an unlimited one does not", async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second-source', 'second-source') ON CONFLICT DO NOTHING");
      try {
        await mint('owner-secret', 'owner-key', 'owner-example');
        const auth = await verify('owner-secret');
        const whole = { ...auth, hasSourceGrant: true, sourceId: 'default', allowedSources: ['default', 'second-source'] };
        expect(reads(await find(whole, SHARED))).toBe(true);
        for (const limit of [{ allowedSources: ['default'] }, { boundSlugPrefixes: ['notes/'] }, { allowedOperations: ['search', 'library_list'] }]) {
          const limited = { ...whole, ...limit };
          expect(reads(await find(limited, SHARED))).toBe(false);
          expect((await call(limited, 'library_list', {})).all).not.toContain(SHARED);
          await grantLibraryHost(engine, SHARED, 'member:owner-example');
          expect(reads(await find(limited, SHARED))).toBe(true);
          await revokeLibraryHost(engine, SHARED, 'member:owner-example');
        }
        expect(reads(await find({ ...whole, allowedOperations: ['search', 'library_list', 'library_cite'] }, SHARED))).toBe(true);
        await engine.executeRaw("INSERT INTO access_member_sources (source_id, member_id) VALUES ('second-source', 'bob-example')");
        expect(reads(await find({ ...whole, allowedSources: ['default'] }, SHARED))).toBe(true);
      } finally {
        await engine.executeRaw("DELETE FROM access_member_sources WHERE source_id = 'second-source'");
        await engine.executeRaw("DELETE FROM sources WHERE id = 'second-source'");
      }
    }, 120_000);

    test('a room answer that loses its marks to the response cap leaves the archive text out', async () => {
      await engine.setConfig('search.tokenBudget', '100000');
      await engine.setConfig('mcp.answer_bytes', '0');
      await engine.setConfig('search.long_page_unit', 'section');
      for (let i = 0; i < 100; i++) await importFromContent(engine, `notes/relief-${i}`, `---\ntitle: Relief ${i}\n---\n${`relief committees note ${i} ${'x'.repeat(60)}\n`.repeat(40)}`, { sourceId: 'default', noEmbed: true });
      await mint('owner-secret', 'owner-key', 'owner-example');
      const auth = await verify('owner-secret');
      const params = { query: WORDS, libraries: [SHARED], limit: 100 };
      await call(auth, 'search', params);
      const plain = await call(auth, 'search', params);
      const { all: _all, ...frame } = plain;
      const bytes = encodedFrameBytes(frame);
      expect(bytes).toBeGreaterThan(EGRESS_CAP_MIN);
      const evidence = (plain._meta as { retrieval: { library_evidence: { items: Array<{ excerpt: string }> } } }).retrieval.library_evidence;
      const quote = evidence.items[0]!.excerpt.slice(0, 40);
      const shown = (out: { content?: unknown }) => (out.content as Array<{ text: string }>).slice(1).map(b => b.text).join('\n');
      expect(shown(plain)).toContain(quote);
      await engine.setConfig('mcp.max_result_bytes_http', String(bytes + 1200));
      const marked = await call(auth, 'search', params, { room: { header: 'bob-example' } });
      expect((marked._meta as { room?: unknown }).room).toEqual({ complete: false, unavailable: 'response_cap' });
      expect(shown(marked)).not.toContain(quote);
      expect(shown(marked)).not.toContain('cit:v1:');
    }, 240_000);

    test('a room answer whose marking fails leaves the archive text out', async () => {
      await mint('owner-secret', 'owner-key', 'owner-example');
      const retrieval = ((await find(await verify('owner-secret'), SHARED))._meta as { retrieval: Record<string, unknown> }).retrieval;
      const out = await assessRoom(engine, { op: 'search', result: { unclonable: () => 1 }, retrieval, declaration: readRoomDeclaration(undefined, { room: ['bob-example'] }).declaration!, sourceId: 'default',
        caller: { access: currentCallerAccess(), transport: 'http' } });
      expect(out.meta.unavailable).toBe('mark_failed');
      const items = (out.retrieval as { library_evidence: { items: Array<{ room_access: unknown }> } }).library_evidence.items;
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(item.room_access).toEqual({ readable: 'unknown', reason: 'mark_failed' });
    }, 120_000);

    test("a member's doctor says the same thing whether or not a library is unhealthy", async () => {
      const emptyHome = mkdtempSync(join(home, 'empty-'));
      expect((await librariesDoctorCheck(engine, emptyHome)).status).toBe('warn');
      const [bad, good] = await withEnv({ GBRAIN_ENFORCED_MEMBER: 'bob-example' }, async () => [await librariesDoctorCheck(engine, emptyHome), await librariesDoctorCheck(engine, home)]);
      expect(bad).toEqual(good!);
      expect(JSON.stringify(bad)).not.toContain('archive');
    }, 60_000);

    test('a storage error is not described to a caller who lost access while it happened', async () => {
      const id = await mint('alice-secret', 'alice-key', 'alice-example');
      await grantLibraryHost(engine, GRANT_ONLY, 'member:alice-example');
      const auth = await verify('alice-secret');
      const cite = citation(await find(auth, GRANT_ONLY));
      rmSync(archives[1]!, { recursive: true, force: true });
      const told = await call(auth, 'library_cite', { citation_id: cite });
      expect(told.isError).toBe(true);
      expect(told.all).not.toContain('library_citation_not_found');
      const refused = await during(() => engine.executeRaw('UPDATE access_tokens SET revoked_at = now() WHERE id::text = $1', [id]), () => call(auth, 'library_cite', { citation_id: cite }));
      expect(refused.all).toContain('library_citation_not_found');
    }, 120_000);
  });
}
