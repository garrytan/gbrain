import { afterAll, beforeAll, expect, test } from 'bun:test';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { createConnectorFixture, options, json, googleConfig, sourceCheckpoint, withGoogleAccount, settleConnectorWrites } from './helpers/connector-fixture.ts';

/**
 * #10630: more threads share one second than a managed sweep reaches before its deadline (a bulk "remind me" stamps
 * one message on each at the same instant). The floor moves in whole seconds and passes a second only once every
 * thread listed in it settled, and `settled` lived in memory, so every sweep restarted that second with nothing
 * settled, fetched the same first threads again and never moved the floor.
 *
 * Protects: the threads a walk landed below its floor persist with the cursor, so a backfill cut off by its deadline
 * on every sweep still passes the crowded second and finishes; a carried thread whose listed version changed is fetched
 * again; a thread with a later reply is carried by the message the window listed; the carry is gone once the backfill is
 * done. Seams: the real managed Gmail importer with a fake Gmail API,
 * each sweep aborted after a fixed number of thread fetches; PGLite always and Postgres with DATABASE_URL
 * (test/e2e/google-gmail-backfill-crowded-second-10630.test.ts).
 */
const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const b64url = (s: string) => Buffer.from(s, 'utf-8').toString('base64url');
const NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const DAY = 86_400_000;
const CROWDED_MS = NOW_MS - 50 * DAY;
const PER_SWEEP = 60;
const config = { ...googleConfig, g_services: 'gmail', g_history_days: 400 };
type Thread = { tid: string; ms: number; replyMs?: number };
/** 160 threads with a message in one millisecond, plus 5 ordinary older threads below them. */
const THREADS: Thread[] = [
  ...Array.from({ length: 160 }, (_, i) => ({ tid: `17cc0000000c${String(i).padStart(4, '0')}`, ms: CROWDED_MS })),
  ...Array.from({ length: 5 }, (_, i) => ({ tid: `17cc0000000d${String(i).padStart(4, '0')}`, ms: NOW_MS - (60 + i) * DAY })),
];
/** The same, with a later reply on 80 of the crowded threads: more than one sweep fetches, each newer than the floor. */
const REPLIED: Thread[] = THREADS.map((t, i) => i < 80 ? { ...t, replyMs: NOW_MS - DAY - i * 1000 } : t);
type GmailState = { gmail_backfill_done?: boolean; gmail_backfill_floor_ms?: number | null; gmail_floor_settled?: Record<string, Record<string, unknown>> };

/** Fake Gmail whose sweep aborts after `limit` thread fetches; `versions` overrides a thread's crowded message id. */
function gmail(account: string, threads: Thread[], limit: number, abort: AbortController, versions: Map<string, string>) {
  const fetched = new Set<string>();
  const messageId = (t: Thread) => versions.get(t.tid) ?? `18f3f4a9b3d2${t.tid.slice(-5)}`;
  const messages = (t: Thread) => [{ id: messageId(t), ms: t.ms }, ...(t.replyMs ? [{ id: `18f3f4a9b3d3${t.tid.slice(-5)}`, ms: t.replyMs }] : [])];
  const fetcher = async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: account, historyId: '1000' });
    if (u.pathname.endsWith('/users/me/history')) return json({ historyId: '1000', history: [] });
    if (u.pathname.endsWith('/users/me/messages')) {
      const q = u.searchParams.get('q') ?? '';
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? -1);
      const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity);
      const hits = threads.flatMap(t => messages(t).map(m => ({ ...m, threadId: t.tid })))
        .filter(m => Math.floor(m.ms / 1000) > after && Math.floor(m.ms / 1000) < before).sort((a, b) => b.ms - a.ms);
      return json({ messages: hits.map(m => ({ id: m.id, threadId: m.threadId })) });
    }
    const m = u.pathname.match(/\/users\/me\/threads\/([^/]+)$/);
    if (m) {
      fetched.add(m[1]!);
      if (fetched.size >= limit) abort.abort();
      const t = threads.find(x => x.tid === m[1])!;
      return json({ id: t.tid, messages: messages(t).map(msg => ({ id: msg.id, threadId: t.tid, labelIds: [], internalDate: String(msg.ms),
        payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Reminder Example <reminder@example.invalid>' },
          { name: 'To', value: account }, { name: 'Subject', value: `Reminder ${t.tid}` }], body: { data: b64url(`Body ${msg.id}.`) } } })) });
    }
    return json({ error: { message: 'unexpected fixture route' } }, 400);
  };
  return { fetcher: withGoogleAccount(fetcher, account), fetched };
}

async function gmailState(engine: BrainEngine, id: string): Promise<GmailState | undefined> {
  await disposePersistenceConsumer(engine);
  const [row] = await sourceCheckpoint(engine, id) as { completed_keys: { state?: GmailState }[] }[];
  return row?.completed_keys[0]?.state;
}

async function sweep(engine: BrainEngine, f: { id: string; dir: string }, threads: Thread[], versions = new Map<string, string>(), limit = PER_SWEEP) {
  const cfg = parseGoogleSourceConfig(config, f.dir);
  const abort = new AbortController();
  const run = gmail(cfg.account, threads, limit, abort, versions);
  await runGoogleSync(engine, f.id, cfg, { ...options, signal: abort.signal }, run.fetcher).catch(() => undefined);
  await settleConnectorWrites(engine, f.id);
  return run.fetched;
}

test('#10630: a crowded second larger than one sweep, where more than a sweep of its threads have later replies, still finishes', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const seen = new Set<string>();
    const perSweep: number[] = [];
    let state: GmailState | undefined;
    for (let run = 0; run < 10 && state?.gmail_backfill_done !== true; run++) {
      const fetched = await sweep(engine, f, REPLIED);
      for (const tid of fetched) seen.add(tid);
      perSweep.push(fetched.size);
      state = await gmailState(engine, f.id);
    }
    expect(`${engine.kind} ${perSweep.join(',')} done=${state?.gmail_backfill_done}`).toBe(`${engine.kind} ${perSweep.join(',')} done=true`);
    expect(seen).toEqual(new Set(THREADS.map(t => t.tid)));
    expect(state?.gmail_floor_settled?.gmail_backfill_floor_ms).toBeUndefined();
    const [pages] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [f.id]);
    expect(pages!.n).toBe(THREADS.length);
  }
}), 600_000);

test('#10630: a carried thread whose listed version changed is fetched again; unchanged carried threads are not', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const first = await sweep(engine, f, THREADS);
    const carried = Object.keys((await gmailState(engine, f.id))?.gmail_floor_settled?.gmail_backfill_floor_ms ?? {});
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.every(tid => first.has(tid))).toBe(true);
    const changed = carried[0]!;
    const second = await sweep(engine, f, THREADS, new Map([[changed, '18f3f4a9b3d2ffff1']]));
    expect([...second].filter(tid => carried.includes(tid))).toEqual([changed]);
  }
}), 600_000);

test('#10630: a crowded second still finishes when each sweep completes only one batch before its deadline', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const seen = new Set<string>();
    let state: GmailState | undefined;
    for (let run = 0; run < 12 && state?.gmail_backfill_done !== true; run++) {
      for (const tid of await sweep(engine, f, THREADS, new Map(), 40)) seen.add(tid);
      state = await gmailState(engine, f.id);
    }
    expect(`${engine.kind} done=${state?.gmail_backfill_done}`).toBe(`${engine.kind} done=true`);
    expect(seen).toEqual(new Set(THREADS.map(t => t.tid)));
  }
}), 600_000);
