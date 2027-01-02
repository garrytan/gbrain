/**
 * #13791: a parent card whose hand-off to the parent's program failed is
 * handed over again until it is taken, cancelled or expired; a safety alert
 * never expires while it waits (#14040). A slow program
 * gets the card once, a hung one never holds up a safety alert, and an alert
 * that never arrived shows in `gbrain doctor`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRelayParentCardsCheck } from '../src/commands/doctor/checks/relay-parent-cards.ts';
import { OpenClawAdapter } from '../src/relay/harness/openclaw-adapter.ts';
import { createStoreBackedTransport, RelayListener, type RelayListenerOptions } from '../src/relay/listener.ts';
import { RELAY_MAX_ACTIVE_MESSAGES_PER_CHILD } from '../src/relay/store-sqlite-messages.ts';
import { openSqliteRelayStore, type SqliteRelayStore } from '../src/relay/store-sqlite.ts';
import type { RelayAnyIntentName } from '../src/relay/types.ts';

const MINUTE = 60_000;
const RETRY_AFTER = 4 * MINUTE;

let workDir: string;
let ghomeDir: string;
let dbPath: string;
let callsLog: string;
let store: SqliteRelayStore;
let listeners: RelayListener[];
let seq = 0;
const t0 = Math.floor(Date.now() / 1000) * 1000;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-retry-'));
  chmodSync(workDir, 0o700);
  ghomeDir = join(workDir, 'ghome');
  mkdirSync(ghomeDir, { mode: 0o700 });
  mkdirSync(join(workDir, 'relay'), { mode: 0o700 });
  dbPath = join(workDir, 'relay', 'relay.sqlite');
  callsLog = join(workDir, 'calls.log');
  store = openSqliteRelayStore(dbPath);
  listeners = [];
});

afterEach(async () => {
  for (const listener of listeners) await listener.stop();
  store.close();
  rmSync(workDir, { recursive: true, force: true });
});

/** A synthetic parent program: logs the card it was given, then runs `body` (`$1` is the card file). */
function program(body: string): string {
  const path = join(workDir, 'parent-program.sh');
  writeFileSync(path, `#!/bin/sh\nshift 3\necho "$1" >> '${callsLog}'\n${body}\n`, { mode: 0o700 });
  return path;
}

const calls = (): string[] => (existsSync(callsLog) ? readFileSync(callsLog, 'utf8').trim().split('\n') : []);

function send(intent: RelayAnyIntentName, payload: Record<string, unknown>, opts: { at?: number; ttl?: number } = {}): { id: string; op: string } {
  seq++;
  const token = store.mintToken({ device_id: `tablet-${seq}`, child_id: 'child-a', role: 'kid_agent' });
  const created = store.createMessage(
    {
      principal: store.authenticateToken(token.token, opts.at ?? t0)!,
      kind: 'workflow',
      intent,
      payload,
      text: null,
      idempotency_key: `retry-${seq}`,
      request_hash: `h-${seq}`,
      ttl_seconds: opts.ttl ?? 7 * 24 * 3600,
    },
    opts.at ?? t0,
  );
  if (created.kind !== 'created') throw new Error(created.kind);
  return { id: created.output.message_id, op: created.op_id };
}

const alert = (opts?: { at?: number; ttl?: number }) =>
  send('bobochang.crisis.alert.v1', { flag_code: 'emergency_help', occurred_at: new Date(t0).toISOString() }, opts);
const chore = (opts?: { at?: number; ttl?: number }) =>
  send('bobochang.chore.checkin.v1', { rule_id: 'tidy-room', local_date: '2026-12-22', evidence_kind: 'self_report' }, opts);
const video = (risk: 'low' | 'medium') =>
  send('bobochang.youtube.video_permission.v1', {
    request_id: risk === 'low' ? '01940000-0000-7000-8000-000000000021' : '01940000-0000-7000-8000-000000000022',
    video_id: 'abcdefghijk',
    video_title: 'How Volcanoes Work',
    channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
    channel_title: 'example-channel',
    duration_seconds: 620,
    thumbnail_url: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg',
    explanation_mode: 'written',
    explanation_text: 'I want to watch this video because we are learning about volcanoes in science class.',
    intelligibility_score: 0.88,
    safety_scan: { risk_level: risk, profanity_count: 0, profanity_per_minute: 0, flags: [] },
    allow_ai_instant_decision: true,
  });

const statusOf = (id: string, at = t0): string | undefined => store.getMessageForChild('child-a', id, at)?.status;

function listen(bin: string, opts: Partial<RelayListenerOptions> & { hangLimitMs?: number } = {}): RelayListener {
  const { hangLimitMs, ...rest } = opts;
  const adapter = new OpenClawAdapter({ ghomeDir, openclawBin: bin, hangLimitMs });
  const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter, ...rest });
  listeners.push(listener);
  return listener;
}

const FAIL_ONCE = `if [ ! -e "$1.seen" ]; then touch "$1.seen"; echo 'gateway restarting' >&2; exit 1; fi`;

describe('a missed hand-off is tried again', () => {
  for (const [name, create] of [
    ['a safety alert', alert],
    ['a chore check-in', chore],
    ['a video that needs the parent', () => video('medium')],
  ] as const) {
    test(`${name} arrives on the second try after the program failed once`, async () => {
      const message = create();
      const logs: string[] = [];
      const listener = listen(program(FAIL_ONCE), { onLog: (line) => logs.push(line) });
      await listener.register();

      expect(await listener.runOnce(t0)).toMatchObject({ pulled: 1, triaged: 0, failed: 1 });
      expect(statusOf(message.id)).toBe('dispatched');
      expect(logs.join('\n')).toContain('gateway restarting');

      expect(await listener.runOnce(t0 + RETRY_AFTER)).toMatchObject({ pulled: 1, triaged: 1, failed: 0 });
      expect(statusOf(message.id)).toBe('awaiting_parent');
      expect(calls()).toHaveLength(2);

      expect((await listener.runOnce(t0 + 2 * RETRY_AFTER)).pulled).toBe(0);
    });
  }

  test('a missed card is retried within about a minute, not after the longer hand-off lease', async () => {
    alert();
    const listener = listen(program(FAIL_ONCE));
    await listener.register();
    await listener.runOnce(t0);
    expect((await listener.runOnce(t0 + 75_000)).triaged).toBe(1);
  });

  test('a card taken the first time is handed over once', async () => {
    const message = alert();
    const listener = listen(program('exit 0'));
    await listener.register();
    expect((await listener.runOnce(t0)).triaged).toBe(1);
    await listener.runOnce(t0 + RETRY_AFTER);
    expect(statusOf(message.id)).toBe('awaiting_parent');
    expect(calls()).toHaveLength(1);
  });

  test('a card the adapter refuses outright still fails, and an instant approval without its record is still refused', async () => {
    const refused = chore();
    const refusing = new OpenClawAdapter({ ghomeDir });
    refusing.submitTriageCard = async () => ({ accepted: false, detail: 'invalid_op_id' });
    const first = new RelayListener({ transport: createStoreBackedTransport(store), adapter: refusing });
    await first.register();
    await first.runOnce(t0);
    expect(statusOf(refused.id)).toBe('failed');

    const lowRisk = video('low');
    const second = listen(program('exit 1'));
    await second.register();
    await second.runOnce(t0);
    expect(calls()).toHaveLength(1);
    expect(statusOf(lowRisk.id)).toBe('failed');
  });

  test('cancelling or expiry ends the retries', async () => {
    const cancelled = alert();
    const expiring = chore({ ttl: 30 });
    const listener = listen(program('exit 1'));
    await listener.register();
    await listener.runOnce(t0);
    expect(calls()).toHaveLength(2);

    store.cancelMessage({ child_id: 'child-a', message_id: cancelled.id, nowMs: t0 + 1000 });
    expect((await listener.runOnce(t0 + RETRY_AFTER)).pulled).toBe(0);
    expect(statusOf(cancelled.id, t0 + RETRY_AFTER)).toBe('cancelled');
    expect(statusOf(expiring.id, t0 + RETRY_AFTER)).toBe('expired');
    expect(calls()).toHaveLength(2);
  });
});

describe('slow and hung programs', () => {
  test('a slow program gets the card once and its late success counts', async () => {
    const message = alert();
    const listener = listen(program('sleep 0.6'), { handoffWaitMs: 50 });
    await listener.register();
    const tick = await listener.runOnce(t0);
    expect(tick).toMatchObject({ triaged: 0, failed: 0 });
    expect(statusOf(message.id)).toBe('dispatched');

    expect((await listener.runOnce(t0 + 61_000)).pulled).toBe(0);
    // The lease ran out while the program was still working (the machine slept).
    await listener.runOnce(t0 + RETRY_AFTER);
    await listener.settleHandoffs();

    expect(tick.triaged).toBe(1);
    expect(statusOf(message.id)).toBe('awaiting_parent');
    expect(calls()).toHaveLength(1);
  });

  test('a hung program is stopped with everything it started, and the card is tried again', async () => {
    const message = alert();
    const late = join(workDir, 'late');
    const bin = program(`if [ ! -e "$1.seen" ]; then touch "$1.seen"; (sleep 1; touch '${late}') & wait; fi`);
    const listener = listen(bin, { hangLimitMs: 300, handoffWaitMs: 50 });
    await listener.register();
    await listener.runOnce(t0);
    await listener.settleHandoffs();
    expect(statusOf(message.id)).toBe('dispatched');
    await Bun.sleep(1200);
    expect(existsSync(late)).toBe(false);

    await listener.runOnce(t0 + RETRY_AFTER);
    await listener.settleHandoffs();
    expect(statusOf(message.id)).toBe('awaiting_parent');
  });

  test('a safety alert overtakes a queue of cards whose program hangs', async () => {
    const now = Date.now();
    const chores = Array.from({ length: 12 }, (_, i) => chore({ at: now - 5000 + i }));
    const bin = program(`case "$(cat "$1")" in *crisis.alert*) exit 0;; esac; exec sleep 30`);
    const listener = listen(bin, { handoffWaitMs: 50, pollIntervalMs: 50 });
    const running = listener.start();
    const until = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!done() && Date.now() < deadline) await Bun.sleep(20);
      expect(done()).toBe(true);
    };
    await until(() => calls().length >= 4);
    const message = alert({ at: Date.now() });
    await until(() => statusOf(message.id, Date.now()) === 'awaiting_parent');

    const ordinary = calls().filter((file) => !file.includes(message.op));
    expect(ordinary).toHaveLength(4);
    expect(chores.every((c) => statusOf(c.id, Date.now()) !== 'failed')).toBe(true);

    void running;
    const adapter = (listener as unknown as { adapter: OpenClawAdapter }).adapter;
    await adapter.close();
  });

  test('safety alerts that stay stuck hold up neither other requests nor a new alert, and are all tried', async () => {
    const start = Date.now();
    const stuck = Array.from({ length: 60 }, (_, i) => alert({ at: start - 60_000 + i }));
    const bin = program(`case "$(cat "$1")" in *crisis.alert*) sleep 0.25; exit 1;; esac`);
    const listener = listen(bin, { handoffWaitMs: 100, pollIntervalMs: 50, leaseMs: 1000 });
    void listener.start();
    const until = async (done: () => boolean, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!done() && Date.now() < deadline) await Bun.sleep(20);
      expect(done()).toBe(true);
    };
    await until(() => calls().length >= stuck.length, 30_000);
    const tidy = chore({ at: Date.now() });
    const balance = send('bobochang.rewards.balance.v1', {}, { at: Date.now() });
    const fresh = alert({ at: Date.now() });
    await until(() => statusOf(tidy.id, Date.now()) === 'awaiting_parent' && statusOf(balance.id, Date.now()) === 'answered', 2000);
    await until(() => calls().some((file) => file.includes(fresh.op)), 1000);
    await until(() => stuck.every(({ op }) => calls().filter((file) => file.includes(op)).length >= 2), 30_000);
    expect(stuck.every(({ id }) => statusOf(id, Date.now()) === 'dispatched')).toBe(true);
  }, 60_000);

  test('no two programs run at once unless one is slow, so a program that saves its list without a lock loses no card', async () => {
    const list = join(workDir, 'list');
    writeFileSync(list, '');
    const now = Date.now();
    const sent = [alert({ at: now }), chore({ at: now }), chore({ at: now }), alert({ at: now }), video('medium')];
    void listen(program(`old=$(cat '${list}'); sleep 0.1; printf '%s\\n%s\\n' "$old" "$1" > '${list}'`), { pollIntervalMs: 20 }).start();
    const deadline = Date.now() + 10_000;
    while (!sent.every(({ id }) => statusOf(id, Date.now()) === 'awaiting_parent') && Date.now() < deadline) await Bun.sleep(20);
    expect(sent.map(({ id }) => statusOf(id, Date.now()))).toEqual(Array(5).fill('awaiting_parent'));
    const saved = readFileSync(list, 'utf8');
    expect(sent.filter(({ op }) => !saved.includes(op))).toEqual([]);
  }, 20_000);

  test('alerts that failed already get their turn beside cards that keep failing slowly', async () => {
    const start = Date.now();
    const alerts = Array.from({ length: 3 }, (_, i) => alert({ at: start - 1000 + i }));
    const chores = Array.from({ length: 30 }, (_, i) => chore({ at: start - 1000 + i }));
    const tries = (op: string) => calls().filter((file) => file.includes(op)).length;
    void listen(program('sleep 0.15; exit 1'), { handoffWaitMs: 50, pollIntervalMs: 50, leaseMs: 1000 }).start();
    const deadline = Date.now() + 15_000;
    while (!alerts.every(({ op }) => tries(op) >= 3) && Date.now() < deadline) await Bun.sleep(50);
    expect(alerts.every(({ op }) => tries(op) >= 3)).toBe(true);
    expect(chores.filter(({ op }) => tries(op) > 0).length).toBeGreaterThan(3);
  }, 30_000);

  test('a batch keeps room for ordinary messages, however many alerts wait', () => {
    for (let i = 0; i < 30; i++) alert({ at: t0 + i });
    const pull = (limit: number) => store.pullUpstreamWork({ endpoint_id: 'any', limit, lease_ms: MINUTE, nowMs: t0 + 2000 });
    expect(pull(20).filter((item) => item.intent === 'bobochang.crisis.alert.v1')).toHaveLength(20);
    const waiting = Array.from({ length: 6 }, (_, i) => chore({ at: t0 + 1000 + i }));
    const batch = pull(8);
    expect(batch).toHaveLength(8);
    expect(batch.slice(6).map((item) => item.message_id)).toEqual(waiting.slice(0, 2).map((c) => c.id));
    expect(pull(20).map((item) => item.intent)).toEqual([...Array(4).fill('bobochang.crisis.alert.v1'), ...Array(4).fill('bobochang.chore.checkin.v1')]);
  });

  test('a full queue of undelivered cards never refuses a safety alert', () => {
    for (let i = 0; i < RELAY_MAX_ACTIVE_MESSAGES_PER_CHILD; i++) chore({ at: t0 + i });
    expect(() => chore({ at: t0 + 1000 })).toThrow('quota_exceeded');
    expect(statusOf(alert({ at: t0 + 1000 }).id, t0 + 1000)).toBe('queued');
  });

  test('stopping `gbrain relay listen` lets a running hand-off finish and records it', async () => {
    const message = alert({ at: Date.now() });
    const child = Bun.spawn(
      [process.execPath, 'src/cli.ts', 'relay', 'listen', '--direct', '--json', '--db-path', dbPath, '--ghome-dir', ghomeDir, '--openclaw-bin', program('sleep 3')],
      { cwd: join(import.meta.dir, '..'), env: { ...process.env, GBRAIN_HOME: workDir }, stdout: 'ignore', stderr: 'ignore' },
    );
    const deadline = Date.now() + 20_000;
    while (calls().length === 0 && Date.now() < deadline) await Bun.sleep(25);
    child.kill('SIGTERM');
    await child.exited;
    expect(statusOf(message.id, Date.now())).toBe('awaiting_parent');
    expect(calls()).toHaveLength(1);
  }, 30_000);

  test('a listener that fails to start hands over nothing after it has stopped', async () => {
    const now = Date.now();
    const sent = [alert({ at: now }), alert({ at: now }), alert({ at: now })];
    const listener = listen(program('sleep 0.3'));
    const adapter = (listener as unknown as { adapter: OpenClawAdapter }).adapter;
    adapter.readResolvedEntries = async () => { throw new Error('unreadable'); };
    await expect(listener.start()).rejects.toThrow('unreadable');
    await listener.stop();
    const started = calls().length;
    await Bun.sleep(600);
    expect([started, calls().length]).toEqual([1, 1]);
    expect(sent.map(({ id }) => statusOf(id, Date.now()))).toEqual(['awaiting_parent', 'dispatched', 'dispatched']);
  });

  test('alerts are leased before older ordinary cards', () => {
    for (let i = 0; i < 3; i++) chore({ at: t0 + i });
    const message = alert({ at: t0 + 1000 });
    const pulled = store.pullUpstreamWork({ endpoint_id: 'any', limit: 1, lease_ms: MINUTE, nowMs: t0 + 2000 });
    expect(pulled.map((item) => item.message_id)).toEqual([message.id]);
  });
});

describe('gbrain doctor relay_parent_cards', () => {
  test('no row without a relay, ok when cards arrived even if the parent never answered', async () => {
    expect(await buildRelayParentCardsCheck(join(workDir, 'absent.sqlite'))).toBeNull();
    alert({ ttl: 60 });
    const listener = listen(program('exit 0'));
    await listener.register();
    await listener.runOnce(t0);
    store.expireStaleMessages(t0 + RETRY_AFTER);
    expect((await buildRelayParentCardsCheck(dbPath, t0 + RETRY_AFTER))?.status).toBe('ok');
  });

  test('an alert that keeps failing is a failure for as long as it waits; other cards warn', async () => {
    chore();
    const listener = listen(program('exit 1'));
    await listener.register();
    await listener.runOnce(t0);
    expect((await buildRelayParentCardsCheck(dbPath, t0 + MINUTE))?.status).toBe('ok');
    const week = 7 * 24 * 60 * MINUTE;
    expect(await buildRelayParentCardsCheck(dbPath, t0 + week)).toMatchObject({ status: 'warn', details: { cards_lost: 1 } });

    alert({ ttl: 3600 });
    await listener.runOnce(t0);
    const waiting = await buildRelayParentCardsCheck(dbPath, t0 + 10 * MINUTE);
    expect(waiting).toMatchObject({ status: 'fail', details: { alerts_waiting: 1, alerts_lost: 0, cards_lost: 0 } });
    expect(JSON.stringify(waiting)).not.toContain('child-a');

    store.expireStaleMessages(t0 + 61 * MINUTE);
    expect(await buildRelayParentCardsCheck(dbPath, t0 + 61 * MINUTE)).toMatchObject({
      status: 'fail',
      details: { alerts_waiting: 1, alerts_lost: 0 },
    });
  });

  test('reads the store after every relay process has closed it', async () => {
    alert({ ttl: 60 });
    store.close();
    expect(await buildRelayParentCardsCheck(dbPath, t0 + 6 * MINUTE)).toMatchObject({ status: 'fail', details: { alerts_waiting: 1 } });
    store = openSqliteRelayStore(dbPath);
  });
});
