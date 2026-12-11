/**
 * Carbon 5(c): the Life Chronicle read that still gave a remote member the date of a hidden citation row.
 * A timeline row whose `source` names a page the reader cannot read must not reach that reader (hideSourceMentions,
 * applied before the backend limit): `chronicle_last_seen` returned the date of such a sighting. Each case checks the hidden
 * row has no effect on the remote reader (not its date) and a control: the public row still reaches the reader and the
 * trusted local caller still sees the hidden row. The entity views (find_conflicts, entity_timeline) read with raw SQL,
 * so they are covered by test/hidden-citation-carbon-views.test.ts.
 */
import { expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const ENTITY = 'people/rowan-example';
const HIDDEN = 'meetings/rowan-chronicle-private';
const SECRET = 'zqrowanchroniclesecret';
const PUBLIC = 'zqrowanchroniclepublic';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-chronicle-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-chronicle-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** The cited private page, the entity page, a public row dated 2025-06-10 and a row citing the private page dated 2025-06-18. */
async function seed(engine: BrainEngine): Promise<Caller> {
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(ENTITY, { type: 'person', title: 'Rowan Example', compiled_truth: 'Rowan Example keeps the ledger.', timeline: '', frontmatter: {} } as never);
  await engine.addTimelineEntry(ENTITY, { date: '2025-06-10', source: 'manual', summary: `${PUBLIC} visit` });
  await engine.addTimelineEntry(ENTITY, { date: '2025-06-18', source: HIDDEN, summary: `${SECRET} remark` });
  return member(engine);
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

parityTest('chronicle_last_seen gives a remote member the date of the newest row it can read, never a hidden citation row', {
  methods: ['putPage', 'addTimelineEntry', 'getLastSeen'],
}, async engine => {
  const alice = await seed(engine);
  const lastDate = async (auth?: Caller) => (JSON.parse(await call(engine, 'chronicle_last_seen', { entity: ENTITY, asof: '2025-07-01' }, auth)) as { last_date: string | null }).last_date;
  const seen = { remote: await lastDate(alice), local: await lastDate() };
  expect(seen).toEqual({ remote: '2025-06-10', local: '2025-06-18' });
  return seen;
});

parityTest('chronicle_last_seen says never seen when the only row a remote member could match is a hidden citation row', {
  methods: ['putPage', 'addTimelineEntry', 'getLastSeen'],
}, async engine => {
  const alice = await seed(engine);
  await engine.putPage('people/sloane-example', { type: 'person', title: 'Sloane Example', compiled_truth: 'Sloane Example.', timeline: '', frontmatter: {} } as never);
  await engine.addTimelineEntry('people/sloane-example', { date: '2025-06-18', source: HIDDEN, summary: `${SECRET} only row` });
  const lastDate = async (auth?: Caller) => (JSON.parse(await call(engine, 'chronicle_last_seen', { entity: 'people/sloane-example', asof: '2025-07-01' }, auth)) as { last_date: string | null }).last_date;
  const seen = { remote: await lastDate(alice), local: await lastDate() };
  expect(seen).toEqual({ remote: null, local: '2025-06-18' });
  return seen;
});
