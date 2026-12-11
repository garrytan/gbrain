/**
 * The saved-fact reads memory_recall, context_pack and delta decided what a reader gets on the bare `remote` flag. A local
 * `--as <member>` preview runs with that flag false, so:
 *  - memory_recall ranked every fact, private ones included, where a remote member gets only world facts;
 *  - memory_recall, context_pack and delta returned a fact's stored text, where a remote member gets it with any secret
 *    value (an API key, say) replaced by a redaction marker.
 * Under --as each read now returns what the remote member gets. Controls: the remote member gets no private fact and no
 * secret value; the trusted local caller still gets both.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const MEMBER = 'bob-example';
const PAGE = 'people/vera-recall-example';
const WORLD_FACT = 'zqvworldclaim zqvquery';
const PRIVATE_FACT = 'zqvprivateclaim zqvquery';
const KEY = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghij';
const SECRET_FACT = `zqvsecret token is ${KEY} zqvquery`;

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
  for (const e of engines) e.bob = await seed(e.engine);
}, 120_000);

afterAll(async () => {
  resetGateway();
  for (const e of engines) await e.close();
});

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(PAGE, { type: 'person', title: 'Vera Recall Example', compiled_truth: 'Vera is a person.', timeline: '', frontmatter: {} } as never);
  await engine.insertFacts([
    { fact: WORLD_FACT, entity_slug: PAGE, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' },
    { fact: PRIVATE_FACT, entity_slug: PAGE, kind: 'fact', visibility: 'private', source: 'test', notability: 'medium' },
    { fact: SECRET_FACT, entity_slug: PAGE, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' },
  ] as never, { source_id: 'default' });
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'vera-recall-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'vera-recall-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }>; structuredContent?: unknown };
const everything = (out: Out) => `${out.content.map(c => c.text).join('\n')}\n${JSON.stringify(out.structuredContent ?? null)}`;

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return everything(await dispatchToolCall(engine, tool, { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, tool, true);
  return everything(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const CASES: Array<[string, string, Record<string, unknown>, string]> = [
  ['memory_recall of a private fact', 'memory_recall', { query: PRIVATE_FACT }, 'zqvprivateclaim'],
  ['memory_recall of a fact holding a key', 'memory_recall', { query: 'zqvsecret token zqvquery' }, KEY],
  ['context_pack of the entity', 'context_pack', { entities: [PAGE] }, KEY],
  ['delta', 'delta', { since: '2000-01-01' }, KEY],
];

describe('saved-fact reads under a --as preview', () => {
  for (const backend of testBackends()) {
    test(`a --as preview of memory_recall, context_pack and delta gets no private fact and no secret value, as a remote member (${backend})`, async () => {
      const { engine, bob } = engines.find(e => e.backend === backend)! as Required<(typeof engines)[number]>;
      const seen: Record<string, { remote: boolean; as: boolean; local: boolean }> = {};
      for (const [name, tool, params, needle] of CASES) {
        seen[name] = { remote: (await call(engine, tool, params, bob)).includes(needle), as: (await asCall(engine, tool, params)).includes(needle), local: (await call(engine, tool, params)).includes(needle) };
      }
      const want = { remote: false, as: false, local: true };
      expect(seen).toEqual(Object.fromEntries(CASES.map(([name]) => [name, want])));
      // The world fact still reaches every reader.
      expect((await asCall(engine, 'memory_recall', { query: WORLD_FACT })).includes('zqvworldclaim')).toBe(true);
    });
  }
});
