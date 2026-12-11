/**
 * When the check that cuts a hidden citation bullet out of a saved fact fails (the cited page's visibility cannot be
 * read), `search` and `query` withhold the saved facts from a remote member and a --as preview, and say so with the
 * `saved_facts_withheld` degraded stage: the reply never carries the facts unfiltered, and never reads as "no saved
 * fact matches". The trusted local caller runs no such check and still gets the fact.
 */
import { afterEach, expect, spyOn } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { SF, savedFactSeed } from '../helpers/saved-fact-citations.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import * as visibility from '../../src/core/persistence/page-visibility.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Out = { content: Array<{ text: string }>; _meta?: { retrieval?: { saved_facts?: Array<{ fact: string }>; degraded?: Array<{ stage: string }> } } };

afterEach(() => resetGateway());

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await savedFactSeed(engine);
  await addMember(engine, SF.MEMBER);
  await engine.setConfig('search.query_facts_arm', 'false');
  const minted = await mintLegacyToken(engine, { name: `sfw-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sfw-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** What a caller learns about saved facts: the facts it is handed and whether the reply says they were withheld. */
function factsView(out: Out) {
  const r = out._meta?.retrieval;
  return {
    facts: (r?.saved_facts ?? []).map(f => f.fact),
    withheld: (r?.degraded ?? []).some(d => d.stage === 'saved_facts_withheld'),
    block: out.content.some(c => c.text.startsWith('Saved facts (remember)')),
  };
}

async function remote(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth: Caller) {
  return factsView(await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }) as Out);
}
async function local(engine: BrainEngine, tool: string, params: Record<string, unknown>) {
  return factsView(await dispatchToolCall(engine, tool, params, { remote: false, sourceId: 'default' }) as Out);
}
async function asPreview(engine: BrainEngine, tool: string, params: Record<string, unknown>) {
  const preview = await openAsPreview(engine, SF.MEMBER, tool, true);
  return factsView(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const OPEN_QUERY = `${SF.OPEN} demo`;
const ENTITY_QUERY = 'Gerda Example';

for (const tool of ['search', 'query'] as const) {
  for (const [label, query] of [['matched', OPEN_QUERY], ['entity', ENTITY_QUERY]] as const) {
    parityTest(`${tool} (${label} saved facts): a failed hidden-citation check withholds the saved facts and says so`, {
      methods: ['putPage', 'insertFact', 'searchKeyword'],
    }, async engine => {
      const bob = await setup(engine);
      const params = { query, limit: 10 };
      // The control first: with the check working, the public fact reaches every caller.
      const before = { remote: await remote(engine, tool, params, bob), as: await asPreview(engine, tool, params) };
      expect(before.remote.facts.length).toBeGreaterThan(0);
      expect(before.as.facts.length).toBeGreaterThan(0);
      let calls = 0;
      const spy = spyOn(visibility, 'remoteTargetHidden').mockImplementation(async () => { calls++; throw new Error('visibility read failed'); });
      let failed;
      try {
        failed = { remote: await remote(engine, tool, params, bob), as: await asPreview(engine, tool, params), local: await local(engine, tool, params) };
      } finally { spy.mockRestore(); }
      // The injected failure fired (the facts were really checked).
      expect(calls).toBeGreaterThan(0);
      for (const side of [failed.remote, failed.as]) expect(side).toEqual({ facts: [], withheld: true, block: false });
      expect(failed.local.facts.length).toBeGreaterThan(0);
      expect(failed.local.withheld).toBe(false);
      return { before: { remote: before.remote.facts.length > 0, as: before.as.facts.length > 0 }, failed: { remote: failed.remote, as: failed.as, local: failed.local.facts.length > 0 } };
    });
  }
}
