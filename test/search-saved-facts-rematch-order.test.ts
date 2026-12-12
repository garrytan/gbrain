/**
 * A reader who may not read a page a saved fact quotes gets that fact without the quoted bullet, and the fact is matched
 * again on the text left (a word only the hidden bullet held no longer counts). Its place among the facts follows its new
 * match count: most matched words first, then newest, as the keyword scan orders the facts nobody cut. A fact that
 * matched four words only through a hidden bullet and now matches three must not keep its four-word place and use up one of
 * the five slots a newer three-word fact is owed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine, NewFact } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { SAVED_FACTS_SUPERSEDE_KEY } from '../src/core/search/saved-facts-match.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { SF, savedFactSeed } from './helpers/saved-fact-citations.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const MEMBER = SF.MEMBER;
const QUERY = 'zorvak limrin pelque dorsan';
/** Oldest. Four query words: `dorsan` only in the hidden bullet, so a reader who cannot read the page matches three. */
const OLD_FOUR = `- **2027-07-02** | meetings/sf-private — sf R001 holds the dorsan detail\nzorvak limrin pelque settled the first batch.`;
const NEWER = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((w, i) => ({ tag: `newer-${w}`, text: `zorvak limrin pelque ${w} shipment arrived.`, from: `2027-07-0${3 + i}T00:00:00Z` }));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const engines: Array<{ backend: string; engine: BrainEngine; close: () => Promise<void>; bob?: Caller }> = [];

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
});

const fact = (text: string, from: string) => ({ fact: text, entity_slug: null, visibility: 'world', source: 'fixture', embedding: null, valid_from: new Date(from) }) as NewFact;

async function seed(e: (typeof engines)[number]): Promise<void> {
  const { engine } = e;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await addMember(engine, MEMBER);
  __resetPrivateVisibilityCacheForTests();
  await savedFactSeed(engine);
  await engine.insertFact(fact(OLD_FOUR, '2027-07-01T00:00:00Z'), { source_id: 'default' });
  for (const n of NEWER) await engine.insertFact(fact(n.text, n.from), { source_id: 'default' });
  const minted = await mintLegacyToken(engine, { name: 'rematch-bob', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  e.bob = { token: '', clientId: 'rematch-bob', clientName: 'rematch-bob', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60,
    allowedOperations: ['search'] } as Caller;
}

const params = () => ({ query: QUERY });
const REMOTE = { remote: true as const, transport: 'http' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
const read = {
  remote: (e: (typeof engines)[number]) => dispatchToolCall(e.engine, 'search', params(), { ...REMOTE, auth: e.bob! }).then(asText),
  as: (e: (typeof engines)[number]) => asCliCall(e.engine, MEMBER, 'search', params()).then(asText),
  local: (e: (typeof engines)[number]) => dispatchToolCall(e.engine, 'search', params(), { remote: false, sourceId: 'default' }).then(asText),
};

/** The saved facts the reply carries, in the order it lists them, by the word each fact is the only one to hold. */
function listed(text: string): string[] {
  const marks = [['old', 'settled the first batch'], ...NEWER.map(n => [n.tag, n.text.split(' ')[3]! + ' shipment'])] as const;
  return marks.map(([tag, needle]) => [tag, text.indexOf(needle)] as const).filter(([, at]) => at >= 0).sort((a, b) => a[1] - b[1]).map(([tag]) => tag);
}
const NEWEST_FIRST = ['newer-echo', 'newer-delta', 'newer-charlie', 'newer-bravo', 'newer-alpha'];

for (const backend of testBackends()) {
  const entry = () => engines.find(x => x.backend === backend)!;
  for (const supersede of [true, false]) {
    describe(`saved facts rematched after a hidden bullet is cut (${backend}, supersede ${supersede ? 'on' : 'off'})`, () => {
      beforeAll(async () => { await entry().engine.setConfig(SAVED_FACTS_SUPERSEDE_KEY, supersede ? 'true' : 'false'); });
      afterAll(async () => { await entry().engine.setConfig(SAVED_FACTS_SUPERSEDE_KEY, 'true'); });

      for (const who of ['remote', 'as'] as const) {
        test(`${who}: the fact that now matches three words ranks with the other three-word facts, newest first, so the five newer ones fill the cap`, async () => {
          expect(listed(await read[who](entry()))).toEqual(NEWEST_FIRST);
        });
      }

      test('local: the fact that matches all four words stays first and the oldest three-word fact falls out of the cap', async () => {
        expect(listed(await read.local(entry()))).toEqual(['old', ...NEWEST_FIRST.slice(0, 4)]);
      });
    });
  }
}
