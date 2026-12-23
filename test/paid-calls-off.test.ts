/**
 * `mcp.paid_calls_off`: the owner's switch for one connection's paid model calls.
 *
 * Protects: a listed client's search, query, think, page writes (single, batch, append), saved facts and jobs make no
 * paid call, now or when the queue or the embed sweep later reaches what the client saved; search falls back to words
 * and the answer says why; an unlisted client, the owner and shared background work keep their paid calls.
 * Fails when: a call path skips the switch, the page a listed client saved is embedded by the next sweep, the effect
 * worker its call woke up inherits the switch, or an unreadable list means nobody.
 * Real seams: tokens verified by the serve --http verifier, MCP dispatch, the durable write path, the real gateway with
 * stub transports. Every "none" has the same call from an unlisted client as its positive control.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, isAvailable, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { mountWebhooks } from '../src/commands/serve-http-webhooks.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runEmbed, runEmbedCore } from '../src/commands/embed.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PREAPPROVE_PAID_MAX_USD_PER_RUN, setConsentPreapproval } from '../src/core/consent-preapproval.ts';
import { computeRemediationPlan } from '../src/core/remediation/index.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { authorityDigest, authorizeJobExecution, type SubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { paidCallsOffLine, paidCallsOffValueRefusal } from '../src/commands/config/paid-calls-off-value.ts';
import { PAID_CALLS_OFF_KEY, paidCallsAreOff, parsePaidCallsOff, withPaidCallsOff } from '../src/core/paid-calls-off.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { waitFor } from './helpers/wait-for.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withEnv } from './helpers/with-env.ts';

const CHAT = 'anthropic:claude-sonnet-4-6';
const EMBED = 'openai:text-embedding-3-large';
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test-fake' };
const BODY = 'Meeting note about the quarterly roadmap with acme-example and its pricing tiers. '.repeat(4);
const page = (title: string, body = BODY) => `---\ntype: meeting\ntitle: ${title}\n---\n${body}`;

test('the list: ids, all, a JSON array; a value nobody can read stops everyone, an empty one nobody', () => {
  expect([...parsePaidCallsOff(' a, b ,') as Set<string>]).toEqual(['a', 'b']);
  expect([...parsePaidCallsOff('["a","b"]') as Set<string>]).toEqual(['a', 'b']);
  expect(parsePaidCallsOff('a,ALL')).toBe('all');
  expect(parsePaidCallsOff('["a"')).toBe('all');
  expect(parsePaidCallsOff('[1]')).toBe('all');
  for (const empty of [null, undefined, '', '  ', '[]']) expect((parsePaidCallsOff(empty) as Set<string>).size).toBe(0);
});

for (const kind of testBackends()) {
  describe(`paid calls off for one client (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let wire: Tripwire;
    const tokens: Record<string, { token: string; id: string }> = {};
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });

    async function call(who: 'guest' | 'friend' | 'oauth', op: string, params: Record<string, unknown>) {
      const auth = await provider().verifyAccessToken(tokens[who]!.token) as unknown as AuthInfo;
      const out = await withEnv(KEYS, () => dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'], sessionId: randomUUID() }));
      const notices = ((out._meta as { gbrain_notices?: Array<{ code: string; why: string }> } | undefined)?.gbrain_notices ?? []).map(n => n.code);
      return { isError: out.isError === true, notices, body: JSON.parse(out.content[0]!.text!) as Record<string, any> };
    }
    async function drain() {
      // The shared consumer may have claimed an effect this loop doesn't see, so it ends on the queue's own state.
      await withEnv(KEYS, () => waitFor(async () => {
        await runPersistenceEffects(engine, { engine: kind }, { hostId: localHostId(), limit: 32 });
        return !(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state='running' OR (state='queued' AND next_attempt_at<=now()) LIMIT 1")).length;
      }, { timeoutMs: 20_000, label: 'the write effects to finish' }));
    }
    const kinds = () => wire.events.map(e => e.call.kind);
    const vectors = async (slug: string) => (await engine.executeRaw<{ n: number }>('SELECT count(cc.embedded_at)::int AS n FROM content_chunks cc JOIN pages p ON p.id=cc.page_id WHERE p.slug=$1', [slug]))[0]!.n;
    const hold = async (slug: string) => (await engine.executeRaw<{ state: string; reason: string | null }>('SELECT b.state,b.reason FROM page_embedding_budget b JOIN pages p ON p.id=b.page_id WHERE p.slug=$1', [slug]))[0];
    const factJobs = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM persistence_effects WHERE kind='facts-backstop'"))[0]!.n;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      for (const name of ['guest', 'friend']) tokens[name] = await mintLegacyToken(engine, { name, scopes: ['read', 'write', 'admin'], takesHolders: ['world'], sourceGrant: ['default'] });
      await engine.setConfig('models.think', CHAT);
      await engine.setConfig('facts.extraction_model', CHAT);
      wire = installTripwire();
    }, 240_000);
    beforeEach(async () => {
      configureGateway({ embedding_model: EMBED, embedding_dimensions: 1536, chat_model: CHAT, expansion_model: CHAT, env: KEYS });
      __setEmbedTransportForTests(async ({ values }: { values: string[] }) => ({ embeddings: values.map((v, i) => Array.from({ length: 1536 }, (_, j) => ((v.length + i + j) % 7) / 7 + 0.01)), usage: { tokens: values.length * 4 } }) as never);
      __setChatTransportForTests(async () => ({ text: '{"answer":"Roadmap.","citations":[],"gaps":[],"facts":[]}', blocks: [{ type: 'text', text: '{"answer":"Roadmap.","citations":[],"gaps":[],"facts":[]}' }], stopReason: 'end',
        usage: { input_tokens: 40, output_tokens: 4, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: CHAT, providerId: 'anthropic' }) as never);
      await engine.setConfig(PAID_CALLS_OFF_KEY, tokens.guest!.id);
      wire.reset();
    });
    afterEach(async () => { await disposePersistenceConsumer(engine); });
    afterAll(async () => {
      wire?.dispose(); __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway();
      await close?.();
    }, 60_000);

    test('a saved page queues no embedding and no facts, stays out of the next sweep, and the friend\'s page does both', async () => {
      const facts = await factJobs();
      const saved = await call('guest', 'put_page', { slug: 'meetings/guest-one', content: page('Guest one') });
      expect(saved.isError).toBe(false);
      expect(saved.body.embedding_state).toBe('deferred');
      expect(saved.body.facts_backstop).toEqual({ skipped: 'paid_calls_off' });
      expect(saved.notices).toContain('paid_calls_off');
      const batch = await call('guest', 'put_pages', { request_id: randomUUID(), pages: [{ slug: 'meetings/guest-two', content: page('Guest two') }, { slug: 'meetings/guest-three', content: page('Guest three') }] });
      expect(batch.isError).toBe(false);
      await drain();
      await withEnv(KEYS, () => runEmbedCore(engine, { stale: true, quiet: true } as never));
      expect(wire.events).toEqual([]);
      expect(wire.egress).toEqual([]);
      expect(await factJobs()).toBe(facts);
      for (const slug of ['meetings/guest-one', 'meetings/guest-two', 'meetings/guest-three']) {
        expect(await vectors(slug)).toBe(0);
        expect(await hold(slug)).toEqual({ state: 'held', reason: 'paid_calls_off' });
      }

      const friend = await call('friend', 'put_page', { slug: 'meetings/friend-one', content: page('Friend one') });
      expect(friend.notices).not.toContain('paid_calls_off');
      await drain();
      expect(kinds()).toContain('embedding');
      expect(await vectors('meetings/friend-one')).toBeGreaterThan(0);
      expect(await factJobs()).toBe(facts + 1);
    }, 60_000);

    test('someone who may use paid calls ends the wait by writing the page', async () => {
      await call('guest', 'put_page', { slug: 'meetings/handover', content: page('Handover') });
      await drain();
      expect(await vectors('meetings/handover')).toBe(0);
      const current = await call('friend', 'get_page', { slug: 'meetings/handover', include_content: true });
      const edited = await call('friend', 'put_page', { slug: 'meetings/handover', content: page('Handover', `${BODY} Reviewed.`), expected_revision: current.body.revision });
      expect(edited.isError).toBe(false);
      await drain();
      expect(await vectors('meetings/handover')).toBeGreaterThan(0);
      expect(await hold('meetings/handover')).toMatchObject({ state: 'open' });
    }, 60_000);

    test('text a listed client appends, and a page over 1 MiB it saves, wait too; gbrain embed --held is the owner\'s yes', async () => {
      await call('friend', 'put_page', { slug: 'meetings/append-one', content: page('Append one') });
      await drain();
      const before = await vectors('meetings/append-one');
      expect(before).toBeGreaterThan(0);
      wire.reset();
      const appended = await call('guest', 'append_page', { slug: 'meetings/append-one', request_id: randomUUID(), text: `\n\n${'The appended part names a heliotrope launch. '.repeat(60)}` });
      expect(appended.isError).toBe(false);
      const large = await call('guest', 'put_page', { slug: 'meetings/large-one', content: page('Large one', Array.from({ length: 13_000 }, (_, i) => `Line ${i} of the quarterly roadmap with acme-example and its pricing tiers in detail.\n`).join('')) });
      expect(large.isError).toBe(false);
      await drain();
      await withEnv(KEYS, () => runEmbedCore(engine, { stale: true, quiet: true } as never));
      expect(wire.events).toEqual([]);
      expect(await vectors('meetings/large-one')).toBe(0);
      for (const slug of ['meetings/append-one', 'meetings/large-one']) expect(await hold(slug)).toEqual({ state: 'held', reason: 'paid_calls_off' });

      await withEnv(KEYS, () => runEmbed(engine, ['--held', '--source', 'default', '--max-usd', '1', '--quiet']));
      for (const slug of ['meetings/append-one', 'meetings/large-one']) {
        expect(await vectors(slug)).toBeGreaterThan(0);
        expect(await hold(slug)).not.toMatchObject({ state: 'held' });
      }
    }, 120_000);

    test('an OAuth client is named by its client id; POST /ingest refuses it before a job exists', async () => {
      const { clientId, clientSecret } = await provider().registerClientManual('ingest-example', ['client_credentials'], 'read write', [], 'default');
      expect(await paidCallsOffValueRefusal(engine, clientId)).toBeNull();
      tokens.oauth = { token: (await provider().exchangeClientCredentials(clientId, clientSecret!, 'read write')).access_token, id: clientId };
      const app = express();
      const pass: express.RequestHandler = (_req, _res, next) => next();
      mountWebhooks(app, { engine, resourceVerifier: provider(), resourceMetadataUrl: 'http://127.0.0.1/.well-known/oauth-protected-resource', ingestRateLimiter: pass, githubWebhookLimiter: pass, broadcastEvent: () => {} } as unknown as ServeHttpContext);
      const server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      const { port } = server.address() as AddressInfo;
      wire.dispose();
      wire = installTripwire({ allowHosts: [`127.0.0.1:${port}`] });
      const post = (body: string) => fetch(`http://127.0.0.1:${port}/ingest`, { method: 'POST', headers: { authorization: `Bearer ${tokens.oauth!.token}`, 'content-type': 'text/markdown' }, body });
      const jobs = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name='ingest_capture'"))[0]!.n;
      try {
        expect((await call('oauth', 'search', { query: 'roadmap' })).notices).not.toContain('paid_calls_off');
        const before = await jobs();
        await engine.setConfig(PAID_CALLS_OFF_KEY, clientId);
        expect((await call('oauth', 'search', { query: 'roadmap' })).notices).toContain('paid_calls_off');
        const refused = await post('# One\n\nbody one');
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ error: 'paid_calls_off' });
        expect(await jobs()).toBe(before);
        await engine.unsetConfig(PAID_CALLS_OFF_KEY);
        expect((await post('# Two\n\nbody two')).status).toBe(202);
        expect(await jobs()).toBe(before + 1);
      } finally {
        wire.dispose();
        wire = installTripwire();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 60_000);

    test('search and query match words and say so; the friend\'s query is embedded', async () => {
      await call('friend', 'put_page', { slug: 'meetings/search-one', content: page('Search one', `${BODY} The zebrafish budget.`) });
      await drain();
      wire.reset();
      for (const op of ['search', 'query']) {
        const found = await call('guest', op, { query: 'zebrafish budget' });
        expect(found.isError).toBe(false);
        expect((found.body as unknown as Array<{ slug: string }>).map(r => r.slug)).toContain('meetings/search-one');
        expect(found.notices).toContain('paid_calls_off');
      }
      expect(wire.events).toEqual([]);
      const found = await call('friend', 'query', { query: 'zebrafish budget' });
      expect(found.notices).not.toContain('paid_calls_off');
      expect(kinds()).toContain('embedding');
    }, 60_000);

    test('think and synthesize write no answer and give the reason; the friend gets one', async () => {
      const thought = await call('guest', 'think', { question: 'What is on the quarterly roadmap?' });
      expect(thought.isError).toBe(false);
      expect(thought.body.warnings).toContain('PAID_CALLS_OFF');
      expect(thought.notices).toContain('paid_calls_off');
      const synthesized = await call('guest', 'synthesize', { question: 'What is on the quarterly roadmap?' });
      expect(synthesized.isError).toBe(true);
      expect(JSON.stringify(synthesized.body)).toContain('turned those off for this connection');
      const named = await call('guest', 'think', { question: 'What is on the quarterly roadmap?', model: CHAT });
      expect(named.isError).toBe(false);
      expect(wire.events).toEqual([]);
      expect(wire.egress).toEqual([]);
      const friend = await call('friend', 'think', { question: 'What is on the quarterly roadmap?' });
      expect(friend.body.warnings).not.toContain('PAID_CALLS_OFF');
    }, 60_000);

    test('remember and extract_facts make no paid call', async () => {
      const remembered = await call('guest', 'remember', { fact: 'acme-example renews in March', entity: 'companies/acme-example', content_origin: 'user_said', provenance: 'test' });
      expect(remembered.isError).toBe(false);
      await call('guest', 'extract_facts', { turn_text: 'We agreed that acme-example renews in March.', session_id: 's1' });
      await drain();
      expect(wire.events).toEqual([]);
      expect(wire.egress).toEqual([]);
    }, 60_000);

    test('shared background work a listed call woke up keeps its paid calls', async () => {
      const { FactsQueue } = await import('../src/core/facts/queue.ts');
      const queue = new FactsQueue();
      const seen: boolean[] = [];
      withPaidCallsOff({ touched: false }, () => { expect(isAvailable('chat')).toBe(false); queue.enqueue(async () => { seen.push(paidCallsAreOff()); }, 's'); });
      await queue.drainPending({ timeout: 2000 });
      expect(seen).toEqual([false]);
      expect(isAvailable('chat')).toBe(true);
    });

    test('a job that would pay is refused when it is submitted and when a worker claims it; a lint job and a friend\'s sync are not', async () => {
      const queue = new MinionQueue(engine);
      const count = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_jobs'))[0]!.n;
      const before = await count();
      const authority = (who: string, jobName: 'sync' | 'import' | 'lint'): SubmissionAuthority => ({ version: 1, kind: 'remote_generic', principal: { kind: 'legacy_token', id: tokens[who]!.id },
        grant: { scopes: ['admin'], sourceId: 'default', sourceCreatedAt: new Date(0).toISOString(), canonicalRoot: '/tmp/x', worktreeRoot: null, jobName }, payloadHash: authorityDigest({}) });
      const codeOf = (run: Promise<unknown>) => run.then(() => 'ran', error => (error as { code?: string }).code ?? String(error));
      for (const name of ['sync', 'import'] as const) {
        expect(await codeOf(queue.add(name, {}, {}, { submissionAuthority: authority('guest', name) }))).toBe('paid_calls_off');
        expect(await codeOf(authorizeJobExecution(engine, { name, data: {}, submission_authority: authority('guest', name) }))).toBe('paid_calls_off');
      }
      expect(await codeOf(authorizeJobExecution(engine, { name: 'subagent', data: {}, submission_authority: { version: 1, kind: 'remote_agent', principal: { kind: 'oauth_client', id: tokens.guest!.id },
        grant: { scopes: ['agent'], sourceId: 'default', sourceCreatedAt: new Date(0).toISOString(), allowedTools: ['query'], allowedSlugPrefixes: [] }, payloadHash: authorityDigest({}) } }))).toBe('paid_calls_off');
      for (const [who, name] of [['guest', 'lint'], ['friend', 'sync']] as const) expect(await codeOf(authorizeJobExecution(engine, { name, data: {}, submission_authority: authority(who, name) }))).not.toBe('paid_calls_off');
      for (const [op, params] of [['run_onboard', { mode: 'auto', max_usd: 1 }]] as const) {
        const refused = await call('guest', op, params);
        expect(refused.isError).toBe(true);
        expect(refused.body.code ?? refused.body.error).toBe('paid_calls_off');
      }
      expect(await count()).toBe(before);
    });

    test('all also covers a connection without an id (stdio); a list of ids does not', async () => {
      const stdio = async () => {
        const out = await withEnv(KEYS, () => dispatchToolCall(engine, 'query', { query: 'zebrafish budget' }, { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'], sessionId: randomUUID() }));
        expect(out.isError ?? false).toBe(false);
        return ((out._meta as { gbrain_notices?: Array<{ code: string }> } | undefined)?.gbrain_notices ?? []).map(n => n.code);
      };
      expect(await stdio()).not.toContain('paid_calls_off');
      expect(kinds()).toContain('embedding');
      wire.reset();
      await engine.setConfig(PAID_CALLS_OFF_KEY, 'all');
      expect(await stdio()).toContain('paid_calls_off');
      expect(wire.events).toEqual([]);
    }, 60_000);

    test('a hold that only applied to a large page does not let the small text a listed client puts there be embedded', async () => {
      const lines = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i} of the quarterly roadmap with acme-example and its pricing tiers in detail.\n`).join('');
      await call('guest', 'put_page', { slug: 'meetings/shrunk', content: page('Shrunk', lines(13_000)) });
      await drain();
      await engine.executeRaw("UPDATE page_embedding_budget SET reason='sampled_markup_heavy' WHERE page_id=(SELECT id FROM pages WHERE slug='meetings/shrunk')");
      const current = await call('guest', 'get_page', { slug: 'meetings/shrunk' });
      const large = await call('guest', 'append_page', { slug: 'meetings/shrunk', request_id: randomUUID(), text: '\n\nStill large.' });
      expect(large.isError).toBe(false);
      expect(await hold('meetings/shrunk')).toEqual({ state: 'held', reason: 'sampled_markup_heavy' });
      const revision = (await engine.readPageSnapshot('meetings/shrunk', { sourceId: 'default' }))!.revision;
      expect(current.isError).toBe(false);
      const small = await call('guest', 'put_page', { slug: 'meetings/shrunk', content: page('Shrunk'), expected_revision: revision, allow_shrink: true });
      expect(small.isError).toBe(false);
      await drain();
      await withEnv(KEYS, () => runEmbedCore(engine, { stale: true, quiet: true } as never));
      expect(wire.events).toEqual([]);
      expect(await hold('meetings/shrunk')).toEqual({ state: 'held', reason: 'paid_calls_off' });
    }, 120_000);

    test('a save still waiting when its writer is listed pays for no embedding and no facts', async () => {
      await engine.unsetConfig(PAID_CALLS_OFF_KEY);
      for (const slug of ['meetings/queued-one', 'meetings/queued-two']) {
        await call('guest', 'put_page', { slug, content: page(slug) });
        await drain();
        expect(await vectors(slug)).toBeGreaterThan(0);
        // Puts the write's effects back in the queue, as they are when no worker has reached them yet.
        await engine.executeRaw('UPDATE content_chunks SET embedding=NULL, embedded_at=NULL, embedding_input_hash=NULL WHERE page_id=(SELECT id FROM pages WHERE slug=$1)', [slug]);
        await engine.executeRaw("DELETE FROM minion_jobs WHERE name='facts-absorb'");
        await engine.executeRaw(`UPDATE persistence_effects SET state='queued', execution_token=NULL, error_code=NULL, claim_expires_at=NULL, outcome=NULL, attempts=0, next_attempt_at=now()
          WHERE kind IN ('embedding','facts-backstop') AND request_id IN (SELECT id FROM persistence_requests WHERE intent->>'slug'=$1 OR id IN (SELECT request_id FROM persistence_effects WHERE data->>'slug'=$1))`, [slug]);
        wire.reset();
        if (slug.endsWith('one')) await engine.setConfig(PAID_CALLS_OFF_KEY, tokens.guest!.id);
        else await engine.unsetConfig(PAID_CALLS_OFF_KEY);
        await drain();
        const facts = (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name='facts-absorb'"))[0]!.n;
        if (slug.endsWith('one')) {
          expect(wire.events).toEqual([]);
          expect(facts).toBe(0);
          expect(await hold(slug)).toEqual({ state: 'held', reason: 'paid_calls_off' });
        } else {
          expect(await vectors(slug)).toBeGreaterThan(0);
          expect(facts).toBe(1);
        }
        await engine.unsetConfig(PAID_CALLS_OFF_KEY);
      }
    }, 120_000);

    test('a fact extraction job already queued for its save is skipped once the writer is listed', async () => {
      const { makeFactsAbsorbHandler } = await import('../src/core/minions/handlers/facts-absorb.ts');
      await engine.unsetConfig(PAID_CALLS_OFF_KEY);
      await engine.executeRaw("DELETE FROM minion_jobs WHERE name='facts-absorb'");
      await call('guest', 'put_page', { slug: 'meetings/absorb-one', content: page('Absorb one') });
      await drain();
      const [job] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id,data FROM minion_jobs WHERE name='facts-absorb'");
      const run = () => withEnv(KEYS, () => makeFactsAbsorbHandler(engine)({ id: job!.id, name: 'facts-absorb', data: job!.data, attempts_made: 0, attempts_started: 1, signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
        updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as never));
      wire.reset();
      await engine.setConfig(PAID_CALLS_OFF_KEY, tokens.guest!.id);
      expect(await run()).toMatchObject({ skipped: 'paid_calls_off' });
      expect(wire.events).toEqual([]);
      await engine.unsetConfig(PAID_CALLS_OFF_KEY);
      await run();
      expect(kinds()).toContain('chat');
    }, 60_000);

    test('the steps a client\'s run_onboard queued are refused once the owner lists it', async () => {
      await engine.unsetConfig(PAID_CALLS_OFF_KEY);
      for (let i = 0; i < 6; i++) await importFromContent(engine, `notes/unembedded-${i}`, page(`Unembedded ${i}`), { noEmbed: true });
      const reachable = (await computeRemediationPlan(engine, { targetScore: 100 })).max_reachable_score;
      const run = call('friend', 'run_onboard', { mode: 'auto', max_usd: 1, target_score: reachable });
      type Job = { id: number; name: string; data: Record<string, unknown>; submission_authority: unknown };
      let job: Job | undefined;
      await waitFor(async () => {
        [job] = await engine.executeRaw<Job>("SELECT id,name,data,submission_authority FROM minion_jobs WHERE data->>'paid_calls_client' IS NOT NULL ORDER BY id DESC LIMIT 1");
        return job !== undefined;
      }, { timeoutMs: 20_000, label: 'the first queued step' });
      expect(job!.data.paid_calls_client).toBe(tokens.friend!.id);
      expect(await authorizeJobExecution(engine, job as never)).toMatchObject({ kind: 'application' });
      await engine.setConfig(PAID_CALLS_OFF_KEY, tokens.friend!.id);
      await expect(authorizeJobExecution(engine, job as never)).rejects.toMatchObject({ code: 'paid_calls_off' });
      const stop = setInterval(() => { void engine.executeRaw("UPDATE minion_jobs SET status='cancelled' WHERE data->>'paid_calls_client' IS NOT NULL AND status IN ('waiting','delayed')").catch(() => {}); }, 200);
      try { await run; } finally { clearInterval(stop); }
    }, 120_000);

    test('a POST /ingest capture still queued when its client is listed is saved without paid work', async () => {
      const { makeIngestCaptureHandler } = await import('../src/core/minions/handlers/ingest-capture.ts');
      const { computeContentHash } = await import('../src/core/ingestion/types.ts');
      const content = page('Queued capture');
      const capture = (who: string, slug: string) => ({ id: 1, name: 'ingest_capture', attempts_made: 0, idempotency_key: null, signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
        updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [],
        data: { slug, sourceId: 'default', writer: { principal: { kind: 'legacy_token', id: tokens[who]!.id } }, event: { source_id: 'webhook-x', source_kind: 'webhook', source_uri: 'mcp-webhook:x:1',
          received_at: new Date().toISOString(), content_type: 'text/markdown', content, content_hash: computeContentHash(content), untrusted_payload: true } } }) as never;
      const run = makeIngestCaptureHandler(engine);
      await withEnv(KEYS, () => run(capture('guest', 'inbox/guest-capture')));
      await drain();
      await withEnv(KEYS, () => runEmbedCore(engine, { stale: true, quiet: true } as never));
      expect(await hold('inbox/guest-capture')).toEqual({ state: 'held', reason: 'paid_calls_off' });
      expect(await vectors('inbox/guest-capture')).toBe(0);
      await withEnv(KEYS, () => run(capture('friend', 'inbox/friend-capture')));
      await drain();
      expect(await hold('inbox/friend-capture')).toBeUndefined();
    }, 60_000);

    test('a question a listed client pins stays inactive, so no later refresh pays for it', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-paid-off-'));
      await engine.setConfig('search.remote_private_pages', 'visible');
      __resetPrivateVisibilityCacheForTests();
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          setConsentPreapproval(PREAPPROVE_PAID_MAX_USD_PER_RUN, '1', { remote: false });
          const pin = async (who: 'guest' | 'friend', question: string) => {
            const out = await call(who, 'questions_pin', { question, defer: true });
            expect(out.isError).toBe(false);
            return (await engine.executeRaw<{ state: string; inactive_reason: string | null }>('SELECT state, inactive_reason FROM pinned_questions WHERE question=$1', [question]))[0];
          };
          expect(await pin('guest', 'Who leads acme-example?')).toEqual({ state: 'inactive', inactive_reason: 'awaiting_consent' });
          expect(await pin('friend', 'Who leads widget-co?')).toMatchObject({ state: 'active' });
        });
      } finally { await engine.unsetConfig('search.remote_private_pages'); __resetPrivateVisibilityCacheForTests(); rmSync(home, { recursive: true, force: true }); }
    }, 60_000);

    test('config set names the clients it knows and refuses an id nobody has', async () => {
      expect(await paidCallsOffValueRefusal(engine, tokens.guest!.id)).toBeNull();
      expect(await paidCallsOffValueRefusal(engine, 'all')).toBeNull();
      expect(await paidCallsOffValueRefusal(engine, '')).toBeNull();
      const refusal = await paidCallsOffValueRefusal(engine, 'guest');
      expect(refusal).toContain("'guest'");
      expect(refusal).toContain(tokens.guest!.id);
      expect(refusal).toContain('Nothing was changed');
      await engine.setConfig(PAID_CALLS_OFF_KEY, tokens.guest!.id);
      expect(await paidCallsOffLine(engine, tokens.guest!.id)).toEqual(['  Paid model calls: off (mcp.paid_calls_off)']);
      expect(await paidCallsOffLine(engine, tokens.friend!.id)).toEqual([]);
    });
  });
}
