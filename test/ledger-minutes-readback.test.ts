/**
 * GST-4183 (value ledger, PR 3a): minutes saved are totalled, and an action can be read back and listed.
 *
 * 1. Protects: minutes count as confirmed only through gbrain ledger confirm --minutes with the exact number the
 *    action records (decision H); confirming the amounts alone, an action confirmed before minutes_confirmed existed,
 *    and every other action stay estimated; one action adds at most 480 minutes and the totals say how many were cut;
 *    the value line leads with confirmed minutes. get_action reads one action by action_id or by the caller's own
 *    request_id, writes nothing, and answers one ledger_action_not_found for a missing action and one the caller may
 *    not read; ledger_entries lists only readable actions, filtered and paged; get_action is on the starter surface.
 * 2. Fails when: an agent can make its own minutes count as confirmed, an unconfirmed number is confirmed, a member
 *    reads or learns of another member's action, or a read writes a page.
 * 3. Real seams: PGLite and Postgres engines, MCP dispatchToolCall with remote=true, the real page write path, the
 *    gbrain ledger command. Repo-less and keyless (no git repository, no embedding key).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames, packForOp } from '../src/mcp/surface.ts';
import { operations } from '../src/core/operations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { actionSlug, validateActionFrontmatter } from '../src/core/ledger/action.ts';
import { confirmAction, getLedgerAction, ledgerReader, ledgerReport, listLedgerEntries, logAction } from '../src/core/ledger/store.ts';
import { MINUTES_CAP_PER_ACTION, ledgerTotals, valueLine } from '../src/core/ledger/totals.ts';
import { runLedger } from '../src/commands/ledger.ts';
import { ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { caught } from './helpers/agent-envelope.ts';
import { drainEffects } from './helpers/label-repair.ts';
import { withEnv } from './helpers/with-env.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const REMOTE = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
const ctxFor = (engine: BrainEngine, remote: boolean) => ({ engine, config: { engine: 'pglite' }, remote, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const ALICE = { identity: ['member:alice-example'], audience: ['member:alice-example'], audienceIdentities: [['member:alice-example']] };
const BOB = { identity: ['member:bob-example'], audience: ['member:bob-example'], audienceIdentities: [['member:bob-example']] };
const CAROL = { identity: ['member:carol-example'], audience: ['member:carol-example'], audienceIdentities: [['member:carol-example']] };
const GUEST = { identity: [], audience: ['guest'], audienceIdentities: [[]] };
const body = (out: { content: Array<{ text?: unknown }> }) => JSON.parse(out.content[0]!.text as string);
const hour = () => ({ since: new Date(Date.now() - 3600_000), until: new Date(Date.now() + 1000) });

async function printed(run: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  try { await run(); } finally { log.mockRestore(); }
  return lines.join('\n');
}

/** Run as the owner in their own terminal: both streams are TTYs and no agent marker is set. */
async function asOwnerTerminal<T>(run: () => Promise<T>): Promise<T> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  const markers: string[] = [];
  for (let m = ownerWriteAgentMarker(env); m; m = ownerWriteAgentMarker(env)) { markers.push(m); delete env[m]; }
  const saved = (['stdin', 'stderr'] as const).map(s => [s, Object.getOwnPropertyDescriptor(process[s], 'isTTY')] as const);
  for (const [s] of saved) Object.defineProperty(process[s], 'isTTY', { value: true, configurable: true });
  try {
    return await withEnv(Object.fromEntries(markers.map(k => [k, undefined])), run);
  } finally {
    for (const [s, d] of saved) { if (d) Object.defineProperty(process[s], 'isTTY', d); else delete (process[s] as { isTTY?: boolean }).isTTY; }
  }
}

async function countWrites(engine: BrainEngine): Promise<number> {
  const rows = await engine.executeRaw<{ n: number | string }>('SELECT count(*) AS n FROM persistence_requests');
  return Number(rows[0]!.n);
}

for (const kind of testBackends()) describe(`value ledger: minutes and read-back (${kind}, repo-less, keyless)`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 60_000);
  afterAll(async () => { if (close) await close(); else if (engine) await engine.disconnect(); }, 60_000);
  beforeEach(() => _resetCliExitVerdictForTests());
  afterEach(() => { _resetCliExitVerdictForTests(); process.exitCode = 0; });

  test('minutes: confirmed only through confirm --minutes with the recorded number; everything else, older confirmations included, stays estimated', async () => {
    const ctx = ctxFor(engine, false);
    const party = 'minutes-example';
    const log = (minutes: number, summary: string) => logAction(ctx, { verb: 'cancel', summary, counterparty: party, minutes_saved: minutes, saved: 10, saved_period: 'monthly', currency: 'USD', estimated: true });
    const estimated = await log(30, 'Cancelled a trial');
    const huge = await log(600, 'Cancelled a long renewal call');
    const amountsOnly = await log(20, 'Cancelled a magazine');
    const confirmed = await log(45, 'Cancelled a gym membership');
    expect(await confirmAction(ctx, amountsOnly.action_id)).toMatchObject({ claim_basis: 'user_confirmed', minutes_saved: 20, minutes_confirmed: false, unchanged: false });
    expect(await confirmAction(ctx, confirmed.action_id, { minutes: 45 })).toMatchObject({ claim_basis: 'user_confirmed', minutes_saved: 45, minutes_confirmed: true, unchanged: false });
    expect(await confirmAction(ctx, confirmed.action_id, { minutes: 45 })).toMatchObject({ minutes_confirmed: true, unchanged: true });
    // An action confirmed before minutes_confirmed existed: claim_basis user_confirmed, minutes recorded, no flag.
    const at = new Date().toISOString();
    const legacy = actionSlug(new Date(), 'owner:local', randomUUID());
    const fm = { type: 'agent_action', title: 'cancel: legacy', visibility: 'private', action: { verb: 'cancel', status: 'done', at, summary: 'Cancelled before the upgrade', counterparty: party, actor: 'owner:local' },
      minutes_saved: 15, evidence: [], approval: { by: 'owner' }, claim_basis: 'user_confirmed' };
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug: legacy, content: `---\n${JSON.stringify(fm)}\n---\n\nCancelled before the upgrade\n` } });
    const report = await ledgerReport(engine, ledgerReader(false), { ...hour(), counterparty: party });
    if (report.state !== 'complete') throw new Error('partial');
    expect(report.totals.minutes).toEqual({ confirmed: 45, estimated: 30 + MINUTES_CAP_PER_ACTION + 20 + 15, confirmed_actions: 1, estimated_actions: 4, capped: 1 });
    expect(valueLine(report.totals)).toBe('Time saved: 45 min confirmed by you; agents estimate 9 h 5 min more over 4 actions (1 action counted at most 8 h each). '
      + 'Money saved: with evidence none; confirmed by you 20.00 USD monthly; estimated 20.00 USD monthly.');
    expect(report.note).not.toContain('never totalled');
    const huge2 = await getLedgerAction(ctx, { action_id: huge.action_id });
    expect(huge2.minutes_saved).toBe(600);
    expect((await getLedgerAction(ctx, { action_id: estimated.action_id })).minutes_confirmed).toBe(false);
  });

  test('fractional minutes add up exactly and round once; a storage error on a request_id read is not reported as not found', async () => {
    const at = new Date().toISOString();
    const rows = Array.from({ length: 1000 }, (_, i) => ({ slug: `actions/2026/11/x${i}`, record: { action: { verb: 'send', status: 'done', at, summary: 's', actor: 'owner' }, minutes_saved: 0.333, evidence: [], approval: { by: 'none' }, claim_basis: 'estimated' } as never }));
    expect(ledgerTotals(rows, new Date()).minutes.estimated).toBe(333);
    const ctx = ctxFor(engine, false);
    const request_id = randomUUID();
    await logAction(ctx, { verb: 'book', summary: 'Booked a desk', estimated: true, request_id });
    await drainEffects(engine);
    const spy = spyOn(engine, 'readWriteRequest').mockRejectedValueOnce(new Error('connection reset'));
    try {
      const err = await caught(() => getLedgerAction(ctx, { request_id }));
      expect((err as { code?: string }).code).not.toBe('ledger_action_not_found');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
    expect((await getLedgerAction(ctx, { request_id })).summary).toBe('Booked a desk');
  });

  test('confirm --minutes refuses a number the action does not record, and an action with no minutes; nothing is written', async () => {
    const ctx = ctxFor(engine, false);
    const a = await logAction(ctx, { verb: 'book', summary: 'Booked a court', minutes_saved: 25, estimated: true });
    const wrong = await caught(() => confirmAction(ctx, a.action_id, { minutes: 30 }));
    expect(wrong).toMatchObject({ code: 'invalid_params' });
    expect(String((wrong as Error).message)).toContain('records 25 minutes saved, not 30');
    const page = await engine.getPage(a.action_id, { sourceId: 'default' });
    expect(page!.frontmatter.claim_basis).toBe('estimated');
    expect(page!.frontmatter.minutes_confirmed).toBeUndefined();
    const bare = await logAction(ctx, { verb: 'send', summary: 'Sent a reminder' });
    expect(await caught(() => confirmAction(ctx, bare.action_id, { minutes: 5 }))).toMatchObject({ code: 'invalid_params' });
  });

  test('an agent cannot mark minutes confirmed: log_action has no such parameter, and the shape refuses a bad flag', async () => {
    const out = await dispatchToolCall(engine, 'log_action', { verb: 'book', summary: 'Booked a court', minutes_saved: 25, minutes_confirmed: true, request_id: randomUUID() }, REMOTE);
    expect(out.isError).toBe(true);
    const base = { type: 'agent_action', action: { verb: 'book', status: 'done', at: new Date().toISOString(), summary: 'x', actor: 'owner' }, evidence: [], approval: { by: 'owner' }, claim_basis: 'estimated' };
    expect(validateActionFrontmatter({ ...base, minutes_confirmed: true })).toMatchObject({ ok: false, field: 'minutes_confirmed' });
    expect(validateActionFrontmatter({ ...base, minutes_saved: 5, minutes_confirmed: 'yes' })).toMatchObject({ ok: false, field: 'minutes_confirmed' });
    expect(validateActionFrontmatter({ ...base, minutes_saved: 5, minutes_confirmed: true }).ok).toBe(true);
  });

  test('get_action over MCP reads one action back by action_id or by the request_id the caller sent, and writes nothing', async () => {
    const request_id = randomUUID();
    const logged = body(await dispatchToolCall(engine, 'log_action', { verb: 'cancel', summary: 'Cancelled the acme-example trial', counterparty: 'acme-example', minutes_saved: 15,
      saved: 12, saved_period: 'monthly', currency: 'USD', estimated: true, harness: 'harness-a', request_id }, REMOTE));
    const writes = await countWrites(engine);
    const byRequest = body(await dispatchToolCall(engine, 'get_action', { request_id }, REMOTE));
    const byId = body(await dispatchToolCall(engine, 'get_action', { action_id: logged.action_id }, REMOTE));
    expect(byRequest).toEqual(byId);
    expect(byId).toMatchObject({ action_id: logged.action_id, verb: 'cancel', status: 'done', summary: 'Cancelled the acme-example trial', counterparty: 'acme-example', harness: 'harness-a',
      minutes_saved: 15, minutes_confirmed: false, claim_basis: 'estimated', money: { currency: 'USD', saved: 12, saved_period: 'monthly', estimated: true }, evidence: [], request_id });
    for (const hidden of ['request_hash', 'last_request', 'compiled_truth', 'frontmatter']) expect(byId).not.toHaveProperty(hidden);
    expect(await countWrites(engine)).toBe(writes);
    const neither = await dispatchToolCall(engine, 'get_action', {}, REMOTE);
    const both = await dispatchToolCall(engine, 'get_action', { action_id: logged.action_id, request_id }, REMOTE);
    expect([neither.isError, both.isError]).toEqual([true, true]);
  });

  test('get_action answers write_pending while the call is still being written, so the agent retries the read and never the action', async () => {
    const ctx = ctxFor(engine, false);
    const request_id = randomUUID();
    const first = await logAction(ctx, { verb: 'book', summary: 'Booked a table', estimated: true, request_id });
    await engine.executeRaw("UPDATE persistence_requests SET state='running' WHERE slug=$1", [first.action_id]);
    expect(await caught(() => getLedgerAction(ctx, { request_id }))).toMatchObject({ code: 'write_pending' });
    await engine.executeRaw("UPDATE persistence_requests SET state='committed' WHERE slug=$1", [first.action_id]);
    expect((await getLedgerAction(ctx, { request_id })).action_id).toBe(first.action_id);
  });

  test('remote callers read only actions they may read: missing and unreadable answer the same ledger_action_not_found', async () => {
    const remote = ctxFor(engine, true);
    const request_id = randomUUID();
    const mine = await withCallerAccess(ALICE, () => logAction(remote, { verb: 'book', summary: 'Booked a table', counterparty: 'bistro-example', minutes_saved: 10, estimated: true, request_id }));
    expect((await withCallerAccess(ALICE, () => getLedgerAction(remote, { action_id: mine.action_id }))).actor).toBe('member:alice-example');
    expect((await withCallerAccess(ALICE, () => getLedgerAction(remote, { request_id }))).action_id).toBe(mine.action_id);
    const missing = actionSlug(new Date(), 'member:alice-example', randomUUID());
    const refusals = await Promise.all([
      caught(() => withCallerAccess(BOB, () => getLedgerAction(remote, { action_id: mine.action_id }))),
      caught(() => withCallerAccess(BOB, () => getLedgerAction(remote, { action_id: missing }))),
      caught(() => withCallerAccess(BOB, () => getLedgerAction(remote, { request_id }))),
      caught(() => withCallerAccess(GUEST, () => getLedgerAction(remote, { action_id: mine.action_id }))),
      caught(() => withCallerAccess(ALICE, () => getLedgerAction({ ...remote, sourceId: 'source-a', auth: { sourceId: 'source-a', allowedSources: ['source-a'] } } as unknown as OperationContext, { action_id: mine.action_id }))),
    ]);
    for (const r of refusals) expect(r).toMatchObject({ code: 'ledger_action_not_found' });
    const shape = (e: unknown) => String((e as Error).message).replace(/actions\/\S+/, '<id>');
    expect(shape(refusals[0])).toBe(shape(refusals[1]));
    const owned = await logAction(ctxFor(engine, false), { verb: 'spend', summary: 'Paid the rent', spent: 900, currency: 'USD', estimated: true });
    expect(await caught(() => withCallerAccess(ALICE, () => getLedgerAction(remote, { action_id: owned.action_id })))).toMatchObject({ code: 'ledger_action_not_found' });
    const mcp = await dispatchToolCall(engine, 'get_action', { action_id: missing }, REMOTE);
    expect(mcp.isError).toBe(true);
    expect(JSON.stringify(mcp.content)).toContain('ledger_action_not_found');
  });

  test('ledger_entries lists only readable actions, newest first, filtered by verb, status, counterparty and harness, a page at a time', async () => {
    const remote = ctxFor(engine, true);
    const t = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const a1 = await withCallerAccess(CAROL, () => logAction(remote, { verb: 'send', summary: 'Sent the invite', harness: 'harness-a', at: t(30), estimated: true }));
    const a2 = await withCallerAccess(CAROL, () => logAction(remote, { verb: 'send', summary: 'Sent the reminder', harness: 'harness-b', at: t(20), estimated: true }));
    const a3 = await withCallerAccess(CAROL, () => logAction(remote, { verb: 'book', summary: 'Booked the room', harness: 'harness-a', at: t(10), status: 'proposed' }));
    await withCallerAccess(BOB, () => logAction(remote, { verb: 'send', summary: 'Sent the agenda', harness: 'harness-a', estimated: true }));
    const since = new Date(Date.now() - 60_000); const until = new Date(Date.now() + 1000);
    const list = (q: Partial<Parameters<typeof listLedgerEntries>[2]> = {}) => withCallerAccess(CAROL, () => listLedgerEntries(engine, ledgerReader(true), { since, until, limit: 50, ...q }));
    const all = await list();
    if (all.state !== 'complete') throw new Error('partial');
    expect(all.scope).toBe('yours');
    expect(all.entries.map(e => e.action_id)).toEqual([a3.action_id, a2.action_id, a1.action_id]);
    const ids = async (q: Partial<Parameters<typeof listLedgerEntries>[2]>) => { const r = await list(q); if (r.state !== 'complete') throw new Error('partial'); return r.entries.map(e => e.action_id); };
    expect(await ids({ verb: 'send' })).toEqual([a2.action_id, a1.action_id]);
    expect(await ids({ harness: 'HARNESS-A' })).toEqual([a3.action_id, a1.action_id]);
    expect(await ids({ status: 'proposed' })).toEqual([a3.action_id]);
    const page1 = await list({ limit: 2 });
    if (page1.state !== 'complete') throw new Error('partial');
    expect(page1.entries.map(e => e.action_id)).toEqual([a3.action_id, a2.action_id]);
    expect(page1.matched).toBe(3);
    const page2 = await list({ limit: 2, cursor: page1.next_cursor! });
    if (page2.state !== 'complete') throw new Error('partial');
    expect(page2.entries.map(e => e.action_id)).toEqual([a1.action_id]);
    expect(page2.next_cursor).toBeNull();
    const guest = await withCallerAccess(GUEST, () => listLedgerEntries(engine, ledgerReader(true), { since, until, limit: 50 }));
    expect(guest).toMatchObject({ state: 'complete', scope: 'none', matched: 0, entries: [] });
    const partial = await withCallerAccess(CAROL, () => listLedgerEntries(engine, ledgerReader(true), { since, until, limit: 50, max: 1 }));
    expect(partial).toMatchObject({ state: 'partial', code: 'ledger_scan_too_large', entries: null, fix: { mcp: { tool: 'ledger_entries' } } });
    const partialFiltered = await withCallerAccess(CAROL, () => listLedgerEntries(engine, ledgerReader(true), { since, until, limit: 5, max: 1, verb: 'send', harness: 'harness-a' }));
    expect(partialFiltered).toMatchObject({ fix: { mcp: { arguments: { verb: 'send', harness: 'harness-a', limit: 5 } } } });
    const mcp = body(await dispatchToolCall(engine, 'ledger_entries', { since: '1d', verb: 'send', limit: 1 }, REMOTE));
    expect(mcp).toMatchObject({ state: 'complete', scope: 'brain' });
    expect(mcp.entries).toHaveLength(1);
    expect(typeof mcp.next_cursor).toBe('string');
    const narrowed = await list({ limit: 2, cursor: page1.next_cursor!, since: new Date(Date.now() - 1000) });
    if (narrowed.state !== 'complete') throw new Error('partial');
    expect(narrowed.entries.map(e => e.action_id)).toEqual([a1.action_id]);
    const forge = (since: string) => { const c = JSON.parse(Buffer.from(page1.next_cursor!, 'base64url').toString('utf8')); c[3] = since; return Buffer.from(JSON.stringify(c)).toString('base64url'); };
    const scans = spyOn(engine, 'listPages');
    try {
      expect(await caught(() => list({ limit: 2, cursor: forge(new Date(Date.now() + 86_400_000).toISOString()) }))).toMatchObject({ code: 'invalid_params' });
      expect(scans).toHaveBeenCalledTimes(0);
      const farPast = await list({ limit: 2, cursor: forge('-200000-01-01T00:00:00.000Z') });
      expect(farPast).toMatchObject({ state: 'complete' });
      expect(Date.parse(farPast.since)).toBeGreaterThanOrEqual(Date.now() - 3660 * 86_400_000 - 60_000);
      expect(scans.mock.calls.length).toBeLessThan(Math.ceil(3660 / 28) + 3);
    } finally { scans.mockRestore(); }
    const full1 = body(await dispatchToolCall(engine, 'ledger_entries', { since: '3660d', verb: 'send', limit: 1 }, REMOTE));
    expect(typeof full1.next_cursor).toBe('string');
    await Bun.sleep(5);
    const full2 = body(await dispatchToolCall(engine, 'ledger_entries', { since: '3660d', verb: 'send', limit: 1, cursor: full1.next_cursor }, REMOTE));
    expect(full2).toMatchObject({ state: 'complete' });
    expect(full2.entries).toHaveLength(1);
    expect(full2.entries[0].action_id).not.toBe(full1.entries[0].action_id);
    const otherFilters = await caught(() => list({ limit: 2, cursor: page1.next_cursor!, verb: 'book' }));
    expect(otherFilters).toMatchObject({ code: 'invalid_params' });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { cursor: 'not-a-cursor' }, { status: 'pending' }]) {
      expect((await dispatchToolCall(engine, 'ledger_entries', bad, REMOTE)).isError).toBe(true);
    }
  });

  test('gbrain ledger: get, entries, confirm --minutes, and totals that lead with confirmed minutes', async () => {
    const ctx = ctxFor(engine, false);
    const a = await logAction(ctx, { verb: 'dispute', summary: 'Disputed a duplicate charge', counterparty: 'cli-example', minutes_saved: 40, saved: 25, saved_period: 'one_time', currency: 'EUR', estimated: true });
    const confirmText = await asOwnerTerminal(() => printed(() => runLedger(engine, ['confirm', a.action_id])));
    expect(confirmText).toContain(`Minutes saved: 40, still an estimate. If that number is right, run: gbrain ledger confirm ${a.action_id} --minutes 40`);
    expect((await engine.getPage(a.action_id, { sourceId: 'default' }))!.frontmatter.minutes_confirmed).toBeUndefined();
    expect(await asOwnerTerminal(() => printed(() => runLedger(engine, ['confirm', '--minutes', '40', a.action_id])))).toContain('Minutes saved: 40, confirmed by you.');
    expect(currentExitCode()).toBe(0);
    expect((await engine.getPage(a.action_id, { sourceId: 'default' }))!.frontmatter.minutes_confirmed).toBe(true);
    const got = JSON.parse(await printed(() => runLedger(engine, ['get', a.action_id, '--json'])));
    expect(got).toMatchObject({ action_id: a.action_id, minutes_saved: 40, minutes_confirmed: true, claim_basis: 'user_confirmed' });
    await logAction(ctx, { verb: 'dispute', summary: 'Disputed a second charge', counterparty: 'cli-example', estimated: true });
    expect(await printed(() => runLedger(engine, ['entries', '--counterparty', 'cli-example', '--limit', '1']))).toMatch(/More: gbrain ledger entries --counterparty cli-example --limit 1 --cursor \S+/);
    for (const summary of ['First spaced', 'Second spaced']) await logAction(ctx, { verb: 'send', summary, counterparty: 'acme example', estimated: true });
    const spaced = await printed(() => runLedger(engine, ['entries', '--counterparty', 'acme example', '--limit', '1']));
    expect(spaced).toMatch(/More: gbrain ledger entries --counterparty 'acme example' --limit 1 --cursor \S+/);
    const more = /More: gbrain ledger entries (.+)/.exec(await printed(() => runLedger(engine, ['entries', '--since', '3660d', '--limit', '1'])))![1]!.trim().split(' ');
    expect(more).toEqual(['--since', '3660d', '--limit', '1', '--cursor', expect.any(String)]);
    await Bun.sleep(5);
    _resetCliExitVerdictForTests();
    expect(await printed(() => runLedger(engine, ['entries', ...more]))).not.toContain('invalid_params');
    expect(currentExitCode()).toBe(0);
    _resetCliExitVerdictForTests();
    await asOwnerTerminal(() => printed(() => runLedger(engine, ['confirm', a.action_id, '--minutes'])));
    expect(currentExitCode()).not.toBe(0);
    _resetCliExitVerdictForTests();
    expect(await printed(() => runLedger(engine, ['entries', '--counterparty', 'cli-example']))).toContain('Disputed a duplicate charge [cli-example]  saved 25.00 EUR one time, 40 min saved (confirmed by you)  (user_confirmed)');
    expect(await printed(() => runLedger(engine, ['--counterparty', 'cli-example']))).toContain('Time saved: 40 min confirmed by you.');
    _resetCliExitVerdictForTests();
    await printed(() => runLedger(engine, ['get', actionSlug(new Date(), 'owner:local', randomUUID())]));
    expect(currentExitCode()).not.toBe(0);
  });

  test('each entry says who reads it: an owner-logged action has readers null, a member-logged one names the member and the owner', async () => {
    await engine.setConfig('access.owner_member', 'owner-example');
    try {
      const owned = await logAction(ctxFor(engine, false), { verb: 'send', summary: 'Sent the owner note' });
      const mine = await withCallerAccess(ALICE, () => logAction(ctxFor(engine, true), { verb: 'send', summary: 'Sent the member note' }));
      const ownerView = await getLedgerAction(ctxFor(engine, false), { action_id: owned.action_id });
      expect(ownerView).toMatchObject({ readers: null, visible_to: 'owner_and_private_grant_members' });
      const memberView = await withCallerAccess(ALICE, () => getLedgerAction(ctxFor(engine, true), { action_id: mine.action_id }));
      expect(memberView.visible_to).toBe('owner_and_listed');
      expect([...(memberView.readers ?? [])].sort()).toEqual(['member:alice-example', 'member:owner-example']);
      const listed = await withCallerAccess(ALICE, () => listLedgerEntries(engine, ledgerReader(true), { ...hour(), limit: 200 }));
      if (listed.state !== 'complete') throw new Error('partial');
      expect(listed.entries.find(x => x.action_id === mine.action_id)).toMatchObject({ readers: memberView.readers, visible_to: 'owner_and_listed' });
      expect(listed.entries.some(x => x.action_id === owned.action_id)).toBe(false);
    } finally {
      await engine.unsetConfig('access.owner_member');
    }
  });

  test('get_action and ledger_entries live in the opt-in action-policy pack and on full (not starter)', () => {
    const starter = allowedOpNames(operations, 'starter');
    expect(starter.has('get_action')).toBe(false);
    expect(starter.has('ledger_entries')).toBe(false);
    expect(packForOp('get_action')).toBe('action-policy');
    expect(packForOp('ledger_entries')).toBe('action-policy');
    expect(allowedOpNames(operations, 'full').has('get_action')).toBe(true);
    expect(allowedOpNames(operations, 'full').has('ledger_entries')).toBe(true);
  });
});
