/**
 * The at_risk digest's hardening (three-features plan, PR 1 follow-up). Real PGLite, no repository (a repo-less brain),
 * remote calls through the HTTP dispatch path with bound credentials.
 *
 * - The caps count only what the caller may read: tombstones and another team's records never use up the 2,000-record
 *   cap, and private, quarantined and below-floor records never use up the 50-item check.
 * - Trust follows the canonical page verdict (guest source included), not the stored tier, so a guest note never reaches
 *   the owner's session block, and the flagged-memory rule of proactive surfaces applies.
 * - Every way the digest can fail to check itself has its own incomplete code, never an all-clear.
 * - Adults-only and team lines carry a [DM only] mark, so an agent never volunteers them in a group chat; the owner still
 *   gets every line.
 * Synthetic data only.
 */
import { describe, expect, test, beforeAll, afterAll, setSystemTime } from 'bun:test';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { initGuestSource } from '../src/core/guests/sources.ts';
import { AT_RISK_CANDIDATE_CAP, AT_RISK_VERIFY_CAP, atRiskDigest, atRiskOwnerSection, renderAtRiskSection, type AtRiskDigest } from '../src/core/household/at-risk.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';

const AS_OF = '2026-12-01';
const OWNER = 'owner-example';
const MEMBER_A = 'alice-example';
const MEMBER_B = 'bob-example';
const TEAM_A = 'team-a';
const TEAM_B = 'team-b';

type Remote = { isError: boolean; text: string; json: any };

const complete = (d: AtRiskDigest) => {
  if (d.state !== 'complete') throw new Error('digest incomplete: ' + d.code);
  return d;
};

describe('the at_risk digest', () => {
  let engine: PGLiteEngine;
  let tripwire: Tripwire;
  const tokens: Record<string, string> = {};
  let remote: (who: string, op: string, params: Record<string, unknown>) => Promise<Remote>;
  const local = async (op: string, params: Record<string, unknown>) => {
    const out = await handleToolCall(engine, op, params) as any;
    if (out?.isError) throw new Error(JSON.stringify(out));
    return out;
  };
  const owner = (opts: Partial<Parameters<typeof atRiskDigest>[1]> = {}) =>
    atRiskDigest(engine, { sourceIds: ['default'], allow: null, excludePrivate: true, asOf: AS_OF, ...opts });

  /**
   * n household rows written straight to the database; extra is merged into each one's frontmatter. Each batch is stamped
   * newer than every earlier one, as a sync would be, so the digest's watermark sees it.
   */
  let batches = 0;
  async function bulk(prefix: string, n: number, opts: { kind?: string; due: string; deleted?: boolean; source?: string; extra?: Record<string, unknown> }): Promise<void> {
    const fm = { type: 'household', household_schema: 1, kind: opts.kind ?? 'bill', status: 'active', due: opts.due, household_audience: 'adults', ...opts.extra };
    await engine.executeRaw(
      'INSERT INTO pages (source_id, slug, type, title, frontmatter, updated_at, deleted_at) '
      + "SELECT $1, $2 || g::text, 'household', 'Synthetic ' || g::text, $3::jsonb, stamp.at, " + (opts.deleted ? 'stamp.at' : 'NULL')
      + " FROM generate_series(1, $4::int) g, (SELECT timestamptz '2027-01-01T00:00:00Z' + $5::int * interval '1 second' AS at) stamp",
      [opts.source ?? 'default', prefix, JSON.stringify(fm), n, ++batches]);
  }
  const drop = (prefix: string) => engine.executeRaw("DELETE FROM pages WHERE slug LIKE $1 || '%'", [prefix]);
  /** The engine with one method failing, for the digest's failure paths. */
  const failing = (method: keyof BrainEngine) => new Proxy(engine, {
    get(target, prop) {
      if (prop === method) return async () => { throw new Error('synthetic ' + String(method) + ' failure'); };
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as BrainEngine;

  beforeAll(async () => {
    setSystemTime(new Date(AS_OF + 'T20:00:00Z'));
    tripwire = installTripwire();
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('brain.timezone', 'UTC');
    for (const m of [OWNER, MEMBER_A, MEMBER_B]) await addMember(engine, m, { remote: false });
    await addGroup(engine, TEAM_A, [MEMBER_A]);
    await addGroup(engine, TEAM_B, [MEMBER_B]);
    await setOwner(engine, OWNER);
    for (const m of [OWNER, MEMBER_A, MEMBER_B]) {
      const minted = await mintLegacyToken(engine, { name: 'digest-' + m, scopes: ['read', 'write'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: m });
      tokens[m] = minted.token;
    }
    __resetPrivateVisibilityCacheForTests();
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    remote = async (who, op, params) => {
      const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], inboundFrameBytes: 4 * 1024 * 1024 } as never);
      const text = out.content.map((c: { text: string }) => c.text).join('\n');
      let json: any = {};
      try { json = JSON.parse(text); } catch { /* prose */ }
      return { isError: out.isError === true, text, json };
    };
    await local('household_add', { kind: 'bill', title: 'Water bill', due: AS_OF, recurs: 'monthly' });
  }, 180_000);

  afterAll(async () => {
    setSystemTime();
    tripwire.dispose();
    await engine.disconnect();
  });

  test('more than 2,000 tombstones never use up the candidate cap: the one live due record is there and the digest is complete', async () => {
    await bulk('household/money/bill/tombstone-', AT_RISK_CANDIDATE_CAP + 1, { due: AS_OF, deleted: true });
    try {
      const digest = complete(await owner());
      expect(digest.items.map(i => i.slug)).toEqual(['household/money/bill/water-bill']);
    } finally {
      await drop('household/money/bill/tombstone-');
    }
  }, 120_000);

  test('private, quarantined and below-floor records never use up the 50-item check', async () => {
    const over = AT_RISK_VERIFY_CAP + 1;
    await bulk('household/money/bill/private-', over, { due: '2026-11-20', extra: { visibility: 'private' } });
    await bulk('household/money/bill/quarantined-', over, { due: '2026-11-20', extra: { quarantine: { reason: 'junk_pattern', detail: 'test', assessed_at: '2026-11-01T00:00:00Z' } } });
    await bulk('household/money/bill/external-', over, { due: '2026-11-20' });
    await engine.executeRaw("UPDATE pages SET trust_tier = 'external_untrusted' WHERE slug LIKE 'household/money/bill/external-%'");
    try {
      expect(complete(await owner({ eligibility: { floor: 'unknown' } })).items.map(i => i.slug)).toEqual(['household/money/bill/water-bill']);
      expect(complete(await owner()).items.map(i => i.slug)).toEqual(['household/money/bill/water-bill']);
    } finally {
      for (const p of ['private-', 'quarantined-', 'external-']) await drop('household/money/bill/' + p);
    }
  }, 120_000);

  test("another team's records never use up a member's cap; the owner, who reads them, gets household_scale", async () => {
    await bulk('team/team-b/due/deadline/synthetic-', AT_RISK_CANDIDATE_CAP + 1, { kind: 'deadline', due: '2027-06-01',
      extra: { audience: 'team', team: TEAM_B, household_audience: 'team', readable_by: ['group:' + TEAM_B, OWNER] } });
    try {
      const added = await remote(MEMBER_A, 'household_add', { kind: 'deadline', title: 'Team A retro', due: '2026-12-02', team: TEAM_A });
      expect(added.isError).toBe(false);
      const a = await remote(MEMBER_A, 'context_pack', { at_risk: true });
      expect(a.isError).toBe(false);
      expect(a.json.at_risk.state).toBe('complete');
      expect(a.json.at_risk.items.map((i: any) => i.slug)).toEqual(['team/team-a/due/deadline/team-a-retro']);
      expect(JSON.stringify(a.json.at_risk)).not.toContain('team-b');
      expect(await owner()).toEqual({ state: 'incomplete', code: 'household_scale', as_of: AS_OF });
    } finally {
      await drop('team/team-b/due/deadline/synthetic-');
      await engine.executeRaw("DELETE FROM pages WHERE slug = 'team/team-a/due/deadline/team-a-retro'");
    }
  }, 120_000);

  test('a guest-source record never reaches the session block, even when its stored tier looks trusted (canonical verdict)', async () => {
    // A record that predates its source becoming a guest source keeps its stored tier; the verdict caps it.
    await initGuestSource(engine, 'guests', []);
    await engine.executeRaw("UPDATE sources SET config = config - 'guest' WHERE id = 'guests'");
    await engine.executeRaw("DELETE FROM guest_sources WHERE source_id = 'guests'");
    await bulk('household/money/bill/guest-note-', 1, { due: '2026-11-25', source: 'guests' });
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed',
      () => tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'guests'")));
    await engine.executeRaw("UPDATE sources SET config = config || '{\"guest\": true}'::jsonb WHERE id = 'guests'");
    await engine.executeRaw("INSERT INTO guest_sources (source_id, writers, trust_ceiling) VALUES ('guests', '{}', 'external_untrusted')");
    const [row] = await engine.executeRaw<{ trust_tier: string }>("SELECT trust_tier FROM pages WHERE source_id = 'guests'");
    expect(row!.trust_tier).toBe('operator_curated');
    try {
      for (const eligibility of [{}, { floor: 'unknown' as const }]) {
        const digest = complete(await owner({ sourceIds: ['default', 'guests'], eligibility }));
        expect(digest.items.some(i => i.source_id === 'guests')).toBe(false);
        expect(digest.items.map(i => i.slug)).toContain('household/money/bill/water-bill');
      }
      expect(await atRiskOwnerSection(engine, 'guests')).toBeNull();
    } finally {
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'guests'");
    }
  }, 120_000);

  test('suppressFlagged leaves out an unconfirmed agent-written record flagged as instructions; without it the record counts', async () => {
    await bulk('household/money/bill/flagged-', 1, { due: '2026-11-26' });
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed',
      () => tx.executeRaw("UPDATE pages SET trust_tier = 'agent_written' WHERE slug = 'household/money/bill/flagged-1'")));
    const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'household/money/bill/flagged-1'");
    await engine.executeRaw("INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families) "
      + "VALUES ('pages', $1, 'default', md5($1), 'agent_written', 1, 'flag', ARRAY['standing_instruction']::text[])", [String(page!.id)]);
    try {
      expect(complete(await owner({ eligibility: {} })).items.map(i => i.slug)).toContain('household/money/bill/flagged-1');
      expect(complete(await owner({ eligibility: { suppressFlagged: true } })).items.map(i => i.slug)).not.toContain('household/money/bill/flagged-1');
      await engine.setConfig('trust.agent_activation', 'suppress');
      const section = (await atRiskOwnerSection(engine, 'default'))!.text;
      expect(section).toContain('water-bill');
      expect(section).not.toContain('flagged-1');
    } finally {
      await engine.unsetConfig('trust.agent_activation');
      await drop('household/money/bill/flagged-');
    }
  }, 120_000);

  test('each way the digest cannot check itself has its own incomplete code: stale, scale, unverifiable, read_failed', async () => {
    complete(await owner());
    await bulk('household/money/bill/unseen-', 1, { due: '2027-01-01' });
    expect(await atRiskDigest(failing('setConfig'), { sourceIds: ['default'], allow: null, excludePrivate: true, asOf: AS_OF }))
      .toEqual({ state: 'incomplete', code: 'at_risk_digest_stale', as_of: AS_OF });
    await drop('household/money/bill/unseen-');

    await bulk('household/money/bill/scale-', AT_RISK_CANDIDATE_CAP + 1, { due: '2027-01-01' });
    expect(await owner()).toEqual({ state: 'incomplete', code: 'household_scale', as_of: AS_OF });
    await drop('household/money/bill/scale-');

    await bulk('household/money/bill/urgent-', AT_RISK_VERIFY_CAP + 1, { due: '2026-11-20' });
    expect(await owner()).toEqual({ state: 'incomplete', code: 'at_risk_digest_unverifiable', as_of: AS_OF });
    await drop('household/money/bill/urgent-');

    complete(await owner());
    expect(await atRiskDigest(failing('getPage'), { sourceIds: ['default'], allow: null, excludePrivate: true, asOf: AS_OF }))
      .toEqual({ state: 'incomplete', code: 'at_risk_read_failed', as_of: AS_OF });
    for (const code of ['at_risk_digest_stale', 'household_scale', 'at_risk_digest_unverifiable', 'at_risk_read_failed'] as const) {
      expect(renderAtRiskSection({ state: 'incomplete', code, as_of: AS_OF })!.text).toBe('at_risk incomplete (' + code + '): run gbrain at-risk, or call at_risk.');
    }
  }, 180_000);

  test('adults-only and team lines carry a [DM only] mark for group chats; shared lines do not, and the owner still gets every line', async () => {
    await local('household_add', { kind: 'deadline', title: 'Field trip form', due: '2026-12-02' });
    await bulk('household/deadlines/narrowed-', 1, { kind: 'deadline', due: '2026-12-02', extra: { household_audience: 'shared', readable_by: ['group:household-adults', OWNER] } });
    await bulk('household/deadlines/chats-', 1, { kind: 'deadline', due: '2026-12-02', extra: { household_audience: 'shared', readable_by: ['group:household-adults', 'group:household-chats', OWNER] } });
    const added = await remote(MEMBER_A, 'household_add', { kind: 'deadline', title: 'Board deck', due: '2026-12-03', team: TEAM_A });
    expect(added.isError).toBe(false);
    try {
      const text = (await atRiskOwnerSection(engine, 'default'))!.text;
      const line = (needle: string) => text.split('\n').find(l => l.includes(needle)) ?? '';
      expect(text.split('\n')[0]).toContain('Lines marked [DM only]');
      expect(line('water-bill')).toEndWith('[DM only]');
      expect(line('board-deck')).toEndWith('[DM only]');
      expect(line('field-trip-form')).toContain('Field trip form');
      expect(line('field-trip-form')).not.toContain('[DM only]');
      expect(line('narrowed-1')).toEndWith('[DM only]');
      expect(line('chats-1')).not.toContain('[DM only]');
      const digest = complete(await owner());
      const sharedOnly = renderAtRiskSection({ ...digest, items: digest.items.filter(i => i.slug.includes('field-trip')) })!;
      expect(sharedOnly.text).not.toContain('DM only');
      const a = await remote(MEMBER_A, 'context_pack', { at_risk: true });
      expect(a.json.at_risk.text).toContain('(team/team-a/due/deadline/board-deck, team team-a) [DM only]');
    } finally {
      await engine.executeRaw("DELETE FROM pages WHERE slug IN ('household/deadlines/field-trip-form', 'team/team-a/due/deadline/board-deck')");
      for (const prefix of ['household/deadlines/narrowed-', 'household/deadlines/chats-']) await drop(prefix);
    }
  }, 120_000);

  test('a shared record whose subject became a child after it was written is still shown to the owner, marked [DM only]', async () => {
    await local('household_add', { kind: 'deadline', title: 'Swim lesson form', due: '2026-12-02', about: ['people/sam-example'], about_role: 'adult' });
    const before = (await atRiskOwnerSection(engine, 'default'))!.text.split('\n').find(l => l.includes('swim-lesson-form')) ?? '';
    expect(before).toContain('Swim lesson form');
    expect(before).not.toContain('[DM only]');
    await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter || '{\"household_role\": \"child\"}'::jsonb WHERE slug = 'people/sam-example'");
    try {
      const after = (await atRiskOwnerSection(engine, 'default'))!.text.split('\n').find(l => l.includes('swim-lesson-form')) ?? '';
      expect(after).toContain('Swim lesson form');
      expect(after).toEndWith('[DM only]');
    } finally {
      await engine.executeRaw("DELETE FROM pages WHERE slug IN ('household/deadlines/swim-lesson-form', 'people/sam-example')");
    }
  }, 120_000);
});
