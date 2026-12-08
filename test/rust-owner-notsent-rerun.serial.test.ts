/**
 * `gbrain` CLI writers in separate processes on one Rust brain whose owner exits while they are mid-write (every write
 * is its own short process).
 *
 * Mode: the brain's single-writer owner/client mode. The owner is a separate process
 * (test/helpers/rust-owner-child.ts, its backup-test mode: it owns the brain until it is told `quit`) and every CLI
 * writer is a client of it until the owner exits.
 *
 * 1. Protects: a CLI save (put_page, sent whole to the owner by owner-ipc/whole-op.ts `forwardOwnerOperation`) whose
 *    owner went away after the save checked the connection but before it sent `runOperation` is not refused
 *    `owner_unavailable` (`not_sent`): nothing was sent, so it runs the election again and goes to the new owner, or
 *    runs in this process when this process became the owner. Every save commits exactly once, under its own request id.
 *    Three cases: four writers while a new long-lived owner (started after the old one exited, before the writers are
 *    released) is already there; one writer with no other owner, which becomes the owner and runs the save itself; and
 *    one writer that named its own request id, which the rerun keeps.
 *    (Several writers that all race to become the owner are not used: the one that wins is a short CLI that exits
 *    after its own save, and a client request it had accepted then ends `outcome_unknown`, which is not this bug.)
 * 2. Fails on: a save that ends `owner_unavailable`, a save that is lost, a save written again after it answered (the
 *    page's revision is not the one its save returned), two saves that share a request id, a write request beyond the
 *    saves'.
 * 3. Existing coverage: test/rust-owner-forwarded-writes.test.ts covers a forwarded save whose answer was lost after it
 *    was sent. It does not hold a CLI save between the connection check and the send.
 * 4. Seam: test/helpers/hold-forwarded-settings-preload.ts, preloaded into each real `gbrain call put_page` process,
 *    holds the save after its real `forwardedSettings` read (the last await before the send) until the test releases
 *    it, so the owner's exit lands inside that window every run. Everything else is real: the CLI, the owner process,
 *    the socket and the store. Needs the addon `bun run rust:build`; it skips without it
 *    (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const PRELOAD = join(import.meta.dir, 'helpers', 'hold-forwarded-settings-preload.ts');
const ADDON = rustArmAddonPath();
const HAVE_ADDON = existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${ADDON} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const dirs: string[] = [];
const children: Array<{ kill(signal?: NodeJS.Signals | number): unknown }> = [];

/** Polls `done` every 20 ms for up to `ms`; the caller asserts the state it waited for. */
async function until(done: () => boolean, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await Bun.sleep(20);
}

function childEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON|GBRAIN_TEST_HOLD_DIR)$/.test(key)) delete out[key];
    if (/(_API_KEY|_API_TOKEN)(__|$)/.test(key)) delete out[key];
    if (/^(OPENCLAW_|HERMES_)/.test(key)) delete out[key];
  }
  return {
    ...out, HOME: home, GBRAIN_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'),
    XDG_CONFIG_HOME: join(home, '.config'), GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0',
    TZ: 'UTC', GBRAIN_RUST_ENGINE_ADDON: ADDON, ...extra,
  };
}

interface Run { exitCode: number; stdout: string; stderr: string }

function cli(root: string, home: string, args: string[], opts: { preload?: boolean; env?: Record<string, string> } = {}): Promise<Run> {
  const proc = Bun.spawn([process.execPath, ...(opts.preload ? ['--preload', PRELOAD] : []), CLI, ...args],
    { cwd: root, env: childEnv(home, opts.env), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  children.push(proc);
  return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    .then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
}

/** The first JSON object a `gbrain call` printed on stdout. */
function json(run: Run): Record<string, unknown> {
  const at = run.stdout.indexOf('{');
  try { return at < 0 ? {} : JSON.parse(run.stdout.slice(at)) as Record<string, unknown>; } catch { return {}; }
}

interface Owner { child: ChildProcessWithoutNullStreams; exited: Promise<number | null> }

async function startOwner(home: string, dir: string): Promise<Owner> {
  const child = spawn(process.execPath, [join(import.meta.dir, 'helpers', 'rust-owner-child.ts'), ADDON, dir],
    { env: childEnv(home), stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  const exited = new Promise<number | null>(r => child.once('exit', code => r(code)));
  let buffer = '';
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('the owner child did not get ready')), 60_000);
    child.stderr.on('data', () => {});
    void exited.then(() => reject(new Error('the owner child exited before it was ready')));
    child.stdout.on('data', chunk => {
      buffer += String(chunk);
      if (/^ready$/m.test(buffer)) { clearTimeout(timer); resolveReady(); }
    });
  });
  return { child, exited };
}

const page = (title: string) => `---\ntype: note\ntitle: ${title}\n---\nWritten by ${title}.\n`;

describeAddon('CLI writers whose owner exits between the connection check and the send', () => {
  afterAll(() => {
    for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  async function holdThenExit(WRITERS: number, newOwner: boolean, callerIds = false): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-notsent-'));
    dirs.push(root);
    const home = join(root, 'home');
    const holdDir = join(root, 'hold');
    const db = join(root, 'db');
    for (const dir of [join(home, '.gbrain'), holdDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: db }));
    const init = await cli(root, home, ['init', '--migrate-only']);
    expect({ exitCode: init.exitCode, out: init.exitCode === 0 ? '' : init.stdout + init.stderr }).toEqual({ exitCode: 0, out: '' });

    const owner = await startOwner(home, db);

    const slugs = Array.from({ length: WRITERS }, (_, i) => `notes/writer-${i}`);
    // With `callerIds` each writer names its own request id, which the rerun must keep (and the receipt must show).
    const given = slugs.map(() => crypto.randomUUID());
    const writes = slugs.map((slug, i) => cli(root, home, ['call', 'put_page', JSON.stringify({ slug, content: page(slug), ...(callerIds ? { request_id: given[i] } : {}) })],
      { preload: true, env: { GBRAIN_TEST_HOLD_DIR: holdDir } }));
    const held = () => readdirSync(holdDir).filter(name => name.startsWith('held-')).length;
    await until(() => held() === WRITERS);
    // Every writer passed its connection check and is waiting to send; now the owner exits normally.
    expect(held()).toBe(WRITERS);
    owner.child.stdin.write('quit\n');
    expect(await owner.exited).toBe(0);
    // The brain's next owner is up before the writers are released, so each of them finds it in the election.
    const next = newOwner ? await startOwner(home, db) : undefined;
    writeFileSync(join(holdDir, 'release'), '');
    const runs = await Promise.all(writes);

    const outcomes = runs.map((run, i) => ({ slug: slugs[i], exitCode: run.exitCode,
      ownerUnavailable: /owner_unavailable/.test(run.stdout + run.stderr), out: run.exitCode === 0 ? '' : (run.stdout + run.stderr).slice(-2000) }));
    expect(outcomes).toEqual(slugs.map(slug => ({ slug, exitCode: 0, ownerUnavailable: false, out: '' })));

    // Each save ran under its own request id, that request committed, and the brain holds no other write request.
    const ids = runs.map(run => String(json(run).request_id ?? ''));
    expect(ids.filter(id => id === '')).toEqual([]);
    expect(new Set(ids).size).toBe(WRITERS);
    if (callerIds) expect(ids).toEqual(given);
    for (const id of ids) {
      const read = await cli(root, home, ['call', 'get_write_request', JSON.stringify({ request_id: id })]);
      expect({ id, exitCode: read.exitCode, state: json(read).state }).toEqual({ id, exitCode: 0, state: 'committed' });
    }
    const listed = await cli(root, home, ['call', 'list_write_requests', JSON.stringify({ limit: 100 })]);
    expect(listed.exitCode).toBe(0);
    const listedIds = [...new Set([...listed.stdout.matchAll(/"request_id": "([^"]+)"/g)].map(m => m[1]))].sort();
    expect(listedIds).toEqual([...ids].sort());
    // Every page holds the revision its own save answered with: the save wrote it, and nothing wrote it again after.
    for (const [i, slug] of slugs.entries()) {
      const put = json(runs[i]!);
      expect(put.noop).toBe(false);
      const got = await cli(root, home, ['call', 'get_page', JSON.stringify({ slug })]);
      expect({ slug, exitCode: got.exitCode, revision: json(got).revision }).toEqual({ slug, exitCode: 0, revision: put.revision });
    }
    if (next) { next.child.stdin.write('quit\n'); expect(await next.exited).toBe(0); }
  }

  // Value: protects=a CLI save on a Rust brain survives its owner's normal exit (writers in separate processes); fails_when=a save held after its connection check ends owner_unavailable not_sent, is lost, or is written twice; why_new=forwardOwnerOperation awaits the caller registration and the forwarded settings after its connection check, and a not_sent refusal in that window did not run the election again; seam=a preload that holds each real CLI writer after forwardedSettings until the owner exited; no_claim=an owner crash (outcome unknown), a short-lived new owner that exits with client requests in flight, and remote callers
  test('4 CLI writers held mid-write while the owner exits and a new owner is up: every save commits once, none ends owner_unavailable',
    () => holdThenExit(4, true), 240_000);
  test('a CLI writer held mid-write while the owner exits and no other owner is up: it becomes the owner and its save commits once',
    () => holdThenExit(1, false), 240_000);
  test('a CLI writer that named its own request id, held mid-write while the owner exits and a new owner is up: the save commits once under that id',
    () => holdThenExit(1, true, true), 240_000);
});
