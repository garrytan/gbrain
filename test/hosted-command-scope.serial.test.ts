/**
 * What a command run inside `gbrain serve` for a CLI sees of "its process" (core/hosted-command.ts): the caller's settings
 * and directory while it runs, this process's own outside and after it; and what a stop or a caller that is gone ends:
 * the open provider request, every later one, and a loop that never waits.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AsyncResource } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDecideConfig } from '../src/core/ai/decide/config.ts';
import { runDecide } from '../src/core/ai/decide/index.ts';
import { chat, configureGateway, embedQuery, rerank, resetGateway } from '../src/core/ai/gateway.ts';
import { _uninstallHostedProcessForTests, callerSettings, HostedCommand, HostedCommandExit, withHostedCommand, type HostedCaller } from '../src/core/hosted-command.ts';
import { isInteractive, ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { terminalAuthorityProblem } from '../src/core/policy/authority.ts';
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
  resetGateway();
  _uninstallHostedProcessForTests();
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

function hosted(over: Partial<HostedCaller> = {}, callerGone = () => false) {
  const stop = new AbortController(), printed: string[] = [];
  const command = new HostedCommand({ argv: ['recall'], cliOptions: {} as HostedCaller['cliOptions'], tty: { stdin: false, stdout: false, stderr: false }, jsonGuard: null, hostBrain: true, cwd: home, env: {}, timeZone: 'UTC', ...over },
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
    const seen = await withHostedCommand(command, async () => {
      later = AsyncResource.bind(() => {
        process.env.GBRAIN_EXAMPLE = 'too late';
        process.env.GBRAIN_SET_LATE = 'yes';
        delete process.env.OPENAI_API_KEY;
        return [process.env.GBRAIN_EXAMPLE, process.cwd()];
      });
      process.env.GBRAIN_SET_HERE = 'yes';
      process.stdout.write('to the caller');
      return { example: process.env.GBRAIN_EXAMPLE, mass: process.env.GBRAIN_ALLOW_MASS_RECONCILE, has: 'GBRAIN_ALLOW_MASS_RECONCILE' in process.env, listed: Object.keys(process.env).includes('GBRAIN_ALLOW_MASS_RECONCILE'),
        copied: { ...process.env }.GBRAIN_EXAMPLE, key: process.env.OPENAI_API_KEY, set: process.env.GBRAIN_SET_HERE, cwd: process.cwd() };
    });
    expect(seen).toEqual({ example: 'shell', mass: undefined, has: false, listed: false, copied: 'shell', key: 'example-key', set: 'yes', cwd: home });
    expect(printed).toEqual(['to the caller']);
    expect([process.env.GBRAIN_EXAMPLE, process.env.GBRAIN_ALLOW_MASS_RECONCILE, process.env.GBRAIN_SET_HERE, process.cwd()]).toEqual(['serve', '1', undefined, own]);
    command.settle(0);
    expect(later()).toEqual(['serve', own]);
    expect([process.env.GBRAIN_EXAMPLE, process.env.GBRAIN_SET_LATE, process.env.OPENAI_API_KEY]).toEqual(['serve', undefined, 'example-key']);
  });
});

test('an agent\'s command beside a serve in the owner\'s terminal is the agent\'s, and the owner\'s beside an agent\'s serve is the owner\'s', async () => {
  const terminal = { stdin: true, stdout: true, stderr: true };
  const who = () => ({ interactive: isInteractive(), marker: ownerWriteAgentMarker(), problem: terminalAuthorityProblem() });
  await withEnv({ CLAUDECODE: undefined, CI: undefined }, async () => {
    const agent = await withHostedCommand(hosted({ tty: terminal, env: { CLAUDECODE: '1' } }).command, async () => who());
    expect(agent).toEqual({ interactive: false, marker: 'CLAUDECODE', problem: { reason: 'agent_marker', marker: 'CLAUDECODE' } });
    expect((await withHostedCommand(hosted().command, async () => who())).problem).toEqual({ reason: 'no_terminal' });
  });
  await withEnv({ CLAUDECODE: '1' }, async () => {
    expect(await withHostedCommand(hosted({ tty: terminal }).command, async () => who())).toEqual({ interactive: true, marker: null, problem: null });
  });
});

test('process.exit ends the command, never this process', async () => {
  const { command } = hosted();
  await expect(withHostedCommand(command, async () => process.exit(4))).rejects.toBeInstanceOf(HostedCommandExit);
  expect(command.exitCode).toBe(4);
});

const decideConfig = readDecideConfig({ 'decide.provider': 'typesafe:jev-1.13.0', 'decide.egress.typesafe.query': 'allow' });
for (const [name, ask] of [
  ['embedding', () => embedQuery('example')],
  ['chat', () => chat({ model: 'ollama:example', messages: [{ role: 'user', content: 'example' }] })],
  ['rerank', () => rerank({ model: 'voyage:rerank-2.5-lite', query: 'example', documents: ['one', 'two'] })],
  ['System One rerank', () => rerank({ model: 'typesafe:jev-1.13.0', query: 'example', documents: ['one', 'two'] })],
  ['decision', () => runDecide({ slot: 'evidence', callSite: 'search', deadlineMs: 20_000, state: { query: { text: 'example', class: 'query' } }, questions: [{ id: 'example', kind: 'noul', instructions: 'Is it an example?' }] }, { engine, config: decideConfig })],
] as Array<[string, () => Promise<unknown>]>) {
  test(`a stop closes the open ${name} request and starts no other`, async () => {
    let requests = 0, closed = 0;
    const provider = Bun.serve({ port: 0, async fetch(request) {
      requests++;
      request.signal.addEventListener('abort', () => { closed++; });
      await new Promise(done => setTimeout(done, 1_500));
      return new Response('{"error":{"message":"busy"}}', { status: 503 });
    } });
    try {
      const url = `http://127.0.0.1:${provider.port}/v1`;
      configureGateway({ embedding_model: 'ollama:nomic-embed-text', embedding_dimensions: 768, base_urls: { ollama: url, voyage: url, typesafe: url }, env: { VOYAGE_API_KEY: 'example', TYPESAFE_API_KEY: 'example' } } as Parameters<typeof configureGateway>[0]);
      const { command, stop } = hosted();
      await withHostedCommand(command, async () => {
        const first = ask().catch((error: unknown) => error);
        for (const end = Date.now() + 5_000; requests === 0 && Date.now() < end;) await Bun.sleep(10);
        expect(requests).toBe(1);
        stop.abort(new Error('SIGINT'));
        expect(await first).toBeInstanceOf(Error);
        expect(await ask().catch((error: unknown) => error)).toBeInstanceOf(Error);
      });
      await Bun.sleep(2_000);
      expect({ requests, closed }).toEqual({ requests: 1, closed: 1 });
    } finally { provider.stop(true); }
  }, 30_000);
}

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
