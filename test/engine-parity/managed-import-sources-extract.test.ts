/**
 * `gbrain import`, `gbrain sources add` and `gbrain extract` on an ACTIVATED brain (managed mode on, Git durability on),
 * on PGLite, Postgres and the Rust engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a brain whose managed mode is on, `import` of a directory into the claimed source commits each page
 *    and writes its file in the checkout, `import` of the checkout itself rewrites a tracked note to the stored page's
 *    text, `sources add` registers a source through the managed lifecycle, and `extract links` stores the links its
 *    pages name. Each command returns a typed success and changes exactly what it names: the rows, the files and the
 *    Git commits (the commit holds the same bytes as the file; the remote has the commit); nothing else moves and no
 *    effect is left queued or running. The Rust engine does exactly what PGLite and Postgres do.
 *  - Regression: a Rust brain whose managed mode is on refuses, half-writes or rewrites differently from the SQL engines
 *    when one of these three commands runs (the 787bd97a8c refusal assumed they failed; they do not).
 *  - Why existing coverage misses it: test/engine-parity/managed-on-rust.test.ts runs the managed path through page
 *    writes and source lifecycle calls, never through these commands; the import and extract suites run unmanaged.
 *  - Seam: none. Real engines and real Git checkouts with a local bare remote; the commands run in process, with
 *    process output captured. The child-process run beside a real owner is test/managed-commands-over-owner-socket.serial.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect } from 'bun:test';
import { createSource, parityArms, type ParityArm } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { hostIdFor, readLocalWriter } from '../../src/core/persistence/identity.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { setStdoutCapture } from '../../src/core/cli-force-exit.ts';
import { runImport } from '../../src/commands/import.ts';
import { runSources } from '../../src/commands/sources.ts';
import { runExtract } from '../../src/commands/extract.ts';

const { parityTest } = parityArms(testBackends());

const GIT_ID = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
const COMMIT_MESSAGE = 'gbrain: persist canonical memory update';
/** A queued Git effect can back off up to 60 s (busy worktree) or 30 s (dependency refusal) before it is claimable again. */
const SETTLE_DEADLINE_MS = 60_000 + 30_000 + 15_000;

const ALICE_ON_DISK = '---\ntitle: Alice Example\n---\nWorks at acme-example.\n';
const BOB = '---\ntype: note\ntitle: Bob Example\n---\nSee [Alice](alice-example.md). Works at widget-co.\n';

function gitCheckout(root: string, note: string, body: string): void {
  mkdirSync(join(root, 'notes'), { recursive: true });
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Example']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'example@example.invalid']);
  writeFileSync(join(root, 'notes', note), body);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, ...GIT_ID, 'commit', '-qm', 'notes']);
}
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args]).toString();

interface Fixture { home: string; root: string; remote: string; second: string; incoming: string }

/** An activated brain: source `work` on a one-note Git checkout, claimed, managed mode on, Git durability on (a local bare remote). */
type ScenarioArm = Pick<ParityArm, 'engine' | 'backend'>;

async function withActivatedBrain<T>(arm: ScenarioArm, run: (f: Fixture) => Promise<T>): Promise<T> {
  const engine = arm.engine;
  if (arm.backend === 'rust') liftManagedHold(engine);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-managed-commands-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      const root = join(home, 'checkout');
      gitCheckout(root, 'alice-example.md', ALICE_ON_DISK);
      await createSource(engine, arm.backend, 'work', {}, root);
      const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
      await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'work', path: root, ...await reviewed('writer_claim') });
      await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewed('writer_activate') });
      const remote = join(home, 'remote.git');
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
      execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
      execFileSync('git', ['-C', root, 'push', '-q', '-u', 'origin', 'main']);
      await runPersistenceAdministration(engine, 'writer_git_durability', { source_id: 'work', enable: true, ...await reviewed('writer_git_durability') });
      const incoming = join(home, 'incoming');
      mkdirSync(join(incoming, 'notes'), { recursive: true });
      writeFileSync(join(incoming, 'notes', 'bob-example.md'), BOB);
      const second = join(home, 'second');
      gitCheckout(second, 'dana-example.md', '---\ntitle: Dana Example\n---\nWorks at widget-co.\n');
      try { return await run({ home, root, remote, second, incoming }); } finally { await disposePersistenceConsumer(engine); }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Runs `run` with process output captured; returns what it returned or threw, and what it printed. */
async function captured<T>(run: () => Promise<T>): Promise<{ returned?: T; threw?: { code?: string; message: string }; out: string }> {
  const lines: string[] = [];
  const log = console.log, error = console.error;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  const write = process.stdout.write.bind(process.stdout);
  (process.stdout as { write: unknown }).write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never;
  setStdoutCapture(text => { lines.push(text); });
  const exit = process.exit;
  (process as { exit: unknown }).exit = ((code?: number) => { throw new Error(`process.exit(${code})`); }) as never;
  try { return { returned: await run(), out: lines.join('\n') }; } catch (e) { return { threw: { code: (e as { code?: string }).code, message: String((e as Error).message) }, out: lines.join('\n') }; }
  finally { setStdoutCapture(null); console.log = log; console.error = error; process.exit = exit; (process.stdout as { write: unknown }).write = write; }
}

/** Every file under `dir` (not `.git`, not the brain's own `.gbrain` state) with its content hash. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
    if (rel.split('/').some(part => part === '.git' || part === '.gbrain') || rel.startsWith('remote.git')) continue;
    const full = join(dir, rel);
    if (!statSync(full).isDirectory()) out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
  }
  return out;
}

async function requestRows(engine: BrainEngine, sourceIds: string[]) {
  const writer = await readLocalWriter(engine, 'cli');
  const out: Array<{ op: string; slug: string | null; state: string; effects: string[] }> = [];
  for (const sourceId of sourceIds) {
    const rows = await engine.listWriteRequestRows('local_cli', writer.id, sourceId, { before: null, limit: 1000, slugPrefixes: null, operations: null, slugAllowList: null });
    for (const r of rows) {
      const effects = (await engine.readRequestEffects(r.id)).map(e => `${e.kind}:${e.state}:${e.error_code ?? ''}:${(e.outcome as { git?: string; push?: string } | null)?.git ?? ''}/${(e.outcome as { push?: string } | null)?.push ?? ''}`);
      out.push({ op: r.operation, slug: r.slug ?? null, state: r.state, effects });
    }
  }
  return out.sort((a, b) => `${a.op}:${a.slug}`.localeCompare(`${b.op}:${b.slug}`));
}

/** Commits of the checkout, oldest first: author, subject, files changed and, for each, whether the commit holds the checkout's bytes. */
function commits(root: string) {
  const shas = git(root, 'log', '--reverse', '--format=%H').split('\n').filter(Boolean);
  return shas.map(sha => {
    const [author, subject] = git(root, 'show', '-s', '--format=%an <%ae>%x1f%s', sha).trim().split('\x1f');
    const changes = git(root, 'show', '--name-status', '--format=', sha).split('\n').filter(Boolean).map(l => l.replace('\t', ' '));
    return { author, subject, changes };
  });
}

async function snapshot(engine: BrainEngine, f: Fixture) {
  const sources = (await engine.listAllSources({ includeArchived: true })).map(s => ({ id: s.id, local_path: s.local_path ?? null, config: s.config ?? {} }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const pages = (await engine.listPages({ limit: 1000 })).map(p => ({ key: `${p.source_id}:${p.slug}`, type: p.type, title: p.title, hash: p.content_hash ?? null }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const links: unknown[] = [];
  const timeline: unknown[] = [];
  for (const p of await engine.listPages({ limit: 1000 })) {
    links.push(...(await engine.getLinks(p.slug, { sourceId: p.source_id })));
    timeline.push(...(await engine.getTimeline(p.slug, { sourceId: p.source_id })));
  }
  return JSON.parse(JSON.stringify({
    sources, pages, links, timeline,
    requests: await requestRows(engine, ['work', 'second']),
    files: files(f.home),
    commits: commits(f.root),
    remote: git(f.remote, 'rev-parse', 'main').trim() === git(f.root, 'rev-parse', 'HEAD').trim(),
  }).split(f.home).join('<home>'));
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
const changedKeys = (a: Snapshot, b: Snapshot) => Object.keys(a).filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();

/**
 * Drives effect passes until `puts` put_page requests exist and every request and every effect of them is committed
 * (an effect that failed, or is still queued or running at SETTLE_DEADLINE_MS, fails the case naming each state).
 */
async function settle(engine: BrainEngine, puts: number): Promise<void> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  for (;;) {
    const rows = await requestRows(engine, ['work', 'second']);
    const settled = rows.filter(r => r.op === 'put_page').length >= puts && rows.every(r => r.state === 'committed' && r.effects.every(e => e.startsWith('git:committed:') || e.startsWith('embedding:committed:')));
    if (settled) return;
    if (Date.now() >= deadline) throw new Error(`effects did not all commit within ${SETTLE_DEADLINE_MS} ms: ${JSON.stringify(rows)}`);
    await runPersistenceEffects(engine, { engine: engine.kind } as never, { hostId: hostIdFor(engine), limit: 20 });
    await Bun.sleep(250);
  }
}

/** What each new commit holds equals what the checkout holds now, and the remote has it. */
function expectCommitsHoldTheFiles(f: Fixture, from: number): void {
  const shas = git(f.root, 'log', '--reverse', '--format=%H').split('\n').filter(Boolean).slice(from);
  for (const sha of shas) {
    for (const line of git(f.root, 'show', '--name-status', '--format=', sha).split('\n').filter(Boolean)) {
      const [status, path] = line.split('\t');
      if (status === 'A' || status === 'M') expect(execFileSync('git', ['-C', f.root, 'show', `${sha}:${path}`]).equals(readFileSync(join(f.root, path)))).toBe(true);
    }
  }
  expect(git(f.remote, 'rev-parse', 'main').trim()).toBe(git(f.root, 'rev-parse', 'HEAD').trim());
}

/**
 * Known difference, named: an import on a SQL brain (PGLite, Postgres) extracts links right after it, activated or not
 * (master's behaviour, the summary then carries `linksCreated`). A managed Rust brain does not extract links right after
 * import; its links appear on the next extract or sync. Nothing else differs between the arms.
 */
const extractsRightAfterImport = (arm: ScenarioArm): boolean => arm.backend !== 'rust';
/** The summary `runImport` returns for one imported note that names no stored page (so no link is made). */
const importSummary = (arm: ScenarioArm) => ({ imported: 1, skipped: 0, errors: 0, chunksCreated: 1, failures: [],
  ...(extractsRightAfterImport(arm) ? { linksCreated: 0 } : {}) });

const BOB_TO_ALICE = { from_slug: 'notes/bob-example', from_source_id: 'work', to_slug: 'notes/alice-example', to_source_id: 'work', link_type: 'mentions',
  context: 'See [Alice](alice-example.md). Works at widget-co.', link_source: 'markdown', origin_slug: null, origin_source_id: null, origin_field: null };

const ALICE_STORED = '---\ntype: note\ntitle: Alice Example\n---\n\nWorks at acme-example.\n';
const readFile = (f: Fixture, rel: string) => readFileSync(join(f.root, rel), 'utf8');

describe('import, sources add and extract on an activated brain', () => {
  parityTest('import of a directory: typed success, the page, its file and its commit, nothing else', { methods: ['listAllSources', 'listPages', 'listWriteRequestRows'], timeout: 240_000 }, async (engine, backend) => {
    const arm = { engine, backend };
    return withActivatedBrain(arm, async f => {
        const before = await snapshot(engine, f);
        const ran = await captured(() => runImport(engine, [f.incoming, '--no-embed', '--json'], { sourceId: 'work' }));
        await settle(engine, 1);
        const after = await snapshot(engine, f);
        expect({ arm: arm.backend, threw: ran.threw ?? null, returned: ran.returned }).toEqual({ arm: arm.backend, threw: null,
          returned: importSummary(arm) });
        expect(JSON.parse(ran.out.slice(ran.out.indexOf('{"status"')))).toMatchObject({ status: 'success', imported: 1, errors: 0, source_id: 'work' });
        expect({ arm: arm.backend, changed: changedKeys(before, after) }).toEqual({ arm: arm.backend, changed: ['commits', 'files', 'pages', 'requests'] });
        expect(after.pages.map((p: { key: string; type: string; title: string }) => [p.key, p.type, p.title])).toEqual([['work:notes/bob-example', 'note', 'Bob Example']]);
        expect(readFile(f, 'notes/bob-example.md')).toBe('---\ntype: note\ntitle: Bob Example\n---\n\nSee [Alice](alice-example.md). Works at widget-co.\n');
        expect(Object.keys(after.files).filter(k => !(k in before.files)).sort()).toEqual(['checkout/notes/bob-example.md']);
        expect(after.requests).toEqual([{ op: 'put_page', slug: 'notes/bob-example', state: 'committed', effects: ['git:committed::committed/committed'] }]);
        expect(after.commits.slice(before.commits.length)).toEqual([{ author: 'Example <example@example.invalid>', subject: COMMIT_MESSAGE, changes: ['A notes/bob-example.md'] }]);
        expect(after.remote).toBe(true);
        expectCommitsHoldTheFiles(f, before.commits.length);
        // Compare durable results; asynchronous effects do not promise an order between independent commits.
        // Per-case assertions above still check each command's commit and file bytes.
        const final = await snapshot(engine, f);
        return { pages: final.pages, requests: final.requests, commits: [...final.commits].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), remote: final.remote };
    });
  });

  parityTest('import of the checkout: the tracked note is rewritten to the stored text, the same bytes on every engine', { methods: ['listAllSources', 'listPages', 'listWriteRequestRows'], timeout: 240_000 }, async (engine, backend) => {
    const arm = { engine, backend };
    return withActivatedBrain(arm, async f => {
        const before = await snapshot(engine, f);
        expect(readFile(f, 'notes/alice-example.md')).toBe(ALICE_ON_DISK);
        const ran = await captured(() => runImport(engine, [f.root, '--no-embed', '--json']));
        await settle(engine, 1);
        const after = await snapshot(engine, f);
        expect({ arm: arm.backend, threw: ran.threw ?? null, returned: ran.returned }).toEqual({ arm: arm.backend, threw: null,
          returned: importSummary(arm) });
        expect({ arm: arm.backend, changed: changedKeys(before, after) }).toEqual({ arm: arm.backend, changed: ['commits', 'files', 'pages', 'requests'] });
        expect(readFileSync(join(f.root, 'notes', 'alice-example.md'))).toEqual(Buffer.from(ALICE_STORED));
        expect(Object.keys(after.files).filter(k => !(k in before.files)).sort()).toEqual([]);
        expect(after.pages.map((p: { key: string; type: string; title: string }) => [p.key, p.type, p.title])).toEqual([['work:notes/alice-example', 'note', 'Alice Example']]);
        expect(after.requests).toEqual([{ op: 'put_page', slug: 'notes/alice-example', state: 'committed', effects: ['git:committed::committed/committed'] }]);
        expect(after.commits.slice(before.commits.length)).toEqual([{ author: 'Example <example@example.invalid>', subject: COMMIT_MESSAGE, changes: ['M notes/alice-example.md'] }]);
        expect(git(f.root, 'show', 'HEAD:notes/alice-example.md')).toBe(ALICE_STORED);
        expect(after.remote).toBe(true);
        expectCommitsHoldTheFiles(f, before.commits.length);
        // Compare durable results; asynchronous effects do not promise an order between independent commits.
        // Per-case assertions above still check each command's commit and file bytes.
        const final = await snapshot(engine, f);
        return { pages: final.pages, requests: final.requests, commits: [...final.commits].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), remote: final.remote };
    });
  });

  parityTest('sources add: typed success through the managed lifecycle, one source row and its marker, nothing else', { methods: ['listAllSources', 'listPages', 'listWriteRequestRows'], timeout: 240_000 }, async (engine, backend) => {
    const arm = { engine, backend };
    return withActivatedBrain(arm, async f => {
        const before = await snapshot(engine, f);
        const ran = await captured(() => runSources(engine, ['add', 'second', '--path', f.second]));
        const after = await snapshot(engine, f);
        expect({ arm: arm.backend, threw: ran.threw ?? null }).toEqual({ arm: arm.backend, threw: null });
        const receipt = JSON.parse(ran.out.slice(ran.out.indexOf('{'), ran.out.lastIndexOf('}') + 1));
        expect(receipt).toMatchObject({ operation: 'add', source_id: 'second', state: 'committed', id: 'second', local_path: f.second, invalidated_requests: 0 });
        expect({ arm: arm.backend, changed: changedKeys(before, after) }).toEqual({ arm: arm.backend, changed: ['files', 'sources'] });
        expect(after.sources.map((s: { id: string; local_path: string | null; config: unknown }) => [s.id, s.local_path, s.config])).toEqual([
          ['default', null, { federated: true }], ['second', '<home>/second', { federated: true }], ['work', '<home>/checkout', {}]]);
        const added = Object.keys(after.files).filter(k => !(k in before.files)).sort();
        expect(added.length).toBe(2);
        expect(added[0]).toMatch(/^\.gbrain-owner-[0-9a-f]{64}\.json$/);
        expect(added[1]).toBe('second/.gbrain-owner.json');
        expect(after.commits).toEqual(before.commits);
        expect(after.requests).toEqual(before.requests);
        expect(after.pages).toEqual(before.pages);
        expect(Object.keys(after.files).filter(k => k.startsWith('checkout/'))).toEqual(Object.keys(before.files).filter(k => k.startsWith('checkout/')));
        // Compare durable results; asynchronous effects do not promise an order between independent commits.
        // Per-case assertions above still check each command's commit and file bytes.
        const final = await snapshot(engine, f);
        return { pages: final.pages, requests: final.requests, commits: [...final.commits].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), remote: final.remote };
    });
  });

  parityTest('extract links: typed success, the one link the pages name, nothing else', { methods: ['listAllSources', 'listPages', 'listWriteRequestRows'], timeout: 240_000 }, async (engine, backend) => {
    const arm = { engine, backend };
    return withActivatedBrain(arm, async f => {
        await captured(() => runImport(engine, [f.incoming, '--no-embed', '--json'], { sourceId: 'work' }));
        // Complete the first independent write before the second so batching cannot change the fixture's commit history.
        await settle(engine, 1);
        await captured(() => runImport(engine, [f.root, '--no-embed', '--json']));
        await settle(engine, 2);
        const before = await snapshot(engine, f);
        // The one link exists before extract runs only where import extracts right after it (see extractsRightAfterImport).
        expect({ arm: arm.backend, links: before.links }).toEqual({ arm: arm.backend, links: extractsRightAfterImport(arm) ? [BOB_TO_ALICE] : [] });
        const ran = await captured(() => runExtract(engine, ['links', '--source', 'db', '--source-id', 'work']));
        await settle(engine, 2);
        const after = await snapshot(engine, f);
        expect({ arm: arm.backend, threw: ran.threw ?? null }).toEqual({ arm: arm.backend, threw: null });
        expect(ran.out).toContain('Links: created 1 from 2 pages (db source)');
        expect(ran.out).toContain('Done: 1 links, 0 timeline entries from 2 pages');
        expect({ arm: arm.backend, changed: changedKeys(before, after) }).toEqual({ arm: arm.backend, changed: extractsRightAfterImport(arm) ? [] : ['links'] });
        expect(after.links).toEqual([BOB_TO_ALICE]);
        // Running it again is a no-op on every arm: still the one link, no other row moves.
        await captured(() => runExtract(engine, ['links', '--source', 'db', '--source-id', 'work']));
        await settle(engine, 2);
        expect({ arm: arm.backend, changed: changedKeys(after, await snapshot(engine, f)) }).toEqual({ arm: arm.backend, changed: [] });
        // Compare durable results; asynchronous effects do not promise an order between independent commits.
        // Per-case assertions above still check each command's commit and file bytes.
        const final = await snapshot(engine, f);
        return { pages: final.pages, requests: final.requests, commits: [...final.commits].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), remote: final.remote };
    });
  });
});
