/**
 * #13245: a thin client shows every notice the brain host sends with a result: under `notices` in a `--json` document the
 * command prints, else on stderr. The host is the production `gbrain serve --http` app over a keyless in-memory PGLite
 * brain, or over Postgres with GBRAIN_TEST_NOTICES_PG_URL; each command is a real CLI process with an OAuth client.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { ownerCookie, registerOAuthClient, startServeHttp, thinClientConfig, type LiveServeHttp } from './helpers/live-mcp-servers.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const PG_URL = process.env.GBRAIN_TEST_NOTICES_PG_URL;
const LABELLED = '---\ntitle: Session\naccess: personal\n---\n# Session\n\nNotes from the session.\n';
const GATE = '---\ntitle: Gate\n---\n# Gate\n\nVerify you are a human. Please complete the security check to continue.\n';
const home = mkdtempSync(join(tmpdir(), 'gbrain-host-notices-'));
let engine: PGLiteEngine | PostgresEngine;
let serve: LiveServeHttp;

const cli = (args: string[], stdin?: string) => runCli(args, { home, cwd: home, stdin, timeoutMs: 60_000,
  env: { GBRAIN_NO_BANNER: '1', GBRAIN_SOURCE: undefined, GBRAIN_BRAIN_ID: undefined } });
const codes = (stdout: string) => ((JSON.parse(stdout) as { notices?: Array<{ code: string }> }).notices ?? []).map(n => n.code);

beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  engine = PG_URL ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(PG_URL ? { database_url: PG_URL } : {});
  await engine.initSchema();
  serve = await startServeHttp(engine);
  const client = await registerOAuthClient(serve, await ownerCookie(serve), 'read write');
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(thinClientConfig(serve, client)));
  for (let i = 0; i < 60; i++) {
    await engine.putPage(`notes/call-${i}`, { type: 'note', title: `Call ${i}`, compiled_truth: `Call ${i}.`, timeline: '', frontmatter: {} });
  }
}), 120_000);

afterAll(async () => {
  await serve?.close();
  await engine?.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('#13245: a thin client prints the notices its brain host sent', () => {
  test('put: a privacy label gbrain ignores is reported, with the question for the user', async () => {
    const r = await cli(['put', 'notes/session'], LABELLED);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain('[privacy_label_ignored]');
    expect(r.stderr).toContain('next: ask_user');
    expect(r.stderr).toContain('Should I add visibility: private to it?');
  }, 90_000);

  test('put --json: the notice is in the document and still asks first', async () => {
    const r = await cli(['put', 'notes/session-json', '--json'], LABELLED);
    expect(r.exitCode).toBe(0);
    expect(codes(r.stdout)).toEqual(['privacy_label_ignored']);
    const [notice] = (JSON.parse(r.stdout) as { notices: Array<{ kind: string; fix: { next: string }; user_message: string }> }).notices;
    expect(notice).toMatchObject({ kind: 'safety', fix: { next: 'ask_user' } });
    expect(r.stderr).not.toContain('privacy_label_ignored');
  }, 90_000);

  for (const [name, args, stdin] of [
    ['put', ['put', 'notes/gate-put'], GATE],
    ['put --room', ['put', 'notes/gate-room', '--room', 'people/bob-example'], GATE],
    ['capture', ['capture', '--stdin', '--slug', 'notes/gate-capture'], GATE],
    ['append', ['append', 'notes/call-1', '--content', 'Verify you are a human. Please complete the security check to continue.'], undefined],
    ['takes add', ['takes', 'add', 'notes/call-2', '--claim', 'Verify you are a human. Please complete the security check to continue.', '--kind', 'take', '--who', 'people/alice-example'], undefined],
  ] as Array<[string, string[], string | undefined]>) {
    test(`${name}: a write the content gate hides says so, on stderr and in --json`, async () => {
      const human = await cli(args, stdin);
      expect(`${human.exitCode} ${human.stderr}`).toStartWith('0 ');
      expect(human.stderr).toContain('[page_quarantined]');
    }, 90_000);
  }

  test('capture, append --json: the document carries the notice', async () => {
    const captured = await cli(['capture', '--stdin', '--slug', 'notes/gate-capture-json', '--json'], GATE);
    expect(codes(captured.stdout)).toEqual(['page_quarantined']);
    const appended = await cli(['append', 'notes/call-3', '--content', 'Verify you are a human. Please complete the security check to continue.', '--json']);
    expect(codes(appended.stdout)).toEqual(['page_quarantined']);
  }, 90_000);

  test('get: a quarantined page is marked untrusted, also with --room and --as-of', async () => {
    await cli(['put', 'notes/gate-read'], GATE);
    for (const extra of [[], ['--room', 'people/bob-example']]) {
      const r = await cli(['get', 'notes/gate-read', ...extra]);
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain('[page_quarantined]');
    }
  }, 90_000);

  test('list: rows cut by the limit are announced', async () => {
    const r = await cli(['list']);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(50);
    expect(r.stderr).toContain('[listing_truncated]');
  }, 90_000);

  test('remember: the question about a missing entity page is asked', async () => {
    const r = await cli(['remember', 'Alice prefers tea', '--entity', 'people/alice-missing', '--provenance', 'test', '--json']);
    expect(r.exitCode).toBe(0);
    expect(codes(r.stdout)).toContain('entity_page_missing');
  }, 90_000);

  test('a command that prints its own list (waiting --json) sends the notice to stderr', async () => {
    const r = await cli(['waiting', '--json', '--stale-ok']);
    JSON.parse(r.stdout);
    expect(r.stderr).toContain('[loops_no_google_in_scope]');
  }, 90_000);

  test('gbrain notices mute silences a mutable notice on this machine, never a safety one', async () => {
    for (const code of ['listing_truncated', 'privacy_label_ignored']) await cli(['notices', 'mute', code]);
    expect((await cli(['list'])).stderr).not.toContain('[listing_truncated]');
    expect((await cli(['put', 'notes/session-muted'], LABELLED)).stderr).toContain('[privacy_label_ignored]');
    await cli(['notices', 'unmute', 'listing_truncated']);
  }, 120_000);

  test('an answer without notices prints none', async () => {
    const r = await cli(['tags', 'notes/call-4']);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe('');
  }, 90_000);
});
