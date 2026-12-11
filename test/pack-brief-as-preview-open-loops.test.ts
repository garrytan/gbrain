/**
 * An open loop is read from mail and carries no visibility of its own, so the pull brief of context_pack gives a remote
 * member none. The brief decided that on the caller's `remote` flag; a local `--as <member>` preview runs with that flag
 * false, so it took the trusted-local arm and listed the loop the member's own key never gets. Under --as the brief
 * carries no loop item, as for the remote member. Controls: the remote member gets none; the trusted local caller still
 * reads it. The loop store runs on SQL, so this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const MEMBER = 'bob-example';
const PAGE = 'people/uma-loop-example';
const LOOP_SUMMARY = 'zqumaloopsummary';
const FACT = 'zqumaloopfact';
const OPEN = 'Zqumaloopopen';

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
  await engine.putPage(PAGE, { type: 'person', title: 'Uma Loop Example', compiled_truth: `${OPEN} runs widget-co.`, timeline: '', frontmatter: {} } as never);
  await engine.insertFacts([{ fact: FACT, entity_slug: PAGE, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' }] as never, { source_id: 'default' });
  const [stored] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM facts WHERE entity_slug = $1`, [PAGE]);
  await upsertOpenLoop(engine, { sourceId: 'default', dedupKey: 'uma-loop', loopType: 'commitment_owed_by_me', counterpartySlug: PAGE, summary: LOOP_SUMMARY,
    evidence: [], pageSlug: PAGE, detector: 'manual', factId: Number(stored!.id), lastActivityAt: new Date().toISOString() });
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'uma-loop-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'uma-loop-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }>; _meta?: Record<string, unknown> };
const everything = (out: Out) => `${out.content.map(c => c.text).join('\n')}\n${JSON.stringify(out._meta ?? {})}`;

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return everything(await dispatchToolCall(engine, tool, { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, tool, true);
  return everything(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const loopView = (t: string) => ({ summary: t.includes(LOOP_SUMMARY), loopItem: t.includes('open loop:') });

describe('pack brief open loops under a --as preview', () => {
  for (const backend of testBackends()) {
    const held = () => engines.find(e => e.backend === backend)!.engine;

    test(`context_pack pull brief: a --as preview carries no open loop item, as a remote member gets none (${backend})`, async () => {
      const bob = engines.find(e => e.backend === backend)!.bob!;
      const params = { entities: [PAGE], counterparty: PAGE };
      const seen = { remote: loopView(await call(held(), 'context_pack', params, bob)), as: loopView(await asCall(held(), 'context_pack', params)), local: loopView(await call(held(), 'context_pack', params)) };
      expect(seen).toEqual({ remote: { summary: false, loopItem: false }, as: { summary: false, loopItem: false }, local: { summary: false, loopItem: true } });
    });
  }
});
