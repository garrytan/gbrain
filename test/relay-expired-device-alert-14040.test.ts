/**
 * #14040: a child's device is paired with a token that lasts 30 days. Once it
 * had expired, the relay refused everything the device sent, a safety alert
 * included, and nobody was told. Now the alert is taken, stays saved until it
 * was handed over, and `gbrain doctor`, `relay token list` and `relay status`
 * say that the device has to be paired again.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRelayParentCardsCheck } from '../src/commands/doctor/checks/relay-parent-cards.ts';
import { spawnSync } from '../src/core/spawn.ts';
import { OpenClawAdapter } from '../src/relay/harness/openclaw-adapter.ts';
import { createStoreBackedTransport, RelayListener } from '../src/relay/listener.ts';
import { startRelayMcpServer, type RelayMcpServerHandle } from '../src/relay/mcp-server.ts';
import { openSqliteRelayStore, type SqliteRelayStore } from '../src/relay/store-sqlite.ts';
import { RELAY_ACCEPT_HEADER, type RelayRole } from '../src/relay/types.ts';

const DAY = 24 * 60 * 60 * 1000;
const ALERT = 'bobochang.crisis.alert.v1';

let workDir: string;
let ghomeDir: string;
let dbPath: string;
let store: SqliteRelayStore;
let server: RelayMcpServerHandle;
let nowMs: number;
let t0: number;
let calls = 0;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-expired-'));
  chmodSync(workDir, 0o700);
  ghomeDir = join(workDir, 'ghome');
  mkdirSync(ghomeDir, { mode: 0o700 });
  mkdirSync(join(workDir, 'relay'), { mode: 0o700 });
  dbPath = join(workDir, 'relay', 'relay.sqlite');
  store = openSqliteRelayStore(dbPath);
  t0 = nowMs = Date.now();
  server = startRelayMcpServer({ store, hostname: '127.0.0.1', port: 0, now: () => nowMs });
});

afterEach(async () => {
  await server.stop();
  store.close();
  rmSync(workDir, { recursive: true, force: true });
});

const pair = (device_id: string, opts: { role?: RelayRole; ttl_seconds?: number } = {}) =>
  store.mintToken({ device_id, child_id: 'child-a', role: opts.role ?? 'kid_agent', ...(opts.ttl_seconds ? { ttl_seconds: opts.ttl_seconds } : {}) });

async function rpc(token: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; result: any }> {
  const res = await fetch(server.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: RELAY_ACCEPT_HEADER, authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await res.json() as { result?: { content?: Array<{ text: string }> } };
  return { status: res.status, result: body.result?.content ? JSON.parse(body.result.content[0]!.text) : body.result };
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, 'tools/call', { name, arguments: args });
const send = (token: string, intent: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  call(token, 'relay_send', { kind: 'workflow', intent, payload, idempotency_key: `expired-device-${++calls}`, ...extra });
const alert = (token: string, extra?: Record<string, unknown>) => send(token, ALERT, { flag_code: 'emergency_help', occurred_at: new Date(nowMs).toISOString() }, extra);
const chore = (token: string) => send(token, 'bobochang.chore.checkin.v1', { rule_id: 'tidy-room', local_date: '2026-12-22', evidence_kind: 'chore_tap', completed_at: new Date(nowMs).toISOString() });
const doctor = async (at = nowMs) => (await buildRelayParentCardsCheck(dbPath, at))!;

/** `gbrain relay listen` with a parent program that logs the card it was given and ends with `code`. */
async function listen(code: number): Promise<{ listener: RelayListener; cards: () => Array<Record<string, any>> }> {
  const log = join(workDir, `cards-${code}.log`);
  const bin = join(workDir, `parent-program-${code}.sh`);
  writeFileSync(bin, `#!/bin/sh\necho "$4" >> '${log}'\nexit ${code}\n`, { mode: 0o700 });
  const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter: new OpenClawAdapter({ ghomeDir, openclawBin: bin }) });
  await listener.register();
  return { listener, cards: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((path) => JSON.parse(readFileSync(path, 'utf8'))) : []) };
}

describe('a device whose token has expired', () => {
  test('its safety alert reaches the parent', async () => {
    const tablet = pair('tablet-a');
    nowMs = t0 + 31 * DAY;
    const sent = await alert(tablet.token);
    expect(sent).toMatchObject({ status: 200, result: { status: 'queued' } });
    const { listener, cards } = await listen(0);
    expect(await listener.runOnce(nowMs)).toMatchObject({ triaged: 1 });
    expect(cards()).toMatchObject([{ message_id: sent.result.message_id, device_id: 'tablet-a', intent: ALERT }]);
  });

  test('it can do nothing else, except what an MCP client asks before it sends', async () => {
    const tablet = pair('tablet-a');
    const before = await chore(tablet.token);
    expect(before.result).toMatchObject({ status: 'queued' });
    nowMs = t0 + 31 * DAY;
    expect((await chore(tablet.token)).status).toBe(401);
    for (const [tool, args] of [['relay_poll', {}], ['relay_history', { thread_id: before.result.thread_id }], ['relay_cancel', { message_id: before.result.message_id }], ['relay_result', { result_ref: 'res_x' }]] as const) {
      expect([tool, (await call(tablet.token, tool, args)).status]).toEqual([tool, 401]);
    }
    expect((await send(tablet.token, 'bobochang.no.such.v1', {})).status).toBe(401);
    expect((await rpc(tablet.token, 'initialize', { protocolVersion: '2025-06-18' })).status).toBe(200);
    expect((await rpc(tablet.token, 'tools/list')).status).toBe(200);
    expect((await call(tablet.token, 'relay_capabilities')).result.supported_intents).toEqual([ALERT]);
  });

  test('refused calls neither lock the device out nor use up the room for its alert', async () => {
    const tablet = pair('tablet-a');
    nowMs = t0 + 31 * DAY;
    for (let i = 0; i < 100; i++) expect((await call(tablet.token, 'relay_poll')).status).toBe(401);
    expect(await alert(tablet.token)).toMatchObject({ status: 200, result: { status: 'queued' } });
  });

  test('what the device sent before its token expired doesn\'t count against its first alert', async () => {
    const tablet = pair('tablet-a');
    nowMs = t0 + 30 * DAY - 60_000;
    for (let i = 0; i < 25; i++) expect((await (i % 2 ? chore : alert)(tablet.token)).result).toMatchObject({ status: 'queued' });
    nowMs = t0 + 30 * DAY + 1_000;
    expect((await alert(tablet.token)).result).toMatchObject({ status: 'queued' });
  });

  test('it can\'t flood the parent, take room from the child\'s other devices, or write into an earlier thread', async () => {
    const tablet = pair('tablet-a');
    const earlier = await chore(tablet.token);
    nowMs = t0 + 31 * DAY;
    const other = pair('tablet-b', { ttl_seconds: 300 * 24 * 60 * 60 });
    const first = await alert(tablet.token, { reply_to: earlier.result.message_id });
    expect(first.result).toMatchObject({ status: 'queued' });
    expect(first.result.thread_id).not.toBe(earlier.result.thread_id);
    for (let i = 1; i < 20; i++) expect((await alert(tablet.token)).result).toMatchObject({ status: 'queued' });
    expect((await alert(tablet.token)).result).toMatchObject({ error: { code: 'quota_exceeded' } });
    expect((await alert(other.token)).result).toMatchObject({ status: 'queued' });
    for (let i = 0; i < 180; i++) {
      if (i % 50 === 0) nowMs += 61_000;
      await alert(other.token);
    }
    nowMs += 61_000;
    expect((await chore(other.token)).result).toMatchObject({ status: 'queued' });
    nowMs += 60 * 60_000;
    expect((await alert(tablet.token)).result).toMatchObject({ status: 'queued' });
  });

  test('an expiry date that can\'t be read counts as expired, and a parent\'s expired token opens nothing', async () => {
    const tablet = pair('tablet-a');
    const parent = pair('phone-a', { role: 'parent_device' });
    const db = new Database(dbPath);
    db.query("UPDATE relay_tokens SET expires_at = 'zz' WHERE token_id = ?").run(tablet.record.token_id);
    db.close();
    expect((await call(tablet.token, 'relay_poll')).status).toBe(401);
    expect((await alert(tablet.token)).result).toMatchObject({ status: 'queued' });
    expect((await doctor()).details).toMatchObject({ devices_expired: 1 });
    nowMs = t0 + 31 * DAY;
    expect((await rpc(parent.token, 'ping')).status).toBe(401);
  });

  test('a revoked token sends nothing, not even an alert', async () => {
    const tablet = pair('tablet-a');
    expect(store.revokeToken(tablet.record.token_id, t0)).toBe(true);
    expect((await alert(tablet.token)).status).toBe(401);
    nowMs = t0 + 31 * DAY;
    expect((await alert(tablet.token)).status).toBe(401);
  });
});

describe('an alert that can\'t be handed over', () => {
  test('stays saved past its own time, shows in doctor, and arrives once the parent\'s program works again', async () => {
    const tablet = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    const { result } = await alert(tablet.token, { ttl_seconds: 60 });
    const statusAt = (at: number) => store.getMessageForChild('child-a', result.message_id, at)?.status;
    const broken = await listen(1);
    await broken.listener.runOnce(t0);
    nowMs = t0 + 45 * DAY;
    store.expireStaleMessages(nowMs);
    expect(statusAt(nowMs)).toBe('dispatched');
    expect(await doctor()).toMatchObject({ status: 'fail', details: { alerts_waiting: 1, alerts_lost: 0 } });

    const working = await listen(0);
    expect(await working.listener.runOnce(nowMs)).toMatchObject({ triaged: 1 });
    expect(working.cards()).toHaveLength(1);
    expect(Date.parse(working.cards()[0]!.expires_at)).toBeGreaterThan(nowMs + 6 * DAY);
    // The parent still has time to answer it, and then it ends like any other card.
    store.expireStaleMessages(nowMs + 6 * DAY);
    expect(statusAt(nowMs + 6 * DAY)).toBe('awaiting_parent');
    expect((await doctor(nowMs + 6 * DAY)).details).toMatchObject({ alerts_waiting: 0, alerts_lost: 0 });
    expect(statusAt(nowMs + 9 * DAY)).toBe('expired');
  });

  test('a new alert doesn\'t wait behind older ones that keep failing', async () => {
    const old = pair('tablet-old', { ttl_seconds: 300 * 24 * 60 * 60 });
    const other = pair('tablet-b', { ttl_seconds: 300 * 24 * 60 * 60 });
    for (let i = 0; i < 40; i++) await alert(old.token);
    const { listener } = await listen(1);
    nowMs = t0 + 8 * DAY;
    for (let i = 0; i < 2; i++) await listener.runOnce(nowMs += 2 * 60_000);
    const { result } = await alert(other.token);
    for (let i = 0; i < 2; i++) await listener.runOnce(nowMs += 2 * 60_000);
    expect(store.getMessageForChild('child-a', result.message_id, nowMs)?.status).toBe('dispatched');
    // The old ones take turns too: every one of them is tried again.
    const before = nowMs;
    for (let i = 0; i < 3; i++) await listener.runOnce(nowMs += 2 * 60_000);
    const db = new Database(dbPath, { readonly: true });
    expect(db.query('SELECT COUNT(*) AS waiting, COUNT(*) FILTER (WHERE updated_at > ?) AS tried FROM relay_messages').get(new Date(before).toISOString())).toEqual({ waiting: 41, tried: 41 });
    db.close();
  });

  test('with a full disk the card already saved is handed over, a broken or missing one isn\'t, and nothing is left behind', async () => {
    const inbox = join(ghomeDir, 'triage-inbox');
    const names = () => readdirSync(inbox).sort();
    const tablet = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    const saved = await alert(tablet.token);
    const broken = await alert(tablet.token);
    await (await listen(1)).listener.runOnce(nowMs);
    const before = names();
    const brokenCard = before.find((name) => !name.startsWith('crisis-') && readFileSync(join(inbox, name), 'utf8').includes(broken.result.message_id))!;
    writeFileSync(join(inbox, brokenCard), JSON.stringify({ op_id: brokenCard.slice(0, 32) }));
    const missing = await alert(tablet.token);
    const status = (sent: typeof saved) => store.getMessageForChild('child-a', sent.result.message_id, nowMs)?.status;

    const { listener, cards } = await listen(0);
    const write = spyOn(fs, 'writeFileSync').mockImplementation(((path: string, data: Buffer) => {
      fs.appendFileSync(path, data.subarray(0, 20));
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }) as never);
    try {
      await listener.runOnce(nowMs += 5 * 60_000);
    } finally {
      write.mockRestore();
    }
    expect([status(saved), status(broken), status(missing)]).toEqual(['awaiting_parent', 'dispatched', 'dispatched']);
    expect(cards().map((card) => card.message_id)).toEqual([saved.result.message_id]);
    expect(names()).toEqual(before);

    await listener.runOnce(nowMs += 5 * 60_000);
    expect([status(broken), status(missing)]).toEqual(['awaiting_parent', 'awaiting_parent']);
  });

  test('an older alert that failed once isn\'t pushed back by new ones', async () => {
    const tablet = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    const { result } = await alert(tablet.token);
    await (await listen(1)).listener.runOnce(nowMs);
    const { listener } = await listen(0);
    nowMs += 60_000;
    for (let i = 0; i < 20; i++) await alert(tablet.token);
    await listener.runOnce(nowMs += 60_000);
    expect(store.getMessageForChild('child-a', result.message_id, nowMs)?.status).toBe('awaiting_parent');
  });

  test.each([
    ['late, after a failed attempt', [1 * DAY, 8 * DAY - 60_000]],
    ['on time, by a program that finished after the alert\'s own time', [59_000]],
  ])('the parent has 7 days to answer one handed over %s, and the card says so', async (_, attempts) => {
    const tablet = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    const { result } = await alert(tablet.token, { ttl_seconds: 60 });
    for (const at of attempts.slice(0, -1)) await (await listen(1)).listener.runOnce(t0 + at);
    const handedOver = t0 + attempts.at(-1)!;
    const { listener, cards } = await listen(0);
    expect(await listener.runOnce(handedOver)).toMatchObject({ triaged: 1 });
    const answerBy = Date.parse(cards()[0]!.expires_at);
    expect(answerBy).toBe(handedOver + 7 * DAY);

    // Answered a minute before the card ends: the decision still passes its 10 minutes of undo time.
    const answered = answerBy - 60_000;
    writeFileSync(join(ghomeDir, 'resolved.json'), JSON.stringify({ schema_version: 2, entries: { one: {
      queue_id: cards()[0]!.queue_id, op_id: 'parent-op-1', action: 'approve', decision: 'yes',
      resolved_at: new Date(answered).toISOString(), undoable_until: new Date(answered + 10 * 60_000).toISOString(), decision_synced: false,
    } } }), { mode: 0o600 });
    await listener.runOnce(answered + 1_000);
    await listener.runOnce(answered + 11 * 60_000);
    expect(store.getMessageForChild('child-a', result.message_id, answered + 11 * 60_000)?.status).toBe('answered');
  });

  test('clean-up after 30 days keeps the history of an alert still waiting, and doctor doesn\'t call a delivered one lost', async () => {
    const tablet = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    const delivered = await alert(tablet.token);
    await (await listen(0)).listener.runOnce(t0);
    const waiting = await alert(tablet.token);
    await (await listen(1)).listener.runOnce(t0);
    store.close();
    store = openSqliteRelayStore(dbPath);
    nowMs = t0 + 31 * DAY;
    store.expireStaleMessages(nowMs);
    expect(store.getMessageForChild('child-a', delivered.result.message_id, nowMs)?.status).toBe('expired');
    expect((await doctor()).details).toMatchObject({ alerts_waiting: 1, alerts_lost: 0 });
    expect(JSON.stringify(store.getHistory({ child_id: 'child-a', thread_id: waiting.result.thread_id, limit: 50 }))).toContain(waiting.result.message_id);
  });

  test('the device can still cancel it', async () => {
    const tablet = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    const { result } = await alert(tablet.token, { ttl_seconds: 60 });
    nowMs = t0 + 45 * DAY;
    expect((await call(tablet.token, 'relay_cancel', { message_id: result.message_id })).result).toMatchObject({ cancelled: true });
  });
});

describe('who is told that a pairing ends', () => {
  test('gbrain doctor warns in the last week and fails once the token has expired', async () => {
    const tablet = pair('tablet-a');
    await rpc(tablet.token, 'ping');
    expect((await doctor(t0 + 20 * DAY)).status).toBe('ok');
    expect(await doctor(t0 + 25 * DAY)).toMatchObject({ status: 'warn', details: { devices_expired: 0, devices_expiring: 1 }, fix: { argv: ['gbrain', 'relay', 'token', 'list', '--json'] } });
    const ended = await doctor(t0 + 31 * DAY);
    expect(ended).toMatchObject({ status: 'fail', details: { devices_expired: 1, devices_expiring: 0, alerts_lost: 0 } });
    expect(ended.message).toContain('has expired');
    expect(JSON.stringify(ended)).not.toMatch(/child-a|tablet-a/);
  });

  test('a new token or revoking the old one clears it; an unused token and the parent\'s own device never raise it', async () => {
    const old = pair('tablet-a');
    const retired = pair('tablet-b');
    const parent = pair('phone-a', { role: 'parent_device' });
    pair('tablet-never-used');
    for (const device of [old, retired, parent]) await rpc(device.token, 'ping');
    expect((await doctor(t0 + 31 * DAY)).details).toMatchObject({ devices_expired: 2 });
    const renewed = pair('tablet-a', { ttl_seconds: 120 * 24 * 60 * 60 });
    expect((await doctor(t0 + 31 * DAY)).details).toMatchObject({ devices_expired: 2 }); // not on the tablet yet
    await rpc(renewed.token, 'ping');
    store.revokeToken(retired.record.token_id, t0);
    expect((await doctor(t0 + 31 * DAY)).status).toBe('ok');
  });

  test('the token in use counts, not an older one that lasts longer and was never revoked', async () => {
    const first = pair('tablet-a', { ttl_seconds: 300 * 24 * 60 * 60 });
    await rpc(first.token, 'ping');
    nowMs = t0 + DAY;
    const inUse = pair('tablet-a');
    await rpc(inUse.token, 'ping');
    expect((await doctor(t0 + 25 * DAY)).status).toBe('warn');
    expect(await doctor(t0 + 32 * DAY)).toMatchObject({ status: 'fail', details: { devices_expired: 1 } });
  });

  test('token list says expired, and status counts it apart', async () => {
    pair('tablet-a', { ttl_seconds: 1 });
    pair('tablet-b');
    await Bun.sleep(1_100);
    const relay = (...args: string[]): string => {
      const run = spawnSync(process.execPath, ['--no-env-file', 'src/cli.ts', 'relay', ...args, '--db-path', dbPath], {
        cwd: join(import.meta.dir, '..'), env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout;
    };
    const lines = relay('token', 'list').trim().split('\n');
    expect(lines.find((line) => line.includes('device=tablet-a'))).toContain('expired(');
    expect(lines.find((line) => line.includes('device=tablet-b'))).toContain('active(');
    expect(JSON.parse(relay('token', 'list', '--json')).tokens.map((t: any) => [t.device_id, t.state]).sort()).toEqual([['tablet-a', 'expired'], ['tablet-b', 'active']]);
    expect(JSON.parse(relay('status', '--json'))).toMatchObject({ active_tokens: 1, expired_tokens: 1 });
  }, 60_000);
});
