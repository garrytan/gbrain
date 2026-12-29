/**
 * CLI writes under a live PGLite serve (#12387, #12507): the write runs inside the serve, so what it says about itself (a
 * page saved but hidden, a step only the user can approve) has to come back with the answer, and many commands at once
 * have to end with an answer each, never "Submission state is unknown" for a write the serve did not read.
 *
 * Fails when: a delegated write prints less than the same write with no serve running, or a concurrent caller past the
 * owner socket's slots is dropped.
 *
 * Lane: serial (spawns a real serve and cold PGLite inits).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectLockHolder } from '../src/core/pglite-lock.ts';
import { runCli } from './helpers/cli-spawn.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const home = mkdtempSync(join(tmpdir(), 'gbrain-live-writes-'));
const notes = join(home, 'notes');
const cli = (args: string[], stdin?: string) => runCli(args, { home, cwd: home, timeoutMs: 90_000, ...(stdin !== undefined ? { stdin } : {}) });
const JUNK = 'Verify you are a human. Please complete the security check to continue.\n';
let serve: ReturnType<typeof Bun.spawn> | null = null;

interface Printed { code: string; fix?: { argv?: string[]; mcp?: unknown; next?: string } }
const notices = (stdout: string): Printed[] => (JSON.parse(stdout) as { notices?: Printed[] }).notices ?? [];
/** A notice block with the lane's own page names taken out, so a served run compares with the cold run of the same command. */
const block = (stderr: string, lane: string) => stderr.split('\n').filter(line => !line.startsWith('[gbrain] content-sanity')).join('\n').replaceAll(`-${lane}`, '');
const run = async (lane: string) => {
  const writes = await noticed(lane);
  const forgotten = String((JSON.parse(writes.rememberJson.stdout) as { id: unknown }).id);
  return { ...writes,
    takesAdd: await cli(['takes', 'add', `notes/append-${lane}`, '--claim', `Acme Example grows in ${lane}`, '--kind', 'take', '--who', 'people/alice-example']),
    takesRebuild: await cli(['takes', 'rebuild', `notes/append-${lane}`]),
    forget: await cli(['forget', forgotten, '--source', 'notes', '--reason', 'synthetic']),
  };
};
const noticed = async (lane: string) => ({
  remember: await cli(['remember', '--fact', `Alice Example likes ${lane} tea`, '--entity', `people/alice-${lane}`, '--provenance', 'synthetic', '--source', 'notes']),
  rememberJson: await cli(['remember', '--fact', `Alice Example likes ${lane} coffee`, '--entity', `people/alice-${lane}`, '--provenance', 'synthetic', '--source', 'notes', '--json']),
  put: await cli(['put', `notes/put-${lane}`], `# Gate put ${lane}\n\n${JUNK}`),
  putJson: await cli(['put', `notes/put-json-${lane}`, '--json'], `# Gate json ${lane}\n\n${JUNK}`),
  putRoom: await cli(['put', `notes/put-room-${lane}`, '--room', '#general'], `# Gate room ${lane}\n\n${JUNK}`),
  capture: await cli(['capture', `Gate ${lane}\n\n${JUNK}`, '--slug', `notes/capture-${lane}`]),
  captureJson: await cli(['capture', `Gate json ${lane}\n\n${JUNK}`, '--slug', `notes/capture-json-${lane}`, '--json']),
  append: await cli(['append', `notes/append-${lane}`], JUNK),
  appendJson: await cli(['append', `notes/append-${lane}`, '--json'], JUNK),
  call: await cli(['call', 'put_page', JSON.stringify({ slug: `notes/call-${lane}`, content: `# Gate call ${lane}\n\n${JUNK}` })]),
});
let cold: Awaited<ReturnType<typeof run>>;
let served: Awaited<ReturnType<typeof run>>;

beforeAll(async () => {
  expect((await cli(['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
  expect((await cli(['config', 'set', 'content_sanity.junk_disposition', 'quarantine'])).exitCode).toBe(0);
  mkdirSync(notes);
  writeFileSync(join(notes, 'readme.md'), '# Notes\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', notes, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', ...args], { stdio: 'ignore' });
  git('init', '-q'); git('add', 'readme.md'); git('commit', '-qm', 'notes');
  expect((await cli(['sources', 'add', 'notes', '--path', notes])).exitCode).toBe(0);
  for (const lane of ['cold', 'served']) expect((await cli(['put', `notes/append-${lane}`], '# Log\n')).exitCode).toBe(0);
  cold = await run('cold');
  serve = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'serve'], cwd: home, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/DATABASE_URL$/.test(k))) as Record<string, string>, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' } });
  const deadline = Date.now() + 60_000;
  // A `get` also succeeds by opening the brain itself, so the serve must hold the lock before it can answer one.
  const database = (JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string }).database_path;
  const serveHolds = () => { const holder = inspectLockHolder(database); return holder.held && holder.pid === serve!.pid; };
  while (!serveHolds() || (await cli(['get', 'notes/append-served'])).exitCode !== 0) {
    if (Date.now() > deadline) throw new Error('serve never answered');
    await Bun.sleep(500);
  }
  served = await run('served');
  if (!serveHolds()) throw new Error('the serve did not hold the brain for the whole served run');
}, 300_000);

afterAll(async () => {
  serve?.kill();
  await serve?.exited;
  rmSync(home, { recursive: true, force: true });
});

describe('a CLI write the live serve runs prints what the same write prints with no serve', () => {
  for (const name of ['remember', 'put', 'putRoom', 'capture', 'append', 'call'] as const) {
    test(`${name}: the same notices on stderr`, () => {
      expect(served[name].exitCode).toBe(0);
      expect(cold[name].exitCode).toBe(0);
      expect(cold[name].stderr).toContain(name === 'remember' ? '[entity_page_missing]' : '[page_quarantined]');
      expect(block(served[name].stderr, 'served')).toBe(block(cold[name].stderr, 'cold'));
    });
  }
  for (const name of ['takesAdd', 'takesRebuild', 'forget'] as const) {
    test(`${name}: the same stderr`, () => {
      expect([served[name], cold[name]].map(r => r.exitCode === 0 || r.stderr)).toEqual([true, true]);
      expect(block(served[name].stderr, 'served')).toBe(block(cold[name].stderr, 'cold'));
    });
  }
  for (const name of ['rememberJson', 'putJson', 'captureJson', 'appendJson'] as const) {
    test(`${name}: the same notices in the JSON document`, () => {
      const printed = (lane: 'cold' | 'served') => JSON.stringify(notices((lane === 'cold' ? cold : served)[name].stdout)).replaceAll(`-${lane}`, '');
      expect(notices(cold[name].stdout).map(n => n.code)).toContain(name === 'rememberJson' ? 'entity_page_missing' : 'page_quarantined');
      expect(printed('served')).toBe(printed('cold'));
    });
  }

  test('the step that needs the user\'s yes is a command for the source the fact is in', () => {
    const missing = notices(served.rememberJson.stdout).find(n => n.code === 'entity_page_missing')!;
    expect(missing.fix).toMatchObject({ next: 'ask_user', argv: ['gbrain', 'put', 'people/alice-served', '--brain', 'host', '--source', 'notes'] });
    expect(missing.fix!.mcp).toBeUndefined();
    expect(served.remember.stderr).toContain('Should I create a page for people/alice-served?');
  });

  test('`gbrain call` keeps the tool\'s own result on stdout', () => {
    expect(JSON.parse(served.call.stdout)).not.toHaveProperty('notices');
  });
});

test('twelve writes at once beside the serve are all saved, each with its own answer', async () => {
  const slugs = Array.from({ length: 12 }, (_, i) => `notes/at-once-${i}`);
  const results = await Promise.all(slugs.map(slug => cli(['put', slug], `# ${slug}\n\nBody.\n`)));
  expect(results.map(r => r.stderr).join('\n')).not.toMatch(/owner is unavailable|Submission state is unknown/);
  expect(results.map(r => r.exitCode)).toEqual(slugs.map(() => 0));
  const listed = JSON.parse((await cli(['find', 'notes/at-once-', '--limit', '50', '--json'])).stdout);
  for (const slug of slugs) expect(JSON.stringify(listed)).toContain(`"${slug}"`);
}, 180_000);
