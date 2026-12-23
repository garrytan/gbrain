// A fact saved with `remember {items}` says what a single `remember` says when it was not stored as sent: a replacement that waits for the
// owner, and a secret taken out of the text. PGLite, and Postgres when DATABASE_URL is set.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatRememberResult } from '../src/cli/remember-format.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) describe(`[${backend}] remember items`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const home = mkdtempSync(join(tmpdir(), 'remember-items-'));
  const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('agent-example', 'agent-example', 'read write', 'default')`);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', secrets: { on_write: 'redact' } }));
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  const remember = (args: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
    const out = await dispatchToolCall(engine as never, 'remember', { provenance: 'chat', ...args }, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
    return JSON.parse(out.content[0]!.text!) as Record<string, any>;
  });
  /** A fact the owner confirmed. */
  async function confirmed(fact: string): Promise<string> {
    const { id } = await remember({ fact, entity: 'Alice Example' });
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', async () => { await tx.executeRaw(`UPDATE facts SET trust_tier='user_confirmed' WHERE id=$1`, [id]); }));
    return id;
  }
  const active = async (id: string) => (await engine.executeRaw<{ on: boolean }>('SELECT expired_at IS NULL AS on FROM facts WHERE id=$1', [id]))[0]!.on;
  const contested = { status: 'inserted', contested: { proposal_ref: expect.any(String) } };

  test('control: a single remember says that the replacement waits for the owner', async () => {
    const old = await confirmed('Alice Example pays 1,200 in rent.');
    expect(await remember({ fact: 'Alice Example pays 1,400 in rent.', entity: 'Alice Example', replaces: old })).toMatchObject(contested);
    expect(await active(old)).toBe(true);
  });

  test('an item says that the replacement waits for the owner', async () => {
    const old = await confirmed('Alice Example works in the Porto office.');
    const { items } = await remember({ items: [{ fact: 'Alice Example works in the Lyon office.', entity: 'Alice Example', replaces: old }, { fact: 'Alice Example cycles to work.', entity: 'Alice Example' }] });
    expect(await active(old)).toBe(true);
    expect(items[0]).toMatchObject(contested);
    expect(items[1].contested).toBeUndefined();
  });

  test('an item says that a secret was taken out of its text', async () => {
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
    const redacted = { secrets_redacted: { count: 1 } };
    expect(await remember({ fact: `The deploy of Alice Example uses ${token} for now.`, entity: 'Alice Example' })).toMatchObject(redacted);
    const { items } = await remember({ items: [{ fact: `The backup of Alice Example uses ${token} for now.`, entity: 'Alice Example' }] });
    expect(items[0]).toMatchObject(redacted);
  });

  test('the command line says that the replacement waits for the owner, for one fact and for several', async () => {
    const old = await confirmed('Alice Example drives a blue car.');
    const one = await remember({ fact: 'Alice Example drives a red car.', entity: 'Alice Example', replaces: old });
    expect(formatRememberResult(one)).toContain(`stays as it is until the owner decides ${one.contested.proposal_ref}`);
    const several = await remember({ items: [{ fact: 'Alice Example drives a green car.', entity: 'Alice Example', replaces: old }] });
    expect(formatRememberResult(several)).toMatch(/items\[0\]: inserted .* stays as it is until the owner decides tp\d+/);
  });
});
