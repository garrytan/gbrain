/**
 * Vega night 23 (V1, V2): two summary surfaces that still quoted a hidden citation bullet to a remote member.
 * A dated bullet `- **DATE** | <slug> — text` whose cited page the member cannot read must not reach it.
 *   V1: the recall pointer (op volunteer_context) quotes the first prose line of the entity page as its synopsis.
 *   V2: the brief narrative (op context_pack with counterparty) quotes the line a page revision added.
 * Rows ported from the gbrain-evals check c12s2_summary_surfaces_n23: the member (bob-example) cannot read the cited
 * meeting (readable_by alice-example only); a public bullet's word is the control that the surface still answers.
 * The trusted local caller still reads the bullet.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { N23, n23Seed } from '../helpers/hidden-citation-n23.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine, id: string): Promise<Caller> {
  await addMember(engine, id);
  const minted = await mintLegacyToken(engine, { name: `n23-${id}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id });
  return { token: '', clientId: `n23-${id}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, N23.READER);
  await n23Seed(engine);
  return member(engine, N23.MEMBER);
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

const view = (text: string) => ({ secret: text.includes(N23.SECRET), open: text.includes(N23.OPEN), added: text.includes('joined the board'), date: text.includes('2027-07-02') });

parityTest('V1: volunteer_context gives a remote member a pointer synopsis without the hidden citation bullet', {
  methods: ['putPage'],
}, async engine => {
  const bob = await setup(engine);
  const remote = view(await call(engine, 'volunteer_context', { window: N23.POINTER_WINDOW }, bob));
  const local = view(await call(engine, 'volunteer_context', { window: N23.POINTER_WINDOW }));
  // The pointer is still there (its public bullet is a synopsis candidate too); the trusted local caller reads the hidden one.
  expect({ remote, local }).toEqual({ remote: { secret: false, open: true, added: false, date: false }, local: { secret: true, open: false, added: false, date: true } });
  return { remote, local };
});

parityTest('V2: context_pack with a counterparty gives a remote member a brief narrative without the hidden citation bullet', {
  methods: ['putPage', 'createVersion', 'readBriefEditPage', 'readBriefPageVersions'],
}, async engine => {
  const bob = await setup(engine);
  const remote = view(await call(engine, 'context_pack', { counterparty: N23.BRIEF_PAGE }, bob));
  const local = view(await call(engine, 'context_pack', { counterparty: N23.BRIEF_PAGE, include_private: true }));
  expect({ remote, local }).toEqual({ remote: { secret: false, open: false, added: true, date: false }, local: { secret: true, open: false, added: true, date: true } });
  return { remote, local };
});
