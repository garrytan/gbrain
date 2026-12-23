/**
 * The order in which accepted captures reach their pages on PGLite (#13296).
 *
 * Value: protects=the newest text of a page: an older capture never lands on top of a newer capture or a newer edit;
 * fails_when=a capture whose process died runs after a later one for the same page, or a capture left from before an
 * upgrade replaces what the user wrote since; why_new=serve-http-ingest-pglite.serial.test.ts covers different pages only;
 * seam=createCaptureDrain with the real handler on a real PGLite brain; no_claim=what POST /ingest accepts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createCaptureDrain, type CaptureDrain } from '../src/core/minions/capture-drain.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;
let drain: CaptureDrain | null = null;
let lines: string[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  for (const sql of ['DELETE FROM minion_jobs', 'DELETE FROM pages']) await engine.executeRaw(sql);
  lines = [];
});
afterEach(async () => { await drain?.stop(); drain = null; });

const accept = (slug: string, text: string, to = queue) => to.add('ingest_capture', { slug, sourceId: 'default', event: {
  source_id: 'daemon', source_kind: 'cron', source_uri: 'test://capture', received_at: new Date().toISOString(), content_type: 'text/markdown',
  content: text, content_hash: createHash('sha256').update(text).digest('hex') } }, { idempotency_key: `capture:${slug}:${text}` });
const start = (retryMs?: number) => { drain = createCaptureDrain(engine, l => lines.push(l), retryMs)!; drain.kick(); return drain; };
const write = (slug: string, body: string) => engine.putPage(slug, { type: 'note', title: 'Plan', compiled_truth: body, timeline: '', frontmatter: {} } as never, { sourceId: 'default' });
const text = async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))?.compiled_truth.trim();
async function until(done: () => Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 20_000; Date.now() < end && !await done();) await Bun.sleep(100);
}
const finished = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE status <> 'completed'"))[0]!.n === 0;

describe('captures for one page', () => {
  test('are written in the order they were accepted, also when serve died on the first', async () => {
    await withEnv({ GBRAIN_MINION_STALL_RECLAIM_GRACE_MS: '0' }, async () => {
      await accept('notes/plan', 'first version');
      expect(await queue.claim('gone', 1_500, 'default', ['ingest_capture'])).not.toBeNull();
      await accept('notes/plan', 'second version');
      await accept('notes/other', 'another page');
      await start().idle();
      expect(await text('notes/other')).toBe('another page');
      expect(await text('notes/plan')).toBeUndefined();
      await until(finished);
      expect(await text('notes/plan')).toBe('second version');
    });
  }, 60_000);

  test('left from before do not replace what the user wrote since; they become a page next to it', async () => {
    const left = await accept('notes/plan', 'captured weeks ago');
    await engine.executeRaw("UPDATE minion_jobs SET created_at = now() - interval '20 days'");
    await write('notes/plan', 'what I wrote since');
    await accept('notes/new', 'nothing in the way');
    await start().idle();
    expect(await text('notes/plan')).toBe('what I wrote since');
    const [saved] = await engine.executeRaw<{ slug: string; compiled_truth: string }>("SELECT slug, compiled_truth FROM pages WHERE slug LIKE 'notes/plan-capture-%'");
    expect(saved!.slug).toEndWith(`-${left.id}`);
    expect(saved!.compiled_truth.trim()).toBe('captured weeks ago');
    expect(lines.join('\n')).toContain(saved!.slug);
    expect(await text('notes/new')).toBe('nothing in the way');
  }, 60_000);

  test.each([
    ['one of two', async () => { await accept('notes/plan', 'the later one from weeks ago'); }],
    ['one that was started and put back unwritten', async () => {
      const job = (await queue.claim('gone', 60_000, 'default', ['ingest_capture']))!;
      await queue.deferJob(job.id, 'gone', 'deferred: serve stopped', 0);
    }],
  ])('left from before do not replace it either when it is %s', async (which, before) => {
    await accept('notes/plan', `left from weeks ago: ${which}`);
    await before();
    await write('notes/plan', 'what I wrote since');
    await start().idle();
    expect(await finished()).toBe(true);
    expect(await text('notes/plan')).toBe('what I wrote since');
    const saved = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE 'notes/plan-capture-%'");
    expect(saved).toHaveLength((await engine.executeRaw('SELECT 1 FROM minion_jobs')).length);
    for (const { slug } of saved) expect(lines.join('\n')).toContain(slug);
  }, 60_000);

  test('left from before take a free name next to the page, never one that is in use', async () => {
    const left = await accept('notes/plan', 'left from a month ago');
    await write('notes/plan', 'what I wrote since');
    const taken = `notes/plan-capture-${new Date().toISOString().slice(0, 10)}-${left.id}`;
    await write(taken, 'something else of mine');
    await start().idle();
    expect(await text('notes/plan')).toBe('what I wrote since');
    expect(await text(taken)).toBe('something else of mine');
    expect(await text(`${taken}-2`)).toBe('left from a month ago');
  }, 60_000);

  /** The page another writer creates between the look for a free name and the write. */
  async function takesTheNameFirst(brain: PGLiteEngine, put: (slug: string, body: string) => Promise<unknown>): Promise<void> {
    const jobsOf = new MinionQueue(brain);
    const left = await accept('notes/plan', 'left from two months ago', jobsOf);
    await put('notes/plan', 'what I wrote since');
    const name = `notes/plan-capture-${new Date().toISOString().slice(0, 10)}-${left.id}`;
    const executeRaw = brain.executeRaw;
    let taken = false;
    brain.executeRaw = (async function (this: PGLiteEngine, ...args: Parameters<PGLiteEngine['executeRaw']>) {
      const rows = await executeRaw.apply(this, args);
      if (!taken && args[0].includes('starts_with(slug')) { taken = true; await put(name, 'just written by me'); }
      return rows;
    }) as typeof brain.executeRaw;
    drain = createCaptureDrain(brain, l => lines.push(l))!;
    try {
      drain.kick();
      await until(async () => ['completed', 'dead'].includes((await jobsOf.getJob(left.id))!.status));
    } finally { brain.executeRaw = executeRaw; await drain.stop(); }
    expect(taken).toBe(true);
    expect((await jobsOf.getJob(left.id))!.status).toBe('completed');
    for (const [slug, body] of [['notes/plan', 'what I wrote since'], [name, 'just written by me'], [`${name}-2`, 'left from two months ago']] as const) {
      expect((await brain.getPage(slug, { sourceId: 'default' }))?.compiled_truth).toContain(body);
    }
  }
  test('left from before do not replace a page that takes the free name first', () => takesTheNameFirst(engine, write), 60_000);
  test('the same on a managed brain', () => managedBrain(({ engine: brain, ctx }) => takesTheNameFirst(brain as PGLiteEngine,
    (slug, body) => submitPageMutation(ctx, { operation: 'put_page', params: { slug, content: `# Plan\n\n${body}` } }))), 120_000);

  test('left from before are saved next to the page once, also when serve dies before it recorded that', async () => {
    await managedBrain(async (brain) => {
      const jobsOf = new MinionQueue(brain.engine);
      const left = await accept('notes/plan', 'left from before', jobsOf);
      await submitPageMutation(brain.ctx, { operation: 'put_page', params: { slug: 'notes/plan', content: '# Plan\n\nwhat I wrote since' } });
      const pass = async () => { drain = createCaptureDrain(brain.engine, l => lines.push(l))!; drain.kick(); await drain.idle(); await drain.stop(); };
      const saved = () => brain.engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE 'notes/plan-%' ORDER BY slug");
      await pass();
      const name = `notes/plan-capture-${new Date().toISOString().slice(0, 10)}-${left.id}`;
      expect(await saved()).toEqual([{ slug: name }]);
      await brain.engine.executeRaw('DELETE FROM ingest_applied_captures');
      await brain.engine.executeRaw("UPDATE minion_jobs SET status = 'waiting', result = NULL, finished_at = NULL, started_at = NULL WHERE id = $1", [left.id]);
      await pass();
      expect(await saved()).toEqual([{ slug: name }]);
      expect((await jobsOf.getJob(left.id))).toMatchObject({ status: 'completed', result: { slug: name } });
      expect((await brain.engine.getPage('notes/plan', { sourceId: 'default' }))?.compiled_truth).toContain('what I wrote since');
    });
  }, 120_000);

  /** Two captures left from before, and the user's edit at `moment`: right after the first one's page is written, or right after the page is looked at for the second one. */
  async function editsInBetween(brain: PGLiteEngine, put: (body: string) => Promise<unknown>, moment: RegExp, which: string): Promise<void> {
    const jobsOf = new MinionQueue(brain);
    const jobs = [await accept('notes/plan', `first left from before: ${which}`, jobsOf), await accept('notes/plan', `second left from before: ${which}`, jobsOf)];
    await brain.executeRaw("UPDATE minion_jobs SET created_at = created_at - interval '1 hour'");
    const looks = moment.test('knowledge_revision::text AS revision, CASE');
    const executeRaw = brain.executeRaw;
    let seen = 0;
    brain.executeRaw = (async function (this: PGLiteEngine, ...args: Parameters<PGLiteEngine['executeRaw']>) {
      const now = moment.test(args[0]) && ++seen === (looks ? 2 : 1);
      if (now && !looks) await put('what I wrote in between');
      const rows = await executeRaw.apply(this, args);
      if (now && looks) await put('what I wrote in between');
      return rows;
    }) as typeof brain.executeRaw;
    drain = createCaptureDrain(brain, l => lines.push(l))!;
    try {
      drain.kick();
      await until(async () => (await Promise.all(jobs.map(j => jobsOf.getJob(j.id)))).every(j => ['completed', 'dead'].includes(j!.status)));
    } finally { brain.executeRaw = executeRaw; await drain.stop(); }
    expect(seen).toBeGreaterThan(0);
    for (const j of jobs) expect((await jobsOf.getJob(j.id))!.status).toBe('completed');
    expect((await brain.getPage('notes/plan', { sourceId: 'default' }))?.compiled_truth).toContain('what I wrote in between');
    const [saved] = await brain.executeRaw<{ slug: string; compiled_truth: string }>("SELECT slug, compiled_truth FROM pages WHERE slug LIKE 'notes/plan-capture-%'");
    expect(saved!.slug).toEndWith(`-${jobs[1]!.id}`);
    expect(saved!.compiled_truth).toContain('second left from before');
  }
  const RECORDED = /^\s*INSERT INTO ingest_applied_captures[\s\S]*DO UPDATE/;
  const RECORDED_MANAGED = /^\s*INSERT INTO ingest_applied_captures/;
  const LOOKED = /knowledge_revision::text AS revision, CASE/;
  test.each([['before the first one is marked as done', RECORDED], ['after the page was looked at', LOOKED]] as const)(
    'left from before do not replace an edit made %s', (which, moment) => editsInBetween(engine, body => write('notes/plan', body), moment, which), 60_000);
  test.each([['before the first one is marked as done', RECORDED_MANAGED], ['after the page was looked at', LOOKED]] as const)(
    'the same on a managed brain: an edit made %s', (which, moment) => managedBrain(async ({ engine: brain, ctx }) => {
      const put = async (body: string) => submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/plan', content: `# Plan\n\n${body}`,
        expected_revision: (await brain.readPageSnapshot('notes/plan', { sourceId: 'default' }))!.revision } });
      await editsInBetween(brain as PGLiteEngine, put, moment, which);
    }), 120_000);

  test('left from before do not bring back a page the user deleted since', async () => {
    await write('notes/plan', 'an old plan');
    const left = await accept('notes/plan', 'left from before the page was deleted');
    await engine.softDeletePage('notes/plan', { sourceId: 'default' });
    await start().idle();
    expect(await finished()).toBe(true);
    expect(await text('notes/plan')).toBeUndefined();
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE deleted_at IS NULL")).map(r => r.slug)).toEqual([`notes/plan-capture-${new Date().toISOString().slice(0, 10)}-${left.id}`]);
  }, 60_000);

  test('left from before do not replace an edit or bring back a page deleted in the same millisecond', async () => {
    for (const at of ['updated_at', 'deleted_at']) {
      await accept(`notes/${at}`, `left from before: ${at}`);
      await write(`notes/${at}`, 'what I wrote since');
      await engine.executeRaw(`UPDATE pages SET ${at} = j.created_at FROM minion_jobs j WHERE pages.slug = $1 AND j.data->>'slug' = $1`, [`notes/${at}`]);
    }
    await start().idle();
    const live = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug");
    expect(live.map(r => r.slug.replace(/-capture-.*/, '-capture'))).toEqual(['notes/deleted_at-capture', 'notes/updated_at', 'notes/updated_at-capture']);
    expect(await text('notes/updated_at')).toBe('what I wrote since');
  }, 60_000);

  test('left from before still replace an earlier capture of the same page', async () => {
    await accept('notes/plan', 'earlier capture');
    await accept('notes/plan', 'later capture');
    await start().idle();
    expect(await text('notes/plan')).toBe('later capture');
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE slug LIKE 'notes/plan-%'")).toEqual([]);
  }, 60_000);
  test('the same on a managed brain: a later capture replaces the earlier one', () => managedBrain(async ({ engine: brain }) => {
    for (const body of ['earlier managed capture', 'later managed capture']) await accept('notes/plan', body, new MinionQueue(brain));
    drain = createCaptureDrain(brain, l => lines.push(l))!;
    drain.kick();
    await drain.idle();
    await drain.stop();
    expect((await brain.getPage('notes/plan', { sourceId: 'default' }))?.compiled_truth).toContain('later managed capture');
    expect(await brain.executeRaw("SELECT slug FROM pages WHERE slug LIKE 'notes/plan-%'")).toEqual([]);
  }), 120_000);
});

test('a pass that failed runs again by itself', async () => {
  await accept('notes/plan', 'text');
  const executeRaw = engine.executeRaw;
  let fail = true;
  engine.executeRaw = (async function (this: PGLiteEngine, ...args: Parameters<PGLiteEngine['executeRaw']>) {
    if (fail && args[0].includes("status = 'delayed' AND delay_until")) { fail = false; throw new Error('the database was busy'); }
    return executeRaw.apply(this, args);
  }) as typeof engine.executeRaw;
  try {
    await start(200).idle();
    expect(lines.join('\n')).toContain('the database was busy');
    await until(finished);
    expect(await text('notes/plan')).toBe('text');
  } finally { engine.executeRaw = executeRaw; }
}, 60_000);

test('a capture that the facts drain puts back to waiting after the last look is written by itself', async () => {
  const job = await accept('notes/plan', 'put back by the facts drain');
  await engine.executeRaw("UPDATE minion_jobs SET status = 'delayed', delay_until = now() + interval '1 hour' WHERE id = $1", [job.id]);
  const executeRaw = engine.executeRaw;
  let promoted = 0;
  engine.executeRaw = (async function (this: PGLiteEngine, ...args: Parameters<PGLiteEngine['executeRaw']>) {
    if (promoted === 0 && args[0].includes('min(CASE') && args[0].includes("name = 'ingest_capture'")) {
      promoted = 1;
      await executeRaw.call(this, "UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE id = $1", [job.id]);
      promoted += (await queue.promoteDelayed()).length;
    }
    return executeRaw.apply(this, args);
  }) as typeof engine.executeRaw;
  try {
    await start(200).idle();
    expect(promoted).toBe(2);
    await until(finished);
    expect(await text('notes/plan')).toBe('put back by the facts drain');
  } finally { engine.executeRaw = executeRaw; }
}, 60_000);
