/**
 * A pending decide proposal pairs two facts that may contradict, and a recalled fact carries the id of its counterpart as
 * `contested.fact_id`. A remote member's recall names a counterpart only when both facts are world-visible, because the
 * lookup decided that on the caller's `remote` flag. A local `--as <member>` preview runs with that flag false, so the
 * lookup skipped the world filter and a readable fact named the id of a private fact of the same entity. Under --as the
 * recall carries no contested counterpart that is private, as for the remote member. Controls: the remote member gets no
 * pairing; the trusted local caller still gets it; a pair of world facts is named to every reader. The proposal store runs
 * on SQL, so this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { insertProposal } from '../src/core/ai/decide/proposals-store.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const MEMBER = 'bob-example';
const PAGE = 'people/vera-contested-example';
const WORLD_FACT = 'zqvworldclaim';
const PRIVATE_FACT = 'zqvprivateclaim';
const WORLD_PEER = 'zqvworldpeer';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const engines: Array<{ backend: string; engine: BrainEngine; close: () => Promise<void>; bob?: Caller; ids?: { world: number; priv: number; peer: number } }> = [];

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
  for (const e of engines) Object.assign(e, await seed(e.engine));
}, 120_000);

afterAll(async () => {
  resetGateway();
  for (const e of engines) await e.close();
});

async function seed(engine: BrainEngine) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(PAGE, { type: 'person', title: 'Vera Contested Example', compiled_truth: 'Vera is a person.', timeline: '', frontmatter: {} } as never);
  await engine.insertFacts([
    { fact: WORLD_FACT, entity_slug: PAGE, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' },
    { fact: PRIVATE_FACT, entity_slug: PAGE, kind: 'fact', visibility: 'private', source: 'test', notability: 'medium' },
    { fact: WORLD_PEER, entity_slug: PAGE, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' },
  ] as never, { source_id: 'default' });
  const idOf = async (text: string) => Number((await engine.executeRaw<{ id: number | string }>(`SELECT id FROM facts WHERE fact = $1`, [text]))[0]!.id);
  const ids = { world: await idOf(WORLD_FACT), priv: await idOf(PRIVATE_FACT), peer: await idOf(WORLD_PEER) };
  const propose = (newId: number, oldId: number, index: number) => insertProposal(engine, { source_id: 'default', sweep_id: 'sweep-1', pair_index: index,
    new_fact_id: newId, old_fact_id: oldId, direction: 'new_supersedes_old', p_supersede: 0.8, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test-model' });
  await propose(ids.world, ids.priv, 0);
  await propose(ids.peer, ids.world, 1);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'vera-contested-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  const bob = { token: '', clientId: 'vera-contested-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
  return { bob, ids };
}

type Out = { content: Array<{ text: string }>; _meta?: Record<string, unknown> };
const everything = (out: Out) => `${out.content.map(c => c.text).join('\n')}\n${JSON.stringify(out._meta ?? {})}`;

async function call(engine: BrainEngine, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return everything(await dispatchToolCall(engine, 'recall', { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of recall, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, 'recall', true);
  return everything(await preview.run(() => dispatchToolCall(engine, 'recall', { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

/** Which counterpart ids a recall names as `contested.fact_id`. */
const counterparts = (text: string) => [...text.matchAll(/\\?"contested\\?":\{[^}]*?fact_id\\?":\\?"(\d+)/g)].map(m => Number(m[1])).sort((a, b) => a - b);

describe('recall contested counterparts under a --as preview', () => {
  for (const backend of testBackends()) {
    test(`a --as preview names no private fact as a contested counterpart, as a remote member gets none (${backend})`, async () => {
      const { engine, bob, ids } = engines.find(e => e.backend === backend)! as Required<(typeof engines)[number]>;
      const params = { entity: PAGE };
      const seen = { remote: counterparts(await call(engine, params, bob)), as: counterparts(await asCall(engine, params)), local: counterparts(await call(engine, params)) };
      expect(seen.as).not.toContain(ids.priv);
      expect(seen.remote).not.toContain(ids.priv);
      expect(seen.local).toContain(ids.priv);
      // The pair of world facts is named to every reader.
      expect(seen.remote).toContain(ids.peer);
      expect(seen.as).toContain(ids.peer);
    });
  }
});
