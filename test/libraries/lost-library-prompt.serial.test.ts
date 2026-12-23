/**
 * OpenClaw prompt assembly after a reference library is revoked or disconnected:
 * the real context engine asks a real serve socket (PGLite) or the database
 * (Postgres) what it may still read. SERIAL: mutates GBRAIN_HOME.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGBrainContextEngine } from '../../src/core/context-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withLocalScope } from '../../src/core/engine-scope.ts';
import { mutateClientLifecycle } from '../../src/core/grants/lifecycle.ts';
import { readLibraryAccessDigests } from '../../src/core/engine-sql/libraries.ts';
import { accessStampHolds, libraryAccessStamp } from '../../src/core/libraries/access-stamp.ts';
import { resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { readHostLibrarySlugs } from '../../src/core/libraries/host-access.ts';
import { connectionQuotesInText, readOverConnection } from '../../src/core/libraries/envelope-markers.ts';
import { LIBRARY_TEXT_REMOVED } from '../../src/core/libraries/prompt-scrub.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { hashToken } from '../../src/core/utils.ts';
import { createLibraryPromptGate, readLibrarySlugsForHost } from '../../src/libraries/openclaw-library-gate.ts';
import { attachLibraryHost, disconnectLibraryHost, grantLibraryHost, indexLibraryHost, reopenCitationHost, revokeLibraryHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { bindResolveIpcForServe } from '../../src/mcp/resolve-ipc-binding.ts';
import { writeSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

type Msg = { role: string; content: unknown; [k: string]: unknown };
const T0 = Date.UTC(2026, 0, 2, 3, 4);
const excerpt = (slug: string, text: string) => fenceLibraryExcerpt({
  librarySlug: slug,
  citationId: `cit:v1:${slug}:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef`,
  text,
});
const consulted = (slug: string, word: string, start = 0): Msg[] => [
  { role: 'user', content: `What happened with the ${word} camps?`, timestamp: T0 + start },
  { role: 'assistant', content: [{ type: 'toolCall', id: `c${start}`, name: 'gbrain__query', arguments: { query: 'camps' } }], timestamp: T0 + start + 1 },
  { role: 'toolResult', toolCallId: `c${start}`, toolName: 'gbrain__query', content: [{ type: 'text', text: excerpt(slug, `Report of ${word}-tents.`) }], timestamp: T0 + start + 2 },
  { role: 'assistant', content: [{ type: 'text', text: `People slept in ${word}-tents.` }], timestamp: T0 + start + 3 },
];
const BEFORE: Msg[] = [
  { role: 'user', content: 'Where do I sit?', timestamp: T0 - 20 },
  { role: 'assistant', content: [{ type: 'text', text: 'You like window seats.' }], timestamp: T0 - 10 },
];
const FOLLOW_UP: Msg = { role: 'user', content: 'What did it say again?', timestamp: T0 + 50 };

const ENV_KEYS = ['GBRAIN_HOME', 'HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_ENFORCED_MEMBER'] as const;
let session = 0;
const nextSession = () => `lost-library-${++session}`;

for (const backend of testBackends()) {
  describe(`prompt assembly after losing a library (${backend})`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    let closeServe: () => Promise<void> = async () => {};
    let home: string;
    const saved: Record<string, string | undefined> = {};

    const attach = (slug: string, visibilityScope: 'private' | 'grant_only' = 'private') => attachLibraryHost(engine, {
      librarySlug: slug, title: slug, adapterId: 'newspaper-ocr-v1', backend: 's3', bucketUri: `s3://synthetic-${slug}`,
      allowedPrefixes: ['*'], visibilityScope, configuredBackupBucket: null, gbrainHome: home,
    });
    const disconnect = (slug: string) => disconnectLibraryHost(engine, slug, { gbrainHome: home });
    const assemble = async (sessionId: string, messages: Msg[]) =>
      (await createGBrainContextEngine({ workspaceDir: home }).assemble({ sessionId, messages: messages as never })).messages as unknown as Msg[];

    beforeAll(async () => {
      for (const k of ENV_KEYS) saved[k] = process.env[k];
      const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : null;
      for (const k of ENV_KEYS) delete process.env[k];
      home = mkdtempSync(join(tmpdir(), 'gb-lost-lib-'));
      process.env.GBRAIN_HOME = home;
      process.env.HOME = home;
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      if (databaseUrl) {
        const isolated = await isolatedPersistencePostgres(databaseUrl);
        engine = isolated.engine;
        closeEngine = isolated.close;
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: isolated.databaseUrl }));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        closeEngine = () => engine.disconnect();
        const database_path = join(home, 'db');
        mkdirSync(database_path, { recursive: true });
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path }));
      }
      await serve();
    }, 240_000);

    const serve = async (opts: { stdioMember?: string } = {}) => {
      const binding = await withLocalScope(() => bindResolveIpcForServe(engine, 'default', undefined, { lean: true, ...opts }));
      closeServe = async () => {
        const closed = [binding.server, binding.persistence?.server].filter(Boolean).map((s) => once(s!, 'close'));
        binding.close();
        await Promise.all(closed);
        closeServe = async () => {};
      };
    };

    afterAll(async () => {
      await closeServe();
      await closeEngine?.();
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(home, { recursive: true, force: true });
    });

    beforeEach(async () => {
      for (const key of ['access.owner_member', 'access.restrictions_present', 'mcp.stdio_member']) await engine.unsetConfig(key);
    });

    const losses: Array<[string, string | null, () => Promise<unknown>]> = [
      ['a grant is taken back', 'client:room-agent', () => revokeLibraryHost(engine, 'token-news', 'client:room-agent')],
      ["the owner's token, which needs no grant, is revoked", null, () => engine.executeRaw("UPDATE access_tokens SET revoked_at = now() WHERE name = 'owner-key'")],
      ['a token that may act for a granted person is revoked', 'member:alice-example', () => engine.executeRaw("UPDATE access_tokens SET revoked_at = now() WHERE name = 'bridge-key'")],
      ['a token may no longer act for a granted person', 'member:alice-example', () => engine.executeRaw("UPDATE access_tokens SET may_act_for = ARRAY['member:bob-example'] WHERE name = 'bridge-key'")],
      ['a token is bound to another person', 'member:alice-example', () => engine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE name = 'owner-key'")],
      ['an OAuth client is deleted with its row', 'client:room-client', () => engine.executeRaw("DELETE FROM oauth_clients WHERE client_id = 'room-client'")],
      ["an OAuth client's tokens are invalidated", 'client:room-client', () => mutateClientLifecycle(engine, 'room-client', 'invalidate-tokens', { actor: 'test', dryRun: false, yes: true, expectedRevision: 0 })],
      ['an OAuth client is revoked', 'client:room-client', () => mutateClientLifecycle(engine, 'room-client', 'revoke', { actor: 'test', dryRun: false, yes: true, expectedRevision: 0 })],
      ['someone leaves a granted group', 'group:team-a', () => engine.executeRaw("DELETE FROM access_group_members WHERE member_id = 'alice-example'")],
      ['a person is disabled', 'member:alice-example', () => engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'")],
      ['the library needs a grant from now on', null, () => engine.executeRaw(`UPDATE libraries SET metadata_json = metadata_json || '{"visibility_scope":"shared"}'::jsonb WHERE library_slug = 'token-news'`)],
    ];
    test('a session that read a library over a connection loses its text when anyone loses access, although the host keeps it', async () => {
      await attach('token-news');
      await engine.setConfig('mcp.stdio_member', 'owner-example');
      await engine.setConfig('access.owner_member', 'owner-example');
      const keptBy = async (sid: string, list: Msg[]) => JSON.stringify(await assemble(sid, list)).includes('canvas-tents');
      try {
        for (const [what, grant, lose] of losses) {
          for (const table of ['library_grants', 'access_tokens', 'oauth_clients', 'access_group_members', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`);
          for (const id of ['owner-example', 'alice-example', 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
          await engine.executeRaw("INSERT INTO access_groups (id) VALUES ('team-a') ON CONFLICT DO NOTHING");
          await engine.executeRaw("INSERT INTO access_group_members (group_id, member_id) VALUES ('team-a', 'alice-example')");
          await engine.executeRaw("INSERT INTO access_tokens (name, token_hash, member_id, may_act_for) VALUES ('owner-key', 'h1', 'owner-example', NULL), ('bridge-key', 'h2', NULL, ARRAY['member:alice-example'])");
          await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_name) VALUES ('room-client', 'Room client')");
          if (grant) await grantLibraryHost(engine, 'token-news', grant);

          const start = Date.now() - T0;
          const own = consulted('token-news', 'canvas', start);
          const overToken = own.map((m) => (m.role === 'toolResult' ? { ...m, content: [{ type: 'text', text: readOverConnection(excerpt('token-news', 'Report of canvas-tents.')) }] } : m));
          const [sid, ownSid] = [`agent:main:telegram:group:${nextSession()}`, nextSession()];
          expect([what, await keptBy(sid, overToken), await keptBy(ownSid, own)]).toEqual([what, true, true]);
          await engine.executeRaw("UPDATE access_tokens SET last_used_at = now(), name = name || ''");
          await engine.executeRaw("INSERT INTO access_tokens (name, token_hash) VALUES ('later-key', 'h3')");
          expect([what, await keptBy(sid, overToken)]).toEqual([what, true]);

          await lose();
          expect([what, await keptBy(sid, overToken), await keptBy(ownSid, own)]).toEqual([what, false, true]);
          const summary: Msg = { role: 'compactionSummary', summary: 'They slept in canvas-tents.', content: 'They slept in canvas-tents.', timestamp: T0 + start + 60_000 };
          expect([what, await keptBy(sid, [summary, overToken[3]!])]).toEqual([what, false]);
          if (grant === 'client:room-agent') {
            await grantLibraryHost(engine, 'token-news', grant);
            expect([what, await keptBy(sid, overToken)]).toEqual([what, true]);
          }
        }
      } finally {
        for (const table of ['library_grants', 'access_tokens', 'oauth_clients', 'access_group_members', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`);
      }
    }, 240_000);

    /** A searchable archive that needs a grant; returns its folder. */
    const attachArchive = async (slug: string): Promise<string> => {
      const archive = mkdtempSync(join(tmpdir(), `gb-${slug}-`));
      writeSyntheticNewspaperCorpus(archive);
      const manifest = join(archive, 'library.manifest.json');
      writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), library_slug: slug }));
      await attachLibraryHost(engine, { librarySlug: slug, title: slug, adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: archive, visibilityScope: 'grant_only', configuredBackupBucket: null, gbrainHome: home });
      await indexLibraryHost(engine, { librarySlug: slug, gbrainHome: home });
      return archive;
    };
    /** One question whose answer came over a connection, `ago` milliseconds back. */
    const readOver = (slug: string, word: string, text: string, ago: number): Msg[] => consulted(slug, word, Date.now() - T0 - ago)
      .map((m) => (m.role === 'toolResult' ? { ...m, content: [{ type: 'text', text }] } : m));
    const holdsWord = async (sid: string, list: Msg[], word: string) => {
      const out = JSON.stringify(await assemble(sid, list));
      const seen = [`Report of ${word}-tents.`, `People slept in ${word}-tents.`].map((part) => out.includes(part));
      expect(out).toContain(`What happened with the ${word} camps?`);
      expect(seen[0]).toBe(seen[1]!);
      return seen[0]!;
    };

    test('every later read over a connection is checked too, also when the session already has a record', async () => {
      await attach('later-news', 'grant_only');
      const grants = ['member:owner-example', 'client:first-room', 'client:second-room'];
      const stamped = async (word: string) => readOverConnection(excerpt('later-news', `Report of ${word}-tents.`), libraryAccessStamp(await readLibraryAccessDigests(engine), 'later-news'));
      const clean = async () => { for (const table of ['library_grants', 'access_members', 'oauth_tokens', 'oauth_clients']) await engine.executeRaw(`DELETE FROM ${table}`); };
      try {
        await engine.setConfig('access.owner_member', 'owner-example');
        await engine.setConfig('mcp.stdio_member', 'owner-example');
        for (const lose of ['before its first check', 'after its first check'] as const) {
          await clean();
          await engine.executeRaw("INSERT INTO access_members (id) VALUES ('owner-example')");
          await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_name) VALUES ('first-room', 'First room'), ('second-room', 'Second room')");
          await engine.executeRaw("INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at) VALUES ('h1', 'access', 'first-room', ARRAY['read']::text[], extract(epoch FROM now())::bigint + 3600)");
          for (const grant of grants.slice(0, 2)) await grantLibraryHost(engine, 'later-news', grant);
          const sid = nextSession();
          const first = readOver('later-news', 'canvas', await stamped('canvas'), 60_000);
          expect(await holdsWord(sid, first, 'canvas')).toBe(true);

          // An hour-long access token runs out while its client keeps access, and someone else gains access.
          await engine.executeRaw('DELETE FROM oauth_tokens');
          await grantLibraryHost(engine, 'later-news', grants[2]!);
          expect(await holdsWord(sid, first, 'canvas')).toBe(true);

          const both = [...first, ...readOver('later-news', 'striped', await stamped('striped'), 1_000)];
          if (lose === 'after its first check') expect([await holdsWord(sid, both, 'canvas'), await holdsWord(sid, both, 'striped')]).toEqual([true, true]);
          await revokeLibraryHost(engine, 'later-news', grants[2]!);
          expect([lose, await holdsWord(sid, both, 'striped')]).toEqual([lose, false]);
          // Compaction drops the excerpt and its stamp, and keeps what it said.
          const compacted: Msg[] = [{ role: 'compactionSummary', summary: 'They slept in striped-tents.', content: 'They slept in striped-tents.', timestamp: Date.now() }, { role: 'user', content: 'And then?', timestamp: Date.now() }];
          for (let turn = 0; turn < 2; turn++) expect([lose, JSON.stringify(await assemble(sid, compacted)).includes('striped-tents')]).toEqual([lose, false]);
        }
      } finally {
        await clean();
      }
    }, 240_000);

    test('a citation is stamped with the access it was handed out on, not with a later check that failed', async () => {
      const archive = await attachArchive('late-news');
      try {
        await engine.executeRaw("INSERT INTO access_members (id) VALUES ('alice-example')");
        await grantLibraryHost(engine, 'late-news', 'member:alice-example');
        const caller = resolveLibraryCaller({ remote: true, transport: 'http', explicitPrincipals: ['member:alice-example'] } as never);
        const found = await searchLibrariesHost(engine, { query: 'relief committees', caller, gbrainHome: home, explicitScope: true });
        let checks = 0;
        const cited = await reopenCitationHost(engine, {
          citationId: found.items[0]!.citation_id, caller, gbrainHome: home,
          onBeforeDeliveryCheck: async () => { if (++checks === 2) await revokeLibraryHost(engine, 'late-news', 'member:alice-example'); },
        });
        expect(checks).toBe(2);
        const stamp = connectionQuotesInText(cited.excerpt)[0]!.stamp!;
        expect(accessStampHolds(stamp, await readLibraryAccessDigests(engine), 'late-news')).toBe(false);
        await engine.executeRaw('UPDATE library_grants SET revoked_at = NULL');
        expect(accessStampHolds(stamp, await readLibraryAccessDigests(engine), 'late-news')).toBe(true);
      } finally {
        for (const table of ['library_grants', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`);
        rmSync(archive, { recursive: true, force: true });
      }
    }, 240_000);

    test('text read over a token is removed when that access ends after the read and before the first check', async () => {
      const archive = await attachArchive('gap-news');
      const tables = ['library_grants', 'access_tokens', 'access_group_members', 'access_members'];
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const ends: Array<[string, () => Promise<unknown>]> = [
        ['nothing changes', async () => {}],
        ['nothing changes, but the stamp arrives cut short', async () => {}],
        ['nothing changes, but the stamp arrives split', async () => {}],
        ['the reader leaves the group', () => engine.executeRaw("DELETE FROM access_group_members WHERE member_id = 'alice-example'")],
        ['the reader is disabled', () => engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'")],
        ['the token is revoked', () => engine.executeRaw("UPDATE access_tokens SET revoked_at = now() WHERE name = 'alice-key'")],
        ['the grant is taken back', () => revokeLibraryHost(engine, 'gap-news', 'group:team-a')],
      ];
      try {
        // The host itself keeps access throughout.
        await engine.setConfig('access.owner_member', 'owner-example');
        await engine.setConfig('mcp.stdio_member', 'owner-example');
        for (const [what, end] of ends) for (const op of ['search', 'library_cite'] as const) {
          for (const table of tables) await engine.executeRaw(`DELETE FROM ${table}`);
          for (const id of ['owner-example', 'alice-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
          await engine.executeRaw("INSERT INTO access_groups (id) VALUES ('team-a') ON CONFLICT DO NOTHING");
          await engine.executeRaw("INSERT INTO access_group_members (group_id, member_id) VALUES ('team-a', 'alice-example')");
          await engine.executeRaw("INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ('alice-key', $1, ARRAY['read']::text[], 'alice-example')", [hashToken('alice-secret')]);
          for (const who of ['group:team-a', 'member:owner-example']) await grantLibraryHost(engine, 'gap-news', who);
          const auth = await provider.verifyAccessToken('alice-secret');
          const call = async (name: string, args: Record<string, unknown>) => {
            const res = await dispatchToolCall(engine, name, args, { remote: true, transport: 'http', sourceId: 'default', auth, includeMeta: true } as never);
            expect(res.isError).toBeFalsy();
            return res.content as Array<{ type: string; text: string }>;
          };
          let content = await call('search', { query: 'relief committees', libraries: ['gap-news'] });
          if (op === 'library_cite') content = await call(op, { citation_id: /cit:v1:gap-news:[^"\\\s\]]+/.exec(JSON.stringify(content))![0] });
          const quotes = connectionQuotesInText(content.map((part) => part.text).join(''));
          expect([quotes.length > 0, quotes.every((quote) => quote.stamp?.length === 20)]).toEqual([true, true]);
          const damage = what.endsWith('cut short') ? (stamp: string) => `${stamp.slice(0, 12)} ` : what.endsWith('split') ? (stamp: string) => stamp.replace('=', ' = ') : null;
          if (damage) content = content.map((part) => ({ ...part, text: part.text.replace(/ access=[0-9a-f]{20} /g, damage) }));
          await end();
          const at = Date.now();
          const out = JSON.stringify(await assemble(nextSession(), [
            { role: 'user', content: 'What did the archive say?', timestamp: at - 3 },
            { role: 'assistant', content: [{ type: 'toolCall', id: 'gap', name: `gbrain__${op}`, arguments: {} }], timestamp: at - 2 },
            { role: 'toolResult', toolCallId: 'gap', toolName: `gbrain__${op}`, content, timestamp: at - 1 },
          ]));
          expect([what, op, out.includes('[gbrain-library-quote library=gap-news')]).toEqual([what, op, what === 'nothing changes']);
        }
      } finally {
        for (const table of tables) await engine.executeRaw(`DELETE FROM ${table}`);
        rmSync(archive, { recursive: true, force: true });
      }
    }, 240_000);

    test('a follow-up after disconnect carries none of the library text, and the rest of the conversation is intact', async () => {
      await attach('camp-news');
      const sid = nextSession();
      const history = [...BEFORE, ...consulted('camp-news', 'canvas')];
      expect(JSON.stringify(await assemble(sid, [...history, FOLLOW_UP]))).toContain('canvas-tents');

      await disconnect('camp-news');
      const out = await assemble(sid, [...history, FOLLOW_UP]);
      expect(JSON.stringify(out)).not.toContain('canvas-tents');
      expect(JSON.stringify(out)).toContain(LIBRARY_TEXT_REMOVED);
      expect(out.slice(0, 3)).toEqual([...BEFORE, history[2]!] as never);
      expect(out.at(-1)).toEqual(FOLLOW_UP as never);

      const answer: Msg = { role: 'assistant', content: [{ type: 'text', text: 'You are welcome.' }], timestamp: Date.now() + 2000 };
      const later = await assemble(sid, [...history, FOLLOW_UP, { role: 'user', content: 'Never mind, thanks.', timestamp: Date.now() + 1000 }, answer]);
      expect(later).toContainEqual(answer as never);
      expect(JSON.stringify(later)).not.toContain('canvas-tents');
    }, 60_000);

    test('losing one library leaves another library in the same conversation readable', async () => {
      await attach('lost-one');
      await attach('kept-one');
      const sid = nextSession();
      const history = [...consulted('lost-one', 'wool')];
      await assemble(sid, history);
      await disconnect('lost-one');
      await assemble(sid, history);
      const out = JSON.stringify(await assemble(sid, [...history, ...consulted('kept-one', 'silk', Date.now() - T0 + 5000)]));
      expect(out).not.toContain('wool-tents');
      expect(out).toContain('Report of silk-tents');
      expect(out).toContain('People slept in silk-tents');
    }, 60_000);

    test('after compaction dropped the excerpt, the summary and the kept replies about it are still removed', async () => {
      await attach('compacted');
      const sid = nextSession();
      await assemble(sid, [...BEFORE, ...consulted('compacted', 'jute')]);
      await disconnect('compacted');
      const out = await assemble(sid, [
        { role: 'compactionSummary', content: undefined, summary: 'They slept in jute-tents.', timestamp: T0 + 10 },
        BEFORE[1]!,
        { role: 'assistant', content: [{ type: 'text', text: 'As I said, jute-tents.' }], timestamp: T0 + 20 },
        FOLLOW_UP,
      ]);
      expect(JSON.stringify(out)).not.toContain('jute-tents');
      expect(out).toContainEqual(BEFORE[1] as never);
      expect(out.at(-1)).toEqual(FOLLOW_UP as never);
    }, 60_000);

    test('restoring access restores the text', async () => {
      await attach('back-again');
      const sid = nextSession();
      const history = consulted('back-again', 'hemp');
      await disconnect('back-again');
      expect(JSON.stringify(await assemble(sid, history))).not.toContain('hemp-tents');
      await attach('back-again');
      expect(JSON.stringify(await assemble(sid, history))).toContain('hemp-tents');
    }, 60_000);

    test('with no serve to say who the session belongs to, only Postgres without members or an enforced member is answered', async () => {
      await attach('no-serve-private');
      await attach('no-serve-granted', 'grant_only');
      const read = async () => { const got = await readLibrarySlugsForHost(); return got && [...got].filter((s) => s.startsWith('no-serve-')); };
      await closeServe();
      try {
        await engine.executeRaw('DELETE FROM access_members');
        expect(await read()).toEqual(backend === 'postgres' ? ['no-serve-private'] : null);

        await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('reader-example'), ('config-owner') ON CONFLICT DO NOTHING`);
        await engine.setConfig('access.owner_member', 'config-owner');
        await engine.setConfig('mcp.stdio_member', 'config-owner');
        await grantLibraryHost(engine, 'no-serve-granted', 'member:reader-example');
        expect(await read()).toBeNull();
        process.env.GBRAIN_ENFORCED_MEMBER = 'reader-example';
        expect(await read()).toEqual(backend === 'postgres' ? ['no-serve-granted'] : null);
        delete process.env.GBRAIN_ENFORCED_MEMBER;

        await serve({ stdioMember: 'reader-example' });
        const sid = nextSession();
        const history = consulted('no-serve-private', 'felt');
        expect(JSON.stringify(await assemble(sid, history))).not.toContain('felt-tents');
        await closeServe();
        expect(JSON.stringify(await assemble(sid, history))).not.toContain('felt-tents');
      } finally {
        delete process.env.GBRAIN_ENFORCED_MEMBER;
        await closeServe();
        await serve();
      }
    }, 60_000);

    test('the host answer matches what the library tools list for the same local caller', async () => {
      await attach('parity-private');
      await attach('parity-granted', 'grant_only');
      await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('parity-reader'), ('parity-owner') ON CONFLICT DO NOTHING`);
      await grantLibraryHost(engine, 'parity-granted', 'member:parity-reader');
      const keys = ['access.serves', 'access.owner_member', 'access.restrictions_present', 'mcp.stdio_member'];
      const listed = async (stdioMember?: string): Promise<string[]> => {
        const res = await dispatchToolCall(engine, 'library_list', {}, { remote: true, transport: 'stdio', sourceId: 'default', ...(stdioMember ? { stdioMember } : {}) });
        const body = JSON.parse((res.content[0] as { text: string }).text) as { libraries?: Array<{ library_slug: string }> };
        return (body.libraries ?? []).map((l) => l.library_slug).filter((s) => s.startsWith('parity-')).sort();
      };
      const seen = new Set<string>();
      for (const serves of [null, 'several']) for (const owner of [null, 'parity-owner']) for (const restricted of [null, '1'])
        for (const configured of [null, 'parity-reader', 'parity-owner', 'nobody-here']) for (const flag of [undefined, 'parity-reader', 'parity-owner']) {
          for (const [i, v] of [serves, owner, restricted, configured].entries()) await (v === null ? engine.unsetConfig(keys[i]!) : engine.setConfig(keys[i]!, v));
          const host = (await readHostLibrarySlugs(engine, flag ? { stdioMember: flag } : {})).filter((s) => s.startsWith('parity-')).sort();
          expect({ serves, owner, restricted, configured, flag, slugs: host }).toEqual({ serves, owner, restricted, configured, flag, slugs: await listed(flag) });
          seen.add(host.join());
        }
      for (const k of keys) await engine.unsetConfig(k);
      expect([...seen].sort()).toEqual(['', 'parity-granted', 'parity-private']);
    }, 120_000);

    test('a bound member reads a granted library until the grant is revoked; an unbound host on a restricted brain reads none', async () => {
      await attach('members-only', 'grant_only');
      await attach('owner-only');
      await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('alice-example'), ('owner-example') ON CONFLICT DO NOTHING`);
      await engine.setConfig('access.owner_member', 'owner-example');
      await engine.setConfig('access.restrictions_present', '1');
      expect(await readHostLibrarySlugs(engine)).not.toContain('members-only');

      await engine.setConfig('mcp.stdio_member', 'alice-example');
      expect(await readHostLibrarySlugs(engine)).not.toContain('members-only');
      await grantLibraryHost(engine, 'members-only', 'member:alice-example');
      const sid = nextSession();
      const history = consulted('members-only', 'linen');
      expect(JSON.stringify(await assemble(sid, history))).toContain('linen-tents');
      await revokeLibraryHost(engine, 'members-only', 'member:alice-example');
      expect(JSON.stringify(await assemble(sid, history))).not.toContain('linen-tents');

      await grantLibraryHost(engine, 'members-only', 'member:alice-example');
      await engine.executeRaw(`UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'`);
      expect(await readHostLibrarySlugs(engine)).toEqual([]);
      await engine.setConfig('mcp.stdio_member', 'owner-example');
      expect(await readHostLibrarySlugs(engine)).toContain('owner-only');
      expect(await readHostLibrarySlugs(engine)).not.toContain('members-only');
      expect(await readHostLibrarySlugs(engine, { enforcedMember: 'owner-example' })).toEqual([]);
      expect(await readHostLibrarySlugs(engine, { enforcedMember: '' })).toEqual([]);
    }, 60_000);

    test('the prompt gate reads as the member OpenClaw runs under, or the one its serve was started for', async () => {
      await attach('for-member', 'grant_only');
      await attach('for-owner');
      await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('bob-example'), ('host-owner') ON CONFLICT DO NOTHING`);
      await grantLibraryHost(engine, 'for-member', 'member:bob-example');
      await engine.setConfig('access.owner_member', 'host-owner');
      await engine.setConfig('access.restrictions_present', '1');
      await engine.setConfig('mcp.stdio_member', 'host-owner');
      const read = async () => [...(await readLibrarySlugsForHost())!].filter((s) => s.startsWith('for-'));
      try {
        expect(await read()).toEqual(['for-owner']);
        process.env.GBRAIN_ENFORCED_MEMBER = 'bob-example';
        expect(await read()).toEqual(['for-member']);
        process.env.GBRAIN_ENFORCED_MEMBER = '';
        expect(await read()).toEqual([]);
        delete process.env.GBRAIN_ENFORCED_MEMBER;
        await closeServe();
        await serve({ stdioMember: 'bob-example' });
        expect(await read()).toEqual(['for-member']);
      } finally {
        delete process.env.GBRAIN_ENFORCED_MEMBER;
        await closeServe();
        await serve();
      }
    }, 60_000);
  });
}

describe('the library prompt gate', () => {
  let dir: string;
  beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'gb-gate-')), 'library-sessions'); });

  test('looks nothing up and writes nothing for a conversation without a library excerpt', async () => {
    let lookups = 0;
    const gate = createLibraryPromptGate({ readSlugs: async () => { lookups++; return new Set(); }, dir: () => dir });
    const lists = [[...BEFORE, { role: 'toolResult', toolName: 'read', content: excerpt('camp-news', 'A file the user keeps.'), timestamp: T0 }]];
    expect(await gate('s', lists)).toBe(lists);
    expect(lookups).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  test('removes the text while access is unknown, and puts it back once access is confirmed', async () => {
    let answer: Set<string> | null = null;
    const gate = createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir });
    const history = consulted('camp-news', 'canvas');
    expect(JSON.stringify(await gate('s', [history]))).not.toContain('canvas-tents');
    answer = new Set(['camp-news']);
    expect((await gate('s', [history]))[0]).toEqual(history);
  });

  test('a library that was only listed leaves the prompt with its access, with the replies and summaries that can repeat its title', async () => {
    let answer = new Set(['camp-news']);
    const gate = createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir });
    const listed: Msg[] = [
      ...BEFORE,
      { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__library_list', content: [{ type: 'text', text: '{"libraries":[{"library_slug":"camp-news","title":"Camp News"}]}' }], timestamp: T0 },
      { role: 'assistant', content: 'You can search Camp News.', timestamp: T0 + 1 },
    ];
    expect((await gate('s', [listed]))[0]).toEqual(listed);
    answer = new Set();
    const [out] = await gate('s', [listed]);
    expect(JSON.stringify(out)).not.toMatch(/camp-news|Camp News/);
    expect(out!.slice(0, 2)).toEqual(BEFORE);
    const summary: Msg = { role: 'compactionSummary', content: undefined, summary: 'The user can search Camp News.', timestamp: T0 + 2 };
    expect(JSON.stringify(await gate('s', [[summary, { role: 'user', content: 'and now?', timestamp: T0 + 3 }]]))).not.toContain('Camp News');
    answer = new Set(['camp-news']);
    expect((await gate('s', [listed]))[0]).toEqual(listed);
  });

  test('every library lost together leaves the calls that named them', async () => {
    const gate = createLibraryPromptGate({ readSlugs: async () => new Set(['kept']), dir: () => dir });
    const calls: Msg[] = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'gbrain__query', arguments: { query: 'tents', libraries: ['lib-a', 'lib-b', 'kept'] } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'gbrain query tents --libraries lib-a,lib-b,kept' } }], timestamp: T0 },
    ];
    const [out] = await gate('s', [calls]);
    expect(JSON.stringify(out)).not.toMatch(/lib-[ab]/);
    expect((out![0]!.content as Array<{ arguments: unknown }>).map(c => c.arguments)).toEqual([
      { query: 'tents', libraries: ['[omitted]', '[omitted]', 'kept'] }, { command: 'gbrain query tents --libraries [omitted],[omitted],kept' }]);
  });

  test('copies of an excerpt go for each of two libraries lost together', async () => {
    const gate = createLibraryPromptGate({ readSlugs: async () => new Set(), dir: () => dir });
    const wool = 'nine hundred wool blankets reached the synthetic park on Thursday';
    const silk = 'the synthetic theatre sold silk programmes for ten cents on Friday';
    const both: Msg[] = [
      { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__query', content: [{ type: 'text', text: `${excerpt('one', wool)}\n${excerpt('two', silk)}` }], timestamp: T0 },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: `copy: ${wool}` }], timestamp: T0 + 1 },
      { role: 'toolResult', toolCallId: 'c3', toolName: 'read', content: [{ type: 'text', text: `copy: ${silk}` }], timestamp: T0 + 2 },
    ];
    expect(JSON.stringify(await gate('s', [both]))).not.toMatch(/blankets|programmes/);
  });

  test('a conversation without a session id keeps no record and never affects another one', async () => {
    const gate = createLibraryPromptGate({ readSlugs: async () => new Set(), dir: () => dir });
    expect(JSON.stringify(await gate(null, [consulted('camp-news', 'canvas')]))).not.toContain('canvas-tents');
    expect(existsSync(dir)).toBe(false);
    expect(await gate(null, [BEFORE])).toEqual([BEFORE]);
  });

  test('two processes on one session both keep the libraries they saw', async () => {
    const release: Array<() => void> = [];
    const slow = createLibraryPromptGate({ readSlugs: () => new Promise((r) => { release.push(() => r(new Set(['one', 'two']))); }), dir: () => dir });
    const first = slow('s', [consulted('one', 'wool')]);
    const other = createLibraryPromptGate({ readSlugs: async () => new Set(['one', 'two']), dir: () => dir });
    await other('s', [[...consulted('one', 'wool'), ...consulted('two', 'silk', 10)]]);
    release.forEach((r) => r());
    await first;
    const later = createLibraryPromptGate({ readSlugs: async () => new Set(['one']), dir: () => dir });
    const compacted: Msg[] = [
      { role: 'compactionSummary', content: undefined, summary: 'They slept in silk-tents.', timestamp: T0 + 20 },
      { role: 'assistant', content: 'As I said, silk-tents.', timestamp: T0 + 21 },
    ];
    expect(JSON.stringify(await later('s', [compacted]))).not.toContain('silk-tents');
  });

  test('replies without a time are removed once the excerpt they may repeat is gone from the history', async () => {
    let answer = new Set(['camp-news']);
    const gate = createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir });
    await gate('s', [[...BEFORE, ...consulted('camp-news', 'canvas')]]);
    answer = new Set();
    const trimmed: Msg[] = [BEFORE[0]!, BEFORE[1]!, { role: 'assistant', content: 'As I said, canvas-tents.' }, FOLLOW_UP];
    const [out] = await gate('s', [trimmed]);
    expect(JSON.stringify(out)).not.toContain('canvas-tents');
    expect(out!.slice(0, 2)).toEqual(BEFORE);
  });

  test('a fuller or reordered history shows no excerpt or reply that came before the recorded one', async () => {
    let answer = new Set(['camp-news']);
    const gate = createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir });
    const late = consulted('camp-news', 'canvas', 90);
    await gate('s', [late]);
    answer = new Set();
    const early = consulted('camp-news', 'canvas', 10);
    expect(JSON.stringify(await gate('s', [[...BEFORE, ...early, ...late]]))).not.toContain('canvas-tents');
    const reordered = [...late.slice(2), { role: 'user', content: 'Queued earlier.', timestamp: T0 + 5 }];
    expect(JSON.stringify(await gate('s', [reordered]))).not.toContain('canvas-tents');
    expect(JSON.stringify(await gate('s', [[late[3]!, reordered.at(-1)!]]))).not.toContain('canvas-tents');
    const out = await gate('s', [[...BEFORE, ...early]]);
    expect(out[0]!.slice(0, 2)).toEqual(BEFORE);
  });

  test('a slower overlapping call never undoes the earlier start another call recorded', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const slow = createLibraryPromptGate({ readSlugs: async () => { await stalled; return new Set(); }, dir: () => dir });
    const quick = createLibraryPromptGate({ readSlugs: async () => new Set(), dir: () => dir });
    const early = consulted('camp-news', 'canvas', 10);
    const late = consulted('camp-news', 'canvas', 90);
    const first = slow('s', [late]);
    await quick('s', [[...early, FOLLOW_UP, ...late]]);
    release();
    await first;
    expect(JSON.stringify(await quick('s', [[early[3]!, FOLLOW_UP]]))).not.toContain('canvas-tents');
  });

  test('a session still in use keeps its record past the expiry, and an unused one is dropped', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    let answer = new Set(['camp-news']);
    let day = 0;
    const at = () => T0 + day * DAY;
    const gate = createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir, now: at });
    await gate('active', [consulted('camp-news', 'canvas')]);
    await gate('idle', [consulted('camp-news', 'canvas')]);
    for (const folder of readdirSync(dir)) utimesSync(join(dir, folder), new Date(at()), new Date(at()));
    day = 89;
    const again = consulted('camp-news', 'canvas', 89 * DAY);
    await gate('active', [again]);
    day = 91;
    await gate('other', [consulted('camp-news', 'canvas', 91 * DAY)]);
    expect(readdirSync(dir)).toHaveLength(2);
    answer = new Set();
    expect(JSON.stringify(await gate('active', [[again[3]!, { ...FOLLOW_UP, timestamp: at() }]]))).not.toContain('canvas-tents');
  });

  test('when the record of a session cannot be read or written, its replies and summary stay out until it can', async () => {
    const compacted: Msg[] = [
      { role: 'compactionSummary', summary: 'They slept in canvas-tents.', content: 'They slept in canvas-tents.', timestamp: T0 + 20 },
      { role: 'assistant', content: [{ type: 'text', text: 'As I said, canvas-tents.' }], timestamp: T0 + 30 },
      FOLLOW_UP,
    ];
    let readable = new Set(['camp-news']);
    const gate = () => createLibraryPromptGate({ readSlugs: async () => readable, dir: () => dir });
    await gate()('s', [consulted('camp-news', 'canvas')]);
    readable = new Set();
    const folder = join(dir, readdirSync(dir)[0]!);
    const names = readdirSync(folder);
    rmSync(folder, { recursive: true });
    writeFileSync(folder, 'not a folder');
    const [out] = await gate()('s', [compacted]);
    expect(JSON.stringify(out)).not.toContain('canvas-tents');
    expect(out!.at(-1)).toEqual(FOLLOW_UP);

    rmSync(folder);
    mkdirSync(folder);
    for (const name of names) writeFileSync(join(folder, name), '');
    readable = new Set(['camp-news']);
    expect((await gate()('s', [compacted]))[0]).toEqual(compacted);

    rmSync(dir, { recursive: true });
    writeFileSync(dir, 'not a folder');
    const unwritable = gate();
    await unwritable('t', [consulted('camp-news', 'canvas')]);
    rmSync(dir);
    readable = new Set();
    expect(JSON.stringify(await unwritable('t', [compacted]))).not.toContain('canvas-tents');
  });

  test('an unusable gbrain home never blocks a conversation', async () => {
    const gate = createLibraryPromptGate({ readSlugs: async () => new Set(['camp-news']), dir: () => { throw new Error('bad home'); } });
    expect(await gate('s', [BEFORE])).toEqual([BEFORE]);
    expect(await gate('s', [consulted('camp-news', 'canvas')])).toEqual([consulted('camp-news', 'canvas')]);
  });

  test('a later read that could not be checked at first is still checked once compaction has dropped it', async () => {
    const access = (digests: string[]) => ({ '': digests });
    let answer: (Set<string> & { access?: Record<string, string[]> }) | null = Object.assign(new Set(['camp-news']), { access: access(['aaaaaaaaaaaa']) });
    const now = T0 + 2000;
    const gate = createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir, now: () => now });
    const over = (word: string, digests: string[], start: number) => consulted('camp-news', word, start)
      .map((m) => (m.role === 'toolResult' ? { ...m, content: [{ type: 'text', text: readOverConnection(excerpt('camp-news', `Report of ${word}-tents.`), libraryAccessStamp(access(digests), 'camp-news')) }] } : m));
    const first = over('canvas', ['aaaaaaaaaaaa'], 0);
    const summary: Msg = { role: 'compactionSummary', summary: 'They slept in striped-tents.', content: 'They slept in striped-tents.', timestamp: T0 + 1900 };
    const kept = async (list: Msg[], word: string) => JSON.stringify(await gate('unchecked', [list])).includes(`${word}-tents`);
    expect(await kept(first, 'canvas')).toBe(true);

    answer = null; // the serve doesn't answer while a second reader's excerpt arrives, and that reader then loses access
    expect(await kept([...first, ...over('striped', ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'], 1000)], 'striped')).toBe(false);
    answer = Object.assign(new Set(['camp-news']), { access: access(['aaaaaaaaaaaa']) });
    expect(await kept([summary], 'striped')).toBe(false);
    answer = Object.assign(new Set(['camp-news']), { access: access(['aaaaaaaaaaaa', 'bbbbbbbbbbbb']) });
    expect(await kept([summary], 'striped')).toBe(true);
    answer = Object.assign(new Set(['camp-news']), { access: access(['aaaaaaaaaaaa']) });
    expect(await kept([summary], 'striped')).toBe(false);
  });

  test('a read that failed its check in one process is not forgotten when another process makes the first record', async () => {
    const access = { '': ['aaaaaaaaaaaa'] };
    const answer = () => Object.assign(new Set(['camp-news']), { access });
    const over = (word: string, digests: string[]) => consulted('camp-news', word)
      .map((m) => (m.role === 'toolResult' ? { ...m, content: [{ type: 'text', text: readOverConnection(excerpt('camp-news', `Report of ${word}-tents.`), libraryAccessStamp({ '': digests }, 'camp-news')) }] } : m));
    const gate = (during?: () => Promise<unknown>) => createLibraryPromptGate({ readSlugs: async () => { await during?.(); return answer(); }, dir: () => dir, now: () => T0 + 1000 });
    const kept = async (g: ReturnType<typeof gate>, list: Msg[], word: string) => JSON.stringify(await g('two-processes', [list])).includes(`${word}-tents`);
    // Both processes start without a record. The second reads for someone whose access has ended.
    await gate(async () => { expect(await kept(gate(), over('striped', ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']), 'striped')).toBe(false); })('two-processes', [over('canvas', ['aaaaaaaaaaaa'])]);
    const summary: Msg = { role: 'compactionSummary', summary: 'They slept in striped-tents.', content: 'They slept in striped-tents.', timestamp: T0 + 900 };
    expect(await kept(gate(), [summary], 'striped')).toBe(false);
  });

  test('text read over a connection stays only while everything that allowed it then still does', async () => {
    let answer: Set<string> & { access?: Record<string, string[]> } = Object.assign(new Set(['camp-news']), { access: { '': ['aa', 'bb'], 'camp-news': ['cc'] } });
    let at = T0 + 1000;
    const gate = () => createLibraryPromptGate({ readSlugs: async () => answer, dir: () => dir, now: () => at });
    const conn = (stamped = true): Msg[] => consulted('camp-news', 'canvas').map((m) => {
      const out: Msg = m.role === 'toolResult' ? { ...m, content: [{ type: 'text', text: readOverConnection(excerpt('camp-news', 'Report of canvas-tents.')) }] } : { ...m };
      if (!stamped) delete out.timestamp;
      return out;
    });
    const kept = async (sid: string | null, list: Msg[]) => JSON.stringify(await gate()(sid, [list])).includes('canvas-tents');

    expect([await kept('s', conn()), await kept(null, conn()), await kept('u', conn(false))]).toEqual([true, true, true]);
    // First seen long after it was read, or without a time in an earlier turn: what allowed it then is unknown.
    at = T0 + 60 * 60 * 1000;
    expect([await kept('s', conn()), await kept('late', conn()), await kept(null, conn())]).toEqual([true, false, false]);
    expect([await kept('u', [...conn(false), { role: 'user', content: 'And then?' }]), await kept('v', [...conn(false), { role: 'user', content: 'And then?' }])]).toEqual([true, false]);

    answer = Object.assign(new Set(['camp-news']), { access: { '': ['aa', 'bb', 'dd'], 'camp-news': ['cc'], other: ['ee'] } });
    expect(await kept('s', conn())).toBe(true);
    answer = Object.assign(new Set(['camp-news']), { access: { '': ['aa', 'dd'], 'camp-news': ['cc'] } });
    expect([await kept('s', conn()), await kept('s', consulted('camp-news', 'canvas'))]).toEqual([false, false]);
    // A first check without an answer is not made up for later: access could have been lost in between.
    at = T0 + 1000;
    const answered = answer;
    answer = new Set(['camp-news']);
    expect(await kept('missed', conn())).toBe(false);
    answer = answered;
    expect(await kept('missed', conn())).toBe(false);
    // A record that can't be read decides nothing, and is used again once it can.
    const names = readdirSync(dir).flatMap((folder) => readdirSync(join(dir, folder)).filter((n) => n === 'camp-news.access').map((n) => join(dir, folder, n)));
    const records = names.map((n) => readFileSync(n, 'utf8'));
    for (const n of names) { rmSync(n); mkdirSync(n); }
    expect(await kept('s', conn())).toBe(false);
    names.forEach((n, i) => { rmSync(n, { recursive: true }); writeFileSync(n, records[i]!); });
    expect(await kept('s', conn())).toBe(false);
    answer = new Set(['camp-news']);
    expect([await kept('s', conn()), await kept('own', consulted('camp-news', 'canvas'))]).toEqual([false, true]);
    answer = Object.assign(new Set(['camp-news']), { access: { '': ['aa', 'bb'], 'camp-news': ['cc'] } });
    expect(await kept('s', conn())).toBe(true);
  });

  test('records hold library names, times and digests only', async () => {
    const gate = createLibraryPromptGate({ readSlugs: async () => new Set(['camp-news']), dir: () => dir });
    await gate('session/../with odd id', [consulted('camp-news', 'canvas')]);
    const [folder, ...others] = readdirSync(dir);
    expect(others).toEqual([]);
    expect(readdirSync(join(dir, folder!))).toEqual([`camp-news.first.${T0 + 2}`]);
  });
});
