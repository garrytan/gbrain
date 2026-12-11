/**
 * A fact stored `visibility: 'private'` is the brain owner's: a remote member reads world facts only (recall and the
 * Life Chronicle ontology alike). worldOnlyFacts decided that on the caller's `remote` flag; a local `--as <member>`
 * preview runs with that flag false, so it read the private fact as the trusted operator does. Under --as it now stays
 * out, as it does for the remote member (root R1).
 * Controls on every row: the remote member already gets none; the trusted local caller and a --as preview of the
 * brain owner (the owner reads private facts) still read it; the world fact beside it reaches every reader.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { renderFactsTable, type ParsedFact } from '../../src/core/facts-fence.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const PAGE = 'people/ivy-as-example';
const SECRET = 'zqivyassecret';
const PUBLIC = 'zqivyaspublic';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

const row = (rowNum: number, claim: string, visibility: 'world' | 'private'): ParsedFact => ({
  rowNum, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', validFrom: '2024-01-01', source: 'user', active: true,
});
const ROWS = [row(1, `Ivy keeps ${PUBLIC} bees`, 'world'), row(2, `Ivy paints ${SECRET} murals`, 'private')];

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(PAGE, { type: 'person', title: 'Ivy As Example',
    compiled_truth: `Ivy As Example runs widget-co.\n\n## Facts\n\n${renderFactsTable(ROWS)}\n`, timeline: '', frontmatter: {} } as never);
  await engine.insertFacts(ROWS.map(r => ({ fact: r.claim, entity_slug: PAGE, source_markdown_slug: PAGE, row_num: r.rowNum, kind: 'fact',
    visibility: r.visibility, source: 'fence' })) as never, { source_id: 'default' });
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'ivy-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'ivy-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out) => out.content.map(c => c.text).join('\n');

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, tool, { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, member: string, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, member, tool, true);
  return text(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const view = (t: string) => ({ secret: t.includes(SECRET), open: t.includes(PUBLIC) });

async function fourWays(engine: BrainEngine, tool: string, params: Record<string, unknown>) {
  const bob = await seed(engine);
  return {
    remote: view(await call(engine, tool, params, bob)),
    as: view(await asCall(engine, MEMBER, tool, params)),
    asOwner: view(await asCall(engine, FIXTURE_OWNER, tool, params)),
    local: view(await call(engine, tool, params)),
  };
}

const WANT = { remote: { secret: false, open: true }, as: { secret: false, open: true }, asOwner: { secret: true, open: true }, local: { secret: true, open: true } };

parityTest('recall by entity: a --as preview gets no private fact, as a remote member does; the owner preview reads it', {
  methods: ['putPage', 'insertFacts', 'listFactsByEntity'],
}, async engine => {
  const seen = await fourWays(engine, 'recall', { entity: PAGE });
  expect(seen).toEqual(WANT);
  return seen;
});

parityTest('ontology_get: a --as preview gets no private ontology value, as a remote member does; the owner preview reads it', {
  methods: ['putPage', 'mergeOntologyFact', 'getOntology'],
}, async engine => {
  const bob = await seed(engine);
  await engine.mergeOntologyFact({ entitySlug: PAGE, dimension: 'role', value: PUBLIC, source: PAGE, validFrom: '2024-01-01', visibility: 'world' } as never);
  await engine.mergeOntologyFact({ entitySlug: PAGE, dimension: 'location', value: SECRET, source: PAGE, validFrom: '2024-01-01', visibility: 'private' } as never);
  const params = { entity: PAGE };
  const seen = {
    remote: view(await call(engine, 'ontology_get', params, bob)),
    as: view(await asCall(engine, MEMBER, 'ontology_get', params)),
    asOwner: view(await asCall(engine, FIXTURE_OWNER, 'ontology_get', params)),
    local: view(await call(engine, 'ontology_get', params)),
  };
  expect(seen).toEqual(WANT);
  return seen;
});
