/**
 * "What needs you this week" for homes and teams (three-features plan, PR 1). Renewals, team records namespaced by
 * group, the at_risk op, and the per-caller digest behind the session-start section and context_pack's at_risk field.
 * Real PGLite, no repository (a repo-less brain), remote calls through the HTTP dispatch path with bound credentials.
 *
 * - A team-A member sees no team-B title, slug or count: in at_risk, in context_pack's at_risk field and in the digest.
 * - Digest items are bound to current access (R2-H): a member removed from the group, or a record narrowed after the
 *   cache was built, drops out of the next read; states age with the clock with no write (R2-Q).
 * Synthetic data only.
 */
import { describe, expect, test, beforeAll, afterAll, setSystemTime } from 'bun:test';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addGroup, addMember, bindCredential, removeGroup, removeGroupMembers } from '../src/core/access/members.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { createOpenClawCoreLane } from '../src/core/context/openclaw-core.ts';
import { AT_RISK_CANDIDATES_KEY, atRiskDigest, rebuildAtRiskCandidates, renderAtRiskSection } from '../src/core/household/at-risk.ts';
import { readHouseholdRecord } from '../src/core/household/record.ts';
import { assessHouseholdRecord } from '../src/core/household/assess.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { AS_OF, EXPECTED_TEAM_A, EXPECTED_TEAM_A_COUNTS, MEMBER_A, MEMBER_B, OWNER, TEAM_A, TEAM_B, TEAM_B_ONLY, TIMEZONE, seedSyntheticTeams } from './fixtures/synthetic-team/team.ts';

type Remote = { isError: boolean; text: string; json: any };

function remoteFor(engine: PGLiteEngine, tokens: Record<string, string>) {
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  return async (who: string, op: string, params: Record<string, unknown>): Promise<Remote> => {
    const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], inboundFrameBytes: 4 * 1024 * 1024 } as never);
    const text = out.content.map((c: { text: string }) => c.text).join('\n');
    let json: any = {};
    try { json = JSON.parse(text); } catch { /* prose */ }
    return { isError: out.isError === true, text, json };
  };
}

async function mint(engine: PGLiteEngine, who: string): Promise<string> {
  const minted = await mintLegacyToken(engine, { name: 'team-' + who, scopes: ['read', 'write'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: who });
  return minted.token;
}

async function refusal(p: Promise<unknown>): Promise<{ code: string; reason?: string; fix?: any }> {
  try { await p; } catch (e) { return e as { code: string; reason?: string; fix?: any }; }
  throw new Error('expected a refusal');
}

const titles = (r: Remote) => (r.json.items ?? []).map((i: any) => i.title) as string[];
const slugsOf = (r: Remote) => (r.json.items ?? []).map((i: any) => i.slug) as string[];

describe('renewals', () => {
  let solo: PGLiteEngine;
  beforeAll(async () => {
    solo = new PGLiteEngine();
    await solo.connect({});
    await solo.initSchema();
    await solo.setConfig('brain.timezone', TIMEZONE);
  }, 60_000);
  afterAll(async () => { await solo.disconnect(); });

  const rec = (fm: Record<string, unknown>) => {
    const read = readHouseholdRecord({ slug: 'household/money/renewal/design-tool-seats', source_id: 'default', title: 'Design tool seats', frontmatter: { household_schema: 1, ...fm } });
    if (!read.record) throw new Error(JSON.stringify(read.issues));
    return read.record;
  };

  test('a renewal is at risk inside its 7-day lead, proposes keep-or-cancel by the cancel-by date, and turns overdue after it', () => {
    const r = rec({ kind: 'renewal', due: '2026-12-05', renews_on: '2026-12-06', recurs: 'yearly', amount: 240, currency: 'USD' });
    const a = assessHouseholdRecord(r, AS_OF);
    expect(a.state).toBe('at_risk');
    expect(a.lead_days).toBe(7);
    expect(a.reason).toBe('Design tool seats can be cancelled until 2026-12-05, in 4 days; it renews on 2026-12-06.');
    expect(a.proposed_action!.verb).toBe('renew');
    expect(a.proposed_action!.purpose).toBeNull();
    expect(a.proposed_action!.summary).toBe('Keep or cancel Design tool seats (240 USD) by 2026-12-05');
    expect(a.proposed_action!.requires_approval).toBe(true);
    expect(assessHouseholdRecord(r, '2026-11-25', { windowDays: 14 }).state).toBe('upcoming');
    const late = assessHouseholdRecord(r, '2026-12-07');
    expect(late.state).toBe('overdue');
    expect(late.reason).toContain('could be cancelled until 2026-12-05 (2 days ago)');
  });

  test('a renewal needs its cancel-by date, and the next cancel-by date follows recurs once it is renewed', () => {
    expect(readHouseholdRecord({ slug: 'x', source_id: 'default', title: 'x', frontmatter: { kind: 'renewal' } }).issues.map(i => i.field)).toContain('due');
    const sportsTeam = readHouseholdRecord({ slug: 'household/kids/deadline/kit', source_id: 'default', title: 'Kit form', frontmatter: { household_schema: 1, kind: 'deadline', due: '2026-12-03', team: 'U10 Tigers' } });
    expect(sportsTeam.issues).toEqual([]);
    expect(sportsTeam.record!.team).toBeNull();
    const renewed = rec({ kind: 'renewal', due: '2026-12-05', recurs: 'yearly', done_through: '2026-12-05' });
    expect(assessHouseholdRecord(renewed, AS_OF).next_due).toBe('2027-12-05');
  });

  test('on a one-person brain with no repository: add with --cancel-by, find it, renew it, cancel it', async () => {
    const call = (op: string, p: Record<string, unknown>) => handleToolCall(solo, op, p) as Promise<any>;
    const added = await call('household_add', { kind: 'renewal', title: 'Streaming plan', cancel_by: '2026-12-04', renews_on: '2026-12-05', recurs: 'monthly', amount: 15, currency: 'USD' });
    expect(added.slug).toBe('household/money/renewal/streaming-plan');
    expect(added.audience).toBe('adults');
    const found = await call('at_risk', { as_of: AS_OF });
    expect(found.state).toBe('complete');
    expect(found.items.map((i: any) => [i.title, i.state, i.audience, i.team])).toEqual([['Streaming plan', 'at_risk', 'home', null]]);
    await call('household_mark', { slug: added.slug, event: 'renewed', on: AS_OF });
    const after = await call('at_risk', { as_of: AS_OF, include: 'all', window_days: 366 });
    expect(after.items[0].next_due).toBe('2027-01-04');
    expect(after.items[0].state).toBe('upcoming');
    const cancelled = await call('household_mark', { slug: added.slug, event: 'cancelled', on: AS_OF });
    expect(cancelled.status).toBe('done');
    expect((await refusal(call('household_add', { kind: 'bill', title: 'Water', cancel_by: '2026-12-04' }))).code).toBe('invalid_params');
  }, 60_000);
});

describe('team records need a brain that serves several people (R2-L)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('brain.timezone', TIMEZONE);
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('one enabled member: the refusal names adding a member, with the read-only diagnosis first', async () => {
    await addMember(engine, OWNER, { remote: false });
    await addGroup(engine, TEAM_A, [OWNER]);
    const e = await refusal(handleToolCall(engine, 'household_add', { kind: 'deadline', title: 'Quarterly report', due: '2026-12-03', team: TEAM_A }));
    expect(e.code).toBe('household_team_needs_members');
    expect(e.reason).toBe('too_few_members');
    expect(e.fix.argv).toEqual(['gbrain', 'access', 'serves']);
    expect(e.fix.then.argv.slice(0, 4)).toEqual(['gbrain', 'access', 'member', 'add']);
    expect(e.fix.then.actor).toBe('host_admin');
    expect(await engine.listPages({ type: 'household' as never })).toEqual([]);
  }, 60_000);

  test('an explicitly personal brain (access.serves one): adding a member would not help, so the refusal names gbrain access serves several', async () => {
    await addMember(engine, MEMBER_A, { remote: false });
    await addGroup(engine, TEAM_A, [MEMBER_A]);
    await engine.setConfig('access.serves', 'one');
    const e = await refusal(handleToolCall(engine, 'household_add', { kind: 'deadline', title: 'Quarterly report', due: '2026-12-03', team: TEAM_A }));
    expect(e.code).toBe('household_team_needs_members');
    expect(e.reason).toBe('serves_one_explicit');
    expect(e.fix.argv).toEqual(['gbrain', 'access', 'serves']);
    expect(e.fix.then.argv.slice(0, 4)).toEqual(['gbrain', 'access', 'serves', 'several']);
  }, 60_000);
});

describe('teams on a shared brain', () => {
  let engine: PGLiteEngine;
  let tripwire: Tripwire;
  let slugs: Map<string, string>;
  const tokens: Record<string, string> = {};
  let remote: (who: string, op: string, params: Record<string, unknown>) => Promise<Remote>;
  const local = (op: string, params: Record<string, unknown>) => handleToolCall(engine, op, params) as Promise<any>;

  beforeAll(async () => {
    // The digest reads today's date in brain.timezone: pin the clock to AS_OF (noon in the brain's zone).
    setSystemTime(new Date(AS_OF + 'T20:00:00Z'));
    tripwire = installTripwire();
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('brain.timezone', TIMEZONE);
    for (const m of [OWNER, MEMBER_A, MEMBER_B]) await addMember(engine, m, { remote: false });
    await addGroup(engine, TEAM_A, [MEMBER_A]);
    await addGroup(engine, TEAM_B, [MEMBER_B]);
    await setOwner(engine, OWNER);
    for (const m of [OWNER, MEMBER_A, MEMBER_B]) tokens[m] = await mint(engine, m);
    __resetPrivateVisibilityCacheForTests();
    remote = remoteFor(engine, tokens);
    slugs = await seedSyntheticTeams(async (op, p) => {
      const out = await remote(p.team === TEAM_A ? MEMBER_A : MEMBER_B, op, p);
      if (out.isError) throw new Error(out.text);
      return out.json;
    });
    await local('household_add', { kind: 'bill', title: 'Water bill', due: '2026-11-29', recurs: 'monthly' });
    __resetPrivateVisibilityCacheForTests();
  }, 180_000);

  afterAll(async () => {
    setSystemTime();
    tripwire.dispose();
    await engine.disconnect();
  });

  test('a team record lives under its team, so the same title in two teams is two pages, each read by the owner and its group', async () => {
    expect(slugs.get(TEAM_A + ':Quarterly report')).toBe('team/team-a/due/deadline/quarterly-report');
    expect(slugs.get(TEAM_B + ':Quarterly report')).toBe('team/team-b/due/deadline/quarterly-report');
    expect(slugs.get(TEAM_A + ':Design tool seats')).toBe('team/team-a/due/renewal/design-tool-seats');
    const page = await engine.getPage('team/team-a/due/deadline/quarterly-report');
    expect(page!.frontmatter.readable_by).toEqual(['group:' + TEAM_A, OWNER]);
    expect(page!.frontmatter.household_audience).toBe('team');
    expect(page!.frontmatter.team).toBe(TEAM_A);
  });

  test('an unknown team and a writer outside the team are refused; put_page refuses it too, since its readers would leave out the writer', async () => {
    const unknown = await remote(MEMBER_A, 'household_add', { kind: 'deadline', title: 'Retro', due: '2026-12-10', team: 'team-z' });
    expect(unknown.isError).toBe(true);
    expect(unknown.json.code).toBe('household_team_unknown');
    const outside = await remote(MEMBER_A, 'household_add', { kind: 'deadline', title: 'Retro', due: '2026-12-10', team: TEAM_B });
    expect(outside.isError).toBe(true);
    expect(outside.json.code).toBe('household_team_not_member');
    const content = ['---', 'type: household', 'kind: deadline', 'household_schema: 1', 'audience: team', 'team: team-b', 'title: Retro', 'due: 2026-12-10', '---', '', '# Retro'].join('\n');
    const put = await remote(MEMBER_A, 'put_page', { slug: 'team/team-b/due/deadline/retro', content });
    expect(put.isError).toBe(true);
    expect(put.json.code).toBe('readable_by_invalid');
    expect(await engine.getPage('team/team-b/due/deadline/retro')).toBeNull();
  });

  test('at_risk: a team-A member sees team A only, with team A\'s counts; team B sees team B; the owner sees both teams and home', async () => {
    const a = await remote(MEMBER_A, 'at_risk', { as_of: AS_OF });
    expect(a.isError).toBe(false);
    expect(titles(a)).toEqual(EXPECTED_TEAM_A);
    expect(a.json.counts).toEqual(EXPECTED_TEAM_A_COUNTS);
    expect(a.json.items.every((i: any) => i.audience === 'team' && i.team === TEAM_A)).toBe(true);
    for (const t of TEAM_B_ONLY) expect(a.text).not.toContain(t);
    expect(a.text).not.toContain('team-b');
    const b = await remote(MEMBER_B, 'at_risk', { as_of: AS_OF });
    expect(titles(b)).toEqual(['Launch checklist', 'Quarterly report', 'Analytics renewal', 'Hosting invoice']);
    expect(b.text).not.toContain('Acme invoice');
    expect(b.text).not.toContain('team-a');
    const owner = await remote(OWNER, 'at_risk', { as_of: AS_OF });
    expect(owner.json.counts.overdue).toBe(3);
    expect(new Set(owner.json.items.map((i: any) => i.audience))).toEqual(new Set(['home', 'team']));
    expect(titles(await remote(OWNER, 'at_risk', { as_of: AS_OF, audience: 'home' }))).toEqual(['Water bill']);
    expect(slugsOf(await remote(OWNER, 'at_risk', { as_of: AS_OF, team: TEAM_B })).every(s => s.startsWith('team/team-b/'))).toBe(true);
    expect(titles(await remote(MEMBER_A, 'at_risk', { as_of: AS_OF, team: TEAM_B }))).toEqual([]);
    expect((await local('household_due', { as_of: AS_OF })).items.map((i: any) => i.title)).toEqual(['Water bill']);
  });

  test('context_pack at_risk and the digest: a team-A member sees no team-B title, slug or count (R2-B)', async () => {
    const a = await remote(MEMBER_A, 'context_pack', { at_risk: true });
    expect(a.isError).toBe(false);
    expect(a.json.at_risk.state).toBe('complete');
    expect(a.json.at_risk.items.map((i: any) => i.title).sort()).toEqual(EXPECTED_TEAM_A.slice().sort());
    expect(a.json.at_risk.counts).toEqual({ overdue: 1, at_risk: 2 });
    const body = JSON.stringify(a.json.at_risk);
    for (const t of TEAM_B_ONLY) expect(body).not.toContain(t);
    expect(body).not.toContain('team-b');
    const b = await remote(MEMBER_B, 'context_pack', { at_risk: true });
    expect(b.json.at_risk.counts).toEqual({ overdue: 1, at_risk: 3 });
    expect(JSON.stringify(b.json.at_risk)).not.toContain('Acme invoice');
    expect(JSON.stringify(b.json.at_risk)).not.toContain('team-a');
    const raw = await engine.getConfig(AT_RISK_CANDIDATES_KEY);
    expect(raw).not.toContain('Acme invoice');
  });

  test('the session-start section (local owner hook): present, capped at 5 lines with the rest counted, and off with context.at_risk off', async () => {
    const handler = makeContextPackIpcHandler(engine, 'default', { firstSessionLane: 'owner' });
    const pack = await handler({ trigger: 'session-start', sections: ['at_risk'], sourceId: 'default' } as never, undefined as never) as any;
    const section = pack.sections.find((s: any) => s.name === 'at_risk');
    expect(section).toBeDefined();
    const lines = section.text.split('\n');
    expect(lines[0]).toMatch(/^Needs you this week \(at_risk, \d{4}-\d{2}-\d{2}\)/);
    expect(lines.filter((l: string) => l.startsWith('- [')).length).toBeLessThanOrEqual(5);
    const digest = await atRiskDigest(engine, { sourceIds: ['default'], allow: null, excludePrivate: true, asOf: AS_OF });
    expect(digest.state).toBe('complete');
    const rendered = renderAtRiskSection(digest)!;
    expect(rendered.text.split('\n').filter(l => l.startsWith('- [')).length).toBe(5);
    expect(rendered.text).toContain('- and ' + ((digest as any).items.length - 5) + ' more: call at_risk.');
    expect(rendered.fallback).toBe('at_risk: ' + (digest as any).items.length + ' items need you; call at_risk.');
    const core = await handler({ coreOnly: true, bankOnly: true, atRisk: true, sourceId: 'default' } as never, undefined as never) as any;
    expect(core.atRisk).toBe(section.text);
    expect((await handler({ coreOnly: true, bankOnly: true, sourceId: 'default' } as never, undefined as never) as any).atRisk).toBeUndefined();
    for (const lane of ['member', 'read_only', 'http'] as const) {
      const other = makeContextPackIpcHandler(engine, 'default', { firstSessionLane: lane });
      const pushed = await other({ trigger: 'session-start', sections: ['at_risk'], sourceId: 'default' } as never, undefined as never) as any;
      expect((pushed.sections ?? []).some((s: any) => s.name === 'at_risk')).toBe(false);
      expect((await other({ coreOnly: true, bankOnly: true, atRisk: true, sourceId: 'default' } as never, undefined as never) as any).atRisk).toBeUndefined();
    }
    await engine.setConfig('context.at_risk', 'off');
    try {
      const off = await handler({ trigger: 'session-start', sections: ['at_risk'], sourceId: 'default' } as never, undefined as never) as any;
      expect((off.sections ?? []).some((s: any) => s.name === 'at_risk')).toBe(false);
      expect((await handler({ coreOnly: true, bankOnly: true, atRisk: true, sourceId: 'default' } as never, undefined as never) as any).atRisk).toBeUndefined();
    } finally {
      await engine.unsetConfig('context.at_risk');
    }
  });

  test('states are recomputed against the date at read time, with no write and no rebuild (R2-Q)', async () => {
    await rebuildAtRiskCandidates(engine);
    const before = await engine.getConfig(AT_RISK_CANDIDATES_KEY);
    const read = async (asOf: string) => {
      const d = await atRiskDigest(engine, { sourceIds: ['default'], allow: null, excludePrivate: true, asOf });
      if (d.state !== 'complete') throw new Error(d.code);
      return d.items.find(i => i.slug === 'team/team-a/due/deadline/quarterly-report')?.state;
    };
    expect(await read('2026-12-02')).toBe('at_risk');
    expect(await read('2026-12-04')).toBe('overdue');
    expect(await engine.getConfig(AT_RISK_CANDIDATES_KEY)).toBe(before);
  });

  test('items and counts follow current access: leaving the group, or a record narrowed after the cache was built, drops them (R2-H)', async () => {
    await rebuildAtRiskCandidates(engine);
    await removeGroupMembers(engine, TEAM_A, [MEMBER_A]);
    __resetPrivateVisibilityCacheForTests();
    try {
      const gone = await remote(MEMBER_A, 'context_pack', { at_risk: true });
      expect(gone.json.at_risk.state).toBe('complete');
      expect(gone.json.at_risk.counts).toEqual({ overdue: 0, at_risk: 0 });
      expect(JSON.stringify(gone.json.at_risk)).not.toContain('Acme invoice');
    } finally {
      await addGroup(engine, TEAM_A, [MEMBER_A]);
      __resetPrivateVisibilityCacheForTests();
    }
    const slug = slugs.get(TEAM_A + ':Acme invoice')!;
    const page = await engine.getPage(slug);
    const { revision } = await local('get_page', { slug });
    const fm = { ...page!.frontmatter, readable_by: [OWNER] };
    const content = ['---', 'type: household', 'title: Acme invoice', ...Object.entries(fm).filter(([k]) => k !== 'type' && k !== 'title').map(([k, v]) => k + ': ' + JSON.stringify(v)), '---', '', page!.compiled_truth].join('\n');
    await local('put_page', { slug, expected_revision: revision, content });
    expect((await engine.getPage(slug))!.frontmatter.readable_by).toEqual([OWNER]);
    const narrowed = await remote(MEMBER_A, 'context_pack', { at_risk: true });
    expect(narrowed.json.at_risk.state).toBe('complete');
    expect(narrowed.json.at_risk.counts).toEqual({ overdue: 0, at_risk: 2 });
    expect(JSON.stringify(narrowed.json.at_risk)).not.toContain('Acme invoice');
  });

  test('a request_id replays only into the group and slug it was first used for', async () => {
    const first = await local('household_add', { kind: 'deadline', title: 'Offsite plan', due: '2027-01-10', team: TEAM_A, request_id: 'team-replay-1' });
    const again = await local('household_add', { kind: 'deadline', title: 'Offsite plan', due: '2027-01-10', team: TEAM_A, request_id: 'team-replay-1' });
    expect(again.slug).toBe(first.slug);
    const other = await refusal(local('household_add', { kind: 'deadline', title: 'Offsite plan', due: '2027-01-10', team: TEAM_B, request_id: 'team-replay-1' }));
    expect(other.code).toBe('idempotency_conflict');
    expect(await engine.getPage('team/team-b/due/deadline/offsite-plan')).toBeNull();
  });
});

describe('pre-landing review fixes', () => {
  let engine: PGLiteEngine;
  const local = (op: string, params: Record<string, unknown>) => handleToolCall(engine, op, params) as Promise<any>;
  const put = (slug: string, fm: string[]) => local('put_page', { slug, content: ['---', 'type: household', 'household_schema: 1', ...fm, '---', '', '# x'].join('\n') });
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('brain.timezone', TIMEZONE);
    for (const m of [OWNER, MEMBER_A]) await addMember(engine, m, { remote: false });
    await addGroup(engine, 'design.ops', [OWNER, MEMBER_A]);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('gbrain config set accepts context.at_risk, the documented off switch', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('context.at_risk');
  });

  test('a group id with a dot is a team; its record stays writable after the group is removed', async () => {
    const added = await local('household_add', { kind: 'deadline', title: 'Kickoff deck', due: '2026-12-01', team: 'design.ops' });
    expect(added.slug).toBe('team/design.ops/due/deadline/kickoff-deck');
    await removeGroup(engine, 'design.ops');
    const marked = await local('household_mark', { slug: added.slug, event: 'done', on: AS_OF });
    expect(marked.status).toBe('done');
  }, 60_000);

  test('household replace and household_add about_role complete after a team group is removed, with no partial write', async () => {
    await addGroup(engine, 'crew-a', [OWNER, MEMBER_A]);
    const team = await local('household_add', { kind: 'deadline', title: 'Crew rota', due: '2026-12-05', team: 'crew-a', about: ['people/sam-example'] });
    const home = await local('household_add', { kind: 'bill', title: 'Gas bill', due: '2026-12-09', about: ['people/sam-example'] });
    await removeGroup(engine, 'crew-a');
    const all = await local('household_replace', {});
    expect(all.checked).toBeGreaterThanOrEqual(2);
    const about = await local('household_replace', { about: ['people/sam-example'] });
    expect(about.checked).toBe(2);
    const added = await local('household_add', { kind: 'deadline', title: 'Permission slip', due: '2026-12-07', about: ['people/sam-example'], about_role: 'adult' });
    expect(added.slug).toBe('household/deadlines/permission-slip');
    expect((await engine.getPage(team.slug))!.frontmatter.team).toBe('crew-a');
    expect((await engine.getPage(home.slug))!.frontmatter.household_audience).toBe('adults');
  }, 60_000);

  test('the digest leaves out quarantined pages, and a local pull leaves out private ones only with include_private false', async () => {
    await local('household_add', { kind: 'bill', title: 'Power bill', due: '2026-11-20', recurs: 'monthly' });
    await put('household/money/bill/quarantined-bill', ['kind: bill', 'title: Quarantined bill', "due: '2026-11-20'"]);
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine": {"reason": "test"}}'::jsonb, updated_at = now() WHERE slug = $1`, ['household/money/bill/quarantined-bill']);
    await put('household/money/bill/private-bill', ['kind: bill', 'title: Private bill', "due: '2026-11-20'", 'visibility: private']);
    const digest = await atRiskDigest(engine, { sourceIds: ['default'], allow: null, excludePrivate: false, asOf: AS_OF });
    expect(digest.state).toBe('complete');
    const shown = (digest as any).items.map((i: any) => i.slug);
    expect(shown).toContain('household/money/bill/power-bill');
    expect(shown).toContain('household/money/bill/private-bill');
    expect(shown).not.toContain('household/money/bill/quarantined-bill');
    const pack = await local('context_pack', { at_risk: true, include_private: false });
    expect(pack.at_risk.items.map((i: any) => i.slug)).not.toContain('household/money/bill/private-bill');
    const widened = await local('context_pack', { at_risk: true });
    expect(widened.at_risk.items.map((i: any) => i.slug)).toContain('household/money/bill/private-bill');
  }, 60_000);

  test('include at_risk with only an upcoming record does not read as an all-clear', async () => {
    await local('household_add', { kind: 'renewal', title: 'Font license', cancel_by: '2026-12-21', recurs: 'yearly' });
    const out = await local('at_risk', { as_of: AS_OF, kinds: ['renewal'], include: 'at_risk', window_days: 30 });
    expect(out.items).toEqual([]);
    expect(out.counts.upcoming).toBe(1);
    expect(out.text).not.toContain('Nothing');
    expect(out.text).toContain('1 coming up');
  }, 60_000);
});

describe("OpenClaw's core lane", () => {
  test('adds the at_risk block once per session, compactions included', async () => {
    const lane = createOpenClawCoreLane({ timeoutMs: 1000, later: () => {},
      fetcher: async () => ({ kind: 'fresh', identity: null, value: { text: '', pressure: null, atRisk: 'AT-RISK-BLOCK' } }) });
    const add = () => lane.additions({ sessionId: 's1', messages: [] });
    expect(await add()).toEqual(['AT-RISK-BLOCK']);
    expect(await add()).toEqual([]);
    lane.compacted('s1');
    expect(await add()).toEqual([]);
    expect(await lane.additions({ sessionId: 's2', messages: [] })).toEqual(['AT-RISK-BLOCK']);
  });
});

describe('a two-member brain with no repository, from empty', () => {
  let engine: PGLiteEngine;
  let tripwire: Tripwire;
  beforeAll(async () => {
    tripwire = installTripwire();
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('brain.timezone', TIMEZONE);
  }, 60_000);
  afterAll(async () => {
    tripwire.dispose();
    await engine.disconnect();
  });

  test('a team becomes possible when the second member arrives; a member records, finds and resolves a renewal; household replace restamps team readers', async () => {
    await addMember(engine, MEMBER_A, { remote: false });
    await setOwner(engine, MEMBER_A);
    await addGroup(engine, TEAM_A, [MEMBER_A]);
    const tokens: Record<string, string> = { [MEMBER_A]: await mint(engine, MEMBER_A) };
    expect((await refusal(handleToolCall(engine, 'household_add', { kind: 'renewal', title: 'Chat tool', cancel_by: '2026-12-03', recurs: 'yearly', team: TEAM_A }))).code).toBe('household_team_needs_members');
    await addMember(engine, MEMBER_B, { remote: false });
    await addGroup(engine, TEAM_A, [MEMBER_B]);
    tokens[MEMBER_B] = await mint(engine, MEMBER_B);
    __resetPrivateVisibilityCacheForTests();
    const remote = remoteFor(engine, tokens);
    const added = await remote(MEMBER_B, 'household_add', { kind: 'renewal', title: 'Chat tool', cancel_by: '2026-12-03', recurs: 'yearly', amount: 96, currency: 'USD', team: TEAM_A });
    expect(added.isError).toBe(false);
    expect(added.json.slug).toBe('team/team-a/due/renewal/chat-tool');
    expect(added.json.team).toBe(TEAM_A);
    const found = await remote(MEMBER_A, 'at_risk', { as_of: AS_OF });
    expect(titles(found)).toEqual(['Chat tool']);
    expect(found.json.items[0].proposed_action.summary).toBe('Keep or cancel Chat tool (96 USD) by 2026-12-03');
    const marked = await remote(MEMBER_B, 'household_mark', { slug: added.json.slug, event: 'renewed', on: AS_OF });
    expect(marked.isError).toBe(false);
    expect(titles(await remote(MEMBER_A, 'at_risk', { as_of: AS_OF }))).toEqual([]);
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'readable_by' WHERE slug = 'team/team-a/due/renewal/chat-tool'`);
    const replaced = await handleToolCall(engine, 'household_replace', {}) as any;
    expect(replaced.replaced).toEqual(['team/team-a/due/renewal/chat-tool']);
    expect((await engine.getPage('team/team-a/due/renewal/chat-tool'))!.frontmatter.readable_by).toEqual([MEMBER_A, 'group:' + TEAM_A].sort());
  }, 120_000);
});
