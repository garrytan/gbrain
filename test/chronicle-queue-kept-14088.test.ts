/**
 * #14088: on a managed brain a saved meeting waits for the nightly chronicle phase in a queue keyed by the page's
 * content. A write that decides nothing about extraction (a tag, a timeline entry, a link, the nightly lint fix)
 * publishes new content, and the waiting entry must move along with everything it holds.
 *
 * Protects: the meeting is read by the next nightly run, once; its writer, retry count and retry date stay; a page
 * whose latest decision was "no", or that was already read, never enters the queue; doctor names pages earlier
 * releases dropped.
 * Fails when: such a write leaves the new content without a queue entry, or restarts or widens the earlier decision.
 * Seams: the phase's `judge` stands in for the chat model.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runLintCore } from '../src/commands/lint.ts';
import { autoChronicleEntry } from '../src/commands/doctor/checks/auto-chronicle.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import type { ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { ChronicleLedgerRow } from '../src/core/chronicle/contract.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

/** PGLite in the unit lane; the Postgres arm reruns every case on an isolated database. */
const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl });

const SLUG = 'meetings/launch-review';
const today = new Date().toISOString().slice(0, 10);
const TEXT = 'Alice and Bob walked through the launch checklist and settled who answers support mail during the beta. '.repeat(3);
const PREAMBLE = 'Of course. Here is a detailed brain page for the launch review.';
const meeting = (body = TEXT) => `---\ntype: meeting\ntitle: Launch review\ndate: ${today}\n---\n\n${body}\n`;

async function save({ engine, ctx }: ManagedBrain, content = meeting()) {
  const current = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
  await operationsByName.put_page.handler(ctx, { slug: SLUG, content, ...(current ? { expected_revision: current.revision } : {}) });
}
const liveHash = async ({ engine }: ManagedBrain) => (await engine.getPage(SLUG, { sourceId: 'default' }))!.content_hash!;
async function entry(b: ManagedBrain): Promise<ChronicleLedgerRow | undefined> {
  const [row] = await b.engine.executeRaw<ChronicleLedgerRow>('SELECT * FROM chronicle_page_state WHERE content_hash=$1', [await liveHash(b)]);
  return row;
}
/** Everything a waiting entry holds besides the content it is filed under. */
const held = (row: ChronicleLedgerRow | undefined) => row && {
  state: row.state, reason: row.reason, trigger: row.trigger, attempts: Number(row.attempts), request: row.request_id,
  principal: [row.principal_kind, row.principal_id], decided: String(row.decided_at), next: row.next_attempt_at && String(row.next_attempt_at),
  campaign: row.campaign_id, maxAttempts: row.max_attempts };
const tag = (b: ManagedBrain, name = 'launch') => operationsByName.add_tag.handler(b.ctx, { slug: SLUG, tag: name });
const evening = (b: ManagedBrain) => b.engine.executeRaw(`UPDATE chronicle_page_state SET decided_at=decided_at-interval '6 hours',
  next_attempt_at=next_attempt_at-interval '6 hours'`);
/** Runs the nightly phase as it is, without moving any date; returns how often it asked the model. */
async function night(b: ManagedBrain, answer: ChronicleJudgeResult = { events: [] }): Promise<number> {
  let asked = 0;
  await runPhaseChronicle(b.engine, { judge: async () => { asked++; return answer; } });
  return asked;
}

describe('a meeting that waits for the nightly run stays in the queue (#14088)', () => {
  const writes: Array<[string, (b: ManagedBrain) => Promise<unknown>]> = [
    ['tagged', b => tag(b)],
    ['given a timeline entry', ({ ctx }) => operationsByName.add_timeline_entry.handler(ctx, { slug: SLUG, date: today, summary: 'Support rota agreed' })],
    ['linked', async ({ ctx }) => {
      await operationsByName.put_page.handler(ctx, { slug: 'people/alice-example', content: '---\ntype: person\ntitle: Alice Example\n---\nSynthetic person.' });
      await operationsByName.add_link.handler(ctx, { from: SLUG, to: 'people/alice-example', context: 'attended' });
    }],
  ];
  for (const [name, write] of writes) {
    test(`${name}: the entry moves to the new content unchanged, and that night the meeting is read once`, () => brain(async b => {
      await save(b);
      await evening(b);
      const [hash, before] = [await liveHash(b), held(await entry(b))];
      expect(before).toMatchObject({ state: 'pending', trigger: 'auto' });
      await write(b);
      expect(await liveHash(b)).not.toBe(hash);
      expect(held(await entry(b))).toEqual(before);
      expect(await night(b)).toBe(1);
      expect((await entry(b))?.state).toBe('extracted');
      expect(await night(b)).toBe(0);
    }), 120_000);
  }

  test('fixed by the lint of the same nightly run: read that night', () => brain(async b => {
    await save(b, meeting(`${PREAMBLE}\n\n${TEXT}`));
    await evening(b);
    expect(readFileSync(join(b.root, `${SLUG}.md`), 'utf8')).toContain(PREAMBLE);
    await runLintCore({ target: b.root, fix: true, engine: b.engine, sourceId: 'default' });
    expect((await b.engine.getPage(SLUG, { sourceId: 'default' }))!.compiled_truth).not.toContain(PREAMBLE);
    expect(await night(b)).toBe(1);
  }), 120_000);

  test('tagged by a remote client confined to a folder: the right to read it is still the first writer\'s', () => brain(async b => {
    await save(b);
    await evening(b);
    const before = held(await entry(b));
    const writer = await registerLocalWriter(b.engine, 'stdio', { sourceIds: ['default'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['meetings/'] });
    const answer = await withVerifiedLocalRegistration(b.engine, writer, () => dispatchToolCall(b.engine, 'add_tag', { slug: SLUG, tag: 'launch' },
      { remote: true, config: b.ctx.config, sourceId: 'default', logger: b.ctx.logger,
        auth: { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default', boundSlugPrefixes: ['meetings/'] } }));
    if (answer.isError) throw new Error(JSON.stringify(answer.content));
    expect(held(await entry(b))).toEqual(before);
    expect(await night(b)).toBe(1);
  }), 120_000);

  test('tagged twice, with a night in between that could not run it, it is still read', () => brain(async b => {
    await save(b);
    await tag(b, 'first');
    expect(await night(b)).toBe(0); // the settle window is still open
    await tag(b, 'second');
    await evening(b);
    expect(await night(b)).toBe(1);
  }), 120_000);

  test('tagged after a failed call: the retry keeps its date and its count', () => brain(async b => {
    await save(b);
    await evening(b);
    expect(await night(b, { events: [], failure: 'chat_error' })).toBe(1);
    const before = held(await entry(b));
    expect(before).toMatchObject({ state: 'failed', reason: 'judge_chat_error', attempts: 1 });
    await tag(b);
    expect(held(await entry(b))).toEqual(before);
    expect(await night(b)).toBe(0); // not before its date
    await evening(b);
    expect(await night(b)).toBe(1);
  }), 120_000);

  test('saved while extraction is off for the day, tagged, and turned on again', () => brain(async b => {
    await save(b);
    await evening(b);
    await b.engine.setConfig('auto_chronicle', 'false');
    await tag(b);
    expect(await night(b)).toBe(0);
    await b.engine.setConfig('auto_chronicle', 'true');
    expect(await night(b)).toBe(1);
  }), 120_000);

  test('queued by a capped backfill and tagged: it stays in that backfill, under its cap', () => brain(async b => {
    await save(b);
    await b.engine.executeRaw('DELETE FROM chronicle_page_state');
    await runChronicleBackfill(b.engine, { sourceId: 'default', yes: true, maxUsd: 100, model: 'anthropic:claude-sonnet-4-6' });
    const before = held(await entry(b));
    expect(before).toMatchObject({ state: 'pending', trigger: 'backfill', maxAttempts: 5 });
    expect(before!.campaign).not.toBeNull();
    await tag(b);
    expect(held(await entry(b))).toEqual(before);
  }), 120_000);
});

describe('controls: such a write never queues a page by itself', () => {
  test('a meeting that was read is not read again after a tag', () => brain(async b => {
    await save(b);
    await evening(b);
    expect(await night(b)).toBe(1);
    await tag(b);
    expect(await night(b)).toBe(0);
  }), 120_000);

  test('a later save that must not be read wins over the earlier one still waiting', () => brain(async b => {
    await save(b);
    await b.engine.setConfig('auto_chronicle', 'false');
    await save(b, meeting(`${TEXT}\n\nNot for extraction.`));
    await b.engine.setConfig('auto_chronicle', 'true');
    await tag(b);
    await evening(b);
    expect(await night(b)).toBe(0);
  }), 120_000);

  test('a call that failed for the last time is not started over', () => brain(async b => {
    await save(b);
    await b.engine.executeRaw(`UPDATE chronicle_page_state SET state='failed', reason='judge_parse_failed', attempts=5, next_attempt_at=NULL`);
    await tag(b);
    expect(await night(b)).toBe(0);
  }), 120_000);
});

describe('doctor names the meetings an earlier release dropped', () => {
  const check = async ({ engine }: ManagedBrain) => {
    const checks = await autoChronicleEntry.run({ engine, progress: { heartbeat() {} } } as never);
    if (typeof checks === 'symbol') throw new Error('the auto_chronicle check did not run');
    return checks.find(c => c.name === 'auto_chronicle')!;
  };

  test('counts them with the read-only preview, and is quiet again once they are queued', () => brain(async b => {
    await save(b);
    await tag(b);
    // What the earlier release left: the entry of the saved content replaced, the tagged content without a decision.
    await b.engine.executeRaw(`UPDATE chronicle_page_state SET state='skipped', reason='superseded', next_attempt_at=NULL WHERE content_hash<>$1`, [await liveHash(b)]);
    await b.engine.executeRaw('DELETE FROM chronicle_page_state WHERE content_hash=$1', [await liveHash(b)]);
    expect(await night(b)).toBe(0);
    expect((await entry(b))?.reason).toBe('no_write_decision');

    const named = await check(b);
    expect(named).toMatchObject({ status: 'warn', details: { code: 'no_write_decision', dropped_pages: 1,
      fix: { consent: ['paid'] } } });
    expect(named.message).toContain('1 page(s) saved');
    const { preview_argv: preview } = (named.details as { fix: { preview_argv: string[] } }).fix;
    expect(preview).toContain('--dry-run');
    const since = preview[preview.indexOf('--since') + 1];
    expect((await runChronicleBackfill(b.engine, { since, dryRun: true })).queued).toBe(1);

    await runChronicleBackfill(b.engine, { since, yes: true });
    expect((await check(b)).status).toBe('ok');
  }), 120_000);

  test('says nothing about a page that never had a decision', () => brain(async b => {
    await save(b);
    await b.engine.executeRaw('DELETE FROM chronicle_page_state');
    await b.engine.setConfig('chronicle.activated_at', new Date(Date.now() - 86_400_000).toISOString());
    expect(await night(b)).toBe(0);
    expect((await entry(b))?.reason).toBe('no_write_decision');
    expect((await check(b)).status).toBe('ok');
  }), 120_000);
});
