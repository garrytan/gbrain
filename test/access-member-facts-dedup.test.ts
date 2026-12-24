/**
 * GST-359 train C: writers that dedup by similarity never match a fact on a member page.
 *
 * 1. Protects: a member's fact lives on memory/members/<member>, readable by that member alone, with the entity kept as
 *    metadata. extract_facts' cosine dedup and the capture lanes' exact dedup read candidates by entity, so without a
 *    member-page exclusion another caller's world fact is dropped as a "duplicate" of a fact it may not read, and the
 *    reply hands it that fact's id (an existence oracle on a page its read filter hides).
 * 2. Fails when: bob-example's extract_facts reports alice-example's member fact id as its duplicate and inserts nothing,
 *    or findCaptureDuplicate matches the member fact, or member facts fill the candidate cap so a visible world
 *    duplicate is never compared (the reply then flips on how many hidden facts exist).
 *    The same holds for a fact taken from a page its owner closed later, and for the owner's private facts.
 * 3. Existing coverage: test/access-member-facts.test.ts pins decideSingleFact (remember) and supersession on member pages.
 * 4. Real seams: member-bound OAuth client-credentials tokens through MCP dispatch on a repo-less PGLite brain; chat and
 *    embeddings stubbed (one constant vector, so every candidate is a cosine match), a calibrated threshold set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests, __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { findCaptureDuplicate } from '../src/core/facts/capture-dedup.ts';
import { decideSingleFact } from '../src/core/facts/single-prepare.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const DIMS = 1536;
const VEC = (() => { const v = new Array<number>(DIMS).fill(0); v[7] = 1; return v; })();
const SRC = 'member-dedup';
const ACME = 'companies/acme-example';
const CLAIM = 'Acme Example is quietly preparing a sale to a larger harbor firm';

describe('similarity dedup never matches a member-page fact (pglite, repo-less)', () => {
  let engine: BrainEngine;
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const tokens: Record<string, string> = {};
  let aliceFactId = '';
  const call = async (who: string, op: string, params: Record<string, unknown>) => {
    const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] });
    const text = out.content.map(c => c.text).join('\n');
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch { /* prose */ }
    return { isError: out.isError === true, text, json };
  };

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => VEC) })) as never);
    __setChatTransportForTests(async (): Promise<ChatResult> => ({ text: JSON.stringify({ facts: [{ fact: CLAIM, kind: 'fact', entity: ACME, confidence: 1.0, notability: 'high' }] }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }) as never);
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
    for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
    await importFromContent(engine, ACME, '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\nAcme example builds harbor ledgers.', { sourceId: SRC });
    for (const who of ['alice', 'bob']) {
      const c = await provider().registerClientManual('dedup-' + who + '-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
      await bindCredential(engine, { kind: 'client', id: c.clientId }, { member: who + '-example' });
      tokens[who] = (await provider().exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
    }
    const saved = await call('alice', 'remember', { fact: CLAIM, entity: ACME, provenance: 'alice dm' });
    expect(saved.isError).toBe(false);
    const [row] = await engine.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2', [SRC, 'memory/members/alice-example']);
    aliceFactId = String(row!.id);
  }, 120_000);

  afterAll(async () => { __setEmbedTransportForTests(null); __setChatTransportForTests(null); resetGateway(); await engine.disconnect(); });

  test('extract_facts saves its own world fact instead of reporting another member\'s private fact as its duplicate', async () => {
    const out = await call('bob', 'extract_facts', { turn_text: 'In our call today: ' + CLAIM + '. Worth remembering for the deal review next week.', visibility: 'world', entity_hints: [ACME] });
    expect(out.isError).toBe(false);
    expect((out.json.fact_ids ?? []).map(String)).not.toContain(aliceFactId);
    expect(out.text).not.toContain('"duplicate":1');
    const world = await engine.executeRaw('SELECT id FROM facts WHERE source_id = $1 AND visibility = $2 AND entity_slug = $3', [SRC, 'world', ACME]);
    expect(world.length).toBe(1);
  }, 60_000);

  test('the capture lanes\' exact dedup never matches a member-page fact', async () => {
    for (const visibility of ['private', 'world'] as const) {
      const match = await findCaptureDuplicate({ engine, sourceId: SRC, lane: 'cli:extract-conversation-facts', sessionId: null, anchor: null }, { fact: CLAIM, entitySlug: ACME, visibility });
      expect(match?.id === undefined ? null : String(match.id)).not.toBe(aliceFactId);
    }
  }, 60_000);
});

const V_WORLD = (() => { const v = new Array<number>(DIMS).fill(0); v[7] = 1; v[8] = 0.2; return v; })();
const WORLD = 'Acme Example is preparing a quiet sale to a bigger harbor company';
const CROWD = ['alice-example', 'carol-example', 'dave-example', 'erin-example', 'frank-example'];

describe('member-page facts never crowd the dedup candidate cap (pglite, repo-less)', () => {
  let engine: BrainEngine;
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const tokens: Record<string, string> = {};
  const call = async (who: string | null, op: string, params: Record<string, unknown>) => {
    const out = who === null
      ? await dispatchToolCall(engine, op, params, { remote: false, sourceId: SRC })
      : await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth: await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo, sourceId: SRC, takesHoldersAllowList: ['world'] });
    return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
  };

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(t => t.includes('bigger harbor company') ? V_WORLD : VEC) })) as never);
    __setChatTransportForTests(async (): Promise<ChatResult> => ({ text: JSON.stringify({ facts: [{ fact: CLAIM, kind: 'fact', entity: ACME, confidence: 1.0, notability: 'high' }] }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }) as never);
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
    for (const id of [...CROWD, 'bob-example']) await addMember(engine, id);
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
    await importFromContent(engine, ACME, '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\nAcme example builds harbor ledgers.', { sourceId: SRC });
    for (const who of [...CROWD, 'bob-example']) {
      const c = await provider().registerClientManual('crowd-' + who + '-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
      await bindCredential(engine, { kind: 'client', id: c.clientId }, { member: who });
      tokens[who] = (await provider().exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
    }
    expect((await call(null, 'remember', { fact: WORLD, entity: ACME, visibility: 'world', provenance: 'owner note' })).isError).toBe(false);
  }, 180_000);

  afterAll(async () => { __setEmbedTransportForTests(null); __setChatTransportForTests(null); resetGateway(); await engine.disconnect(); });

  test('another caller\'s extract_facts still finds the world duplicate however many member facts sit closer to the claim', async () => {
    const worldRows = async () => (await engine.executeRaw('SELECT id FROM facts WHERE source_id = $1 AND visibility = $2 AND entity_slug = $3 AND expired_at IS NULL', [SRC, 'world', ACME])).length;
    for (const member of CROWD) {
      expect((await call(member, 'remember', { fact: CLAIM, entity: ACME, provenance: 'dm' })).isError).toBe(false);
      const out = await call('bob-example', 'extract_facts', { turn_text: 'In our call today: ' + CLAIM + '. Worth remembering.', visibility: 'world', entity_hints: [ACME] });
      expect({ member, isError: out.isError, worldRows: await worldRows() }).toEqual({ member, isError: false, worldRows: 1 });
    }
  }, 180_000);
});

const V_OLD = (() => { const v = new Array<number>(DIMS).fill(0); v[7] = 1; v[9] = 0.25; return v; })();

describe('a member updates its own facts whatever other members saved (pglite, repo-less)', () => {
  let engine: BrainEngine;
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const tokens: Record<string, string> = {};
  const remember = async (who: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, 'remember', { provenance: 'dm', ...params }, { remote: true, transport: 'http', auth: await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo, sourceId: SRC, takesHoldersAllowList: ['world'] });
    const text = out.content.map(c => c.text).join('\n');
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch { /* prose */ }
    return { isError: out.isError === true, text, json };
  };
  const active = async (needle: string) => (await engine.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE source_id = $1 AND fact LIKE $2 AND expired_at IS NULL', [SRC, '%' + needle + '%'])).map(r => String(r.id));

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } } as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(t => t.includes('canaryoldbob') ? V_OLD : VEC) })) as never);
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
    for (const id of [...CROWD, 'bob-example']) await addMember(engine, id);
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
    await importFromContent(engine, ACME, '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\nAcme example builds harbor ledgers.', { sourceId: SRC });
    for (const who of [...CROWD, 'bob-example']) {
      const c = await provider().registerClientManual('own-' + who + '-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
      await bindCredential(engine, { kind: 'client', id: c.clientId }, { member: who });
      tokens[who] = (await provider().exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
    }
  }, 180_000);

  afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine.disconnect(); });

  test('five closer facts on other members\' pages never hide the caller\'s own earlier fact from supersession', async () => {
    expect((await remember('bob-example', { fact: 'Acme Example plans a harbor sale canaryoldbob', entity: ACME })).isError).toBe(false);
    for (const member of CROWD) expect((await remember(member, { fact: 'Acme Example plans a harbor sale soon ' + member, entity: ACME })).isError).toBe(false);
    const out = await remember('bob-example', { fact: 'Acme Example plans a harbor sale this quarter canarynewbob', entity: ACME, content_origin: 'user_said' });
    expect(out.isError).toBe(false);
    expect(await active('canaryoldbob')).toEqual([]);
    expect(await active('canarynewbob')).toHaveLength(1);
  }, 120_000);

  test('a member replaces its own fact by id', async () => {
    const saved = await remember('bob-example', { fact: 'Acme Example ships ledgers on Fridays canaryreplaceold', entity: ACME });
    expect(saved.isError).toBe(false);
    const [old] = await active('canaryreplaceold');
    const out = await remember('bob-example', { fact: 'Acme Example ships ledgers on Thursdays canaryreplacenew', entity: ACME, replaces: old });
    expect({ isError: out.isError, text: out.isError ? out.text : '' }).toEqual({ isError: false, text: '' });
    expect(await active('canaryreplaceold')).toEqual([]);
    expect(await active('canaryreplacenew')).toHaveLength(1);
  }, 120_000);
});

for (const kind of testBackends()) for (const managed of [false, true]) {
  describe(`extract_facts compares a new fact only with facts its writer recalls (${kind}, repo-less${managed ? ', managed' : ''})`, () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-facts-reader-'));
    const MEETING = 'meetings/board-example';
    const OTHER = 'Acme Example hired a finance chief from the ledger trade';
    const OPEN = 'Acme Example opened a second harbor office in the spring';
    const KEPT = 'Acme Example keeps its board minutes in a green binder';
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    let claim = CLAIM;
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const call = async (who: string, op: string, params: Record<string, unknown>, onBehalfOf?: string[]) => {
      const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      const out = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'], ...(onBehalfOf ? { onBehalfOf: { requestMeta: { on_behalf_of: onBehalfOf } } } : {}) } as never));
      expect({ op, isError: out.isError === true }).toEqual({ op, isError: false });
      return out.content.map(c => c.text).join('\n');
    };
    const bob = (op: string, params: Record<string, unknown>) => call('bob', op, params);
    const extract = async (fact: string, visibility?: 'world', who = 'bob', onBehalfOf?: string[]) => {
      claim = fact;
      return JSON.parse(await call(who, 'extract_facts', { turn_text: 'In our call today: ' + fact + '. Worth remembering.', entity_hints: [ACME], ...(visibility ? { visibility } : {}) }, onBehalfOf)) as { fact_ids?: number[]; inserted?: number; duplicate?: number };
    };
    const ids = async (fact: string) => (await engine.executeRaw<{ id: number }>('SELECT id::int AS id FROM facts WHERE source_id = $1 AND fact = $2 ORDER BY id', [SRC, fact])).map(r => r.id);
    const vector = (text: string) => { const v = new Array<number>(DIMS).fill(0); v[text.includes('finance chief') ? 11 : text.includes('second harbor office') ? 13 : text.includes('green binder') ? 17 : 7] = 1; return v; };

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vector) })) as never);
      __setChatTransportForTests((async () => ({ text: JSON.stringify({ facts: [{ fact: claim, kind: 'fact', entity: ACME, confidence: 1.0, notability: 'high' }] }),
        blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' })) as never);
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('owner-notes', 'owner-notes', '{"owner_only": true}'::jsonb)`);
      await addMember(engine, 'owner-example'); await engine.setConfig('access.owner_member', 'owner-example'); await engine.setConfig('access.requester_scope_enforce', 'false');
      for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
      const page = (slug: string, front = '') => importFromContent(engine, slug, `---\ntype: note\ntitle: Example\n${front}---\n# Example\n\nHarbor ledgers.`, { sourceId: SRC });
      await page(ACME); await page(MEETING);
      for (const [fact, visibility] of [[CLAIM, 'world'], [OTHER, 'private'], [OPEN, 'world'], [KEPT, 'world']] as const) {
        await engine.insertFact({ fact, kind: 'fact', entity_slug: ACME, visibility, source: 'test', embedding: new Float32Array(vector(fact)), embedding_model: 'openai:text-embedding-3-small' } as never, { source_id: SRC });
      }
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2, row_num = 1 WHERE source_id = $1 AND fact = $3', [SRC, MEETING, CLAIM]);
      await page(MEETING, 'readable_by: [alice-example]\n');
      await page('meetings/owner-example', 'readable_by: [owner-example]\n');
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2, row_num = 1 WHERE source_id = $1 AND fact = $3', [SRC, 'meetings/owner-example', KEPT]);
      for (const [who, binding] of [['bob', { member: 'bob-example' }], ['owner', { member: 'owner-example' }], ['shared', { mayActFor: ['guest'] }], ['unbound', null]] as const) {
        const c = await provider().registerClientManual(who + '-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
        if (binding) await bindCredential(engine, { kind: 'client', id: c.clientId }, 'member' in binding ? { member: binding.member } : { mayActFor: [...binding.mayActFor] });
        tokens[who] = (await provider().exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
    }, 180_000);
    afterAll(async () => { __setEmbedTransportForTests(null); __setChatTransportForTests(null); resetGateway(); await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

    test('a fact the writer recalls is still its duplicate', async () => {
      const known = await ids(OPEN);
      expect(await bob('recall', { entity: ACME })).toContain(OPEN);
      expect(await extract(OPEN, 'world')).toMatchObject({ inserted: 0, duplicate: 1, fact_ids: known });
      expect(await ids(OPEN)).toEqual(known);
      const requests = await engine.executeRaw("SELECT id FROM persistence_requests WHERE source_id = $1 AND operation = 'extract_facts'", [SRC]);
      expect(requests.length > 0).toBe(managed);
    }, 60_000);

    test('the writer\'s own fact is saved, and the writer recalls it', async () => {
      const [closed] = await ids(CLAIM);
      expect(await bob('recall', { entity: ACME })).not.toContain(CLAIM);
      const reply = await extract(CLAIM, 'world');
      expect(reply).toMatchObject({ inserted: 1, duplicate: 0 });
      expect((reply.fact_ids ?? []).map(Number)).not.toContain(closed!);
      expect(await bob('recall', { entity: ACME })).toContain(CLAIM);
      expect(await extract(CLAIM, 'world')).toMatchObject({ inserted: 0, duplicate: 1, fact_ids: reply.fact_ids });
    }, 60_000);

    test('a reworded fact gets an answer of its own', async () => {
      const [closed] = await ids(CLAIM);
      const reworded = 'Acme Example is preparing to sell itself to a larger harbor firm soon';
      const reply = await extract(reworded, 'world');
      expect((reply.fact_ids ?? []).map(Number)).not.toContain(closed!);
    }, 60_000);

    test('the writer\'s own private fact is saved', async () => {
      const [owned] = await ids(OTHER);
      expect(await bob('recall', { entity: ACME })).not.toContain(OTHER);
      const reply = await extract(OTHER);
      expect(reply).toMatchObject({ inserted: 1, duplicate: 0 });
      expect((reply.fact_ids ?? []).map(Number)).not.toContain(owned!);
      expect(await ids(OTHER)).toHaveLength(2);
    }, 60_000);

    test('so is that of a guest and of a connection bound to nobody, once the brain has other members', async () => {
      const [owned] = await ids(OTHER);
      for (const [who, onBehalfOf] of [['shared', ['guest']], ['unbound', undefined]] as const) {
        const reply = await extract(OTHER, undefined, who, onBehalfOf && [...onBehalfOf]);
        expect({ who, ...reply }).toMatchObject({ who, inserted: 1, duplicate: 0 });
        expect((reply.fact_ids ?? []).map(Number)).not.toContain(owned!);
      }
      expect(await ids(OTHER)).toHaveLength(4);
      const { dedupReader } = await import('../src/core/facts/dedup-reader.ts');
      const alone = Object.create(engine, { readAccessMembers: { value: async () => [{ id: 'owner-example' }] } }) as BrainEngine;
      expect((await dedupReader(alone, true, 'mcp:extract_facts')).compares('private')).toBe(true);
      expect((await dedupReader(engine, true, 'mcp:extract_facts')).compares('private')).toBe(false);
    }, 60_000);

    test('the owner\'s own connection is compared with every fact, and so is a fact taken from a page', async () => {
      for (const [fact, visibility] of [[KEPT, 'world'], [OTHER, undefined]] as const) {
        const [known] = await ids(fact);
        expect(await extract(fact, visibility, 'owner')).toMatchObject({ inserted: 0, duplicate: 1, fact_ids: [known] });
      }
      const { dedupReader } = await import('../src/core/facts/dedup-reader.ts');
      const page = await dedupReader(engine, true, 'mcp:put_page');
      expect([page.compares('private'), page.sql]).toEqual([true, null]);
    }, 60_000);

    test('outside a request, a saved fact on an open page is still found beside an owner-only source', async () => {
      const [known] = await ids(OPEN);
      const decision = await decideSingleFact(engine, SRC, { entity_slug: ACME, fact: OPEN, kind: 'fact', visibility: 'world' }, null, null, null, { excludePrivate: true });
      expect(decision).toMatchObject({ status: 'duplicate', candidate: { id: known } });
    }, 60_000);
  });
}

for (const kind of testBackends()) for (const managed of [false, true]) {
  describe(`a guest's own fact on a brain with no members (${kind}, repo-less${managed ? ', managed' : ''})`, () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-facts-guest-')), saved = 'Acme Example moved its harbor ledgers to a new vault';
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let provider: GBrainOAuthProvider;
    let client: Awaited<ReturnType<GBrainOAuthProvider['registerClientManual']>>;

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => VEC) })) as never);
      __setChatTransportForTests((async () => ({ text: JSON.stringify({ facts: [{ fact: saved, kind: 'fact', entity: ACME, confidence: 1.0, notability: 'high' }] }),
        blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' })) as never);
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
      await engine.setConfig('search.remote_private_pages', 'visible');
      __resetPrivateVisibilityCacheForTests();
      for (const [slug, front] of [[ACME, ''], ['meetings/board-example', 'visibility: private\n']]) {
        await importFromContent(engine, slug!, `---\ntype: note\ntitle: Example\n${front}---\n# Example\n\nHarbor ledgers.`, { sourceId: SRC });
      }
      await engine.insertFact({ fact: saved, kind: 'fact', entity_slug: ACME, visibility: 'world', source: 'test' } as never, { source_id: SRC });
      await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'meetings/board-example', row_num = 1 WHERE source_id = $1", [SRC]);
      provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      client = await provider.registerClientManual('shared-example', ['client_credentials'], 'read write', [], SRC);
      await bindCredential(engine, { kind: 'client', id: client.clientId }, { mayActFor: ['guest'] });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
    }, 180_000);
    afterAll(async () => {
      __setEmbedTransportForTests(null); __setChatTransportForTests(null); resetGateway(); __resetPrivateVisibilityCacheForTests();
      await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true });
    });

    test('is saved', async () => {
      const auth = await provider.verifyAccessToken((await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token) as unknown as AuthInfo;
      const out = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, 'extract_facts', { turn_text: `In our call today: ${saved}.`, entity_hints: [ACME], visibility: 'world' },
        { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'], onBehalfOf: { requestMeta: { on_behalf_of: ['guest'] } } } as never));
      expect(JSON.parse(out.content.map(c => c.text).join(''))).toMatchObject({ inserted: 1, duplicate: 0 });
      expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [SRC, saved])).toHaveLength(2);
    }, 60_000);
  });
}
