/**
 * #12976: a write queued under another principal (a remote MCP client's) could not be
 * cancelled from the brain host: `cancel-write-request <id>` answered not_found, while
 * `write-request <id>` already reads it. The trusted local CLI now cancels it by request_id.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { initializeLocalPersistence, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const dir = mkdtempSync(join(tmpdir(), 'gbrain-cancel-12976-'));
const home = join(dir, 'home');
const sourceId = `cancel-host-${randomUUID().slice(0, 8)}`;
const logger = { info() {}, warn() {}, error() {} };
const ctx = (remote = false) => ({ engine, sourceId, remote, config: { engine: 'pglite', embedding_disabled: true }, dryRun: false, logger }) as never;
const cancel = (requestId: string, remote = false) => withEnv({ GBRAIN_HOME: home }, () =>
  operationsByName.cancel_write_request.handler(ctx(remote), { request_id: requestId })) as Promise<Record<string, any>>;

beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  const root = join(dir, 'brain'); mkdirSync(root);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
  await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, sourceId, root));
}, 60_000);
afterAll(async () => { installFaultHook(undefined); await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function foreignQueued(): Promise<string> {
  const requestId = randomUUID();
  installFaultHook(async point => { if (point === 'consumer:prepared') throw new Error('stop'); });
  try {
    await withEnv({ GBRAIN_HOME: home }, () => submitPageMutation(ctx(), { operation: 'put_page',
      params: { slug: `notes/${randomUUID().slice(0, 8)}`, content: '---\ntype: note\ntitle: Example\n---\nBody.\n', request_id: requestId } }));
  } catch { /* the write stops before it publishes */ } finally { installFaultHook(undefined); }
  await engine.executeRaw(`UPDATE persistence_requests SET principal_kind='oauth_client', principal_id='client-example',
    state='queued', error_code=NULL, error_message=NULL, completed_at=NULL WHERE request_id=$1::uuid`, [requestId]);
  // Account the queued request to its new principal and the brain, as an admitted write is.
  await engine.executeRaw(`INSERT INTO persistence_counters(key,outstanding_count,intent_bytes)
    SELECT k, 1, r.intent_bytes FROM persistence_requests r, unnest(ARRAY['principal:oauth_client:client-example']) k WHERE r.request_id=$1::uuid
    ON CONFLICT (key) DO UPDATE SET outstanding_count=persistence_counters.outstanding_count+1, intent_bytes=persistence_counters.intent_bytes+EXCLUDED.intent_bytes`, [requestId]);
  await engine.executeRaw(`UPDATE persistence_counters SET outstanding_count=outstanding_count+1,
    intent_bytes=intent_bytes+(SELECT intent_bytes FROM persistence_requests WHERE request_id=$1::uuid) WHERE key='brain'`, [requestId]);
  return requestId;
}

describe('#12976 cancel-write-request from the brain host', () => {
  test('the host CLI cancels a queued write another principal owns', async () => {
    const requestId = await foreignQueued();
    const outcome = await cancel(requestId).then(value => ({ value }), error => ({ error }));
    expect(outcome).toHaveProperty('value');
    expect((outcome as { value: Record<string, any> }).value).toMatchObject({ request_id: requestId, state: 'cancelled' });
  });

  test('a remote caller still cannot cancel it', async () => {
    const requestId = await foreignQueued();
    await withEnv({ GBRAIN_HOME: home }, () => initializeLocalPersistence(ctx(true)));
    await expect(cancel(requestId, true)).rejects.toMatchObject({ code: 'not_found' });
  });
});
