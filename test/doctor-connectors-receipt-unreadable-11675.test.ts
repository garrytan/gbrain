/**
 * #11675: the connectors check swallowed a failed read of the latest connector
 * receipt, so a configured, otherwise current connector graded healthy although
 * the drift test never ran. An unreadable receipt now warns with drift unknown;
 * a readable clean receipt stays healthy and a drift receipt still warns.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { connectorsHealthCheck } from '../src/commands/doctor/checks/connectors.ts';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { withEnv } from './helpers/with-env.ts';

describe('connectors: an unreadable latest receipt is drift unknown, not healthy (#11675)', () => {
  let engine: PGLiteEngine;
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-11675-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => {
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  const run = () => withEnv({ GBRAIN_HOME: home, GBRAIN_CONNECTOR_CHATGPT_COOKIE: undefined }, async () => {
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'x', savedAt: '2026-08-25T00:00:00.000Z' });
    return connectorsHealthCheck(engine);
  });

  test('a readable clean receipt is healthy', async () => {
    await engine.executeRaw("INSERT INTO ingest_log(source_type, source_ref, summary) VALUES('connector', 'chatgpt', 'synced 3')");
    const check = await run();
    expect(check.status).toBe('ok');
  }, 60_000);

  test('a drift receipt warns about format drift', async () => {
    await engine.executeRaw("INSERT INTO ingest_log(source_type, source_ref, summary) VALUES('connector', 'chatgpt', 'synced 3; DRIFT: 2 conversations skipped')");
    const check = await run();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('last connector sync reported format drift');
  }, 60_000);

  test('with ingest_log unreadable the check warns that drift is unknown', async () => {
    await engine.executeRaw('ALTER TABLE ingest_log RENAME TO ingest_log_aside');
    try {
      const check = await run();
      expect(check.status).toBe('warn');
      expect(check.message).toContain('format drift unknown');
      expect(check.details).toMatchObject({ drift: 'unknown', health: 'unknown', exact: false });
    } finally {
      await engine.executeRaw('ALTER TABLE ingest_log_aside RENAME TO ingest_log');
    }
  }, 60_000);
});
