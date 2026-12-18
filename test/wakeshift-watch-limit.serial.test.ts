/**
 * list_watches and unwatch cover every matching watch of the caller, not just the newest fifty.
 * Serial: runs under withEnv with GBRAIN_HOME at a temporary home holding config.json and the 0600 key file.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { encodeWakeshiftKey } from '../src/core/wakeshift/client.ts';
import { resetWakeshiftEnvKeyForTests } from '../src/core/wakeshift/config.ts';
import { wakeshiftManifestHash } from '../src/core/wakeshift/events.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY = encodeWakeshiftKey(Buffer.alloc(32, 22));
let engine: PGLiteEngine;
let home: string;

const inHome = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, WAKESHIFT_API_KEY: undefined }, async () => {
  resetWakeshiftEnvKeyForTests();
  return fn();
});
const log = { info() {}, warn() {}, error() {} };
const stdio = { remote: true, transport: 'stdio' as const, sourceId: 'default', config: { engine: 'pglite' }, logger: log, mcpCaller: { client: 'claude-code' } };
const call = (op: string, params: Record<string, unknown>) => inHome(() => dispatchToolCall(engine, op, params, stdio as never));
const body = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0]!.text);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-wakeshift-limit-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'wakeshift.key'), KEY + '\n', { mode: 0o600 });
  writeFileSync(join(home, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', wakeshift: { enabled: true, url: 'http://127.0.0.1:1', manifest_hash: wakeshiftManifestHash() } }), { mode: 0o600 });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('watch listing and cancellation are not capped', () => {
  test('51 watches on one target all list and end; another principal stays open', async () => {
    await engine.executeRaw(`INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, expires_at, created_at)
      SELECT 'gbrain.job.finished', '7', 'local_stdio', 'local', repeat('a', 32), 'sub-' || i, now() + interval '2 days', now() - (i || ' minutes')::interval
        FROM generate_series(1, 51) AS s(i)`);
    await engine.executeRaw(`INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, expires_at)
      VALUES ('gbrain.job.finished', '7', 'oauth_client', 'other', repeat('b', 32), 'sub-other', now() + interval '2 days')`);

    const listed = body(await call('list_watches', {})).watches.length;
    const ended = body(await call('unwatch', { job: 7 })).ended;
    const open = await engine.executeRaw<{ principal_id: string }>("SELECT principal_id FROM wake_subscriptions WHERE state = 'open'");
    expect({ listed, ended, open: open.map(r => r.principal_id) }).toEqual({ listed: 51, ended: 51, open: ['other'] });
  });
});
