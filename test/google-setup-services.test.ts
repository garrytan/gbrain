import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { runGoogleSetup } from '../src/commands/google-setup.ts';
import { runWaiting } from '../src/commands/loops.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { saveConfig } from '../src/core/config.ts';
import { scopesForServices } from '../src/core/creds/providers/google.ts';
import { credentialId, openVault } from '../src/core/creds/vault.ts';
import { ALL_GOOGLE_SERVICES, deriveSourceId } from '../src/core/google/types.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { googleConfig, json } from './helpers/connector-fixture.ts';
import { fakeGmail, gmailFetch } from './helpers/connector-holds-fixture.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const account = googleConfig.g_account;

describe.each(['--services', '--scopes'])('google setup %s gmail', (flag) => {
  const home = emptyHome();
  const env = { HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
  const database_path = join(home, 'database');
  let engine: PGLiteEngine;

  beforeAll(async () => withEnv(env, async () => {
    saveConfig({ engine: 'pglite', database_path, embedding_disabled: true });
    await openVault().put({
      id: credentialId('google', account), provider: 'google', kind: 'oauth2', client_ref: 'byo',
      secret: { access_token: crypto.randomUUID(), expiry: new Date(Date.now() + 3_600_000).toISOString() },
      meta: { account, connected_at: new Date().toISOString(), scopes: scopesForServices([...ALL_GOOGLE_SERVICES]) },
    });
    engine = await connectTemplateBrain(database_path);
    await registerLocalWriter(engine, 'cli');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engine.disconnect();
  }));
  afterAll(async () => {
    await engine?.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('the new source syncs only Gmail and waiting answers from fresh mail', async () => withEnv(env, async () => {
    const gmail = gmailFetch(fakeGmail(account));
    const unavailable: string[] = [];
    const fetcher = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const service = url.pathname.split('/').find(part => part === 'calendar' || part === 'people');
      if (!service) return gmail(url.href);
      unavailable.push(service);
      return json({ error: { errors: [{ reason: 'accessNotConfigured' }] } }, 403);
    }) as typeof fetch);
    const previousExit = process.exitCode;
    _resetCliExitVerdictForTests();
    try {
      await runGoogleSetup(['--account', account, flag, 'gmail', '--json']);
      await engine.connect({ database_path });
      const source = await engine.getSource(deriveSourceId(account));
      expect(source?.config.g_services).toBe('gmail');
      expect(unavailable).toEqual([]);
      await runWaiting(engine, ['--json']);
      expect(currentExitCode()).toBe(0);
    } finally {
      fetcher.mockRestore();
      _resetCliExitVerdictForTests();
      process.exitCode = previousExit;
    }
  }));
});
