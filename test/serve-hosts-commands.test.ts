/**
 * Commands that need the brain work while a live `gbrain serve` holds a PGLite brain, and answer as they do without one:
 * `sources status --holds`, `sources list`, `repair file-drift`, `recall`, `config get|set memory.*`, `transcripts archive`
 * and `sync --source <id>` without `--no-pull` (#12386). Real CLI, real stdio serve. Every command runs once with no serve
 * and once beside it; the ones that write run on twins (`-a` direct, `-b` through the serve). The serve has another
 * directory, time zone and settings than the shell the commands are typed in.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistenceSocketPathForConfig, requestPersistenceAdministration, requestPersistenceCapabilities } from '../src/core/persistence/ipc.ts';

const cliPath = join(import.meta.dir, '..', 'src/cli.ts');
const home = mkdtempSync(join(tmpdir(), 'gbrain-hosted-'));
const notes = join(home, 'notes');
const elsewhere = join(home, 'elsewhere');
/** What the shell and the serve set differently. */
const SHELL = { GBRAIN_FAIL_ON_EMPTY: '1', GBRAIN_CHAT_MODEL: 'openai:example-chat', TZ: 'Pacific/Honolulu' };
const SERVE = { GBRAIN_ALLOW_MASS_RECONCILE: '1', TZ: 'Pacific/Kiritimati' };
const socket = persistenceSocketPathForConfig({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') })!;
const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined,
  OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, VOYAGE_API_KEY: undefined, GEMINI_API_KEY: undefined, GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0',
  GBRAIN_SKIP_STARTUP_HOOKS: '1', NO_COLOR: '1' };

interface Ran { code: number; out: string; err: string }
const start = (args: string[], opts: { stdin?: string; env?: Record<string, string> } = {}) => Bun.spawn([process.execPath, '--no-env-file', cliPath, ...args], { cwd: home, env: { ...env, ...opts.env },
  stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]), stdout: 'pipe', stderr: 'pipe' });
async function cli(args: string[], opts: Parameters<typeof start>[1] = {}): Promise<Ran> {
  const child = start(args, opts);
  const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
  return { code, out, err };
}
async function ok(args: string[], stdin?: string): Promise<Ran> {
  const ran = await cli(args, { stdin });
  if (ran.code !== 0) throw new Error(`gbrain ${args.join(' ')} exited ${ran.code}: ${ran.err}`);
  return ran;
}
const git = (...args: string[]) => execFileSync('git', ['-C', notes, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
const note = (title: string, line: string) => `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\n${line}\n`;

let serve: ReturnType<typeof Bun.spawn> | undefined;
let serveOut = '';
async function startServe() {
  serve = Bun.spawn([process.execPath, '--no-env-file', cliPath, 'serve'], { cwd: elsewhere, env: { ...env, ...SERVE }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  void (async () => { const decoder = new TextDecoder(); for await (const chunk of serve!.stdout as ReadableStream<Uint8Array>) serveOut += decoder.decode(chunk); })();
  (serve.stdin as unknown as { write(text: string): void }).write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'example-test', version: '1' } } }) + '\n');
  for (const end = Date.now() + 60_000; ; await new Promise(r => setTimeout(r, 50))) {
    try { await requestPersistenceCapabilities(socket, 500); return; } catch (error) { if (Date.now() > end) throw error; }
  }
}
async function stopServe() {
  if (!serve) return;
  serve.kill('SIGTERM');
  await serve.exited;
  serve = undefined;
}

/** Clock readings, places in the write journal, which of the twins ran, and whether a serve is there to work the journal off. */
const plain = (text: string, twin: 'a' | 'b') => text.replaceAll(`drift-${twin}`, 'drift-X').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, 'TIME').replace(/"(elapsed_ms|lag_seconds|oldest_age_seconds)": \d+/g, '"$1": 0')
  .replace(/\b[0-9a-f]{64}\b/g, 'HASH').replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/g, 'UUID').replace(/\b[0-9a-f]{12}\b/g, 'HASH12').replace(/"(lifetime_ids|receipt_bytes|used|committed_through_request)": \d+/g, '"$1": 0').replace('"consumer": "local"', '"consumer": null').replace(/\b\d+[smh]\b */g, 'AGE ');
const drift = (twin: 'a' | 'b', ...args: string[]) => ['repair', 'file-drift', '--source', 'notes', '--slug', `drift-${twin}`, '--prefer', 'file', ...args];
/** Pages whose files were removed: more of them than a sync or a repair deletes without GBRAIN_ALLOW_MASS_RECONCILE. */
const GONE = Array.from({ length: 21 }, (_, i) => `bulk/page-${i + 1}`);
const gone = (...args: string[]) => ['repair', 'file-drift', '--source', 'notes', ...GONE.slice(0, 15).flatMap(slug => ['--slug', slug]), '--prefer', 'file', ...args];
/** In order: later ones see what earlier ones wrote. `{hash}` is the hash of the last preview. */
const COMMANDS: Array<(twin: 'a' | 'b') => string[]> = [
  () => ['sources', 'status', 'notes', '--json', '--holds'],
  () => ['sources', 'status', 'notes'],
  () => ['sources', 'status', 'missing-example', '--json'],
  () => ['sources', 'list'],
  () => ['recall', '--entity', 'people/alice-example', '--json'],
  () => ['recall', 'people/alice-example'],
  () => ['recall', '--limit', 'many', '--since', '1d', '--since-last-run'],
  () => ['config', 'get', 'memory.agent_writeback'],
  () => ['config', 'set', 'memory.agent_writeback', 'sometimes'],
  () => ['transcripts', 'archive', 'status', '--json'],
  () => ['transcripts', 'archive', 'run', '--dry-run', '--json'],
  () => ['transcripts', 'archive', 'run', '--quiet-minutes', 'soon'],
  twin => drift(twin),
  twin => drift(twin, '--json'),
  twin => drift(twin, '--json', '--dry-run'),
  twin => ['repair', '--source', 'notes', 'file-drift', '--slug', `drift-${twin}`, '--prefer', 'file', '--json'],
  twin => drift(twin, '--json', '--apply', '--expect', '{hash}'),
  twin => drift(twin, '--apply', '--expect', '{hash}'),
  twin => drift(twin, '--json', '--apply', '--expect', '{hash}', '--yes'),
  twin => drift(twin, '--json'),
  () => ['recall', 'people/missing-example', '--json'],
  () => ['config', 'get', 'chat_model'],
  () => ['transcripts', 'archive', 'adopt-legacy', '--dir', 'old', '--json'],
  () => ['transcripts', 'archive', 'adopt-legacy', '--dir', 'missing-old', '--json'],
  () => gone('--json'),
  () => gone('--json', '--apply', '--expect', '{hash}', '--yes'),
  () => ['get', 'bulk/page-1', '--source', 'notes'],
  twin => ['repair', '--source=notes', 'file-drift', '--slug', `drift-${twin}`, '--prefer', 'file', '--json'],
];
async function runAll(twin: 'a' | 'b'): Promise<Array<{ command: string; code: number; out: string; err: string }>> {
  const results = [];
  let hash = '';
  for (const command of COMMANDS) {
    const args = command(twin).map(arg => arg === '{hash}' ? hash : arg);
    const ran = await cli(args, { env: SHELL });
    if (args[1] === 'file-drift' && args.includes('--json') && !args.includes('--apply') && ran.code === 0) hash = JSON.parse(ran.out).results[0].preview_hash ?? hash;
    results.push({ command: plain(args.join(' '), twin), code: ran.code, out: plain(ran.out, twin), err: plain(ran.err, twin).split('\n').filter(line => !/^\[(backup|gbrain|models|repair\.)/.test(line)).join('\n') });
  }
  return results;
}
let direct: Awaited<ReturnType<typeof runAll>>;

beforeAll(async () => {
  mkdirSync(join(notes, 'bulk'), { recursive: true });
  for (const [dir, day] of [[home, '2026-01-01'], [elsewhere, '2026-02-02']] as const) { mkdirSync(join(dir, 'old'), { recursive: true }); writeFileSync(join(dir, 'old', `${day}.md`), '# A day\n'); }
  for (const slug of GONE) writeFileSync(join(notes, `${slug}.md`), note(slug, 'One of many.'));
  git('init', '-q');
  for (const twin of ['a', 'b']) writeFileSync(join(notes, `drift-${twin}.md`), note(`Drift ${twin}`, 'First version.'));
  git('add', '-A'); git('commit', '-qm', 'one');
  await ok(['init', '--pglite', '--no-embedding', '--non-interactive']);
  await ok(['sources', 'add', 'notes', '--path', notes]);
  await ok(['sync', '--source', 'notes']);
  await ok(['put', 'people/alice-example', '--source', 'default'], note('Alice Example', 'A synthetic person.'));
  await ok(['remember', 'Alice Example works at acme-example', '--entity', 'people/alice-example', '--content-origin', 'user_said', '--provenance', 'chat']);
  writeFileSync(join(notes, 'held.md'), '---\ntitle: [broken\n---\n# Held\n');
  git('add', '-A'); git('commit', '-qm', 'two');
  await ok(['sync', '--source', 'notes']);
  for (const twin of ['a', 'b']) writeFileSync(join(notes, `drift-${twin}.md`), note(`Drift ${twin}`, 'Edited in the file.'));
  for (const slug of GONE.slice(0, 15)) rmSync(join(notes, `${slug}.md`));
  git('add', 'bulk'); git('commit', '-qm', 'three');
  direct = await runAll('a');
}, 300_000);
afterAll(async () => { await stopServe(); rmSync(home, { recursive: true, force: true }); }, 30_000);

test('the direct runs are the behavior to match', () => {
  const status = JSON.parse(direct[0]!.out);
  expect(status.sources[0].git_holds).toMatchObject({ count: 1, items: [{ path: 'held.md', code: 'invalid_frontmatter', reason: 'needs_interpretation' }] });
  expect(direct.slice(12).map(run => run.code)).toEqual([0, 0, 0, 0, 3, 3, 0, 0, 12, 0, 0, 2, 0, 1, 0, 0]);
  expect(JSON.parse(direct[18]!.out).results[0]).toMatchObject({ applied: 1, complete: true });
  expect(direct[9]!.out).toContain('Pacific/Honolulu');
  expect(direct[21]!.out).toContain('openai:example-chat');
  expect(JSON.parse(direct[22]!.out).covered).toEqual([{ harness: '*', day: '2026-01-01', file: '2026-01-01.md' }]);
  expect(direct[25]!.out + direct[25]!.err).toContain('ghost_mass_delete_refused');
});

test('every command answers the same beside a live serve, whose stdout stays JSON-RPC', async () => {
  await startServe();
  const pid = serve!.pid;
  const served = await runAll('b');
  for (const [i, run] of served.entries()) expect(run).toEqual(direct[i]!);
  expect((await ok(['get', 'drift-b', '--source', 'notes'])).out).toContain('Edited in the file.');
  for (const message of serveOut.split('\n').filter(Boolean)) expect(JSON.parse(message)).toMatchObject({ jsonrpc: '2.0' });
  expect(serve!.exitCode).toBeNull();
  expect(serve!.pid).toBe(pid);
}, 240_000);

test('an apply leaves a page alone whose file changed after the preview', async () => {
  writeFileSync(join(notes, 'drift-b.md'), note('Drift b', 'A second edit in the file.'));
  const hash = JSON.parse((await ok(drift('b', '--json'))).out).results[0].preview_hash;
  writeFileSync(join(notes, 'drift-b.md'), note('Drift b', 'A third edit, never previewed.'));
  const applied = await cli(drift('b', '--json', '--apply', '--expect', hash, '--yes'));
  expect(JSON.parse(applied.out).results[0]).toMatchObject({ applied: 0, outcomes: { changed_since_preview: 1 } });
  expect((await ok(['get', 'drift-b', '--source', 'notes'])).out).toContain('Edited in the file.');
  expect(readFileSync(join(notes, 'drift-b.md'), 'utf8')).toContain('A third edit, never previewed.');
}, 120_000);

test('config set, an archive run and sync --source write through the serve', async () => {
  expect((await ok(['config', 'set', 'memory.agent_writeback', 'off'])).out).toContain('Set memory.agent_writeback = off');
  expect((await ok(['config', 'get', 'memory.agent_writeback'])).out.trim()).toBe('off');
  const archive = await cli(['transcripts', 'archive', 'run', '--json']);
  expect({ code: archive.code, errors: JSON.parse(archive.out).errors }).toEqual({ code: 0, errors: [] });
  writeFileSync(join(notes, 'new.md'), note('New', 'Added beside the serve.'));
  git('add', 'new.md'); git('commit', '-qm', 'four');
  const synced = await cli(['sync', '--source', 'notes']);
  expect({ code: synced.code, notes: synced.err.split('--no-pull is implied').length - 1 }).toEqual({ code: 0, notes: 1 });
  expect((await ok(['get', 'new', '--source', 'notes'])).out).toContain('Added beside the serve.');
  expect((await cli(['sync', '--source', 'notes', '--no-pull'])).err).not.toContain('is implied');
}, 120_000);

test('a question is asked in the caller\'s terminal: yes applies, no and a stop change nothing', async () => {
  const { brain_id, administration, administration_extensions } = await requestPersistenceCapabilities(socket);
  expect(administration_extensions).toContain('writer_command');
  expect(administration).not.toContain('writer_command');
  const registration = JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', `${brain_id}.cli.json`), 'utf8'));
  const run_id = () => crypto.randomUUID();
  const send = (params: Record<string, unknown>, as = registration) => requestPersistenceAdministration(socket, { version: 1, kind: 'administration', brain_id, operation: 'writer_command', registration: { ...as, lane: 'cli' }, params }) as Promise<Record<string, any>>;
  const begin = (id: string, args: string[], over: Record<string, unknown> = {}) => send({ action: 'start', run_id: id, args, cwd: home, env: {}, brain: null, brain_id: 'host', pid: process.pid, interactive: true, home: join(home, '.gbrain'), user_home: home,
    caller: { cli_options: { quiet: false, progressJson: false, progressInterval: 1000, timeoutMs: null, explain: false, brain: null }, tty: { stdin: true, stdout: true, stderr: true }, json_guard: null, host_brain: true, settings: {}, time_zone: 'UTC' }, ...over });
  const poll = async (id: string, until: 'question' | 'done') => {
    for (let after = 0; ;) { const answer = await send({ action: 'poll', run_id: id, after }); after = answer.next; if (answer[until]) return answer; }
  };
  const hash = JSON.parse((await ok(drift('b', '--json'))).out).results[0].preview_hash;
  const apply = drift('b', '--apply', '--expect', hash);
  for (const [reply, code] of [[{ action: 'answer', text: 'n' }, 3], [{ action: 'answer', text: null }, 3], [{ action: 'stop' }, 3]] as const) {
    const id = run_id();
    expect(await begin(id, apply)).toEqual({ hosted: true });
    expect((await poll(id, 'question')).question).toContain('[y/N]');
    await send({ ...reply, run_id: id });
    expect((await poll(id, 'done')).done).toEqual({ exit_code: code });
  }
  expect((await ok(['get', 'drift-b', '--source', 'notes'])).out).toContain('Edited in the file.');
  const id = run_id();
  await begin(id, apply);
  await poll(id, 'question');
  await send({ action: 'answer', text: 'y', run_id: id });
  expect((await poll(id, 'done')).done).toEqual({ exit_code: 0 });
  expect((await ok(['get', 'drift-b', '--source', 'notes'])).out).toContain('A third edit, never previewed.');

  // Only the listed commands, only for this brain's own settings folder, only for the CLI registration that asked.
  for (const args of [['config', 'unset', 'memory.auto_writeback', '--pattern', 'example.'], ['delete', 'new', '--purge'], ['repair', 'fences', '--apply'], ['config', 'set', 'embedding_model', 'example'], ['recall', '--watch'], ['serve']]) expect(await begin(run_id(), args)).toEqual({ hosted: false });
  expect(await begin(run_id(), ['sources', 'list'], { home: '/another/.gbrain' })).toEqual({ hosted: false });
  expect(await begin(run_id(), ['sources', 'list'], { user_home: '/another' })).toEqual({ hosted: false });
  expect(await begin(run_id(), ['recall', '--today'])).toEqual({ hosted: false });
  const stdio = JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', `${brain_id}.stdio.json`), 'utf8'));
  for (const action of ['start', 'poll', 'answer', 'stop']) await expect(send({ action, run_id: run_id(), args: ['sources', 'list'], after: 0, text: 'y' }, stdio)).rejects.toMatchObject({ code: 'permission_denied' });
}, 120_000);
