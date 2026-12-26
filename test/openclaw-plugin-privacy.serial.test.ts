/**
 * The OpenClaw plugin on a real GBrain with one ordinary page and one the owner marked private.
 *
 * Protects: in a conversation other people are in, neither route returns the private page. Route one is the plugin's
 * own `gbrain serve` child, also after the owner opened private pages to local programs. Route two is asking the
 * program that has the brain open. The owner alone still finds pages on both, and the brain is whole afterwards.
 *
 * Serial: real subprocesses over one temp GBRAIN_HOME (PGLite lock).
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemblePlugin } from '../scripts/pack-openclaw-plugin.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { startServeHttp, type ServeHttp } from './helpers/serve-http.ts';

setDefaultTimeout(120_000);
const REPO = join(import.meta.dir, '..');
const OPEN = 'marmalade-example-7';
const PRIVATE = 'quince-example-9';
const owner = { senderIsOwner: true, sessionKey: 'agent:main:dashboard:1' };
const group = { senderIsOwner: true, sessionKey: 'agent:main:telegram:group:1' };
const sessions = { [owner.sessionKey]: { sessionId: 's1', chatType: 'direct' }, [group.sessionKey]: { sessionId: 's1', chatType: 'group' } };

let home: string;
let env: Record<string, string>;
let packageDir: string;

const gbrain = (...args: string[]) => spawnSync(join(home, 'bin/gbrain'), args, { env, encoding: 'utf8' });

/** The same three questions in one conversation: one that finds the open page, two that would find the private one. */
function ask(context: Record<string, unknown>) {
  const calls = [['gbrain_search', { query: 'launch word' }], ['gbrain_query', { query: PRIVATE }], ['gbrain_get_page', { slug: 'private-note' }]];
  const run = spawnSync(Bun.which('node')!, [join(import.meta.dir, 'helpers/openclaw-plugin-host.mjs')], {
    env, encoding: 'utf8',
    input: JSON.stringify({ packageDir, sessions, pluginConfig: { binaryPath: join(home, 'bin/gbrain') }, steps: calls.map(([call, args]) => ({ call, args, context })) }),
  });
  expect({ code: run.status, stderr: run.stderr }).toEqual({ code: 0, stderr: '' });
  return JSON.parse(run.stdout).results as Array<{ ok?: unknown; error?: string }>;
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-openclaw-privacy-'));
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin/gbrain'), `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${join(REPO, 'src/cli.ts')}' "$@"\n`);
  chmodSync(join(home, 'bin/gbrain'), 0o755);
  env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_REMOTE_CLIENT_SECRET: undefined });
  expect(gbrain('init', '--pglite', '--no-embedding', '--non-interactive').status).toBe(0);
  const notes = join(home, 'notes');
  mkdirSync(notes);
  writeFileSync(join(notes, 'open-note.md'), `---\ntitle: Open note\n---\n\nThe launch word is ${OPEN}.\n`);
  writeFileSync(join(notes, 'private-note.md'), `---\ntitle: Private note\nvisibility: private\n---\n\nThe launch word nobody else knows is ${PRIVATE}.\n`);
  expect(gbrain('import', notes, '--no-embed').status).toBe(0);
  packageDir = assemblePlugin(join(home, 'plugin'));
}, 120_000);
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('route one: the plugin\'s own GBrain', () => {
  test('a group finds the open page and never the private one', () => {
    const answers = ask(group);
    expect(JSON.stringify(answers[0].ok)).toContain(OPEN);
    expect(answers[2].error).toContain('page_not_found');
    expect(JSON.stringify(answers)).not.toContain(`is ${PRIVATE}`);
  });

  test('once the owner opens private pages to local programs, a group gets no answers and the owner gets both pages', () => {
    expect(gbrain('config', 'set', 'search.remote_private_pages', 'true').status).toBe(0);
    try {
      for (const answer of ask(group)) expect(answer.error).toContain('private pages');
      const own = ask(owner);
      expect(JSON.stringify(own[0].ok)).toContain(OPEN);
      expect(JSON.stringify(own[2].ok)).toContain(PRIVATE);
    } finally {
      expect(gbrain('config', 'unset', 'search.remote_private_pages').status).toBe(0);
    }
  });
});

describe('route two: another program has the brain open', () => {
  let http: ServeHttp;
  // Like a Claude Code session started from a shell that has a provider key; OpenClaw's GBrain has none.
  beforeAll(async () => { http = await startServeHttp({ cwd: home, env: { ...env, OPENAI_API_KEY: 'example-provider-key' } }); }, 120_000);
  afterAll(async () => { await http?.stop(); });

  test('a group gets a clear message and no page, and the owner finds both', () => {
    for (const answer of ask(group)) expect(answer.error).toContain('open in another program');
    const own = ask(owner);
    expect(own.map((answer) => answer.error)).toEqual([undefined, undefined, undefined]);
    expect(JSON.stringify(own[0].ok)).toContain(OPEN);
    expect(JSON.stringify(own[1].ok)).toContain(PRIVATE);
    expect(JSON.stringify(own[2].ok)).toContain(PRIVATE);
  });

  test('the brain is whole once that program closes', async () => {
    await http.stop();
    expect(JSON.stringify(ask(group)[0].ok)).toContain(OPEN);
    expect(gbrain('get', 'private-note').stdout).toContain(PRIVATE);
  });
});
