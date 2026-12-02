/**
 * Saves from a second process while another long-running gbrain process owns a Rust brain.
 *
 * 1. Protects: while `gbrain jobs work` (the worker autopilot starts) owns a Rust brain, a second `gbrain` process's
 *    tag, untag and put give the same exit code and output a PGLite brain gives (src/core/operation-load.ts sends
 *    those operations whole to the owner, owner-ipc/whole-op.ts OWNER_FORWARDED_OPERATIONS); every other journaled
 *    save (remember, forget, timeline, takes, delete, restore, append, edit, put_pages, capture, revert) refuses with
 *    `engine_capability_missing` (reason `transactions`) and changes no page; link and unlink refuse, naming the
 *    operation, and write nothing. The same sequence under a Rust `gbrain serve` owner (the persistence-socket path)
 *    gives the same output as under a PGLite `gbrain serve`, so that path is pinned against its own topology.
 * 2. Fails on: one of the three that refuses or prints differently from PGLite; a save outside the three that is sent to
 *    the owner or changes a page; a dry run sent to the owner; a step with no class in the jobs-work test.
 * 3. Existing coverage: test/resident-owner-rust-delegates.test.ts routes administration to a stand-in Rust serve;
 *    test/rust-owner-ipc.test.ts covers the owner socket in process; no test ran a real CLI save against a real
 *    `gbrain jobs work` owner.
 * 4. Seam: none. It runs the real CLI (`src/cli.ts`, one child per command) and a real owner process, and needs the
 *    addon `bun run rust:build` writes; it skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an
 *    error; the Rust engine workflow runs it that way through its rust-store receipt lane, so the stress gate does not
 *    stress it where no addon exists). PGLite has no long-running jobs owner (its `jobs work` drains the queue and exits), so its arm runs each
 *    save in process; that is the output the Rust client must match. Revision ids, request ids and timestamps are
 *    replaced by placeholders before the compare, and so is the engine's own text: its name in a notice (`PGLite brain
 *    at` vs `Rust brain at`) and the vacuum sentence of a purge receipt (Rust CLI parity owns that text). The write
 *    receipt read right after a put names its embedding effect as queued or as skipped (embedding_unconfigured),
 *    whichever it is when read, so both read the same; any other state is compared as printed. The writer's
 *    own `[persistence] phase=...` log line is printed by the process that runs the write: the in-process PGLite run
 *    prints it, while under any owner (a PGLite serve too) it goes to the owner's log. It is compared apart; everything
 *    else is compared byte for byte. In process a hard delete with an attachment also deletes the stored file; under a
 *    jobs-work owner the purge is refused and the file stays. The config names its storage directory relatively.
 * 5. Also pinned (findings of the final review): a second writer whose grant covers only one source is refused a save
 *    in another source and can still save in its own, and reads its own write receipt (the journal names it, not the
 *    owner, as author); `gbrain call put_pages` of a slug that lives only in another source refuses
 *    `slug_in_other_source` as `gbrain put` does; in process and under a serve a `_meta.session_id` reaches the stored
 *    fact, and under a jobs worker the remember carrying it saves nothing. Each test runs alone:
 *    an arm's test builds the baseline it compares with when no earlier test did.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Dirent, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
/** `restricted` is a second home whose CLI writer registration may write only the `side` source. */
interface Arm { root: string; home: string; restricted: string; engine: 'pglite' | 'rust'; owner: Owner; proc: ReturnType<typeof Bun.spawn> | null }

let base = '';
/** Every owner process started, so afterAll stops it even when its arm's test failed. */
const owners: Array<ReturnType<typeof Bun.spawn>> = [];

function childEnv(arm: Arm, home = arm.home): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON)$/.test(key)) delete out[key];
    if (/(_API_KEY|_API_TOKEN)(__|$)/.test(key)) delete out[key];
    if (/^(OPENCLAW_|HERMES_)/.test(key)) delete out[key];
  }
  return {
    ...out,
    HOME: home,
    GBRAIN_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    XDG_CONFIG_HOME: join(home, '.config'),
    GBRAIN_SELF_UPGRADE_MODE: 'off',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    GBRAIN_SWEEP: '0',
    TZ: 'UTC',
    GBRAIN_RUST_ENGINE_ADDON: ADDON,
  };
}

async function cli(arm: Arm, args: string[], home = arm.home, extraEnv: Record<string, string> = {}): Promise<Run> {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: arm.root, env: { ...childEnv(arm, home), ...extraEnv }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

const page = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n${body}\n`;

/** Registers the restricted home's CLI writer with a grant of the `side` source only (no CLI command does it on Rust). */
const REGISTER_RESTRICTED = `
import { loadConfig } from ${JSON.stringify(join(ROOT, 'src', 'core', 'config.ts'))};
import { createEngine } from ${JSON.stringify(join(ROOT, 'src', 'core', 'engine-factory.ts'))};
import { registerLocalWriter } from ${JSON.stringify(join(ROOT, 'src', 'core', 'persistence', 'identity.ts'))};
const config = loadConfig();
const engine = await createEngine(config);
await engine.connect(config);
await registerLocalWriter(engine, 'cli', { sourceIds: ['side'], scopes: ['read', 'write'], operations: null, slugPrefixes: null });
await engine.disconnect();
`;

/** `setup` runs after the arm's pages exist and before its owner starts (a setting only the brain's DB holds, say). */
async function makeArm(name: string, engine: Arm['engine'], owner: Owner, setup: string[][] = []): Promise<Arm> {
  const root = join(base, name);
  const home = join(root, 'home');
  const restricted = join(root, 'restricted-home');
  for (const dir of [join(home, '.gbrain'), join(restricted, '.gbrain'), join(root, 'blobs'), join(root, 'owner-cwd')]) mkdirSync(dir, { recursive: true });
  // Attachments go to a local storage directory, so a purge's blob delete is observable. Its path is relative: every
  // CLI command runs in `root`, the owner in `root/owner-cwd`.
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine, database_path: join(root, 'db'),
    storage: { backend: 'local', bucket: 'test', localPath: 'blobs' } }));
  copyFileSync(join(home, '.gbrain', 'config.json'), join(restricted, '.gbrain', 'config.json'));
  writeFileSync(join(root, 'attachment.txt'), 'attached bytes\n');
  const script = join(root, 'register-restricted.ts');
  writeFileSync(script, REGISTER_RESTRICTED);
  const arm: Arm = { root, home, restricted, engine, owner, proc: null };
  for (const [args, as] of [
    [['init', '--migrate-only']],
    [['put', 'notes/a', '--content', page('A', 'Page A.'), '--json']],
    [['put', 'notes/b', '--content', page('B', 'Page B.'), '--json']],
    [['put', 'notes/c', '--content', page('C', 'Page C.'), '--json']],
    [['sources', 'add', 'side', '--no-federated']],
    [['put', 'notes/s', '--source', 'side', '--content', page('S', 'Page S.'), '--json']],
    [['remember', SEED_FACT, '--entity', 'notes/a', '--content-origin', 'user_said', '--provenance', 'test', '--json']],
    ...setup.map(args => [args] as [string[]]),
  ] as Array<[string[], string?]>) {
    const run = await cli(arm, args, as);
    expect({ args, exitCode: run.exitCode, out: run.exitCode === 0 ? '' : run.stdout + run.stderr }).toEqual({ args, exitCode: 0, out: '' });
  }
  const registered = Bun.spawn(['bun', 'run', script], { cwd: root, env: childEnv(arm, restricted), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [regOut, regErr, regExit] = await Promise.all([new Response(registered.stdout).text(), new Response(registered.stderr).text(), registered.exited]);
  expect({ regExit, out: regExit === 0 ? '' : regOut + regErr }).toEqual({ regExit: 0, out: '' });
  if (owner !== 'none') {
    const proc = Bun.spawn(['bun', 'run', CLI, ...owner.split(' ')], { cwd: join(root, 'owner-cwd'), env: childEnv(arm), stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
    owners.push(proc);
    arm.proc = proc;
    try {
      // The owner socket the Rust engine binds once this process owns the brain, and the persistence socket a serve
      // binds for its clients' saves (a PGLite serve binds only that one).
      const sockets: string[] = [];
      if (engine === 'rust') sockets.push(localIpcSocketPath(ownerSocketPath(join(root, 'db'))));
      if (owner === 'serve') sockets.push(localIpcSocketPath(join(root, 'db', '.gbrain-persistence.sock')));
      const deadline = Date.now() + 120_000;
      while (!sockets.every(existsSync) && proc.exitCode === null && Date.now() < deadline) await Bun.sleep(250);
      expect({ owner, sockets: sockets.every(existsSync), running: proc.exitCode === null }).toEqual({ owner, sockets: true, running: true });
    } catch (error) {
      proc.kill();
      await proc.exited;
      throw error;
    }
  }
  return arm;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g;
/** A date with no time (a page's `created`, a fact's `valid_from`): the arms can run on either side of midnight. */
const DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const ENGINE_NAME = /\b(?:PGLite|Rust) brain at\b/g;
/** A purge receipt's sentence about the engine's vacuum (facts/purge-verify.ts keys it on the engine kind). */
const VACUUM_NOTE = / (?:PGLite has no autovacuum\.|On Postgres the operator runs VACUUM; WAL archives, replicas and PITR windows are outside gbrain\.)/g;
/** The writer's log line about one request (persistence/consumer.ts), printed by the process that runs the write. */
const WRITER_LOG = /^\[persistence\] phase=.*\n/gm;
/**
 * The embedding effect of a page saved on a brain with no embedding key, before and after a consumer runs it. No arm
 * waits for that run: a PGLite put in process replies and stops its consumer without waiting for it (it can stop before
 * the run starts), an owner runs it on its next pass, and `gbrain write-request` only reads. So a receipt read right
 * after the put names either state, by timing alone. Any other state (failed, a retry with its reason) does not match.
 */
const EMBEDDING_PROGRESS = /("kind": "embedding",\n\s*"state": )(?:"queued"|"skipped",\n\s*"reason": "embedding_unconfigured")(?=\n)/g;
/** The run with its run-specific values (ids, times, the arm's directory) replaced by placeholders. */
function normalized(arm: Arm, run: Run) {
  const clean = (text: string) => text.split(arm.root).join('<root>').replace(UUID, '<uuid>').replace(TIMESTAMP, '<time>').replace(DATE, '<date>')
    .replace(ENGINE_NAME, '<engine> brain at').replace(VACUUM_NOTE, ' <engine vacuum note>');
  return { exitCode: run.exitCode, stdout: clean(run.stdout), stderr: clean(run.stderr) };
}

/** The refusal a second process gets for a journaled save that is not sent to a jobs-work owner. */
const BASE_REFUSAL = 'transaction cannot run from a second process on this brain: transactions, reserved connections and engine callbacks do not cross the owner socket, so nothing ran.';
/** A fact every arm saves before its owner starts, so the sequence's forget has a fact to forget on every arm. */
const SEED_FACT = 'a fact saved before the owner started';

const json = (run: Run) => JSON.parse(run.stdout) as Record<string, unknown>;

/**
 * One step: a label, the argv, and whether it reads (reads only feed later steps and are not compared). `effects` marks
 * a receipt read whose embedding effect state is replaced by a placeholder (EMBEDDING_PROGRESS).
 */
interface Step { label: string; args: string[]; read?: boolean; home?: string; effects?: boolean }

/**
 * The saves, in order. Later steps read ids from earlier results (the fact id, a take's row, a page revision), so the
 * sequence is a function of what came before.
 */
async function transcript(arm: Arm): Promise<Array<{ label: string } & ReturnType<typeof normalized>>> {
  const rows: Array<{ label: string } & ReturnType<typeof normalized>> = [];
  const run = async (step: Step) => {
    const result = await cli(arm, step.args, step.home);
    if (!step.read) {
      const clean = normalized(arm, result);
      rows.push({ label: step.label, ...clean,
        ...(step.effects ? { stdout: clean.stdout.replace(EMBEDDING_PROGRESS, '$1"<queued, or skipped: embedding_unconfigured>"') } : {}) });
    }
    return result;
  };
  const call = (label: string, op: string, params: Record<string, unknown>) => run({ label, args: ['call', op, JSON.stringify(params)] });
  const revision = async (slug: string) => String(json(await run({ label: 'get', args: ['get', slug, '--json'], read: true })).revision ?? '');

  // The saves named in the ruling, through their own CLI commands.
  await run({ label: 'remember', args: ['remember', 'the second process can save a fact', '--entity', 'notes/a', '--content-origin', 'user_said', '--provenance', 'test', '--json'] });
  const facts = json(await run({ label: 'recall', args: ['call', 'recall', JSON.stringify({ entity: 'notes/a' })], read: true })).facts as Array<{ fact?: string; fact_id?: string }> | undefined;
  await run({ label: 'forget', args: ['forget', String(facts?.find(f => f.fact === SEED_FACT)?.fact_id ?? 'missing'), '--json'] });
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

  // A writer whose grant names only the `side` source: refused in `default` (a put and a delete), allowed in `side`, and
  // the journal names it as the author, so it reads its own receipt.
  const restricted = (label: string, args: string[], effects?: boolean) => run({ label, args, home: arm.restricted, effects });
  await restricted('restricted writer: put in a source its grant excludes', ['put', 'notes/x', '--content', page('X', 'Page X.'), '--json']);
  await restricted('restricted writer: delete in a source its grant excludes', ['delete', 'notes/b', '--expected-revision', await revision('notes/b'), '--json']);
  const own = json(await restricted('restricted writer: put in its own source', ['put', 'notes/t', '--source', 'side', '--content', page('T', 'Page T.'), '--json']));
  await restricted('restricted writer: reads its own receipt', ['write-request', String(own.request_id ?? 'missing'), '--source', 'side', '--json'], true);

  // `gbrain call` names the source as `gbrain put` does: a slug that lives only in another source is not forked into default.
  await call('put_pages of a slug that lives in another source', 'put_pages', { pages: [{ slug: 'notes/s', content: page('S2', 'Page S, again.') }] });

  // A session id given in _meta reaches the stored fact (in process and under a serve; a jobs worker refuses remember).
  await call('remember (session id)', 'remember', { fact: 'a fact from one session', entity: 'notes/a', content_origin: 'user_said', provenance: 'test', _meta: { session_id: 'session-one' } });
  await call('recall (session id)', 'recall', { entity: 'notes/a' });

  // The brain ends in the same state.
  // notes/s and notes/t live in `side`; notes/s must not have been forked into the default source.
  for (const [slug, source] of [['notes/a'], ['notes/b'], ['notes/c'], ['notes/d'], ['inbox/captured'], ['notes/s', 'side'],
    ['notes/s'], ['notes/t', 'side'], ['notes/x']] as Array<[string, string?]>) {
    const result = await cli(arm, ['get', slug, ...(source ? ['--source', source] : [])]);
    rows.push({ label: `final ${slug}${source ? ` in ${source}` : ''}`, ...normalized(arm, result) });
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

/** The labels of the saves PGLite refuses in process, with the code each refusal names. */
const REFUSED: Readonly<Record<string, string>> = {
  'delete (no revision)': '',
  'takes_remove (resolved, refused)': '',
  'restricted writer: put in a source its grant excludes': 'The local grant excludes this source.',
  'restricted writer: delete in a source its grant excludes': 'The local grant excludes this source.',
  'final notes/s': 'page_not_found',
  'final notes/x': 'page_not_found',
};

describeRust('a second process saves while another gbrain process owns a Rust brain', () => {
  beforeAll(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-owner-client-writes-'))); });
  afterAll(async () => {
    for (const proc of owners) { proc.kill(); await proc.exited; }
    if (base) rmSync(base, { recursive: true, force: true });
  });

  // Each baseline runs once, when the first test that needs it asks; a test run alone builds what it compares with.
  let pgliteRun: Promise<{ arm: Arm; rows: Transcript }> | undefined;
  let pgliteServeRun: Promise<{ arm: Arm; rows: Transcript }> | undefined;
  const armRun = async (name: string, engine: Arm['engine'], owner: Owner) => {
    const arm = await makeArm(name, engine, owner);
    return { arm, rows: await transcript(arm) };
  };
  const pglite = () => (pgliteRun ??= armRun('pglite', 'pglite', 'none')).then(r => r.rows);
  const pgliteServe = () => (pgliteServeRun ??= armRun('pglite-serve', 'pglite', 'serve'));

  test('PGLite baseline: every save in the sequence completes', async () => {
    const rows = await pglite();
    expect(rows.filter(row => row.exitCode !== 0 && !(row.label in REFUSED)).map(row => row.label)).toEqual([]);
    for (const [label, text] of Object.entries(REFUSED)) {
      const row = rows.find(r => r.label === label);
      expect({ label, exitCode: row?.exitCode, named: (row?.stdout ?? '').concat(row?.stderr ?? '').includes(text) }).toEqual({ label, exitCode: 1, named: true });
    }
    // The restricted writer's own save commits, and its receipt is its own to read.
    expect(rows.filter(row => row.label.startsWith('restricted writer: put in its own') || row.label.startsWith('restricted writer: reads')).map(row => row.exitCode)).toEqual([0, 0]);
    // put_pages of an unqualified slug that lives in another source refuses that page, as `gbrain put` does.
    expect(rows.find(row => row.label === 'put_pages of a slug that lives in another source')?.stdout).toContain('"detail": "slug_in_other_source"');
    // The fact remembered with a session id names that session.
    expect(rows.find(row => row.label === 'recall (session id)')?.stdout).toContain('"source_session": "session-one"');
    // The in-process run prints the writer's log line for the one save it refused in preparation.
    expect(splitWriterLog(rows).logged).toEqual(['takes_remove (resolved, refused)']);
    // The purge deletes the attachment the upload stored.
    expect(rows.filter(row => row.label.startsWith('stored attachments')).map(row => row.stdout)).toEqual(['1 stored files', '0 stored files']);
  }, 1_800_000);

  test('PGLite serve baseline: every save exits as in process and leaves the same pages', async () => {
    const [{ arm, rows }, inProcess] = await Promise.all([pgliteServe(), pglite()]);
    expect(arm.proc?.exitCode ?? null).toBeNull();
    const exits = (all: Transcript) => all.map(row => [row.label, row.exitCode]);
    // The serve arms stop before the attachment steps (see transcript).
    expect(exits(rows)).toEqual(exits(inProcess.slice(0, rows.length)));
    expect(inProcess.slice(rows.length).map(row => row.label)).toEqual(['file_upload', 'stored attachments after upload',
      'delete_page (purge)', 'stored attachments after purge']);
    // A page a PGLite serve does not find is reported with the serve's own fix line, so a missing page compares on its
    // exit code and the code it names.
    const pages = (all: Transcript) => all.filter(row => row.label.startsWith('final '))
      .map(row => row.exitCode === 0 ? row : { label: row.label, exitCode: row.exitCode, named: /page_not_found/.test(row.stderr) });
    expect(pages(rows)).toEqual(pages(inProcess));
  }, 1_800_000);

  // Value: protects=the saves sent to a jobs-work owner (tag, untag, put) print what PGLite prints, under the caller's own writer grant and source; every other journaled save, remember included, refuses with the base text and writes nothing; link writes refuse by name; fails_when=a forwarded save prints anything PGLite does not, a save outside the three is sent, changes a page or saves a fact, a link write is sent, or a new step is added without a class here; why_new=no test ran a real CLI save against a real jobs-work owner; seam=none; no_claim=put_skill, delete_skill and import_skill_proposal (not in the sequence); extract_facts stays in process (the next test)
  test('`gbrain jobs work` owns the Rust brain: tag, untag and put match PGLite; every other save, remember included, refuses and writes nothing', async () => {
    const [baseline, { arm, rows: all }] = await Promise.all([pglite(), armRun('rust-jobs', 'rust', 'jobs work')]);
    const rows = splitWriterLog(all).rows;
    const pg = new Map(splitWriterLog(baseline).rows.map(row => [row.label, row]));
    expect(arm.proc?.exitCode ?? null).toBeNull();
    expect(splitWriterLog(all).logged).toEqual([]);
    const row = (label: string) => rows.find(r => r.label === label);
    const text = (label: string) => (row(label)?.stdout ?? '') + (row(label)?.stderr ?? '');
    // Sent to the owner (whole-op.ts OWNER_FORWARDED_OPERATIONS), or refused before any write exactly as in process (a
    // grant that excludes the source, a slug in another source), or not a journaled save (file_upload, a dry run): byte
    // for byte what PGLite prints.
    const same = ['tag', 'tag (dry run)', 'untag', 'add_tag (dry run)',
      'restricted writer: put in a source its grant excludes', 'restricted writer: delete in a source its grant excludes',
      'restricted writer: put in its own source', 'restricted writer: reads its own receipt',
      'put_pages of a slug that lives in another source', 'final notes/s in side', 'final notes/s', 'final notes/t in side',
      'final notes/x', 'file_upload', 'stored attachments after upload'];
    expect(same.map(label => ({ label, ...row(label) }))).toEqual(same.map(label => ({ label, ...pg.get(label) })));
    // Link writes are not sent (whole-op.ts OWNER_REFUSED_LINK_WRITES): each refuses, naming its operation.
    const links: Record<string, string> = { link: 'add_link', unlink: 'remove_link' };
    // Every other journaled save gets the base refusal (reason transactions) and nothing runs.
    const refused = ['remember', 'forget', 'remember (session id)', 'timeline-add', 'takes add', 'delete (no revision)', 'delete (with revision)', 'restore_page',
      'append_page', 'edit_page', 'put_pages', 'capture', 'takes_add', 'takes_resolve', 'takes_add (hunch)', 'takes_remove',
      'takes_remove (resolved, refused)', 'takes_rebuild', 'revert_version', 'delete_page (purge)'];
    // These read a take row from a refused step, so they are refused for want of it.
    const needRow = ['takes update', 'takes_supersede'];
    expect([...Object.keys(links).map(label => ({ label, exitCode: row(label)?.exitCode, named: text(label).includes(`${links[label]} cannot run from a second process`) })),
      ...refused.map(label => ({ label, exitCode: row(label)?.exitCode, named: text(label).includes(BASE_REFUSAL) && /"reason": "transactions"/.test(text(label)) })),
      ...needRow.map(label => ({ label, failed: (row(label)?.exitCode ?? 0) !== 0, named: /invalid_params/.test(text(label)) }))])
      .toEqual([...Object.keys(links).map(label => ({ label, exitCode: 1, named: true })),
        ...refused.map(label => ({ label, exitCode: 1, named: true })),
        ...needRow.map(label => ({ label, failed: true, named: true }))]);
    // The refused remembers saved no fact: the entity's recall names neither fact nor the session; the fact saved before
    // the owner started is still there (forget refused).
    expect({ exitCode: row('recall (session id)')?.exitCode, session: text('recall (session id)').includes('session-one'),
      first: text('recall (session id)').includes('the second process can save a fact'),
      second: text('recall (session id)').includes('a fact from one session'), kept: text('recall (session id)').includes(SEED_FACT) })
      .toEqual({ exitCode: 0, session: false, first: false, second: false, kept: true });
    // The refused saves changed no page: notes/b has no takes, notes/c is as it was, notes/d and inbox/captured were never
    // written, and the attachment the refused purge named is still stored.
    expect({ b: text('final notes/b').includes('## Takes'), c: /\nPage C\.\n/.test(text('final notes/c')) && !/edited|appended/.test(text('final notes/c')),
      d: [row('final notes/d')?.exitCode, /page_not_found/.test(text('final notes/d'))],
      captured: [row('final inbox/captured')?.exitCode, /page_not_found/.test(text('final inbox/captured'))],
      blobs: row('stored attachments after purge')?.stdout })
      .toEqual({ b: false, c: true, d: [1, true], captured: [1, true], blobs: '1 stored files' });
    // Every step has a class above, so a new step cannot pass unexamined.
    const classed = new Set([...same, ...Object.keys(links), ...refused, ...needRow, 'recall (session id)',
      'final notes/a', 'final notes/b', 'final notes/c', 'final notes/d', 'final inbox/captured', 'stored attachments after purge']);
    expect(rows.map(r => r.label).filter(label => !classed.has(label))).toEqual([]);
    expect(rows.length).toBe(classed.size);
  }, 1_800_000);

  // Value: protects=a second process's plain saves while a jobs worker owns a Rust brain are not refused over settings they never read; fails_when=add_tag via `gbrain call` refuses owner_settings over a DB-only setting (review finding GPT 7, p5), `gbrain put` refuses over an extra STRIPE_API_KEY (GPT 8), or a plain put or tag fails; why_new=the settings gate compared every setting for every write; seam=none; no_claim=a provider call (no key reaches any child), so extract_facts' refusal at its write (it skips first here)
  test('`gbrain jobs work` owns the Rust brain: plain saves run despite a DB-only setting and an extra key, and extract_facts stays in process', async () => {
    const arm = await makeArm('rust-jobs-settings', 'rust', 'jobs work', [['config', 'set', 'embedding_multimodal', 'true']]);
    const runs = {
      'call add_tag': await cli(arm, ['call', 'add_tag', JSON.stringify({ slug: 'notes/a', tag: 'db-only' })]),
      'put with STRIPE_API_KEY': await cli(arm, ['put', 'notes/e', '--content', page('E', 'Page E.'), '--json'], arm.home, { STRIPE_API_KEY: 'sk_test_example' }),
      'put': await cli(arm, ['put', 'notes/f', '--content', page('F', 'Page F.'), '--json']),
      'tag': await cli(arm, ['tag', 'notes/b', 'plain', '--json']),
    };
    expect(Object.entries(runs).map(([label, run]) => ({ label, exitCode: run.exitCode, out: run.exitCode === 0 ? '' : run.stdout + run.stderr })))
      .toEqual(Object.keys(runs).map(label => ({ label, exitCode: 0, out: '' })));
    const tags = await cli(arm, ['call', 'get_tags', JSON.stringify({ slug: 'notes/a' })]);
    expect(tags.stdout).toContain('db-only');
    const extract = await cli(arm, ['call', 'extract_facts', JSON.stringify({ turn_text: 'alice-example likes tea.', entity: 'notes/a' })]);
    // extract_facts runs in this process, as on the base: with no chat model (no key reaches a child) it skips before
    // any write. That it is never sent to the owner is pinned in test/rust-owner-forwarded-writes.test.ts.
    expect({ exitCode: extract.exitCode, skipped: /"skipped": "extraction_unavailable"/.test(extract.stdout) })
      .toEqual({ exitCode: 0, skipped: true });
    expect(arm.proc?.exitCode ?? null).toBeNull();
  }, 1_800_000);

  // Value: protects=the serve owner's path (persistence socket) is unchanged by sending writes to the owner; fails_when=any save under a Rust serve prints differently from the same save under a PGLite serve; why_new=the same sequence pins both owners; seam=none; no_claim=HTTP or MCP callers of the serve
  test('`gbrain serve` owns the Rust brain: output is identical to a PGLite serve', async () => {
    const [baseline, { arm, rows }] = await Promise.all([pgliteServe(), armRun('rust-serve', 'rust', 'serve')]);
    expect(arm.proc?.exitCode ?? null).toBeNull();
    expect(rows).toEqual(baseline.rows);
  }, 1_800_000);
});
