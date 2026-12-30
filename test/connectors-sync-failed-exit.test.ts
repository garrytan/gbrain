/**
 * `gbrain connectors sync` reports a run the provider refused or did not answer as a failure.
 *
 * Protects:
 *  - the CLI exits 1 on auth_required, forbidden, and a conversation list or probe that failed; before, only a thrown
 *    error did, so the documented cron (`gbrain connectors sync --all`) looked clean while it archived nothing;
 *  - a failed listing names its reason in the result, and doctor warns until a listing completes; before, the reason
 *    was dropped and the run still stamped `last_sync_at`, so doctor answered "Chat connectors healthy.";
 *  - a run capped by --limit still exits 0: it continues by itself.
 * Seams: the real ConnectorClient, provider and CLI against the Bun.serve fixture backend; PGLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConnectorSyncCmd } from '../src/commands/connectors/sync.ts';
import { connectorsHealthCheck } from '../src/commands/doctor/checks/connectors.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { autoSyncKey, lastSyncAtKey, watermarkKey } from '../src/core/connectors/config-keys.ts';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { CHATGPT_BASE_URL } from '../src/core/connectors/providers/chatgpt.ts';
import type { ConnectorSyncResult } from '../src/core/connectors/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { type FixtureConversation, type FixtureState, chatgptHandler, newFixtureState, startFixture } from './fixtures/connectors/fixture-server.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const T0 = 1_786_000_000;
const LIST = 'conversations?offset=0&limit=28&';
const PROBE = 'conversations?offset=0&limit=1&';
const realFetch = globalThis.fetch;

let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  _resetCliExitVerdictForTests();
  await resetPgliteState(engine);
  home = mkdtempSync(join(tmpdir(), 'gb-connectors-exit-'));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

function conversations(n: number): FixtureConversation[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `c-${i}`, title: `Topic ${i}`, createTime: T0 + i - 100, updateTime: T0 + i,
    turns: [{ role: 'user' as const, text: `question ${i}` }, { role: 'assistant' as const, text: `answer ${i}` }],
  }));
}

/** Run the scheduled form and return its one result, its exit code and what doctor says next. */
async function scheduledSync(state: FixtureState, extra: string[] = []) {
  const srv = startFixture(chatgptHandler(state));
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) =>
    realFetch(String(url instanceof Request ? url.url : url).replace(CHATGPT_BASE_URL, srv.baseUrl), init)) as typeof fetch;
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  console.error = () => {};
  try {
    return await withEnv({
      GBRAIN_HOME: home,
      GBRAIN_CONNECTOR_CHATGPT_COOKIE: undefined, GBRAIN_CONNECTOR_CHATGPT_TOKEN: undefined,
      GBRAIN_CONNECTOR_CLAUDE_COOKIE: undefined, GBRAIN_CONNECTOR_CLAUDE_TOKEN: undefined,
    }, async () => {
      saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
      await engine.setConfig(autoSyncKey('chatgpt'), 'true');
      _resetCliExitVerdictForTests();
      await runConnectorSyncCmd(engine, ['--all', '--json', ...extra]);
      const { results } = JSON.parse(lines[lines.length - 1]) as { results: ConnectorSyncResult[] };
      expect(results).toHaveLength(1);
      return { result: results[0], exit: currentExitCode(), doctor: await connectorsHealthCheck(engine) };
    });
  } finally {
    globalThis.fetch = realFetch;
    console.log = log;
    console.error = error;
    srv.stop();
  }
}

describe('connectors sync: a run the provider refused or did not answer is a failure', () => {
  test('a conversation list that fails exits 1, names the reason, and doctor warns until a listing completes', async () => {
    const state = newFixtureState(conversations(2));
    state.script.push({ pathIncludes: LIST, status: 404, body: { detail: 'Not Found' } });
    const failed = await scheduledSync(state);
    expect(failed.result.status).toBe('partial');
    expect(failed.result.listed).toBe(0);
    expect(failed.exit).toBe(1);
    expect(failed.result.hint).toContain('conversation list stopped early');
    expect(failed.result.hint).toContain('404');
    // The run is stamped, so the scheduler keeps its cadence and doctor's staleness check cannot see the failure.
    expect(await engine.getConfig(lastSyncAtKey('chatgpt', 'default'))).toBeTruthy();
    expect(await engine.getConfig(watermarkKey('chatgpt', 'default'))).toBeFalsy();
    expect(failed.doctor.status).toBe('warn');
    expect(failed.doctor.message).toContain('could not read the whole conversation list');

    state.script.length = 0;
    const recovered = await scheduledSync(state);
    expect(recovered.result).toMatchObject({ status: 'success', listed: 2 });
    expect(recovered.result.ingest?.imported).toBe(2);
    expect(recovered.exit).toBe(0);
    expect(recovered.doctor).toMatchObject({ status: 'ok', message: 'Chat connectors healthy.' });
  }, 60_000);

  test('archived conversations that cannot be listed are reported although the active ones import', async () => {
    const state = newFixtureState(conversations(2));
    state.script.push({ pathIncludes: 'is_archived=true', status: 404, body: { detail: 'Not Found' } });
    const r = await scheduledSync(state);
    expect(r.result).toMatchObject({ status: 'partial', listed: 2 });
    expect(r.result.ingest?.imported).toBe(2);
    expect(r.exit).toBe(1);
    expect(r.doctor.status).toBe('warn');
  }, 60_000);

  test('a probe whose answer changed shape exits 1', async () => {
    const state = newFixtureState(conversations(1));
    state.script.push({ pathIncludes: PROBE, status: 200, body: { conversations: [] } });
    const r = await scheduledSync(state);
    expect(r.result.status).toBe('partial');
    expect(r.result.hint).toContain('probe failed');
    expect(r.exit).toBe(1);
  }, 60_000);

  for (const [status, forced] of [
    ['auth_required', { status: 401, body: { detail: 'unauthorized' } }],
    ['forbidden', { status: 403, body: '<html>Just a moment...</html>', contentType: 'text/html', headers: { 'cf-mitigated': 'challenge' } }],
  ] as const) {
    test(`${status} exits 1`, async () => {
      const state = newFixtureState(conversations(1));
      state.script.push({ pathIncludes: PROBE, ...forced });
      const r = await scheduledSync(state);
      expect(r.result.status).toBe(status);
      expect(r.exit).toBe(1);
    }, 60_000);
  }

  test('a run capped by --limit exits 0: the next run continues it', async () => {
    const r = await scheduledSync(newFixtureState(conversations(3)), ['--limit', '1']);
    expect(r.result).toMatchObject({ status: 'partial', listed: 3, fetched: 1 });
    expect(r.exit).toBe(0);
    expect(r.doctor.status).toBe('ok');
  }, 60_000);

  test('nothing new exits 0', async () => {
    const r = await scheduledSync(newFixtureState([]));
    expect(r.result.status).toBe('nothing_new');
    expect(r.exit).toBe(0);
    expect(r.doctor.status).toBe('ok');
  }, 60_000);
});
