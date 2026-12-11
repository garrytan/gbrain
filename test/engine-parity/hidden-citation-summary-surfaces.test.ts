/**
 * Two summary surfaces that still quoted a hidden citation bullet to a remote member.
 * A dated bullet `- **DATE** | <slug> — text` whose cited page the member cannot read must not reach it.
 *   V1: the recall pointer (op volunteer_context) quotes the first prose line of the entity page as its synopsis.
 *   V2: the brief narrative (op context_pack with counterparty) quotes the line a page revision added.
 * Rows ported from a gbrain-evals summary-surface check: the member (bob-example) cannot read the cited
 * meeting (readable_by alice-example only); a public bullet's word is the control that the surface still answers.
 * The trusted local caller still reads the bullet.
 * V3 and the --as rows: the operator's local preview `--as <member>` (src/cli/as-preview.ts, run here in process the
 * way src/cli/main.ts runs it) must show exactly what that member sees, for get_page, search and query too.
 */
import { afterEach, expect, spyOn } from 'bun:test';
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
import { SUMMARY, seedSummarySurfaces } from '../helpers/hidden-citation-summary-surfaces.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import * as volunteerEvents from '../../src/core/context/volunteer-events.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine, id: string): Promise<Caller> {
  await addMember(engine, id);
  const minted = await mintLegacyToken(engine, { name: `summary-${id}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id });
  return { token: '', clientId: `summary-${id}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SUMMARY.READER);
  await seedSummarySurfaces(engine);
  return member(engine, SUMMARY.MEMBER);
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

const view = (text: string) => ({ secret: text.includes(SUMMARY.SECRET), open: text.includes(SUMMARY.OPEN), added: text.includes('joined the board'), date: text.includes('2027-07-02') });

parityTest('V1: volunteer_context gives a remote member a pointer synopsis without the hidden citation bullet', {
  methods: ['putPage'],
}, async engine => {
  const bob = await setup(engine);
  // The op also logs volunteer events (insertVolunteerEvents), a telemetry write a served client does not forward for a
  // remote caller (pre-existing; test/engine-parity/served-remote-entity-context.test.ts). The op drops that refusal
  // silently, and this case checks the synopsis, so the log is a no-op on every arm.
  const events = spyOn(volunteerEvents, 'logVolunteerEventsFireAndForget').mockImplementation(() => {});
  let remote: ReturnType<typeof view>, local: ReturnType<typeof view>;
  try {
    remote = view(await call(engine, 'volunteer_context', { window: SUMMARY.POINTER_WINDOW }, bob));
    local = view(await call(engine, 'volunteer_context', { window: SUMMARY.POINTER_WINDOW }));
  } finally { events.mockRestore(); }
  // The pointer is still there (its public bullet is a synopsis candidate too); the trusted local caller reads the hidden one.
  expect({ remote, local }).toEqual({ remote: { secret: false, open: true, added: false, date: false }, local: { secret: true, open: false, added: false, date: true } });
  return { remote, local };
});

parityTest('V2: context_pack with a counterparty gives a remote member a brief narrative without the hidden citation bullet', {
  methods: ['putPage', 'createVersion', 'readBriefEditPage', 'readBriefPageVersions'],
}, async engine => {
  const bob = await setup(engine);
  const remote = view(await call(engine, 'context_pack', { counterparty: SUMMARY.BRIEF_PAGE }, bob));
  const local = view(await call(engine, 'context_pack', { counterparty: SUMMARY.BRIEF_PAGE, include_private: true }));
  expect({ remote, local }).toEqual({ remote: { secret: false, open: false, added: true, date: false }, local: { secret: true, open: false, added: true, date: true } });
  return { remote, local };
});

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, SUMMARY.MEMBER, tool, true);
  const out = await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never));
  return out.content.map(c => c.text).join('\n');
}

parityTest('V3: get_page under a local --as preview drops the hidden citation bullet the member does not get', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  const bob = await setup(engine);
  const as = view(await asCall(engine, 'get_page', { slug: SUMMARY.POINTER_PAGE }));
  const remote = view(await call(engine, 'get_page', { slug: SUMMARY.POINTER_PAGE }, bob));
  const local = view(await call(engine, 'get_page', { slug: SUMMARY.POINTER_PAGE }));
  const member = { secret: false, open: true, added: false, date: false };
  expect({ as, remote, local }).toEqual({ as: member, remote: member, local: { secret: true, open: true, added: false, date: true } });
  return { as, remote, local };
});

parityTest('V1/V2 under a local --as preview: the pointer synopsis and the brief narrative quote no hidden citation bullet', {
  methods: ['putPage', 'createVersion', 'readBriefEditPage', 'readBriefPageVersions'],
}, async engine => {
  await setup(engine);
  const pointer = view(await asCall(engine, 'volunteer_context', { window: SUMMARY.POINTER_WINDOW }));
  const brief = view(await asCall(engine, 'context_pack', { counterparty: SUMMARY.BRIEF_PAGE }));
  expect({ pointer, brief }).toEqual({ pointer: { secret: false, open: true, added: false, date: false }, brief: { secret: false, open: false, added: true, date: false } });
  return { pointer, brief };
});

parityTest('search and query under a local --as preview give no hidden citation bullet, as the member gets none', {
  methods: ['putPage', 'searchKeyword'],
}, async engine => {
  const bob = await setup(engine);
  const out: Record<string, ReturnType<typeof view>> = {};
  for (const tool of ['search', 'query'] as const) {
    for (const q of ['Nina Example', SUMMARY.SECRET]) {
      const params = { query: q, limit: 10 };
      out[`${tool}:${q}:as`] = view(await asCall(engine, tool, params));
      out[`${tool}:${q}:remote`] = view(await call(engine, tool, params, bob));
    }
  }
  const local = view(await call(engine, 'search', { query: 'Nina Example', limit: 10 }));
  for (const tool of ['search', 'query']) for (const q of ['Nina Example', SUMMARY.SECRET]) {
    expect({ [`${tool}:${q}`]: { secret: out[`${tool}:${q}:as`]!.secret, date: out[`${tool}:${q}:as`]!.date } })
      .toEqual({ [`${tool}:${q}`]: { secret: out[`${tool}:${q}:remote`]!.secret, date: out[`${tool}:${q}:remote`]!.date } });
    expect(out[`${tool}:${q}:remote`]).toMatchObject({ secret: false, date: false });
  }
  // The control: the trusted operator read still finds the bullet, so the rows above prove the filter, not an empty search.
  expect(local).toMatchObject({ secret: true, date: true });
  return { ...out, local };
});
