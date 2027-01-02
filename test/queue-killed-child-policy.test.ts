/**
 * A child killed by a reaper (handleTimeouts, handleWallClockTimeouts,
 * handleStalled) applies its on_child_fail policy exactly like a child that
 * fails through failJob: 'fail_parent' (the schema default) fails a
 * waiting-children parent, 'remove_dep' detaches the child, and
 * 'continue' / 'ignore' let the parent wake once no child is left open.
 */

import { test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import type { ChildDoneMessage, ChildFailPolicy } from '../src/core/minions/types.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = new MinionQueue(engine);
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_inbox');
  await engine.executeRaw('DELETE FROM minion_jobs');
});

type Row = { status: string; error_text: string | null; parent_job_id: number | null };

async function row(id: number): Promise<Row> {
  const rows = await engine.executeRaw<Row>(
    `SELECT status, error_text, parent_job_id FROM minion_jobs WHERE id = $1`, [id],
  );
  return rows[0]!;
}

async function inbox(parentId: number): Promise<ChildDoneMessage[]> {
  const rows = await engine.executeRaw<{ payload: unknown }>(
    `SELECT payload FROM minion_inbox WHERE job_id = $1 ORDER BY id`, [parentId],
  );
  return rows.map(r => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as ChildDoneMessage);
}

async function parentWaitingOnChildren(name: string): Promise<number> {
  const parent = await queue.add(name, {});
  await engine.executeRaw(`UPDATE minion_jobs SET status = 'waiting-children' WHERE id = $1`, [parent.id]);
  return parent.id;
}

async function addChild(parentId: number, name: string, policy?: ChildFailPolicy): Promise<number> {
  const opts: Record<string, unknown> = { parent_job_id: parentId, max_stalled: 1 };
  if (policy) opts.on_child_fail = policy;
  const child = await queue.add(name, {}, opts);
  return child.id;
}

async function claim(name: string, token: string): Promise<number> {
  const claimed = await queue.claim(token, 30_000, 'default', [name]);
  expect(claimed).not.toBeNull();
  return claimed!.id;
}

type Reaper = {
  label: string;
  error: string;
  outcome: ChildDoneMessage['outcome'];
  expire: (childId: number) => Promise<void>;
  run: () => Promise<unknown>;
};

const REAPERS: Reaper[] = [
  {
    label: 'handleTimeouts',
    error: 'timeout exceeded',
    outcome: 'timeout',
    expire: async (id) => {
      await engine.executeRaw(
        `UPDATE minion_jobs SET timeout_at = now() - interval '1 second', lock_until = now() + interval '1 minute' WHERE id = $1`, [id],
      );
    },
    run: () => queue.handleTimeouts(),
  },
  {
    label: 'handleWallClockTimeouts',
    error: 'wall-clock timeout exceeded',
    outcome: 'timeout',
    expire: async (id) => {
      await engine.executeRaw(`UPDATE minion_jobs SET started_at = now() - interval '2 hours' WHERE id = $1`, [id]);
    },
    run: () => queue.handleWallClockTimeouts(30_000),
  },
  {
    label: 'handleStalled',
    error: 'max stalled count exceeded',
    outcome: 'dead',
    expire: async (id) => {
      await engine.executeRaw(`UPDATE minion_jobs SET lock_until = now() - interval '30 seconds' WHERE id = $1`, [id]);
    },
    run: () => queue.handleStalled(),
  },
];

for (const reaper of REAPERS) {
  test(`${reaper.label}: a killed fail_parent child (the default) fails its waiting-children parent`, async () => {
    const parentId = await parentWaitingOnChildren('agg');
    const childId = await addChild(parentId, 'kid');
    await claim('kid', 'tok');
    await reaper.expire(childId);
    await reaper.run();

    const parent = await row(parentId);
    expect(parent.status).toBe('failed');
    expect(parent.error_text).toBe(`child job ${childId} failed: ${reaper.error}`);
    const msgs = await inbox(parentId);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.child_id).toBe(childId);
    expect(msgs[0]!.outcome).toBe(reaper.outcome);
    expect(msgs[0]!.error).toBe(reaper.error);
  });

  test(`${reaper.label}: a killed remove_dep child is detached and the parent wakes`, async () => {
    const parentId = await parentWaitingOnChildren('agg');
    const childId = await addChild(parentId, 'kid', 'remove_dep');
    await claim('kid', 'tok');
    await reaper.expire(childId);
    await reaper.run();

    expect((await row(childId)).parent_job_id).toBeNull();
    expect((await row(parentId)).status).toBe('waiting');
    expect(await inbox(parentId)).toHaveLength(1);
  });

  for (const policy of ['continue', 'ignore'] as const) {
    test(`${reaper.label}: a killed ${policy} child wakes the parent`, async () => {
      const parentId = await parentWaitingOnChildren('agg');
      const childId = await addChild(parentId, 'kid', policy);
      await claim('kid', 'tok');
      await reaper.expire(childId);
      await reaper.run();

      const parent = await row(parentId);
      expect(parent.status).toBe('waiting');
      expect(parent.error_text).toBeNull();
      expect((await row(childId)).parent_job_id).toBe(parentId);
    });
  }
}

test('a killed fail_parent child fails the parent even while a sibling is still open (same as failJob)', async () => {
  const parentId = await parentWaitingOnChildren('agg');
  const doomed = await addChild(parentId, 'kid');
  await addChild(parentId, 'sibling');
  await claim('kid', 'tok');
  await REAPERS[0]!.expire(doomed);
  await queue.handleTimeouts();

  const parent = await row(parentId);
  expect(parent.status).toBe('failed');
  expect(parent.error_text).toBe(`child job ${doomed} failed: timeout exceeded`);
});

test('a killed remove_dep child leaves the parent waiting on a still-open sibling', async () => {
  const parentId = await parentWaitingOnChildren('agg');
  const doomed = await addChild(parentId, 'kid', 'remove_dep');
  await addChild(parentId, 'sibling');
  await claim('kid', 'tok');
  await REAPERS[0]!.expire(doomed);
  await queue.handleTimeouts();

  expect((await row(doomed)).parent_job_id).toBeNull();
  expect((await row(parentId)).status).toBe('waiting-children');
});

test('two fail_parent children of one parent killed in one pass: one parent failure, two child_done messages', async () => {
  const parentId = await parentWaitingOnChildren('agg');
  const a = await addChild(parentId, 'kid');
  const b = await addChild(parentId, 'kid');
  await claim('kid', 'tok-a');
  await claim('kid', 'tok-b');
  await REAPERS[0]!.expire(a);
  await REAPERS[0]!.expire(b);
  await queue.handleTimeouts();

  const parent = await row(parentId);
  expect(parent.status).toBe('failed');
  expect([`child job ${a} failed: timeout exceeded`, `child job ${b} failed: timeout exceeded`]).toContain(parent.error_text!);
  expect((await inbox(parentId)).map(m => m.child_id).sort((x, y) => x - y)).toEqual([a, b].sort((x, y) => x - y));
});

test('a parent that is not in waiting-children is left alone by a killed fail_parent child', async () => {
  const parent = await queue.add('agg', {});
  const childId = await addChild(parent.id, 'kid');
  await engine.executeRaw(`UPDATE minion_jobs SET status = 'paused' WHERE id = $1`, [parent.id]);
  await claim('kid', 'tok');
  await REAPERS[0]!.expire(childId);
  await queue.handleTimeouts();

  const after = await row(parent.id);
  expect(after.status).toBe('paused');
  expect(after.error_text).toBeNull();
});
