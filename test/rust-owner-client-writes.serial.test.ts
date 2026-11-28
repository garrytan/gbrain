/**
 * Saves from a second process while another long-running gbrain process owns a Rust brain.
 *
 * 1. Protects: while `gbrain jobs work` (the worker autopilot starts) owns a Rust brain, a second `gbrain` process
 *    saves memory, tags, links, timeline entries, takes and page deletes with the same exit code and the same output
 *    a PGLite brain gives (src/core/operation-load.ts sends the trusted local CLI's journaled writes whole to the
 *    owner, owner-ipc/whole-op.ts). The same sequence under a Rust `gbrain serve` owner (the persistence-socket path)
 *    gives the same output as under a PGLite `gbrain serve`, so that path is pinned against its own topology.
 * 2. Fails on: a second process that refuses a save with `engine_capability_missing` (reason `transactions`) because
 *    the owner is not a serve; output (JSON, exit code or stderr) that differs from PGLite for any save; a dry run sent
 *    to the owner; a purge that leaves the page's stored attachment behind.
 * 3. Existing coverage: test/resident-owner-rust-delegates.test.ts routes administration to a stand-in Rust serve;
 *    test/rust-owner-ipc.test.ts covers the owner socket in process; no test ran a real CLI save against a real
 *    `gbrain jobs work` owner.
 * 4. Seam: none. It runs the real CLI (`src/cli.ts`, one child per command) and a real owner process, and needs the
 *    addon `bun run rust:build` writes; it skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an
 *    error; the Rust engine workflow runs it that way through its rust-store receipt lane, so the stress gate does not
 *    stress it where no addon exists). PGLite has no long-running jobs owner (its `jobs work` drains the queue and exits), so its arm runs each
 *    save in process; that is the output the Rust client must match. Revision ids, request ids and timestamps are
 *    replaced by placeholders before the compare, and so is the engine's own text: its name in a notice (`PGLite brain
 *    at` vs `Rust brain at`) and the vacuum sentence of a purge receipt (Rust CLI parity owns that text). The writer's
 *    own `[persistence] phase=...` log line is printed by the process that runs the write: the in-process PGLite run
 *    prints it, while under any owner (a PGLite serve too) it goes to the owner's log. It is compared apart; everything
 *    else is compared byte for byte. A hard delete with an attachment must also delete the stored file (the owner runs
 *    it with its full config, storage included).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Dirent, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { localIpcSocketPath } from '../src/core/context/ipc-path.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}

interface Run { exitCode: number; stdout: string; stderr: string }
type Owner = 'none' | 'jobs work' | 'serve';
interface Arm { root: string; home: string; engine: 'pglite' | 'rust'; owner: Owner; proc: ReturnType<typeof Bun.spawn> | null }

let base = '';

function childEnv(arm: Arm): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON)$/.test(key)) delete out[key];
    if (/(_API_KEY|_API_TOKEN)(__|$)/.test(key)) delete out[key];
    if (/^(OPENCLAW_|HERMES_)/.test(key)) delete out[key];
  }
  return {
    ...out,
    HOME: arm.home,
    GBRAIN_HOME: arm.home,
    CLAUDE_CONFIG_DIR: join(arm.home, '.claude'),
    CODEX_HOME: join(arm.home, '.codex'),
    XDG_CONFIG_HOME: join(arm.home, '.config'),
    GBRAIN_SELF_UPGRADE_MODE: 'off',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    GBRAIN_SWEEP: '0',
    TZ: 'UTC',
    GBRAIN_RUST_ENGINE_ADDON: ADDON,
  };
}

async function cli(arm: Arm, args: string[]): Promise<Run> {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: arm.root, env: childEnv(arm), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

const page = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n${body}\n`;

async function makeArm(name: string, engine: Arm['engine'], owner: Owner): Promise<Arm> {
  const root = join(base, name);
  const home = join(root, 'home');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  // Attachments go to a local storage directory, so a purge's blob delete is observable.
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine, database_path: join(root, 'db'),
    storage: { backend: 'local', bucket: 'test', localPath: join(root, 'blobs') } }));
  mkdirSync(join(root, 'blobs'));
  writeFileSync(join(root, 'attachment.txt'), 'attached bytes\n');
  const arm: Arm = { root, home, engine, owner, proc: null };
  for (const args of [
    ['init', '--migrate-only'],
    ['put', 'notes/a', '--content', page('A', 'Page A.'), '--json'],
    ['put', 'notes/b', '--content', page('B', 'Page B.'), '--json'],
    ['put', 'notes/c', '--content', page('C', 'Page C.'), '--json'],
  ]) {
    const run = await cli(arm, args);
    expect({ args, exitCode: run.exitCode, out: run.exitCode === 0 ? '' : run.stdout + run.stderr }).toEqual({ args, exitCode: 0, out: '' });
  }
  if (owner !== 'none') {
    arm.proc = Bun.spawn(['bun', 'run', CLI, ...owner.split(' ')], { cwd: root, env: childEnv(arm), stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
    // The owner socket the Rust engine binds once this process owns the brain, and the persistence socket a serve
    // binds for its clients' saves (a PGLite serve binds only that one).
    const sockets: string[] = [];
    if (engine === 'rust') sockets.push(localIpcSocketPath(ownerSocketPath(join(root, 'db'))));
    if (owner === 'serve') sockets.push(localIpcSocketPath(join(root, 'db', '.gbrain-persistence.sock')));
    const deadline = Date.now() + 120_000;
    while (!sockets.every(existsSync) && arm.proc.exitCode === null && Date.now() < deadline) await Bun.sleep(250);
    expect({ owner, sockets: sockets.every(existsSync), running: arm.proc.exitCode === null }).toEqual({ owner, sockets: true, running: true });
  }
  return arm;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g;
const ENGINE_NAME = /\b(?:PGLite|Rust) brain at\b/g;
/** A purge receipt's sentence about the engine's vacuum (facts/purge-verify.ts keys it on the engine kind). */
const VACUUM_NOTE = / (?:PGLite has no autovacuum\.|On Postgres the operator runs VACUUM; WAL archives, replicas and PITR windows are outside gbrain\.)/g;
/** The writer's log line about one request (persistence/consumer.ts), printed by the process that runs the write. */
const WRITER_LOG = /^\[persistence\] phase=.*\n/gm;
/** The run with its run-specific values (ids, times, the arm's directory) replaced by placeholders. */
function normalized(arm: Arm, run: Run) {
  const clean = (text: string) => text.split(arm.root).join('<root>').replace(UUID, '<uuid>').replace(TIMESTAMP, '<time>')
    .replace(ENGINE_NAME, '<engine> brain at').replace(VACUUM_NOTE, ' <engine vacuum note>');
  return { exitCode: run.exitCode, stdout: clean(run.stdout), stderr: clean(run.stderr) };
}

const json = (run: Run) => JSON.parse(run.stdout) as Record<string, unknown>;

/** One step: a label, the argv, and whether it reads (reads only feed later steps and are not compared). */
interface Step { label: string; args: string[]; read?: boolean }

/**
 * The saves, in order. Later steps read ids from earlier results (the fact id, a take's row, a page revision), so the
 * sequence is a function of what came before.
 */
async function transcript(arm: Arm): Promise<Array<{ label: string } & ReturnType<typeof normalized>>> {
  const rows: Array<{ label: string } & ReturnType<typeof normalized>> = [];
  const run = async (step: Step) => {
    const result = await cli(arm, step.args);
    if (!step.read) rows.push({ label: step.label, ...normalized(arm, result) });
    return result;
  };
  const call = (label: string, op: string, params: Record<string, unknown>) => run({ label, args: ['call', op, JSON.stringify(params)] });
  const revision = async (slug: string) => String(json(await run({ label: 'get', args: ['get', slug, '--json'], read: true })).revision ?? '');

  // The saves named in the ruling, through their own CLI commands.
  const remembered = await run({ label: 'remember', args: ['remember', 'the second process can save a fact', '--entity', 'notes/a', '--content-origin', 'user_said', '--provenance', 'test', '--json'] });
  await run({ label: 'forget', args: ['forget', String(json(remembered).id ?? 'missing'), '--json'] });
  await run({ label: 'tag', args: ['tag', 'notes/a', 'alpha', '--json'] });
  await run({ label: 'tag (dry run)', args: ['tag', 'notes/a', 'beta', '--dry-run', '--json'] });
  await run({ label: 'untag', args: ['untag', 'notes/a', 'alpha', '--json'] });
  await run({ label: 'link', args: ['link', 'notes/a', 'notes/b', '--json'] });
  await run({ label: 'unlink', args: ['unlink', 'notes/a', 'notes/b', '--json'] });
  await run({ label: 'timeline-add', args: ['timeline-add', 'notes/a', '2026-01-01', 'a dated event', '--json'] });
  const added = await run({ label: 'takes add', args: ['takes', 'add', 'notes/b', '--claim', 'a claim', '--kind', 'take', '--who', 'alice-example', '--json'] });
  const row = String(json(added).row_num ?? 'missing');
  await run({ label: 'takes update', args: ['takes', 'update', 'notes/b', '--row', row, '--weight', '0.7', '--json'] });
  await run({ label: 'delete (no revision)', args: ['delete', 'notes/c', '--json'] });
  const deleted = json(await run({ label: 'delete (with revision)', args: ['delete', 'notes/c', '--expected-revision', await revision('notes/c'), '--json'] }));

  // The other journaled writes, through `gbrain call`.
  await call('restore_page', 'restore_page', { slug: 'notes/c', expected_revision: String(deleted.revision ?? '') });
  await call('append_page', 'append_page', { slug: 'notes/c', text: 'An appended line.' });
  await call('edit_page', 'edit_page', { slug: 'notes/c', expected_revision: await revision('notes/c'), edits: [{ old_text: 'Page C.', new_text: 'Page C, edited.' }] });
  await call('put_pages', 'put_pages', { pages: [{ slug: 'notes/d', content: page('D', 'Page D.') }] });
  await call('capture', 'capture', { content: 'A captured note.', slug: 'inbox/captured', content_origin: 'user_said' });
  const bet = json(await call('takes_add', 'takes_add', { slug: 'notes/b', claim: 'a bet', kind: 'bet', holder: 'alice-example' }));
  const betRow = Number(bet.row_num ?? 0);
  await call('takes_resolve', 'takes_resolve', { slug: 'notes/b', row_num: betRow, quality: 'correct' });
  await call('takes_supersede', 'takes_supersede', { slug: 'notes/b', row_num: Number(row), claim: 'a better claim' });
  const hunch = json(await call('takes_add (hunch)', 'takes_add', { slug: 'notes/b', claim: 'a hunch', kind: 'hunch', holder: 'alice-example' }));
  await call('takes_remove', 'takes_remove', { slug: 'notes/b', row_num: Number(hunch.row_num ?? 0) });
  await call('takes_remove (resolved, refused)', 'takes_remove', { slug: 'notes/b', row_num: betRow });
  await call('takes_rebuild', 'takes_rebuild', { slug: 'notes/b' });
  const versions = JSON.parse((await run({ label: 'versions', args: ['call', 'get_versions', JSON.stringify({ slug: 'notes/a' })], read: true })).stdout) as Array<{ id: number }>;
  await call('revert_version', 'revert_version', { slug: 'notes/a', version_id: versions.at(-1)?.id ?? 0, force: true });
  await call('add_tag (dry run)', 'add_tag', { slug: 'notes/a', tag: 'gamma', dry_run: true });

  // The brain ends in the same state.
  for (const slug of ['notes/a', 'notes/b', 'notes/c', 'notes/d', 'inbox/captured']) {
    const result = await cli(arm, ['get', slug]);
    rows.push({ label: `final ${slug}`, ...normalized(arm, result) });
  }

  // A hard delete also deletes the page's stored attachment. Not under a serve: a PGLite serve refuses a second
  // process's file_upload (that process would open the PGLite store the serve holds), so the serve arms have no blob.
  if (arm.owner === 'serve') return rows;
  const blobs = (label: string) => rows.push({ label, exitCode: 0, stderr: '',
    stdout: (readdirSync(join(arm.root, 'blobs'), { recursive: true, withFileTypes: true }) as Dirent[]).filter(e => e.isFile()).length + ' stored files' });
  await call('file_upload', 'file_upload', { path: join(arm.root, 'attachment.txt'), page_slug: 'inbox/captured' });
  blobs('stored attachments after upload');
  await call('delete_page (purge)', 'delete_page', { slug: 'inbox/captured', expected_revision: await revision('inbox/captured'), purge: true });
  blobs('stored attachments after purge');
  return rows;
}

type Transcript = Awaited<ReturnType<typeof transcript>>;
/** The rows without the writer's log lines, and the labels of the rows that had one. */
function splitWriterLog(rows: Transcript): { rows: Transcript; logged: string[] } {
  const strip = (text: string) => text.replace(WRITER_LOG, '');
  return {
    rows: rows.map(row => ({ ...row, stderr: strip(row.stderr) })),
    logged: rows.filter(row => strip(row.stderr) !== row.stderr).map(row => row.label),
  };
}

const describeRust = HAVE_ADDON ? describe : describe.skip;

describeRust('a second process saves while another gbrain process owns a Rust brain', () => {
  const arms: Arm[] = [];
  beforeAll(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-owner-client-writes-'))); });
  afterAll(async () => {
    for (const arm of arms) if (arm.proc) { arm.proc.kill(); await arm.proc.exited; }
    if (base) rmSync(base, { recursive: true, force: true });
  });

  let pglite: Transcript = [];
  let pgliteServe: Transcript = [];

  test('PGLite baseline: every save in the sequence completes', async () => {
    const arm = await makeArm('pglite', 'pglite', 'none');
    arms.push(arm);
    pglite = await transcript(arm);
    const refused = new Set(['delete (no revision)', 'takes_remove (resolved, refused)']);
    expect(pglite.filter(row => row.exitCode !== 0 && !refused.has(row.label)).map(row => row.label)).toEqual([]);
    expect(pglite.filter(row => refused.has(row.label)).map(row => row.exitCode)).toEqual([1, 1]);
    // The in-process run prints the writer's log line for the one save it refused in preparation.
    expect(splitWriterLog(pglite).logged).toEqual(['takes_remove (resolved, refused)']);
    // The purge deletes the attachment the upload stored.
    expect(pglite.filter(row => row.label.startsWith('stored attachments')).map(row => row.stdout)).toEqual(['1 stored files', '0 stored files']);
  }, 900_000);

  test('PGLite serve baseline: every save exits as in process and leaves the same pages', async () => {
    const arm = await makeArm('pglite-serve', 'pglite', 'serve');
    arms.push(arm);
    pgliteServe = await transcript(arm);
    expect(arm.proc?.exitCode ?? null).toBeNull();
    const exits = (all: Transcript) => all.map(row => [row.label, row.exitCode]);
    // The serve arms stop before the attachment steps (see transcript).
    expect(exits(pgliteServe)).toEqual(exits(pglite.slice(0, pgliteServe.length)));
    expect(pglite.slice(pgliteServe.length).map(row => row.label)).toEqual(['file_upload', 'stored attachments after upload',
      'delete_page (purge)', 'stored attachments after purge']);
    const pages = (all: Transcript) => all.filter(row => row.label.startsWith('final '));
    expect(pages(pgliteServe)).toEqual(pages(pglite));
  }, 900_000);

  // Value: protects=CLI saves (remember, forget, tag, link, timeline, takes, delete and the rest) while autopilot's jobs worker owns a Rust brain; fails_when=a save refuses engine_capability_missing (transactions) or prints anything PGLite does not; why_new=no test ran a real CLI save against a real jobs-work owner; seam=none; no_claim=put_skill, delete_skill, import_skill_proposal and extract_facts (not in the sequence)
  test('`gbrain jobs work` owns the Rust brain: output is identical to PGLite', async () => {
    const arm = await makeArm('rust-jobs', 'rust', 'jobs work');
    arms.push(arm);
    const rows = splitWriterLog(await transcript(arm));
    expect(arm.proc?.exitCode ?? null).toBeNull();
    expect(rows.logged).toEqual([]);
    expect(rows.rows).toEqual(splitWriterLog(pglite).rows);
  }, 900_000);

  // Value: protects=the serve owner's path (persistence socket) is unchanged by sending writes to the owner; fails_when=any save under a Rust serve prints differently from the same save under a PGLite serve; why_new=the same sequence pins both owners; seam=none; no_claim=HTTP or MCP callers of the serve
  test('`gbrain serve` owns the Rust brain: output is identical to a PGLite serve', async () => {
    const arm = await makeArm('rust-serve', 'rust', 'serve');
    arms.push(arm);
    const rows = await transcript(arm);
    expect(arm.proc?.exitCode ?? null).toBeNull();
    expect(rows).toEqual(pgliteServe);
  }, 900_000);
});
