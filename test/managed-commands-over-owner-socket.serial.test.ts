/**
 * `gbrain import`, `gbrain sources add` and `gbrain extract` run as real CLI children against an activated Rust brain
 * (managed mode on, Git durability on) whose owner is a running `gbrain serve`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: each of the three commands, run from a second process over the owner socket, exits 0 with its typed
 *    success and changes exactly what it names: the page rows, the links, the source row, the files in the checkouts and
 *    the Git commits the owner makes (the commit holds the bytes the file holds; the remote has it). Every Git effect
 *    reaches committed (the writer status lists none queued or running), and nothing else moves.
 * 2. Fails when: a command refuses on a Rust brain whose managed mode is on, writes only part of what it names (a row
 *    without its file, a file without its commit), rewrites a tracked note to other bytes than the SQL engines do
 *    (test/engine-parity/managed-import-sources-extract.test.ts), or leaves an effect that never commits.
 * 3. Existing coverage: that parity test runs the commands in process on PGLite, Postgres and Rust; no test runs them
 *    as separate processes beside an owner, which is how a user runs them.
 * 4. Seams: none. Real CLI processes (src/cli.ts), a real stdio `gbrain serve` as the owner, a local bare Git remote.
 *    The Rust arm needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 *    makes that an error). The cases run in order and share one brain: each starts from the state the one before left.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '';
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the Rust addon ${ADDON} does not exist; run bun run rust:build`);

const COMMIT_MESSAGE = 'gbrain: persist canonical memory update';
const ALICE_ON_DISK = '---\ntitle: Alice Example\n---\nWorks at acme-example.\n';
const ALICE_STORED = '---\ntype: note\ntitle: Alice Example\n---\n\nWorks at acme-example.\n';
const BOB = '---\ntype: note\ntitle: Bob Example\n---\nSee [Alice](alice-example.md). Works at widget-co.\n';
const BOB_STORED = '---\ntype: note\ntitle: Bob Example\n---\n\nSee [Alice](alice-example.md). Works at widget-co.\n';

let scratch = '';
let home = '';
let checkout = '';
let second = '';
let incoming = '';
let remote = '';
let serve: { proc: ReturnType<typeof Bun.spawn>; stderr: () => string } | undefined;

function env(): Record<string, string> {
  const out: Record<string, string> = { ...process.env as Record<string, string>, HOME: home, GBRAIN_HOME: '', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GBRAIN_RUST_ENGINE_ADDON: ADDON };
  delete out.DATABASE_URL;
  delete out.GBRAIN_DATABASE_URL;
  return out;
}
function gbrain(args: string[]): { code: number; stdout: string; stderr: string } {
  const run = Bun.spawnSync(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode ?? -1, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}
/** A gbrain command that must exit 0; the JSON it printed. */
function gbrainJson(args: string[]): any {
  const r = gbrain(args);
  expect({ args, code: r.code, stderr: r.code === 0 ? '' : r.stderr.slice(-1500) }).toEqual({ args, code: 0, stderr: '' });
  return JSON.parse(r.stdout);
}
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await Bun.sleep(250); }
  return check();
}
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args]).toString();
function gitCheckout(root: string, note: string, body: string): void {
  mkdirSync(join(root, 'notes'), { recursive: true });
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Example']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'example@example.invalid']);
  writeFileSync(join(root, 'notes', note), body);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes']);
}

/** The writer's admin state: each administration step names the state it reviewed. */
const adminState = (): string => gbrainJson(['sources', 'writer', 'status', '--json']).admin_state;

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-managed-owner-socket-')));
  home = join(scratch, 'home');
  checkout = join(home, 'checkout');
  second = join(home, 'second');
  incoming = join(home, 'incoming');
  remote = join(home, 'remote.git');
  mkdirSync(home, { recursive: true });
  gitCheckout(checkout, 'alice-example.md', ALICE_ON_DISK);
  gitCheckout(second, 'dana-example.md', '---\ntitle: Dana Example\n---\nWorks at widget-co.\n');
  mkdirSync(join(incoming, 'notes'), { recursive: true });
  writeFileSync(join(incoming, 'notes', 'bob-example.md'), BOB);

  gbrainJson(['init', '--rust', '--json']);
  expect(gbrain(['sources', 'add', 'work', '--path', checkout]).code).toBe(0);
  gbrainJson(['sources', 'writer', 'claim', 'work', '--path', checkout, '--admin-intent', 'writer_claim', '--expected-state', adminState(), '--json']);
  gbrainJson(['sources', 'writer', 'activate', '--confirm-quiesced', '--admin-intent', 'writer_activate', '--expected-state', adminState(), '--json']);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', checkout, 'push', '-q', '-u', 'origin', 'main']);
  gbrainJson(['sources', 'writer', 'git-durability', 'work', '--enable', '--admin-intent', 'writer_git_durability', '--expected-state', adminState(), '--json']);
  expect(gbrainJson(['sources', 'writer', 'status', '--json']).enabled).toBe(true);

  // The owner: a resident serve whose stdin stays open. Every command below runs as its client.
  const errFile = join(home, 'serve.err');
  const proc = Bun.spawn(['bun', '--no-env-file', CLI, 'serve'], { cwd: home, env: env(), stdin: 'pipe', stdout: 'ignore', stderr: Bun.file(errFile) });
  serve = { proc, stderr: () => existsSync(errFile) ? readFileSync(errFile, 'utf8') : '' };
  expect(await until(() => /\[serve-sync\]/.test(serve!.stderr()), 60_000)).toBe(true);
}, 300_000);

afterAll(() => {
  if (serve) { try { serve.proc.kill(); } catch { /* gone */ } }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** Every file under `dir` outside `.git`, with its content hash. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
    if (rel === '.git' || rel.startsWith('.git/')) continue;
    const full = join(dir, rel);
    if (!statSync(full).isDirectory()) out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
  }
  return out;
}
function commits(root: string) {
  return git(root, 'log', '--reverse', '--format=%H').split('\n').filter(Boolean).map(sha => {
    const [author, subject] = git(root, 'show', '-s', '--format=%an <%ae>%x1f%s', sha).trim().split('\x1f');
    return { sha, author, subject, changes: git(root, 'show', '--name-status', '--format=', sha).split('\n').filter(Boolean).map(l => l.replace('\t', ' ')) };
  });
}

/** What the brain and the disk hold, read the way a user reads them: through gbrain children (over the owner socket) and git. */
function state() {
  const pages = (gbrainJson(['list', '--json']) as Array<{ slug: string; source_id: string; type: string; title: string }>)
    .map(p => ({ key: `${p.source_id}:${p.slug}`, type: p.type, title: p.title })).sort((a, b) => a.key.localeCompare(b.key));
  const hashes: Record<string, string> = {};
  const links: unknown[] = [];
  for (const p of pages) {
    const slug = p.key.slice(p.key.indexOf(':') + 1);
    hashes[p.key] = gbrainJson(['get', slug, '--json']).content_hash;
    links.push(...gbrainJson(['links', slug, '--json']));
  }
  const sources = (gbrainJson(['sources', 'list', '--json']).sources as Array<{ id: string; local_path: string | null; page_count: number; archived: boolean }>)
    .map(s => ({ id: s.id, local_path: s.local_path, archived: s.archived })).sort((a, b) => a.id.localeCompare(b.id));
  return JSON.parse(JSON.stringify({
    pages, hashes, links, sources,
    checkoutFiles: tree(checkout), secondFiles: tree(second),
    checkoutCommits: commits(checkout), secondCommits: commits(second),
    checkoutStatus: git(checkout, 'status', '--porcelain'), secondStatus: git(second, 'status', '--porcelain'),
  }));
}
type State = ReturnType<typeof state>;
const changedKeys = (a: State, b: State) => Object.keys(a).filter(k => JSON.stringify((a as any)[k]) !== JSON.stringify((b as any)[k])).sort();
const newCommits = (a: State, b: State) => b.checkoutCommits.slice(a.checkoutCommits.length).map((c: any) => ({ author: c.author, subject: c.subject, changes: c.changes }));

/** The owner's queue is empty: no request queued, running or recovering, no effect listed, nothing outstanding. */
function queueIsEmpty(): boolean {
  const s = gbrainJson(['sources', 'writer', 'status', '--json']);
  return s.queue.length === 0 && s.effects.length === 0
    && s.worktrees.every((w: any) => w.queued === 0 && w.running === 0 && w.recovering === 0)
    && s.counters.every((c: any) => c.outstanding_count === '0');
}
/** Waits (bounded) until the checkout has `count` commits, the owner's queue is empty and the remote has the head commit. */
async function waitForCommits(count: number): Promise<void> {
  const settled = () => commits(checkout).length >= count && queueIsEmpty() && git(remote, 'rev-parse', 'main').trim() === git(checkout, 'rev-parse', 'HEAD').trim();
  const ok = await until(settled, 105_000);
  expect({ settled: ok, commits: commits(checkout).length, expected: count, status: ok ? '' : gbrainJson(['sources', 'writer', 'status', '--json']).effects }).toEqual({ settled: true, commits: count, expected: count, status: '' });
}
/** Each new commit holds the bytes the checkout holds now for every file it added or changed. */
function expectCommitsHoldTheFiles(from: number): void {
  for (const c of commits(checkout).slice(from)) {
    for (const line of git(checkout, 'show', '--name-status', '--format=', c.sha).split('\n').filter(Boolean)) {
      const [status, path] = line.split('\t');
      if (status === 'A' || status === 'M') expect(execFileSync('git', ['-C', checkout, 'show', `${c.sha}:${path}`]).equals(readFileSync(join(checkout, path)))).toBe(true);
    }
  }
}

let start: State;

describe.skipIf(!HAVE_ADDON)('import, sources add and extract as child processes beside a running owner (rust)', () => {
  test('the starting state: one claimed source, no pages, the tracked note as the user wrote it', () => {
    start = state();
    expect(start.pages).toEqual([]);
    expect(start.checkoutCommits.length).toBe(1);
    expect(readFileSync(join(checkout, 'notes', 'alice-example.md'), 'utf8')).toBe(ALICE_ON_DISK);
    expect(serve!.proc.exitCode).toBeNull();
  });

  test('import of a directory exits 0 with its typed success; the page, its file and its commit land together', async () => {
    const before = state();
    const r = gbrain(['import', incoming, '--no-embed', '--json']);
    expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr.slice(-1500) }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'success', imported: 1, skipped: 0, errors: 0, chunks: 1, total_files: 1, failures: [], source_id: 'work' });
    await waitForCommits(before.checkoutCommits.length + 1);
    const after = state();
    expect(changedKeys(before, after)).toEqual(['checkoutCommits', 'checkoutFiles', 'hashes', 'pages']);
    expect(after.pages).toEqual([{ key: 'work:notes/bob-example', type: 'note', title: 'Bob Example' }]);
    expect(readFileSync(join(checkout, 'notes', 'bob-example.md'), 'utf8')).toBe(BOB_STORED);
    expect(Object.keys(after.checkoutFiles).filter(k => !(k in before.checkoutFiles))).toEqual(['notes/bob-example.md']);
    expect(newCommits(before, after)).toEqual([{ author: 'Example <example@example.invalid>', subject: COMMIT_MESSAGE, changes: ['A notes/bob-example.md'] }]);
    expect(after.checkoutStatus).toBe(before.checkoutStatus);
    expect(after.secondFiles).toEqual(before.secondFiles);
    expectCommitsHoldTheFiles(before.checkoutCommits.length);
  }, 240_000);

  test('import of the checkout exits 0; the tracked note is rewritten to the stored text and the rewrite is committed', async () => {
    const before = state();
    const r = gbrain(['import', checkout, '--no-embed', '--json']);
    expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr.slice(-1500) }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'success', imported: 1, skipped: 1, unchanged: 1, errors: 0, total_files: 2, failures: [], source_id: 'work' });
    await waitForCommits(before.checkoutCommits.length + 1);
    const after = state();
    expect(changedKeys(before, after)).toEqual(['checkoutCommits', 'checkoutFiles', 'hashes', 'pages']);
    expect(after.pages.map((p: any) => p.key)).toEqual(['work:notes/alice-example', 'work:notes/bob-example']);
    expect(readFileSync(join(checkout, 'notes', 'alice-example.md'))).toEqual(Buffer.from(ALICE_STORED));
    expect(Object.keys(after.checkoutFiles).filter(k => after.checkoutFiles[k] !== before.checkoutFiles[k])).toEqual(['notes/alice-example.md']);
    expect(newCommits(before, after)).toEqual([{ author: 'Example <example@example.invalid>', subject: COMMIT_MESSAGE, changes: ['M notes/alice-example.md'] }]);
    expect(git(checkout, 'show', 'HEAD:notes/alice-example.md')).toBe(ALICE_STORED);
    expect(after.checkoutStatus).toBe(before.checkoutStatus);
    expectCommitsHoldTheFiles(before.checkoutCommits.length);
  }, 240_000);

  test('sources add exits 0 with a committed lifecycle receipt; one source row and the checkout marker, nothing else', () => {
    const before = state();
    const r = gbrain(['sources', 'add', 'second', '--path', second]);
    expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr.slice(-1500) }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(r.stdout)).toMatchObject({ operation: 'add', source_id: 'second', id: 'second', state: 'committed', local_path: second, invalidated_requests: 0, config: { federated: true } });
    const after = state();
    expect(changedKeys(before, after)).toEqual(['secondFiles', 'sources']);
    expect(after.sources.map((s: any) => [s.id, s.local_path, s.archived])).toEqual([['default', null, false], ['second', second, false], ['work', checkout, false]]);
    expect(Object.keys(after.secondFiles).filter(k => !(k in before.secondFiles))).toEqual(['.gbrain-owner.json']);
    expect(after.checkoutFiles).toEqual(before.checkoutFiles);
    expect(after.checkoutCommits).toEqual(before.checkoutCommits);
    expect(after.secondCommits).toEqual(before.secondCommits);
    expect(after.pages).toEqual(before.pages);
    expect(queueIsEmpty()).toBe(true);
  }, 120_000);

  test('extract links exits 0; the one link the pages name is stored and no page, file or commit changes', () => {
    const before = state();
    expect(before.links).toEqual([]);
    const r = gbrain(['extract', 'links', '--source', 'db', '--source-id', 'work']);
    expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr.slice(-1500) }).toEqual({ code: 0, stderr: '' });
    expect(r.stdout).toContain('Links: created 1 from 2 pages (db source)');
    expect(r.stdout).toContain('Done: 1 links, 0 timeline entries from 2 pages');
    const after = state();
    expect(changedKeys(before, after)).toEqual(['links']);
    expect(after.links).toEqual([{ from_slug: 'notes/bob-example', from_source_id: 'work', to_slug: 'notes/alice-example', to_source_id: 'work', link_type: 'mentions',
      context: 'See [Alice](alice-example.md). Works at widget-co.', link_source: 'markdown', origin_slug: null, origin_source_id: null, origin_field: null }]);
    expect(queueIsEmpty()).toBe(true);
    expect(serve!.proc.exitCode).toBeNull();
  }, 120_000);
});
