/**
 * Two reads of the facts saved about a named entity decided what to hide on the caller's `remote` flag; a local
 * `--as <member>` preview runs with that flag false, so it read what the trusted operator reads:
 *   search with a query that names the entity (its saved_facts block read every fact of the entity, private ones too), and
 *   recall by an entity slug the member cannot read (the page's title named a second slug, whose facts then came back,
 *   which told the preview the hidden page exists).
 * Under --as both now read as the member does, as they do for the remote member. Controls on every row: the remote
 * member already gets neither; the trusted local caller still reads both; the world fact beside the private one
 * reaches every reader.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const PAGE = 'people/mira-sf-example';
const HIDDEN = 'people/mira-hidden-example';
const SECRET = 'zqmirasfsecret';
const PUBLIC = 'zqmirasfpublic';
const BARE = 'zqmirasfbare';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

const fact = (entity: string, text: string, visibility: 'world' | 'private') => ({
  fact: text, entity_slug: entity, kind: 'fact', visibility, source: 'test', notability: 'medium' });

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(PAGE, { type: 'person', title: 'Mira Sf Example', compiled_truth: 'Mira Sf Example runs widget-co.', timeline: '', frontmatter: {} } as never);
  // A page only the owner reads, whose title names the bare subject slug a fact was saved under.
  await engine.putPage(HIDDEN, { type: 'person', title: 'Mira Hiddenperson', compiled_truth: 'Private page.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.insertFacts([
    fact(PAGE, `Mira keeps ${PUBLIC} bees`, 'world'),
    fact(PAGE, `Mira paints ${SECRET} murals`, 'private'),
    fact('mira-hiddenperson', `Mira Hiddenperson holds ${BARE} shares`, 'world'),
  ] as never, { source_id: 'default' });
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'mira-sf-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'mira-sf-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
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

const view = (t: string) => ({ secret: t.includes(SECRET), bare: t.includes(BARE), open: t.includes(PUBLIC) });

async function threeWays(engine: BrainEngine, tool: string, params: Record<string, unknown>) {
  const bob = await seed(engine);
  return { remote: view(await call(engine, tool, params, bob)), as: view(await asCall(engine, tool, params)), local: view(await call(engine, tool, params)) };
}

parityTest('search naming an entity: a --as preview gets no private saved fact of it, as a remote member does', {
  methods: ['putPage', 'insertFacts', 'readEntityNewestFacts'],
}, async engine => {
  const seen = await threeWays(engine, 'search', { query: 'Mira Sf Example' });
  expect(seen).toEqual({ remote: { secret: false, bare: false, open: true }, as: { secret: false, bare: false, open: true }, local: { secret: true, bare: false, open: true } });
  return seen;
});

parityTest('recall by an entity slug the member cannot read: a --as preview gets no facts saved under its title, as a remote member does', {
  methods: ['putPage', 'insertFacts', 'listFactsByEntity'],
}, async engine => {
  const seen = await threeWays(engine, 'recall', { entity: HIDDEN });
  expect(seen).toEqual({ remote: { secret: false, bare: false, open: false }, as: { secret: false, bare: false, open: false }, local: { secret: false, bare: true, open: false } });
  return seen;
});
