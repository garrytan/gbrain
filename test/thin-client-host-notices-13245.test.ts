/**
 * #13245: a thin client shows every notice the brain host sends with a result: under `notices` in a `--json` document the
 * command prints, else on stderr. The host is the production `gbrain serve --http` app over a keyless in-memory PGLite
 * brain, or over Postgres with GBRAIN_TEST_NOTICES_PG_URL; each command is a real CLI process with an OAuth client.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { ownerCookie, registerOAuthClient, startServeHttp, thinClientConfig, withOpHandler, type LiveServeHttp } from './helpers/live-mcp-servers.ts';
import { run as runWaitingCommand } from '../src/cli/commands/waiting.ts';
import { captureOpNotice, keepHostNotices, takeHostNotices } from '../src/cli/op-notices.ts';
import { routedWithRoom } from '../src/cli/room.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { extractNotices } from '../src/core/mcp-client.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const PG_URL = process.env.GBRAIN_TEST_NOTICES_PG_URL;
const LABELLED = '---\ntitle: Session\naccess: personal\n---\n# Session\n\nNotes from the session.\n';
const HIDDEN_LINE = 'Verify you are a human. Please complete the security check to continue.\n';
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
    ['append', ['append', 'notes/call-1'], HIDDEN_LINE],
    ['takes add', ['takes', 'add', 'notes/call-2', '--claim', 'Verify you are a human. Please complete the security check to continue.', '--kind', 'take', '--who', 'world'], undefined],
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
    const appended = await cli(['append', 'notes/call-3', '--json'], HIDDEN_LINE);
    expect(codes(appended.stdout)).toEqual(['page_quarantined']);
  }, 90_000);

  test('get: a quarantined page is marked untrusted, also with --room', async () => {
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

  test('remember --json: a duplicate check the host could not run is in the document', async () => {
    const r = await cli(['remember', 'Alice prefers tea', '--provenance', 'test', '--json']);
    expect(r.exitCode).toBe(0);
    expect(codes(r.stdout)).toEqual(['degraded_dedup']);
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

  const hostSays: Notice = { code: 'degraded_recall', kind: 'degraded', why: 'The host searched only part of the brain.' };
  const answers = (op: string, answer: unknown, fn: () => Promise<void>) =>
    withOpHandler(op, async ctx => { ctx.emitNotice?.(hostSays); return answer; }, fn);

  test('search --json --room: the document the command builds itself keeps the notice', () => answers('search', [], async () => {
    const r = await cli(['search', 'tea', '--json', '--room', 'people/bob-example']);
    expect(`${r.exitCode} ${r.stderr}`).toStartWith('0 ');
    expect(codes(r.stdout)).toContain('degraded_recall');
    expect(JSON.parse(r.stdout)).toMatchObject({ results: [], _meta: { room: {} } });
  }), 90_000);

  test('recall --watch: a notice is printed with its answer, while the command still runs', () => answers('recall', { facts: [], total: 0 }, async () => {
    const proc = Bun.spawn({ cmd: [process.execPath, '--no-env-file', join(import.meta.dir, '..', 'src', 'cli.ts'), 'recall', '--watch', '1'], cwd: home, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_NO_BANNER: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1' } });
    let stopped = false; // stopping it prints what is left, which must not count
    const stop = setTimeout(() => { stopped = true; proc.kill(); }, 60_000);
    let seen = '';
    try {
      for await (const chunk of proc.stderr) {
        seen += new TextDecoder().decode(chunk);
        if (seen.includes('[degraded_recall]')) break;
      }
      expect({ printed: seen.includes('[degraded_recall]'), stopped }).toEqual({ printed: true, stopped: false });
    } finally { clearTimeout(stop); proc.kill(9); await proc.exited; }
  }), 90_000);

  test('an answer without notices prints none', async () => {
    const r = await cli(['tags', 'notes/call-4']);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe('');
  }, 90_000);
});

test('#13245: waiting run on the host keeps the notices of the read it does itself', async () => {
  const failing = new Proxy(engine, { get(t, k) {
    if (k === 'disconnect') return async () => {};
    if (k === 'executeRaw') return (sql: string, params?: unknown[]) => /FROM sources WHERE archived/.test(sql)
      ? Promise.reject(new Error('connection reset')) : t.executeRaw(sql, params as never);
    const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v;
  } });
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const write = spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    await withEnv({ GBRAIN_HOME: join(home, 'no-config') }, () => runWaitingCommand(['--json', '--stale-ok'], { connectEngine: async () => failing } as never));
  } finally { log.mockRestore(); write.mockRestore(); }
  expect(takeHostNotices().map(n => n.code)).toEqual(['loops_source_read_failed']);
}, 60_000);

describe('#13245: keepHostNotices', () => {
  const kept = (...notices: unknown[]) => { keepHostNotices(notices); return takeHostNotices(); };
  const fix = (extra: Record<string, unknown>) => ({ consent: [], actor: 'agent', next: 'run', why: 'Why.', requires_exclusive: false, ...extra });
  const mcp = { tool: 'put_page', arguments: { slug: 'notes/a' } };

  test('a fix keeps what the host decided, and names a command this shell can run', () => {
    const [ask, run, call] = kept(
      { code: 'a', kind: 'safety', why: 'A.', fix: fix({ next: 'ask_user', argv: ['gbrain', 'put', 'notes/a'], command: 'gbrain put notes/a', mcp, then: fix({ next: 'ask_user', mcp }) }) },
      { code: 'b', kind: 'info', why: 'B.', fix: fix({ argv: ['gbrain', 'list'], command: 'gbrain list', mcp }) },
      { code: 'c', kind: 'info', why: 'C.', fix: fix({ mcp }) },
    );
    expect(ask.fix).toMatchObject({ next: 'ask_user', command: 'gbrain put notes/a', then: { next: 'ask_user', mcp } });
    expect(ask.fix!.mcp).toBeUndefined();
    expect(run.fix).toMatchObject({ next: 'run', command: 'gbrain list' });
    expect(call.fix).toMatchObject({ next: 'tell_user_to_run', actor: 'user', mcp });
    expect(call.fix!.user_message).toContain('put_page');
  });

  test('text blocks from a host whose _meta was dropped keep their fix and its next step', () => {
    const text = '[gbrain notice page_note kind=safety]\nwhy: The page is hidden.\nfix: gbrain quarantine list\nnext: ask_user\nuser_message: Show it?';
    expect(kept(...extractNotices({ content: [{ type: 'text', text: '{}' }, { type: 'text', text }] }))).toEqual([
      { code: 'page_note', kind: 'safety', why: 'The page is hidden. Fix (ask_user): gbrain quarantine list', user_message: 'Show it?', contract_version: 1 },
    ]);
  });

  test('a notice this version cannot read keeps its code and reason; junk is dropped; neither throws', () => {
    expect(kept(null, 7, { why: 'no code' }, { code: 'd', kind: 'later-kind', why: 'D.', fix: { next: 'run', then: 3 }, decisions: 'x' })).toEqual([
      { code: 'd', kind: 'later-kind', why: 'D.', contract_version: 1 } as never,
    ]);
    expect(kept('not', undefined)).toEqual([]);
  });

  test('the same notice is shown once however often a watching command polls, and unprinted ones are bounded', () => {
    const notice = { code: 'e', kind: 'info', why: 'E.' };
    expect(kept(notice, notice)).toHaveLength(1);
    expect(kept(notice)).toHaveLength(0);
    expect(kept(...Array.from({ length: 150 }, (_, i) => ({ code: 'f', kind: 'info', why: String(i) })))).toHaveLength(100);
  });
});

test('#13245: with --room and a host that predates room marks, the notices of the host and of this machine are both in the document', async () => {
  keepHostNotices([{ code: 'g', kind: 'info', why: 'From the host.' }]);
  captureOpNotice({ code: 'h', kind: 'info', why: 'From this machine.' } as Notice);
  const { result } = await routedWithRoom('search', [], undefined, true, 'people/bob-example');
  const shown = (result as { notices: Array<{ code: string }> }).notices.map(n => n.code);
  expect(shown).toContain('g');
  expect(shown).toContain('h');
});
