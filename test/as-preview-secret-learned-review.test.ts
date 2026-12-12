/**
 * Four reads that decided what a reader gets on the bare `remote` flag, so the operator's local `--as <member>` preview
 * (remote false, remote read policy applied) showed more than the member's own remote key shows:
 *  1. reveal_secret handed out the original of a secret sealed in a page the member cannot read;
 *  2. learned returned a saved fact's hidden citation bullet and an open loop's thread id, and ignored the member's
 *     page and source scope (a real remote member got the hidden bullet too);
 *  3. extraction_pending listed unattributed facts raw where the remote member gets text below the owner's tier quoted
 *     as source material, and gave every caller an unattributed fact's citation bullet of a page it cannot read;
 *  4. a recorded-time read (get_page known_as_of) gave `--as <owner>` the world-only ledger rule where the owner's own
 *     remote token reads its private editions.
 * Each case compares the three callers on needles: the member's remote key, the `--as` preview (the way the real CLI
 * composes it, test/helpers/as-cli.ts) and the trusted local caller, which keeps seeing everything.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { seal, recordOccurrence } from '../src/core/secret-store/store.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { SF, savedFactSeed } from './helpers/saved-fact-citations.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';

const MEMBER = SF.MEMBER;
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-secret-learned-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const engines: Array<{ backend: string; engine: BrainEngine; close: () => Promise<void>; bob?: Caller; secretId?: string }> = [];

beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ database_url: '' });
      await engine.initSchema();
      engines.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      engines.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const e of engines) await seed(e);
}, 120_000);

afterAll(async () => {
  resetGateway();
  for (const e of engines) await e.close();
  rmSync(home, { recursive: true, force: true });
});

/** The member's remote caller: a token bound to the member, granted the operations these cases read. */
async function memberCaller(engine: BrainEngine, member: string, name: string): Promise<Caller> {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: '', clientId: name, clientName: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60,
    allowedOperations: ['get_page', 'reveal_secret', 'learned', 'extraction_pending'] } as Caller;
}

const SECRET_VALUE = 'AKIA' + 'ASPREVIEWSECRET1';
const LOOP_THREAD = 'zqthreadidsecret0001';
const CONFLICT_HIDDEN = 'zqconflicthiddenbullet';
const CONFLICT_PUBLIC = 'zqconflictpublicline';

async function seed(e: (typeof engines)[number]): Promise<void> {
  const { engine } = e;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await addMember(engine, MEMBER);
  __resetPrivateVisibilityCacheForTests();
  await savedFactSeed(engine);
  e.bob = await memberCaller(engine, MEMBER, 'as-preview-bob');

  // Item 1: a secret sealed in the private meeting, whose page holds its marker.
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SECRET_STORE_KEY: undefined }, async () => {
    const sealed = await seal(engine, { sourceId: 'default', rule: 'aws_access_key', value: SECRET_VALUE });
    await importFromContent(engine, 'meetings/sf-private-key', `---\ntype: meeting\ntitle: Private Keys\nvisibility: private\nreadable_by: [${SF.READER}]\n---\nThe key is <REDACTED:aws_access_key:${sealed.id}>.`, { noEmbed: true } as never);
    const [page] = await engine.executeRaw<{ id: number | string }>("SELECT id FROM pages WHERE slug = 'meetings/sf-private-key' AND source_id = 'default'");
    await recordOccurrence(engine, { entryId: sealed.id, sourceId: 'default', pageId: Number(page!.id), slug: 'meetings/sf-private-key', field: 'compiled_truth', origin: 'repair' });
    e.secretId = sealed.id;
  });

  // Item 2: ledger pointers at saved facts that quote hidden bullets, a conflict between two facts, and an open loop with a thread.
  const factId = async (text: string) => Number((await engine.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE fact = $1 ORDER BY id DESC LIMIT 1', [text]))[0]!.id);
  const insertFact = async (text: string) => Number((await engine.executeRaw<{ id: number | string }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('default', $1, $2, 'fact', 'world', 'fixture') RETURNING id`, [SF.ENTITY, text]))[0]!.id);
  const point = (kind: string, table: string, targetId: number) => engine.executeRaw(
    `INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug) VALUES ($1::uuid, 'default', $2, $3, $4, NULL)`, [randomUUID(), kind, table, targetId]);
  await point('fact_added', 'facts', await factId(SF.ENTITY_MIXED));
  await point('fact_added', 'facts', await factId(SF.HIDDEN_FACT));
  await point('fact_added', 'facts', await factId(SF.OPEN_FACT));
  const newer = await insertFact(`- **2027-07-02** | meetings/sf-private — sf H004 ${CONFLICT_HIDDEN}\n${CONFLICT_PUBLIC} newer claim.`);
  const older = await insertFact(`${CONFLICT_PUBLIC} older claim.`);
  const [proposal] = await engine.executeRaw<{ id: number | string }>(
    `INSERT INTO decide_proposals (source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor) VALUES ('default', 'claim_conflicts:as-preview', 1, $1, $2, 0.9, 0.5) RETURNING id`, [newer, older]);
  await point('conflict_found', 'decide_proposals', Number(proposal!.id));
  const [loop] = await engine.executeRaw<{ id: number | string }>(
    `INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, summary, thread_id, detector)
     VALUES ('default', 'as-preview-promise', 'commitment_owed_to_me', $1, 'Gerda will send the orchard ledger', $2, 'llm_extract') RETURNING id`, [SF.ENTITY, LOOP_THREAD]);
  await point('promise_found', 'open_loops', Number(loop!.id));
}

const REMOTE = { remote: true as const, transport: 'http' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
const remote = async (e: (typeof engines)[number], op: string, params: Record<string, unknown>) =>
  asText(await dispatchToolCall(e.engine, op, { ...params }, { ...REMOTE, auth: e.bob! }));
const local = async (e: (typeof engines)[number], op: string, params: Record<string, unknown>) =>
  asText(await dispatchToolCall(e.engine, op, { ...params }, { remote: false, sourceId: 'default' }));
const as = async (e: (typeof engines)[number], op: string, params: Record<string, unknown>) =>
  asText(await asCliCall(e.engine, MEMBER, op, params));

/** For each needle, whether each caller's reply holds it. */
async function seen(texts: { remote: string; as: string; local: string }, needles: Record<string, string | RegExp>) {
  const has = (text: string, n: string | RegExp) => (typeof n === 'string' ? text.includes(n) : n.test(text));
  return Object.fromEntries(Object.entries(needles).map(([k, n]) => [k, { remote: has(texts.remote, n), as: has(texts.as, n), local: has(texts.local, n) }]));
}

describe('--as <member> reads what the member\'s own key reads', () => {
  for (const backend of testBackends()) {
    const entry = () => engines.find(e => e.backend === backend)!;

    test(`1. reveal_secret: a secret sealed in a page the member cannot read is refused to the member and to --as; local reveals (${backend})`, () =>
      withEnv({ GBRAIN_HOME: home, GBRAIN_SECRET_STORE_KEY: undefined }, async () => {
        const e = entry();
        const id = e.secretId!;
        const texts = { remote: await remote(e, 'reveal_secret', { id }), as: await as(e, 'reveal_secret', { id }), local: await local(e, 'reveal_secret', { id }) };
        expect(await seen(texts, { value: SECRET_VALUE, refused: 'secret_reveal_forbidden' })).toEqual({
          value: { remote: false, as: false, local: true },
          refused: { remote: true, as: true, local: false },
        });
      }));

    test(`2. learned: a saved fact's hidden citation bullet and an open loop's thread id stay out of the member's view and of --as; local sees both (${backend})`, async () => {
      const e = entry();
      const params = { since: '2000-01-01' };
      const texts = { remote: await remote(e, 'learned', params), as: await as(e, 'learned', params), local: await local(e, 'learned', params) };
      expect(await seen(texts, {
        mixedFactHiddenBullet: 'sf H001',
        fullyHiddenFactBullet: 'sf H000',
        hiddenDate: SF.HIDDEN_DATE,
        conflictHiddenBullet: CONFLICT_HIDDEN,
        threadId: LOOP_THREAD,
        mixedFactPublicLine: 'Gerda Example tracks the marigoldvane budget',
        openFact: SF.OPEN,
        conflictPublicLine: CONFLICT_PUBLIC,
        promise: 'orchard ledger',
      })).toEqual({
        mixedFactHiddenBullet: { remote: false, as: false, local: true },
        fullyHiddenFactBullet: { remote: false, as: false, local: true },
        hiddenDate: { remote: false, as: false, local: true },
        conflictHiddenBullet: { remote: false, as: false, local: true },
        threadId: { remote: false, as: false, local: true },
        mixedFactPublicLine: { remote: true, as: true, local: true },
        openFact: { remote: true, as: true, local: true },
        conflictPublicLine: { remote: true, as: true, local: true },
        promise: { remote: true, as: true, local: true },
      });
    });

    test(`3. extraction_pending: an unattributed fact below the owner's tier comes back quoted for the member and for --as; local reads it raw (${backend})`, async () => {
      const e = entry();
      const params = { include: ['unattributed'] };
      const texts = { remote: await remote(e, 'extraction_pending', params), as: await as(e, 'extraction_pending', params), local: await local(e, 'extraction_pending', params) };
      expect(await seen(texts, { quoted: /"quoted":\s*"transcript"/, openFact: SF.OPEN, hiddenBullet: 'sf H003', hiddenDate: SF.HIDDEN_DATE })).toEqual({
        quoted: { remote: true, as: true, local: false },
        openFact: { remote: true, as: true, local: true },
        // An unattributed fact's citation bullet of a page the member cannot read is cut, as on every other fact read.
        hiddenBullet: { remote: false, as: false, local: true },
        hiddenDate: { remote: false, as: false, local: true },
      });
    });
  }

  for (const engineCase of testBackends().map(beliefEngineCase)) {
    test(`4. get_page known_as_of: --as <owner> reads the private edition the owner's own token reads; a member reads neither way; local reads it (${engineCase.name})`, () => beliefBrain(async b => {
      const { GBrainOAuthProvider } = await import('../src/core/oauth-provider.ts');
      const { sqlQueryForEngine } = await import('../src/core/sql-query.ts');
      const { noGrantFederatedScope } = await import('../src/core/source-resolver.ts');
      const PRIVATE_BODY = 'zqprivateeditionbody';
      for (const id of [FIXTURE_OWNER, MEMBER]) await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
      await setOwner(b.engine, FIXTURE_OWNER);
      __resetPrivateVisibilityCacheForTests();
      await b.put('companies/as-owner-edition', beliefPage({ prose: PRIVATE_BODY, frontmatter: { visibility: 'private' } }));
      await new Promise(resolve => setTimeout(resolve, 20));
      const [row] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
      await new Promise(resolve => setTimeout(resolve, 20));
      const known_as_of = new Date(row!.t).toISOString();
      const tokens: Record<string, string> = {};
      for (const [name, member] of [['owner', FIXTURE_OWNER], ['bob', MEMBER]] as const) {
        const minted = await mintLegacyToken(b.engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: [b.sourceId] });
        await bindCredential(b.engine, { kind: 'token', id: minted.id }, { member });
        tokens[name] = minted.token;
      }
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(b.engine), transaction: fn => b.engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const params = { slug: 'companies/as-owner-edition', known_as_of, source_id: b.sourceId };
      const remoteAs = async (who: string) => {
        const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
        const sourceId = auth.sourceId ?? b.sourceId;
        const localFederated = await noGrantFederatedScope(b.engine, auth.hasSourceGrant, sourceId);
        return asText(await dispatchToolCall(b.engine, 'get_page', { ...params }, { remote: true, transport: 'http', auth, sourceId,
          takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'], ...(localFederated ? { localFederatedSourceIds: localFederated } : {}) }));
      };
      const localRead = async () => asText(await dispatchToolCall(b.engine, 'get_page', { ...params }, { remote: false, sourceId: b.sourceId }));
      const owner = { remote: await remoteAs('owner'), as: asText(await asCliCall(b.engine, FIXTURE_OWNER, 'get_page', params)), local: await localRead() };
      const member = { remote: await remoteAs('bob'), as: asText(await asCliCall(b.engine, MEMBER, 'get_page', params)), local: owner.local };
      expect({ owner: await seen(owner, { edition: PRIVATE_BODY }), member: await seen(member, { edition: PRIVATE_BODY }) }).toEqual({
        owner: { edition: { remote: true, as: true, local: true } },
        member: { edition: { remote: false, as: false, local: true } },
      });
    }, { databaseUrl: engineCase.databaseUrl }));
  }
});
