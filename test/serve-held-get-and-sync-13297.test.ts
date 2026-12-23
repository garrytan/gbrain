/**
 * #13297: `gbrain get` of a page stored in segments, `gbrain get --as-of`, and `gbrain sync --source` on a plain folder
 * and on a connector print the same output and leave the same exit code while a live `gbrain serve` holds the PGLite
 * brain as without one. Real CLI, real stdio serve, synthetic Slack. The reads run on one brain directly and then
 * through the serve; the syncs run on twin sources.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { persistenceSocketPathForConfig, requestPersistenceAdministration, requestPersistenceCapabilities } from '../src/core/persistence/ipc.ts';
import { withEnv } from './helpers/with-env.ts';
import { slackTestToken, slackTs } from './helpers/slack-fixture.ts';

const root = join(import.meta.dir, '..');
const home = mkdtempSync(join(tmpdir(), 'gbrain-13297-'));
const databasePath = join(home, '.gbrain', 'brain.pglite');
const slackLog = join(home, 'slack.log'), gate = join(home, 'gate');
const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined,
  OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, VOYAGE_API_KEY: undefined, GEMINI_API_KEY: undefined, GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0',
  GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NON_INTERACTIVE: '1', NO_COLOR: '1', SLACK_STUB_FILE: join(home, 'slack.json'), SLACK_STUB_LOG: slackLog, EXAMPLE_SLACK_TOKEN: slackTestToken() };
const command = (args: string[]) => [process.execPath, '--no-env-file', '--preload', join(import.meta.dir, 'fixtures/slack-fetch-preload.ts'), join(root, 'src/cli.ts'), ...args];

interface Ran { code: number; out: string; err: string }
const start = (args: string[], stdin?: string, extra: Record<string, string> = {}) => Bun.spawn(command(args), { cwd: home, env: { ...env, ...extra },
  stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
async function finish(child: ReturnType<typeof start>): Promise<Ran> {
  const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
  return { code, out, err };
}
const cli = (args: string[], stdin?: string) => finish(start(args, stdin));
async function ok(args: string[], stdin?: string): Promise<Ran> {
  const ran = await cli(args, stdin);
  if (ran.code !== 0) throw new Error(`gbrain ${args.join(' ')} exited ${ran.code}: ${ran.err}`);
  return ran;
}

let serve: ReturnType<typeof Bun.spawn> | undefined;
let serveOut = '', serveErr = '', nextId = 1;
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await check()) return;
  throw new Error(`timed out waiting for ${what}: ${serveErr.slice(-2000)}`);
}
async function drain(stream: ReadableStream<Uint8Array>, add: (text: string) => void) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) add(decoder.decode(chunk));
}
async function rpc(method: string, params: Record<string, unknown>): Promise<Record<string, any>> {
  const id = nextId++;
  (serve!.stdin as unknown as { write(text: string): void }).write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  let answer: Record<string, any> | undefined;
  await until(() => { answer = serveOut.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)).find(message => message.id === id); return answer !== undefined; }, `the ${method} answer`);
  return answer!;
}
async function startServe(extra: Record<string, string> = {}) {
  serveOut = '';
  serve = Bun.spawn(command(['serve']), { cwd: home, env: { ...env, ...extra }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  void drain(serve.stdout as ReadableStream<Uint8Array>, text => { serveOut += text; });
  void drain(serve.stderr as ReadableStream<Uint8Array>, text => { serveErr += text; });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'example-test', version: '1' } });
  await until(async () => { try { await requestPersistenceCapabilities(persistenceSocketPathForConfig({ engine: 'pglite', database_path: databasePath })!, 500); return true; } catch { return false; } }, 'the owner socket');
}
async function stopServe() {
  if (!serve) return;
  serve.kill('SIGTERM');
  const timer = setTimeout(() => serve?.kill('SIGKILL'), 15_000);
  await serve.exited;
  clearTimeout(timer);
  serve = undefined;
}

const line = 'A synthetic line about the acme-example rollout, number ';
const page = (frontmatter: string) => {
  let text = `---\n${frontmatter}\n---\n# Example page\n\n`;
  for (let i = 0; text.length < 1_200_000; i++) text += `${line}${i}.${i % 20 === 19 ? '\n\n' : '\n'}`;
  return text;
};
const READS: string[][] = [
  ['get', 'big', '--source', 'default'],
  ['get', 'big'],
  ['get', 'big', '--json'],
  ['get', 'big', '--room', 'alice-example'],
  ['get', 'transcripts/big'],
  ['get', 'transcripts/big', '--json'],
  ['get', 'dated', '--as-of', '2025-06-01'],
  ['get', 'dated', '--as-of', '2025-06-01', '--json'],
  ['get', 'dated', '--as-of', '2026-06-01'],
  ['get', 'dated', '--as-of', '2026-06-01', '--json'],
  ['get', 'dated', '--as-of', '2026-06-01', '--room', 'alice-example'],
  ['get', 'big', '--as-of', '2025-06-01'],
  ['get', 'big#line=42'],
  ['get', 'gone'],
  ['get', 'gone', '--include-deleted'],
  ['get', 'gone', '--include-deleted', '--json'],
  ['get', 'missing-example'],
];
/** One source per run of each twin: `-a` syncs directly, `-b` through the serve. */
const SYNCS: Array<{ kind: 'plain' | 'chat'; args: string[]; by?: 'repo' | 'env' }> = [
  { kind: 'plain', args: ['--dry-run'] }, { kind: 'plain', args: ['--workers', '0'] }, { kind: 'plain', args: [] }, { kind: 'plain', args: ['--json'] },
  { kind: 'chat', args: ['--full', '--reset-checkpoint', '--json'] }, { kind: 'chat', args: [] }, { kind: 'chat', args: ['--json'] },
  { kind: 'chat', args: ['--dry-run', '--json'] }, { kind: 'plain', args: ['--json'], by: 'repo' }, { kind: 'plain', args: ['--timeout', '30s'], by: 'repo' }, { kind: 'chat', args: ['--json'], by: 'env' },
];
const name = (args: string[]) => args.join(' ');
const syncArgs = (sync: typeof SYNCS[number], twin: 'a' | 'b') => ['sync', ...(sync.by === 'env' ? [] : [sync.by === 'repo' ? '--repo' : '--source', `${sync.kind}-${twin}`]), ...sync.args];
const runSync = (sync: typeof SYNCS[number], twin: 'a' | 'b') => finish(start(syncArgs(sync, twin), undefined, sync.by === 'env' ? { GBRAIN_SOURCE: `${sync.kind}-${twin}` } : {}));
/** The twins differ in their id and place in the brain's journal, and every run in its clock readings. */
const comparable = (ran: Ran, twin: 'a' | 'b') => ({ code: ran.code, out: ran.out.replaceAll(`plain-${twin}`, 'plain-X').replaceAll(`chat-${twin}`, 'chat-X')
  .replace(/\(\d+\.\d+s\)/g, '(TIME)').replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"TIME"').replace(/"committed_through_request":\d+/g, '"committed_through_request":"N"') });
const direct = new Map<string, Ran>();
const lastSync = async (source: string) => {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: databasePath });
  try { return (await engine.executeRaw<{ at: string | null }>('SELECT last_sync_at::text AS at FROM sources WHERE id=$1', [source]))[0]!.at; } finally { await engine.disconnect(); }
};

beforeAll(async () => {
  const day = 86_400_000, now = Date.now();
  writeFileSync(slackLog, '');
  writeFileSync(join(home, 'slack.json'), JSON.stringify({ teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, channels: [{ id: 'CGENERAL01', name: 'general',
    messages: [4, 3, 2, 1].map(d => ({ ts: slackTs(now - d * day), user: 'UALICE0001', text: `Synthetic launch note, day minus ${d}.` })) }] }));
  await ok(['init', '--pglite', '--no-embedding', '--non-interactive']);
  for (const twin of ['a', 'b']) {
    mkdirSync(join(home, `plain-${twin}`));
    writeFileSync(join(home, `plain-${twin}`, `note-${twin}.md`), '# Example note\n\nAn observation about acme-example.\n');
    await ok(['sources', 'add', `plain-${twin}`, '--path', join(home, `plain-${twin}`), '--force']);
  }
  for (const id of ['chat-a', 'chat-b', 'chat-stop', 'chat-gone']) await ok(['sources', 'add', id, '--kind', 'slack', '--channels', 'CGENERAL01', '--token-env', 'EXAMPLE_SLACK_TOKEN']);
  await ok(['put', 'big', '--source', 'default'], page('type: note\ntitle: Big page'));
  await ok(['put', 'transcripts/big', '--source', 'default'], page('type: transcript\ntitle: Big transcript'));
  await ok(['put', 'dated', '--source', 'default'], page('type: note\ntitle: Dated page\nvalid_from: 2026-01-01'));
  await ok(['put', 'gone', '--source', 'default'], page('type: note\ntitle: Deleted page'));
  await ok(['delete', 'gone', '--source', 'default', '--expected-revision', JSON.parse((await ok(['get', 'gone', '--json'])).out).revision]);
  for (const read of READS) direct.set(name(read), await cli(read));
  for (const sync of SYNCS) direct.set(name(syncArgs(sync, 'a')), await runSync(sync, 'a'));
}, 300_000);
afterAll(async () => { await stopServe(); rmSync(home, { recursive: true, force: true }); }, 30_000);

test('the direct runs are the behavior the issue asks for', () => {
  expect(direct.get('get big')!.code).toBe(0);
  expect(direct.get('get big')!.out.length).toBeGreaterThan(1_200_000);
  expect(direct.get('get gone --include-deleted')!.out.length).toBeGreaterThan(1_200_000);
  expect(direct.get('get dated --as-of 2025-06-01')!.code).toBe(15);
  expect(direct.get('get dated --as-of 2026-06-01')!.out.length).toBeGreaterThan(1_190_000);
  expect(direct.get('sync --source plain-a')!.code).toBe(0);
  expect(direct.get('sync --source plain-a')!.out).toContain('+1 added');
  expect(JSON.parse(direct.get('sync --source chat-a --full --reset-checkpoint --json')!.out)).toMatchObject({ sync_status: 'synced', added: 4 });
});

test('get and sync answer the same through a live serve, whose stdout stays JSON-RPC', async () => {
  await startServe();
  for (const read of READS) {
    const served = await cli(read);
    const want = direct.get(name(read))!;
    expect({ read: name(read), code: served.code, bytes: served.out.length }).toEqual({ read: name(read), code: want.code, bytes: want.out.length });
    expect(served.out === want.out).toBe(true);
  }
  for (const sync of SYNCS) {
    const served = await runSync(sync, 'b');
    expect({ sync: name(sync.args), ...comparable(served, 'b') }).toEqual({ sync: name(sync.args), ...comparable(direct.get(name(syncArgs(sync, 'a')))!, 'a') });
  }
  // `sync --repo $UNSET`, quoted or not, in a shell whose GBRAIN_SOURCE names a connector.
  writeFileSync(slackLog, '');
  for (const args of [['sync', '--repo', '--json'], ['sync', '--json', '--repo', '']]) {
    const dangling = await finish(start(args, undefined, { GBRAIN_SOURCE: 'chat-b' }));
    expect({ code: dangling.code, message: JSON.parse(dangling.out).message, slack: readFileSync(slackLog, 'utf8') }).toEqual({ code: 1, message: '--repo requires a value.', slack: '' });
  }
  for (const message of serveOut.split('\n').filter(Boolean)) expect(JSON.parse(message)).toMatchObject({ jsonrpc: '2.0' });
}, 240_000);

test('a remote or stdio registration can neither start, poll, answer nor stop a hosted sync', async () => {
  const socket = persistenceSocketPathForConfig({ engine: 'pglite', database_path: databasePath })!;
  const { brain_id, administration, administration_extensions } = await requestPersistenceCapabilities(socket);
  expect(administration_extensions).toContain('writer_source_sync');
  expect(administration).not.toContain('writer_source_sync');
  const stdio = JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', `${brain_id}.stdio.json`), 'utf8'));
  for (const action of ['start', 'poll', 'answer', 'stop']) {
    await expect(requestPersistenceAdministration(socket, { version: 1, kind: 'administration', brain_id, operation: 'writer_source_sync', registration: { ...stdio, lane: 'cli' },
      params: { action, run_id: crypto.randomUUID(), args: ['--source', 'plain-b'], cwd: home, env: {}, brain: null, brain_id: 'host', interactive: false, pid: process.pid, after: 0, yes: true } })).rejects.toMatchObject({ code: 'permission_denied' });
  }
}, 60_000);

test('while a connector sync waits on its provider the serve answers; Ctrl-C and SIGTERM stop it, and the next run finishes it', async () => {
  await stopServe();
  expect(await lastSync('chat-stop')).toBeNull();
  await startServe({ SLACK_STUB_GATE: gate });
  for (const [signal, code] of [['SIGINT', 1], ['SIGTERM', 143]] as const) {
    writeFileSync(slackLog, '');
    const child = start(['sync', '--source', 'chat-stop']);
    const ran = finish(child);
    await until(() => readFileSync(slackLog, 'utf8').includes('conversations.history'), 'the sync to reach Slack');
    expect((await rpc('tools/call', { name: 'get_page', arguments: { slug: 'big', body: 'none' } })).result.isError ?? false).toBe(false);
    const sent = Date.now();
    child.kill(signal);
    expect({ signal, code: (await ran).code }).toEqual({ signal, code });
    expect(Date.now() - sent).toBeLessThan(5_000);
  }
  // An owner too busy to take the stop drops the run of a CLI that is gone, as soon as it is free again.
  writeFileSync(slackLog, '');
  const gone = start(['sync', '--source', 'chat-gone']);
  await until(() => readFileSync(slackLog, 'utf8').includes('conversations.history'), 'the sync to reach Slack');
  serve!.kill('SIGSTOP');
  gone.kill('SIGTERM');
  expect(await gone.exited).toBe(143);
  serve!.kill('SIGCONT');
  await new Promise(r => setTimeout(r, 3_000));
  writeFileSync(gate, '');
  const again = await cli(['sync', '--source', 'chat-gone']);
  expect({ code: again.code, added: again.out.includes('+4 added'), err: again.code ? again.err : '' }).toEqual({ code: 0, added: true, err: '' });
  // The stopped run let go of the source, and the serve holds no run back: the next one starts and reaches Slack.
  await stopServe();
  expect(await lastSync('chat-stop')).toBeNull();
  writeFileSync(gate, '');
  await startServe({ SLACK_STUB_GATE: gate });
  const finished = await cli(['sync', '--source', 'chat-stop']);
  expect(finished.code).toBe(0);
  expect(finished.out).toContain('+4 added');
}, 240_000);
