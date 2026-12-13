/**
 * C1 journal parity: returning a claim that never began to publish (persistence/journal.ts `releaseUnpublishedClaim`,
 * the engine member of the same name) on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a request still `running` under the given token, with no recovery record, goes back to `queued` with
 *    no token and no lease, and the reason as its blocked reason. A charged release (the preparation deadline) counts
 *    one preparation attempt and keeps the claim phase; an uncharged one keeps the count and clears the phase. A wrong
 *    token, no token, or a request already queued changes nothing, and the member answers nothing (void) either way.
 *    An id or token that is not a uuid refuses with 22P02 and master's message, the id before the token, even when the
 *    token is null; inside a transaction the refusal aborts it, so an earlier release in it is undone.
 *  - Regression: on a Rust brain the member refused (persistence_journal), so the consumer's preparation-deadline
 *    release failed, the overrun request stayed `running`, and no next claim could end it.
 *  - Shadow: master's journal already calls this member through the follow wrapper, and master's write map lists it as
 *    an unmapped write, so master's shadow publishes `invalid unmapped_write:releaseUnpublishedClaim`. Every arm keeps
 *    that follower effect.
 *  - Why existing coverage misses it: c1-journal-remember.test.ts pinned the refusal as a gap outside its tally, and
 *    the journal statement tests read the SQL text only.
 *  - Seam: none. Real engines and real claims (stampWriteClaim). Tokens are labelled; times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { releaseUnpublishedClaim } from '../../src/core/persistence/journal.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { admitWrite, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { followerEffect } from './shadow-follower-effect.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'e0000000-0000-4000-8000-0000000000f1';
const HOST = 'e0000000-0000-4000-8000-0000000000f2';
const TOKEN = 'e3000000-0000-4000-8000-0000000000a1';
const OTHER_TOKEN = 'e3000000-0000-4000-8000-0000000000a2';

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

const requestId = (n: number) => `e3100000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Admits one put from WRITER and claims it under `token` with a recorded phase. */
async function claimed(engine: BrainEngine, worktree: string, n: number, token = TOKEN): Promise<string> {
  const id = await admitWrite(engine, WRITER, worktree, requestId(n), 'put', { kind: 'put' });
  await engine.stampWriteClaim(id, token, 60_000, JSON.stringify({ phase: 'preparing', token }));
  return id;
}

/** The claim fields a release changes, with the tokens labelled and the counts as numbers. */
async function claim(engine: BrainEngine, id: string) {
  const row = await engine.readWriteRequestById(id) as WriteRequest | null;
  if (!row) return null;
  const token = row.execution_token === TOKEN ? '<token>' : row.execution_token === OTHER_TOKEN ? '<other>' : row.execution_token;
  const phase = row.claim_phase == null ? null : (typeof row.claim_phase === 'string' ? JSON.parse(row.claim_phase) : row.claim_phase) as { phase?: unknown };
  return { state: row.state, token, lease: row.claim_expires_at !== null, blocked_reason: row.blocked_reason,
    attempts: Number(row.preparation_attempts ?? 0), phase: phase?.phase ?? null };
}

/** The error code and message a call ends with. */
const failure = (e: unknown) => `${(e as { code?: string }).code ?? 'no code'}: ${(e as Error).message ?? ''}`;

describe('engine parity: C1 journal claim release', () => {
  parityTest('a claim goes back to queued under its token, charged or not; a wrong, missing or stale token changes nothing', {
    methods: ['releaseUnpublishedClaim', 'stampWriteClaim', 'readWriteRequestById'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    const worktree = await seedWorktree(engine, HOST);
    const charged = await claimed(engine, worktree, 1);
    const uncharged = await claimed(engine, worktree, 2);
    const other = await claimed(engine, worktree, 3, OTHER_TOKEN);
    const answers: Record<string, unknown> = {};
    const step = async (name: string, run: () => Promise<unknown>, ids: string[]) => {
      const returned = await run();
      answers[name] = { returned: returned === undefined ? 'undefined' : returned, rows: await Promise.all(ids.map(id => claim(engine, id))) };
    };
    // A token that is not the claim's, and no token at all, change nothing.
    await step('wrong token', () => engine.releaseUnpublishedClaim({ id: other, token: TOKEN, reason: 'claim_lost', charge: false }), [other]);
    await step('no token', () => engine.releaseUnpublishedClaim({ id: other, token: null, reason: 'claim_lost', charge: true }), [other]);
    // The preparation deadline: the journal's release, charged, as the consumer sends it.
    const deadlineRow = (await engine.readWriteRequestById(charged))!;
    await step('preparation deadline (charged)', () => releaseUnpublishedClaim(engine, deadlineRow, 'preparation_deadline', { charge: true }), [charged]);
    await step('database contention (uncharged)', () => engine.releaseUnpublishedClaim({ id: uncharged, token: TOKEN, reason: 'database_contention', charge: false }), [uncharged]);
    // The same token again: the request is queued now, so a second release changes nothing.
    await step('stale token (charged)', () => engine.releaseUnpublishedClaim({ id: charged, token: TOKEN, reason: 'claim_lost', charge: true }), [charged]);
    await step('the other claim, its own token', () => engine.releaseUnpublishedClaim({ id: other, token: OTHER_TOKEN, reason: 'writer_busy', charge: false }), [other]);
    expect(answers).toEqual({
      'wrong token': { returned: 'undefined', rows: [{ state: 'running', token: '<other>', lease: true, blocked_reason: null, attempts: 0, phase: 'preparing' }] },
      'no token': { returned: 'undefined', rows: [{ state: 'running', token: '<other>', lease: true, blocked_reason: null, attempts: 0, phase: 'preparing' }] },
      'preparation deadline (charged)': { returned: 'undefined', rows: [{ state: 'queued', token: null, lease: false, blocked_reason: 'preparation_deadline', attempts: 1, phase: 'preparing' }] },
      'database contention (uncharged)': { returned: 'undefined', rows: [{ state: 'queued', token: null, lease: false, blocked_reason: 'database_contention', attempts: 0, phase: null }] },
      'stale token (charged)': { returned: 'undefined', rows: [{ state: 'queued', token: null, lease: false, blocked_reason: 'preparation_deadline', attempts: 1, phase: 'preparing' }] },
      'the other claim, its own token': { returned: 'undefined', rows: [{ state: 'queued', token: null, lease: false, blocked_reason: 'writer_busy', attempts: 0, phase: null }] },
    });
    return answers;
  }));

  parityTest('an id or token that is not a uuid refuses as master does, and inside a transaction undoes the release before it', {
    methods: ['releaseUnpublishedClaim', 'stampWriteClaim', 'readWriteRequestById', 'transaction'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    const worktree = await seedWorktree(engine, HOST);
    const first = await claimed(engine, worktree, 11);
    const second = await claimed(engine, worktree, 12);
    const refusals: Record<string, string> = {};
    const refuse = async (name: string, run: () => Promise<unknown>) => {
      refusals[name] = await run().then(() => 'no refusal', failure);
    };
    await refuse('bad id', () => engine.releaseUnpublishedClaim({ id: 'not-a-uuid', token: TOKEN, reason: 'claim_lost', charge: false }));
    await refuse('bad id, no token', () => engine.releaseUnpublishedClaim({ id: 'not-a-uuid', token: null, reason: 'claim_lost', charge: false }));
    await refuse('bad token', () => engine.releaseUnpublishedClaim({ id: first, token: 'nope', reason: 'claim_lost', charge: false }));
    await refuse('bad id and token', () => engine.releaseUnpublishedClaim({ id: 'bad-id', token: 'bad-token', reason: 'claim_lost', charge: false }));
    await refuse('in a transaction', () => engine.transaction(async tx => {
      await tx.releaseUnpublishedClaim({ id: first, token: TOKEN, reason: 'revision_changed_repreparing', charge: false });
      await tx.releaseUnpublishedClaim({ id: 'not-a-uuid', token: TOKEN, reason: 'claim_lost', charge: false });
    }));
    const rows = { first: await claim(engine, first), second: await claim(engine, second) };
    const running = { state: 'running', token: '<token>', lease: true, blocked_reason: null, attempts: 0, phase: 'preparing' };
    expect({ refusals, rows } as unknown).toEqual({
      refusals: {
        'bad id': '22P02: invalid input syntax for type uuid: "not-a-uuid"',
        'bad id, no token': '22P02: invalid input syntax for type uuid: "not-a-uuid"',
        'bad token': '22P02: invalid input syntax for type uuid: "nope"',
        'bad id and token': '22P02: invalid input syntax for type uuid: "bad-id"',
        'in a transaction': '22P02: invalid input syntax for type uuid: "not-a-uuid"',
      },
      rows: { first: running, second: running },
    });
    return { refusals, rows };
  }));

  parityTest('the shadow follows a release as master\'s shadow does: an unmapped write that clears the follower\'s reads', {
    methods: ['releaseUnpublishedClaim', 'stampWriteClaim'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    // Master's journal calls this member through the wrapper, and master's write map lists it as an unmapped write.
    const master: Array<{ items: Invalidation[] }> = [{ items: [{ kind: 'invalid', reason: 'unmapped_write:releaseUnpublishedClaim' }] }];
    const worktree = await seedWorktree(engine, HOST);
    const id = await claimed(engine, worktree, 21);
    const batches: Array<{ items: Invalidation[] }> = [];
    const shadowed = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => { batches.push(b); } } } } as never) as BrainEngine;
    await shadowed.releaseUnpublishedClaim({ id, token: TOKEN, reason: 'preparation_deadline', charge: true });
    await shadowed.releaseUnpublishedClaim({ id, token: TOKEN, reason: 'claim_lost', charge: false });
    await new Promise(resolve => setImmediate(resolve));
    const plans = { journalFollowed: ['persistence_requests', 'pages'], pagesOnly: ['pages'] };
    const answers = { batches: batches.map(b => b.items), effect: await followerEffect(batches, plans), masterEffect: await followerEffect([...master, ...master], plans) };
    expect(answers.batches).toEqual([...master, ...master].map(b => b.items));
    expect(answers.effect).toEqual(answers.masterEffect);
    // Master's effect: each release sends an invalid watermark (the child clears its reads), and is lost after close.
    for (const plan of Object.values(answers.effect) as Array<{ open: { sent: Array<{ reason?: string }> }; lostAfterClose: string[] }>) {
      expect(plan.open.sent.map(line => line.reason)).toEqual(['invalid:unmapped_write:releaseUnpublishedClaim', 'invalid:unmapped_write:releaseUnpublishedClaim']);
      expect(plan.lostAfterClose).toEqual(['published_after_close', 'published_after_close']);
    }
    return answers;
  }));
});

// Every case compares on the Rust arm.
test('the Rust arm compares every claim release case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-release.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
