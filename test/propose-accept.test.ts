/**
 * Priced, ranked job proposals and answering them (onboard --propose PR 1a: src/core/onboard/propose-estimate.ts,
 * propose-accept.ts, `gbrain propose` and the MCP ops), on a repo-less in-memory PGLite brain with invented data.
 *
 * 1. Protects: every job carries an estimate whose arithmetic is printed and never summed; dollars appear only from the
 *    owner's own rate; jobs rank by estimated minutes and at most five are presented; accept by rank resolves against
 *    the list the owner read and keeps the estimate shown there; the first accept is immutable; accept returns a
 *    read-only first-unit brief (page refs only) on the CLI core and MCP alike; status measures progress only on the
 *    accepted job's own items and only on loops closed as done.
 * 2. Fails when: a total appears, dollars appear without a rate, the order ignores minutes, a stale or replaced list
 *    still resolves a rank, a repeat accept rewrites the stored estimate, a brief carries a title or page text, or a
 *    mute, drop or unrelated loop counts as progress.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { FIRST_SESSION_KEY } from '../src/core/onboard/first-session.ts';
import { PROPOSE_MAX_JOBS, PROPOSE_SIGNALS, exampleTitle, proposeJobs, type ProposeResult } from '../src/core/onboard/propose.ts';
import { HOURLY_USD_KEY, MINUTES_PER_UNIT, SIGNALS_OFF_KEY, describeEstimate, estimateFor, minutesKey, readEstimateSettings, roundMinutes } from '../src/core/onboard/propose-estimate.ts';
import { PROPOSE_LIST_MAX_AGE_MS, ProposeOfferChanged, answerProposal, proposeStatus, recordProposeList, resolveProposeTarget } from '../src/core/onboard/propose-accept.ts';
import { proposeOperations } from '../src/core/ops/propose.ts';
import { PROPOSE_HELP, renderProposeResult, runPropose } from '../src/commands/propose.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const NOW = new Date();
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000).toISOString();

async function page(engine: BrainEngine, slug: string, fm: Record<string, unknown>, body: string, sourceId = 'mail') {
  const yaml = Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n');
  await importFromContent(engine, slug, `---\n${yaml}\n---\n${body}\n`, { sourceId, noEmbed: true });
}

async function seed(engine: BrainEngine) {
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('mail', 'mail', '{"kind":"google"}'::jsonb) ON CONFLICT (id) DO NOTHING`, []);
  const loop = async (key: string, type: 'commitment_owed_by_me' | 'unanswered_inbound', who: string, at: string, thread: string) => {
    await page(engine, `email/${key}`, { type: 'email', title: `Subject ${key}`, date: at }, '# Thread');
    await upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: key, loopType: type, counterpartyEmail: who, summary: `Secret summary ${key}`, evidence: [], threadId: thread, pageSlug: `email/${key}`, detector: 'manual', lastActivityAt: at, openedAt: at });
  };
  // Six threads owed a reply (oldest r6), one of them also holding a promise (shared thread t-shared).
  for (let i = 1; i <= 6; i++) await loop(`r${i}`, 'unanswered_inbound', `p${i}@acme-example.com`, day(-i), `t-r${i}`);
  await loop('shared-reply', 'unanswered_inbound', 'alice@acme-example.com', day(-1), 't-shared');
  await loop('shared-promise', 'commitment_owed_by_me', 'alice@acme-example.com', day(-1), 't-shared');
  // A weekly meeting with no prep page, next one tomorrow.
  for (const [i, d] of [-6, 1].entries()) await page(engine, `calendar/sync-${i}`, { type: 'meeting', title: 'Weekly sync with Acme Example', start: day(d), end: day(d) }, '# Weekly sync');
  // A bulk sender of three threads, never written to.
  for (const d of [-1, -2, -3]) await page(engine, `email/news-${-d}`, { type: 'email', title: `Subject news ${d}`, account: 'me@example.com', date: day(d), senders: ['news@acme-example.com'], participants: ['news@acme-example.com', 'me@example.com'], labels: ['INBOX'] }, '# Mail');
}

describe('priced job proposals and answers (repo-less PGLite)', () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    __resetPrivateVisibilityCacheForTests();
    await seed(engine);
  }, 120_000);
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM config WHERE key = $1 OR key = $2 OR key = $3 OR key LIKE $4', [FIRST_SESSION_KEY, HOURLY_USD_KEY, SIGNALS_OFF_KEY, 'propose.minutes_per_unit.%']);
  });
  afterAll(async () => { await engine.disconnect(); });

  test('rounding is monotonic and an estimate shows its arithmetic, with dollars only from a rate', () => {
    let prev = 0;
    for (let raw = 0; raw <= 200; raw += 0.25) { const r = roundMinutes(raw); expect(r).toBeGreaterThanOrEqual(prev); prev = r; }
    expect(roundMinutes(0)).toBe(0);
    expect(roundMinutes(0.25)).toBe(1);
    expect(roundMinutes(14)).toBe(10);
    const e = estimateFor('owe_reply', 6);
    expect(e).toMatchObject({ minutes: 15, horizon: 'one_time', units: 6, minutes_per_unit: MINUTES_PER_UNIT.owe_reply.minutes });
    expect(e.usd).toBeUndefined();
    expect(describeEstimate(e)).toBe('about 15 min, one-time (6 threads × 3 min; estimate)');
    const paid = estimateFor('owe_reply', 6, { hourlyUsd: 120, rateSource: 'flag', minutesPerUnit: {}, signalsOff: [], ignored: [] });
    expect(paid).toMatchObject({ usd: 30, hourly_usd: 120, rate_source: 'flag' });
  });

  test('stored settings: a rate and an override apply, out-of-range values are ignored and listed, signals can be turned off', async () => {
    await engine.setConfig(HOURLY_USD_KEY, '90');
    await engine.setConfig(minutesKey('meeting_prep'), '500');
    await engine.setConfig(minutesKey('owe_reply'), '6');
    await engine.setConfig(SIGNALS_OFF_KEY, 'bulk_senders, nope');
    const s = await readEstimateSettings(engine, PROPOSE_SIGNALS);
    expect(s.hourlyUsd).toBe(90);
    expect(s.minutesPerUnit).toEqual({ owe_reply: 6 });
    expect(s.signalsOff).toEqual(['bulk_senders']);
    expect(s.ignored).toEqual([{ key: minutesKey('meeting_prep'), value: '500' }, { key: SIGNALS_OFF_KEY, value: 'nope' }]);
    const r = await proposeJobs(engine, { now: NOW });
    expect(r.off).toEqual(['bulk_senders']);
    expect(r.jobs.map(j => j.signal)).not.toContain('bulk_senders');
    expect(r.jobs.find(j => j.signal === 'owe_reply')!.estimate).toMatchObject({ minutes_per_unit: 6, minutes_source: 'config', hourly_usd: 90 });
    expect((await readEstimateSettings(engine, PROPOSE_SIGNALS, { noUsd: true })).hourlyUsd).toBeNull();
  });

  test('jobs rank by estimated minutes, at most five are presented, overlap counts once and nothing is totalled', async () => {
    const r = await proposeJobs(engine, { now: NOW });
    expect(r.version).toBe(2);
    expect(r.jobs.length).toBeLessThanOrEqual(PROPOSE_MAX_JOBS);
    expect(r.jobs.map(j => j.rank)).toEqual(r.jobs.map((_, i) => i + 1));
    for (let i = 1; i < r.jobs.length; i++) expect(r.jobs[i - 1]!.estimate.minutes).toBeGreaterThanOrEqual(r.jobs[i]!.estimate.minutes);
    const owe = r.jobs.find(j => j.signal === 'owe_reply')!;
    expect(owe.count).toBe(6);
    expect(owe.estimate.units).toBe(6);
    expect(owe.sentence).toContain('6 email threads');
    expect(JSON.stringify(r)).not.toMatch(/"total/);
    const capped = await proposeJobs(engine, { now: NOW, maxJobs: 1 });
    expect(capped.jobs).toHaveLength(1);
    expect(capped.more.map(m => m.rank)).toEqual(capped.more.map((_, i) => i + 2));
  });

  test('accept by rank resolves against the printed list, with --expect guarding against a replaced list', async () => {
    const r = await proposeJobs(engine, { now: NOW, settings: await readEstimateSettings(engine, PROPOSE_SIGNALS, { hourlyUsd: 200 }) });
    const listId = await recordProposeList(engine, r, NOW);
    expect(listId).toMatch(/^[0-9a-f]{8}$/);
    const first = r.jobs[0]!;
    expect(await resolveProposeTarget(engine, '1', `${first.signal}@${listId}`, NOW)).toMatchObject({ ok: true, signal: first.signal, list_id: listId });
    // A newer listing with the same job at the same rank still replaces the offer the owner read (its rate differs).
    const newer = await recordProposeList(engine, await proposeJobs(engine, { now: NOW, settings: await readEstimateSettings(engine, PROPOSE_SIGNALS, { hourlyUsd: 50 }) }), NOW);
    expect(await resolveProposeTarget(engine, '1', `${first.signal}@${listId}`, NOW)).toMatchObject({ ok: false, code: 'propose_list_changed' });
    expect(await resolveProposeTarget(engine, first.signal, `${first.signal}@${listId}`, NOW)).toMatchObject({ ok: false, code: 'propose_list_changed' });
    expect(await resolveProposeTarget(engine, '1', `${first.signal}@zz`, NOW)).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(await resolveProposeTarget(engine, '1', `${first.signal}@${newer}`, NOW)).toMatchObject({ ok: true, estimate: { hourly_usd: 50 } });
    await recordProposeList(engine, r, NOW);
    expect(await resolveProposeTarget(engine, '1', first.signal, NOW)).toMatchObject({ ok: true, signal: first.signal, rank: 1, estimate: { hourly_usd: 200 } });
    const other = r.jobs[1]!.signal;
    expect(await resolveProposeTarget(engine, '1', other, NOW)).toMatchObject({ ok: false, code: 'propose_list_changed' });
    expect(await resolveProposeTarget(engine, '99', undefined, NOW)).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(await resolveProposeTarget(engine, '1', undefined, new Date(NOW.getTime() + PROPOSE_LIST_MAX_AGE_MS + 60_000))).toMatchObject({ ok: false, code: 'propose_list_stale' });
    expect(await resolveProposeTarget(engine, 'owe_reply', 'meeting_prep', NOW)).toMatchObject({ ok: false, code: 'invalid_params' });
    await engine.executeRaw('DELETE FROM config WHERE key = $1', [FIRST_SESSION_KEY]);
    expect(await resolveProposeTarget(engine, '1', undefined, NOW)).toMatchObject({ ok: false, code: 'propose_list_stale' });
  });

  test('a signal named with a list id that the list does not include is refused, not taken as found now', async () => {
    const r = await proposeJobs(engine, { now: NOW, maxJobs: 1 });
    const listId = await recordProposeList(engine, r, NOW);
    const missing = PROPOSE_SIGNALS.find(s => ![...r.jobs, ...r.more].some(j => j.signal === s))!;
    expect(missing).toBeDefined();
    expect(await resolveProposeTarget(engine, missing, `${missing}@${listId}`, NOW)).toMatchObject({ ok: false, code: 'propose_list_changed' });
    expect(await resolveProposeTarget(engine, r.jobs[0]!.signal, `${r.jobs[0]!.signal}@${listId}`, NOW)).toMatchObject({ ok: true, list_id: listId });
  });

  test('the first accept keeps the estimate the owner saw (a flag rate included); repeats keep it; decline then accept starts over', async () => {
    const r = await proposeJobs(engine, { now: NOW, settings: await readEstimateSettings(engine, PROPOSE_SIGNALS, { hourlyUsd: 200 }) });
    const listId = await recordProposeList(engine, r, NOW);
    const t = await resolveProposeTarget(engine, 'owe_reply', `owe_reply@${listId}`, NOW);
    if (!t.ok) throw new Error(t.message);
    const a = await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', days: t.days, estimate: t.estimate, now: NOW });
    expect(a).toMatchObject({ verified: true, already: false, estimate: { hourly_usd: 200, units: 6 } });
    const again = await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() + 60_000) });
    expect(again).toMatchObject({ verified: true, already: true, accepted_at: a.accepted_at, estimate: { hourly_usd: 200 } });
    await answerProposal(engine, { signal: 'owe_reply', decision: 'declined', by: 'cli', now: new Date(NOW.getTime() + 120_000) });
    const re = await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() + 180_000) });
    expect(re.already).toBe(false);
    expect(re.accepted_at).not.toBe(a.accepted_at);
    expect(re.estimate?.hourly_usd).toBeUndefined();
  });

  test('accept returns a read-only first-unit brief: the three oldest owed threads, page refs only', async () => {
    const a = await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', now: NOW });
    expect(a.brief).toMatchObject({ preview: true, signal: 'owe_reply', command: 'gbrain loops list --type unanswered_inbound' });
    expect(a.brief!.items.map(i => i.slug)).toEqual(['email/r6', 'email/r5', 'email/r4']);
    expect(JSON.stringify(a.brief)).not.toMatch(/Secret summary|acme-example|Subject/);
    const decline = await answerProposal(engine, { signal: 'bulk_senders', decision: 'declined', by: 'cli', now: NOW });
    expect(decline.brief).toBeUndefined();
  });

  test('MCP propose_decide returns the same brief to a remote owner, with no titles; propose_jobs writes nothing', async () => {
    const jobs = proposeOperations.find(o => o.name === 'propose_jobs')!;
    const decide = proposeOperations.find(o => o.name === 'propose_decide')!;
    expect((decide.params.signal as { enum: string[] }).enum).toEqual([...PROPOSE_SIGNALS]);
    const remote = { engine, remote: true, transport: 'stdio' } as never;
    const listed = await jobs.handler(remote, { days: 7 }) as { jobs: Array<{ examples?: unknown }> };
    expect(listed.jobs.every(j => j.examples === undefined)).toBe(true);
    expect(await engine.getConfig(FIRST_SESSION_KEY)).toBeNull();
    const r = await decide.handler(remote, { signal: 'owe_reply', decision: 'accepted' }) as { verified: boolean; brief: { items: Array<{ slug: string }> } };
    expect(r.verified).toBe(true);
    expect(r.brief.items.map(i => i.slug)).toEqual(['email/r6', 'email/r5', 'email/r4']);
    expect(JSON.stringify(r)).not.toMatch(/Secret summary|Subject|Weekly sync/);
  });

  test('an empty result names the next step: run it locally, tell the owner remotely', async () => {
    const far = new Date(NOW.getTime() + 400 * 86_400_000);
    expect((await proposeJobs(engine, { now: far })).empty).toEqual({ code: 'propose_nothing_found', fix: { next: 'run', argv: ['gbrain', 'propose', '--days', '30'] } });
    expect((await proposeJobs(engine, { now: far, forCaller: true })).empty).toMatchObject({ fix: { next: 'tell_user_to_run', command: 'gbrain propose --days 30' } });
  });

  test('status measures only the accepted job\'s own items, and only loops closed as done', async () => {
    await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    await answerProposal(engine, { signal: 'bulk_senders', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    try {
      await engine.executeRaw(`UPDATE open_loops SET status = 'done', closed_at = now() WHERE dedup_key = 'r6'`, []);
      await engine.executeRaw(`UPDATE open_loops SET status = 'dropped', closed_at = now() WHERE dedup_key = 'r5'`, []);
      await engine.executeRaw(`UPDATE open_loops SET status = 'done', closed_at = now() WHERE dedup_key = 'shared-promise'`, []);
      const s = await proposeStatus(engine, NOW);
      const owe = s.jobs.find(j => j.signal === 'owe_reply')!;
      expect(owe.measured).toMatchObject({ status: 'measured', done: 1, of: 6 });
      expect(owe.logged).toEqual({ status: 'logged', actions: 0, partial: false });
      expect(owe.estimate?.units).toBe(6);
      expect(s.jobs.find(j => j.signal === 'bulk_senders')!.measured.status).toBe('not_measured');
      expect(JSON.stringify(s)).not.toMatch(/"total/);
    } finally {
      await engine.executeRaw(`UPDATE open_loops SET status = 'open', closed_at = NULL WHERE dedup_key IN ('r6', 'r5', 'shared-promise')`, []);
    }
  });

  test('meeting prep counts a linked page written before the meeting, not a recap written after it', async () => {
    const a = await answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    const meeting = a.brief!.items[0]!;
    expect(meeting.slug).toBe('calendar/sync-1');
    await page(engine, 'notes/sync-recap', { type: 'note', title: 'Notes' }, '# Notes');
    await engine.addLink('notes/sync-recap', meeting.slug, '', 'mentions', undefined, undefined, undefined, { fromSourceId: 'mail', toSourceId: meeting.source_id });
    const measured = async () => (await proposeStatus(engine, NOW)).jobs.find(j => j.signal === 'meeting_prep')!.measured;
    try {
      expect(await measured()).toMatchObject({ status: 'measured', done: 1, of: 1 });
      await engine.executeRaw(`UPDATE pages SET created_at = $1::timestamptz WHERE slug = 'notes/sync-recap'`, [day(2)]);
      expect(await measured()).toMatchObject({ status: 'measured', done: 0, of: 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/sync-recap'`, []);
    }
  });

  test('every signal\'s accept stores its estimate and items as returned', async () => {
    for (const signal of PROPOSE_SIGNALS) {
      const a = await answerProposal(engine, { signal, decision: 'accepted', by: 'cli', now: NOW });
      const stored = JSON.parse((await engine.getConfig(FIRST_SESSION_KEY))!).proposals[signal];
      expect(stored.estimate ?? null).toEqual(a.estimate);
      expect(Array.isArray(stored.items)).toBe(true);
      if (a.estimate && a.estimate.units > 0 && signal !== 'meeting_prep') expect(stored.items.length).toBeGreaterThan(0);
    }
  });

  test('MCP failures: a classified database fault keeps its own code; anything else becomes propose_unexpected with a reference id', async () => {
    const jobs = proposeOperations.find(o => o.name === 'propose_jobs')!;
    const fail = (err: Error) => ({ engine: new Proxy(engine, { get: (t, k) => (k === 'executeRaw' ? async () => { throw err; } : Reflect.get(t, k)) }), remote: false }) as never;
    const pg = Object.assign(new Error('relation "open_loops" does not exist'), { code: '42P01' });
    await expect(jobs.handler(fail(pg), { days: 7 })).rejects.not.toMatchObject({ code: 'propose_unexpected' });
    const err = await jobs.handler(fail(new Error('boom at /secret/path')), { days: 7 }).catch(e => e) as { code: string; message: string };
    expect(err.code).toBe('propose_unexpected');
    expect(err.message).toMatch(/reference [0-9a-f-]{12}/);
    expect(err.message).not.toContain('/secret/path');
  });

  test('a trust-floored remote owner gets the brief without page refs; example titles lose C1 controls', async () => {
    const decide = proposeOperations.find(o => o.name === 'propose_decide')!;
    const floored = { engine, remote: true, transport: 'stdio', auth: { minTrust: 'owner_confirmed' } } as never;
    const r = await decide.handler(floored, { signal: 'owe_reply', decision: 'accepted' }) as { verified: boolean; brief: { items: unknown[]; items_withheld?: string } };
    expect(r.verified).toBe(true);
    expect(r.brief).toMatchObject({ items: [], items_withheld: 'trust_floor' });
    expect(r).toMatchObject({ estimate: null, estimate_withheld: 'trust_floor' });
    await expect(decide.handler(floored, { signal: 'owe_reply', decision: 'accepted', days: 0 })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(exampleTitle('Invoice \u009b31mred\u009d0;x')).not.toMatch(/[\u0080-\u009f]/);
  });

  test('an owed reply with no thread id still counts beside the overlap dedupe', async () => {
    await upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: 'no-thread', loopType: 'unanswered_inbound', counterpartyEmail: 'q@acme-example.com', summary: 'x', evidence: [], threadId: null as never, pageSlug: 'email/no-thread', detector: 'manual', lastActivityAt: day(-1), openedAt: day(-1) });
    try {
      expect((await proposeJobs(engine, { now: NOW })).jobs.find(j => j.signal === 'owe_reply')!.count).toBe(7);
    } finally {
      await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key = 'no-thread'`, []);
    }
  });

  test('a listing whose list was not stored prints no rank command, and a bare signal borrows no stored list', async () => {
    const r = await proposeJobs(engine, { now: NOW, settings: await readEstimateSettings(engine, PROPOSE_SIGNALS, { hourlyUsd: 200 }) });
    await recordProposeList(engine, r, NOW);
    const text = renderProposeResult(r, null).join('\n');
    expect(text).not.toMatch(/propose accept [0-9]/);
    expect(text).toContain('gbrain propose accept owe_reply');
    expect(await resolveProposeTarget(engine, 'owe_reply', undefined, NOW)).toMatchObject({ ok: true, estimate: null, list_id: null });
  });

  test('accept refuses a listed estimate whose job has changed since the listing', async () => {
    const r = await proposeJobs(engine, { now: NOW });
    const listId = await recordProposeList(engine, r, NOW);
    const t = await resolveProposeTarget(engine, 'owe_reply', `owe_reply@${listId}`, NOW);
    if (!t.ok) throw new Error(t.message);
    await upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: 'late-reply', loopType: 'unanswered_inbound', counterpartyEmail: 'z@acme-example.com', summary: 'x', evidence: [], threadId: 't-late', pageSlug: 'email/r1', detector: 'manual', lastActivityAt: day(-1), openedAt: day(-1) });
    try {
      await expect(answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', days: t.days, estimate: t.estimate, now: NOW })).rejects.toBeInstanceOf(ProposeOfferChanged);
      expect(JSON.parse((await engine.getConfig(FIRST_SESSION_KEY))!).proposals?.owe_reply?.decision).not.toBe('accepted');
    } finally {
      await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key = 'late-reply'`, []);
    }
  });

  test('meeting prep compares instants, so a start with an offset is measured right', async () => {
    const a = await answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    const meeting = a.brief!.items[0]!;
    const [{ start }] = await engine.executeRaw<{ start: string }>(`SELECT frontmatter->>'start' AS start FROM pages WHERE slug = $1`, [meeting.slug]);
    const at = Date.parse(start);
    const local = new Date(at - 8 * 3_600_000).toISOString().slice(0, 19) + '-08:00';
    await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{start}', to_jsonb($1::text)) WHERE slug = $2`, [local, meeting.slug]);
    await page(engine, 'notes/sync-prep', { type: 'note', title: 'Notes' }, '# Notes');
    await engine.addLink('notes/sync-prep', meeting.slug, '', 'mentions', undefined, undefined, undefined, { fromSourceId: 'mail', toSourceId: meeting.source_id });
    const measured = async () => (await proposeStatus(engine, NOW)).jobs.find(j => j.signal === 'meeting_prep')!.measured;
    try {
      await engine.executeRaw(`UPDATE pages SET created_at = $1::timestamptz WHERE slug = 'notes/sync-prep'`, [new Date(at - 3_600_000).toISOString()]);
      expect(await measured()).toMatchObject({ status: 'measured', done: 1, of: 1 });
      await engine.executeRaw(`UPDATE pages SET created_at = $1::timestamptz WHERE slug = 'notes/sync-prep'`, [new Date(at + 3_600_000).toISOString()]);
      expect(await measured()).toMatchObject({ status: 'measured', done: 0, of: 1 });
      // A zone-less start (how a zone-less YAML datetime is stored) is read from its own fields, not in the host
      // zone: on a host at UTC+9 it would read 9 hours earlier, before the note written an hour before the meeting.
      const zoneless = new Date(at).toISOString().slice(0, -1);
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{start}', to_jsonb($1::text)) WHERE slug = $2`, [zoneless, meeting.slug]);
      await engine.executeRaw(`UPDATE pages SET created_at = $1::timestamptz WHERE slug = 'notes/sync-prep'`, [new Date(at - 3_600_000).toISOString()]);
      const hostZone = process.env.TZ;
      process.env.TZ = 'Asia/Tokyo';
      try {
        expect(await measured()).toMatchObject({ status: 'measured', done: 1, of: 1 });
      } finally {
        if (hostZone === undefined) delete process.env.TZ; else process.env.TZ = hostZone;
      }
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/sync-prep'`, []);
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{start}', to_jsonb($1::text)) WHERE slug = $2`, [start, meeting.slug]);
    }
  });

  test('owed replies cite only the threads they still count after the overlap dedupe', async () => {
    const owe = (await proposeJobs(engine, { now: NOW })).jobs.find(j => j.signal === 'owe_reply')!;
    expect(owe.count).toBe(6);
    expect(owe.cites.map(c => c.slug)).not.toContain('email/shared-reply');
  });

  test('accept refuses a listed estimate whose pages changed while its count stayed the same', async () => {
    const r = await proposeJobs(engine, { now: NOW });
    const listId = await recordProposeList(engine, r, NOW);
    const t = await resolveProposeTarget(engine, 'owe_reply', `owe_reply@${listId}`, NOW);
    if (!t.ok) throw new Error(t.message);
    await engine.executeRaw(`UPDATE open_loops SET status = 'done', closed_at = now() WHERE dedup_key = 'r6'`, []);
    await upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: 'r7', loopType: 'unanswered_inbound', counterpartyEmail: 'p7@acme-example.com', summary: 'x', evidence: [], threadId: 't-r7', pageSlug: 'email/r7', detector: 'manual', lastActivityAt: day(-1), openedAt: day(-1) });
    try {
      expect((await proposeJobs(engine, { now: NOW })).jobs.find(j => j.signal === 'owe_reply')!.count).toBe(6);
      const err = await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', days: t.days, estimate: t.estimate, items: t.items, now: NOW }).catch(e => e);
      expect(err).toBeInstanceOf(ProposeOfferChanged);
      expect(JSON.parse((await engine.getConfig(FIRST_SESSION_KEY))!).proposals?.owe_reply?.decision).not.toBe('accepted');
    } finally {
      await engine.executeRaw(`UPDATE open_loops SET status = 'open', closed_at = NULL WHERE dedup_key = 'r6'`, []);
      await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key = 'r7'`, []);
    }
  });

  test('MCP propose_decide refuses an offer whose job changed after propose_jobs listed it, and records nothing', async () => {
    const jobs = proposeOperations.find(o => o.name === 'propose_jobs')!;
    const decide = proposeOperations.find(o => o.name === 'propose_decide')!;
    const remote = { engine, remote: true, transport: 'stdio' } as never;
    const offerOf = async () => ((await jobs.handler(remote, { days: 7 })) as ProposeResult).jobs.find(j => j.signal === 'owe_reply')!.offer;
    const offer = await offerOf();
    expect(offer).toMatch(/^[0-9a-f]{12}$/);
    await page(engine, 'email/r8', { type: 'email', title: 'Subject r8', date: day(-1) }, '# Thread');
    await upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: 'r8', loopType: 'unanswered_inbound', counterpartyEmail: 'p8@acme-example.com', summary: 'x', evidence: [], threadId: 't-r8', pageSlug: 'email/r8', detector: 'manual', lastActivityAt: day(-1), openedAt: day(-1) });
    try {
      await expect(decide.handler(remote, { signal: 'owe_reply', decision: 'accepted', offer })).rejects.toMatchObject({ code: 'propose_list_changed' });
      expect(await engine.getConfig(FIRST_SESSION_KEY)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key = 'r8'`, []);
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'email/r8'`, []);
    }
    expect(await offerOf()).toBe(offer);
    await expect(decide.handler(remote, { signal: 'owe_reply', decision: 'accepted', offer: 'nope' })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await decide.handler(remote, { signal: 'owe_reply', decision: 'accepted', offer })).toMatchObject({ verified: true });
  });

  test('status counts only the loops stored at accept, not a newer loop on the same page; a record without loop ids keeps the page measure', async () => {
    await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    await upsertOpenLoop(engine, { sourceId: 'mail', dedupKey: 'r4-late', loopType: 'unanswered_inbound', counterpartyEmail: 'p4@acme-example.com', summary: 'x', evidence: [], threadId: 't-r4b', pageSlug: 'email/r4', detector: 'manual', lastActivityAt: day(-1), openedAt: day(-1) });
    await engine.executeRaw(`UPDATE open_loops SET status = 'done', closed_at = now() WHERE dedup_key = 'r4-late'`, []);
    const measured = async () => (await proposeStatus(engine, NOW)).jobs.find(j => j.signal === 'owe_reply')!.measured;
    try {
      expect(await measured()).toMatchObject({ status: 'measured', done: 0, of: 6 });
      const rec = JSON.parse((await engine.getConfig(FIRST_SESSION_KEY))!);
      expect(rec.proposals.owe_reply.items.every((i: { loop_ids?: unknown[] }) => Array.isArray(i.loop_ids) && i.loop_ids.length > 0)).toBe(true);
      for (const i of rec.proposals.owe_reply.items) delete i.loop_ids;
      await engine.setConfig(FIRST_SESSION_KEY, JSON.stringify(rec));
      expect(await measured()).toMatchObject({ status: 'measured', done: 1, of: 6 });
    } finally {
      await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key = 'r4-late'`, []);
    }
  });

  test('meeting prep stores the upcoming occurrences its estimate counted, and the brief cites the earliest', async () => {
    const extra: Array<[string, string, number]> = [['calendar/sync-2', 'Weekly sync with Acme Example', 3], ['calendar/sync-3', 'Weekly sync with Acme Example', 5],
      ['calendar/design-0', 'Design review with Acme Example', -7], ['calendar/design-1', 'Design review with Acme Example', 2]];
    for (const [slug, title, d] of extra) await page(engine, slug, { type: 'meeting', title, start: day(d), end: day(d) }, '# Meeting');
    try {
      const a = await answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: NOW });
      expect(a.estimate?.units).toBe(4);
      const stored = JSON.parse((await engine.getConfig(FIRST_SESSION_KEY))!).proposals.meeting_prep.items.map((i: { slug: string }) => i.slug);
      expect(stored).toEqual(['calendar/sync-1', 'calendar/design-1', 'calendar/sync-2', 'calendar/sync-3']);
      expect(a.brief!.items.map(i => i.slug)).toEqual(['calendar/sync-1']);
      expect((await proposeStatus(engine, NOW)).jobs.find(j => j.signal === 'meeting_prep')!.measured).toMatchObject({ status: 'measured', of: 4 });
    } finally {
      for (const [slug] of extra) await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
    }
  });

  test('meeting prep status skips an impossible start date instead of failing the read', async () => {
    const a = await answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    const meeting = a.brief!.items[0]!;
    const [{ start }] = await engine.executeRaw<{ start: string }>(`SELECT frontmatter->>'start' AS start FROM pages WHERE slug = $1`, [meeting.slug]);
    await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{start}', to_jsonb($1::text)) WHERE slug = $2`, ['2026-02-30T10:00:00Z', meeting.slug]);
    await page(engine, 'notes/sync-bad-date', { type: 'note', title: 'Notes' }, '# Notes');
    await engine.addLink('notes/sync-bad-date', meeting.slug, '', 'mentions', undefined, undefined, undefined, { fromSourceId: 'mail', toSourceId: meeting.source_id });
    try {
      expect((await proposeStatus(engine, NOW)).jobs.find(j => j.signal === 'meeting_prep')!.measured).toMatchObject({ status: 'measured', done: 0, of: 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/sync-bad-date'`, []);
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{start}', to_jsonb($1::text)) WHERE slug = $2`, [start, meeting.slug]);
    }
  });

  test('--expect takes a signal and at most one list id, nothing after it', async () => {
    const listId = await recordProposeList(engine, await proposeJobs(engine, { now: NOW }), NOW);
    for (const bad of [`owe_reply@${listId}@junk`, 'owe_reply@', `@${listId}`]) expect(await resolveProposeTarget(engine, 'owe_reply', bad, NOW)).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(await resolveProposeTarget(engine, 'owe_reply', `owe_reply@${listId}`, NOW)).toMatchObject({ ok: true, list_id: listId });
  });

  test('a job turned off after the listing is refused as turned off, not as changed', async () => {
    const listId = await recordProposeList(engine, await proposeJobs(engine, { now: NOW }), NOW);
    const t = await resolveProposeTarget(engine, 'owe_reply', `owe_reply@${listId}`, NOW);
    if (!t.ok) throw new Error(t.message);
    await engine.setConfig(SIGNALS_OFF_KEY, 'owe_reply');
    const err = await answerProposal(engine, { signal: 'owe_reply', decision: 'accepted', by: 'cli', days: t.days, estimate: t.estimate, now: NOW }).catch(e => e) as Error;
    expect(err).toBeInstanceOf(ProposeOfferChanged);
    expect(err.message).toContain('turned off');
    expect(err.message).not.toContain('0 now');
  });

  test('gbrain propose --json stores its list and prints its id, so a bare rank accept binds to that listing', async () => {
    const logs: string[] = [];
    const log = console.log;
    console.log = (s: unknown) => { logs.push(String(s)); };
    try { await runPropose(engine, ['--json']); } finally { console.log = log; }
    const out = JSON.parse(logs.join('\n')) as ProposeResult & { list_id: string };
    expect(out.list_id).toMatch(/^[0-9a-f]{8}$/);
    expect(await resolveProposeTarget(engine, '1', undefined)).toMatchObject({ ok: true, list_id: out.list_id, signal: out.jobs[0]!.signal });
  });

  test('the help names every signal', () => {
    for (const s of PROPOSE_SIGNALS) expect(PROPOSE_HELP).toContain(s);
  });
});
