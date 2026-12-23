/**
 * What a command run inside `gbrain serve` for a CLI sees of "its process" (core/hosted-command.ts): the caller's settings
 * and directory while it runs, this process's own outside and after it; and what a stop or a caller that is gone ends:
 * the open provider request, every later one, and a loop that never waits.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, embedQuery, resetGateway } from '../src/core/ai/gateway.ts';
import { _uninstallHostedProcessForTests, callerSettings, HostedCommand, HostedCommandExit, withHostedCommand, type HostedCaller } from '../src/core/hosted-command.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCallerShell } from '../src/core/session-cwd.ts';
import { adoptLegacyArchive } from '../src/core/transcripts/archive.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'hosted-scope-'));
let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => {
  _uninstallHostedProcessForTests();
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

function hosted(over: Partial<HostedCaller> = {}, callerGone = () => false) {
  const stop = new AbortController(), printed: string[] = [];
  const command = new HostedCommand({ argv: ['recall'], cliOptions: {} as HostedCaller['cliOptions'], interactive: false, humanStdout: false, humanStderr: false, jsonGuard: null, hostBrain: true, env: {}, timeZone: 'UTC', ...over },
    { signal: stop.signal, print: (_, text) => { printed.push(text); }, ask: async () => null, stopsItself: () => undefined, callerGone });
  return { command, stop, printed };
}

test('settings and directory are the caller\'s in the scope, and this process\'s own outside and after it', async () => {
  await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1', GBRAIN_EXAMPLE: 'serve', OPENAI_API_KEY: 'example-key' }, async () => {
    const own = process.cwd();
    expect(Object.keys(callerSettings())).toContain('GBRAIN_EXAMPLE');
    expect(Object.keys(callerSettings())).not.toContain('OPENAI_API_KEY');
    const { command, printed } = hosted({ env: { GBRAIN_EXAMPLE: 'shell' } });
    let later!: () => unknown;
    const seen = await withHostedCommand(command, () => withCallerShell(home, {}, async () => {
      later = () => [process.env.GBRAIN_EXAMPLE, process.cwd()];
      const bound = (await import('node:async_hooks')).AsyncResource.bind(later);
      later = bound as () => unknown;
      process.env.GBRAIN_SET_HERE = 'yes';
      process.stdout.write('to the caller');
      return { example: process.env.GBRAIN_EXAMPLE, mass: process.env.GBRAIN_ALLOW_MASS_RECONCILE, has: 'GBRAIN_ALLOW_MASS_RECONCILE' in process.env, listed: Object.keys(process.env).includes('GBRAIN_ALLOW_MASS_RECONCILE'),
        copied: { ...process.env }.GBRAIN_EXAMPLE, key: process.env.OPENAI_API_KEY, set: process.env.GBRAIN_SET_HERE, cwd: process.cwd() };
    }));
    expect(seen).toEqual({ example: 'shell', mass: undefined, has: false, listed: false, copied: 'shell', key: 'example-key', set: 'yes', cwd: home });
    expect(printed).toEqual(['to the caller']);
    expect([process.env.GBRAIN_EXAMPLE, process.env.GBRAIN_ALLOW_MASS_RECONCILE, process.env.GBRAIN_SET_HERE, process.cwd()]).toEqual(['serve', '1', undefined, own]);
    command.settle(0);
    expect(later()).toEqual(['serve', own]);
  });
});

test('process.exit ends the command, never this process', async () => {
  const { command } = hosted();
  await expect(withHostedCommand(command, async () => process.exit(4))).rejects.toBeInstanceOf(HostedCommandExit);
  expect(command.exitCode).toBe(4);
});

test('a stop closes the open provider request and starts no other', async () => {
  let requests = 0, closed = 0;
  const provider = Bun.serve({ port: 0, async fetch(request) {
    requests++;
    request.signal.addEventListener('abort', () => { closed++; });
    await new Promise(done => setTimeout(done, 1_500));
    return new Response('{"error":{"message":"busy"}}', { status: 503 });
  } });
  try {
    configureGateway({ embedding_model: 'openai-compatible:example-embed', embedding_dimensions: 8, base_urls: { 'openai-compatible': `http://127.0.0.1:${provider.port}/v1` }, env: {} } as Parameters<typeof configureGateway>[0]);
    const { command, stop } = hosted();
    await withHostedCommand(command, async () => {
      const first = embedQuery('example').catch((error: unknown) => error);
      while (requests === 0) await Bun.sleep(10);
      stop.abort(new Error('SIGINT'));
      expect(await first).toBeInstanceOf(Error);
      await expect(embedQuery('another example')).rejects.toMatchObject({ message: expect.stringContaining('stopped') });
    });
    await Bun.sleep(2_000);
    expect({ requests, closed }).toEqual({ requests: 1, closed: 1 });
  } finally { provider.stop(true); resetGateway(); }
}, 30_000);

test('adopting an old archive for a caller that is gone marks no day', async () => {
  const old = join(home, 'old');
  mkdirSync(old);
  for (let day = 1; day <= 28; day++) for (let i = 0; i < 10; i++) writeFileSync(join(old, `2026-02-${String(day).padStart(2, '0')}-${i}.md`), '# A day\n');
  const adopted = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM config WHERE key LIKE 'transcripts.archive.legacy%'"))[0]!.n;
  let checks = 0;
  const { command } = hosted({}, () => ++checks > 1);
  await expect(withHostedCommand(command, () => withCallerShell(home, {}, () => adoptLegacyArchive(engine, { dir: 'old', apply: true })))).rejects.toMatchObject({ name: 'AbortError' });
  expect(await adopted()).toBe(0);
  const result = await withHostedCommand(hosted().command, () => withCallerShell(home, {}, () => adoptLegacyArchive(engine, { dir: 'old', apply: true })));
  expect({ dir: result.dir, days: result.covered.length, saved: await adopted() }).toEqual({ dir: 'old', days: 28, saved: 28 });
});
