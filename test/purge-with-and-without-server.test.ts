/**
 * The same purge ends the same way whether or not a gbrain server is running.
 *
 * 1. Protects: (a) `gbrain forget --purge`, its `--status`, `--continue` and repeats, and `gbrain delete --purge` give the same
 *    exit code, answer and text with a server as without one, also where something is left (19), a purge is refused because an
 *    earlier one could not finish (75), and queued work had to wait (10). (b) "The fact is deleted." means the same work is
 *    done: the page file and the last commit no longer hold it. (c) The one difference is said: whether a process does the
 *    queued work.
 *    (d) `gbrain delete --purge` says `purged` and ends 0 only when the page, its file and the last commit no longer have the text;
 *    otherwise it says what is left, and the command it prints finishes that without a server.
 * 2. Fails when: one of the two ways returns before the queued work ran, or words the same state differently.
 * 3. The real command line and a real `gbrain serve`, on PGLite, and PostgreSQL when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { finishPurgeArgv } from '../src/core/persistence/derived-origin-hold.ts';
import { acquireNativeLock } from '../src/core/persistence/native-lock.ts';
import { FACTS, fileBrain, type FileBrain } from './helpers/purge-file-brain.ts';
import { startServeHttp } from './helpers/serve-http.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

type Outcome = Record<string, any>;
/** What differs between any two runs: ids of requests, times, revisions, the home, and whether a queued step was being tried just then. */
const settled = (text: string, brain: FileBrain) => text.replaceAll(brain.home, '<home>').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/\b[0-9a-f]{40,64}\b/g, '<hash>').replace(/(expected[-_]revision"?:? "?)[0-9a-f]{16}/g, '$1<revision>').replaceAll('"state": "running"', '"state": "queued"').replaceAll(' is running or still recovering', ' is queued or still recovering').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/g, '<time>');

/** The page's revision, read as a user reads it. */
function revisionOf(brain: FileBrain, name: string): string {
  const { stdout } = spawnSync(process.execPath, ['--no-env-file', resolve('src/cli.ts'), 'get', `people/${name}`, '--include-deleted', '--source', 'notes', '--json'], { cwd: brain.home, env: brain.env, encoding: 'utf8', timeout: 120_000 });
  return String((JSON.parse(stdout) as Outcome).revision);
}

async function runPurges(kind: TestBackend, server: boolean): Promise<Array<Record<string, unknown>>> {
  const brain = await fileBrain(kind), seen: Array<Record<string, unknown>> = [];
  const serve = server ? await startServeHttp({ cwd: brain.home, env: brain.env }) : null;
  const file = (name: string) => existsSync(join(brain.root, 'people', `${name}.md`)) ? readFileSync(join(brain.root, 'people', `${name}.md`), 'utf8') : '';
  const commit = (message: string) => { for (const args of [['add', '-A'], ['commit', '-q', '-m', message]]) spawnSync('git', ['-C', brain.root, ...args], { env: { ...process.env, HOME: brain.home } }); };
  commit('before the purges');
  const committed = (name: string) => spawnSync('git', ['-C', brain.root, 'show', `HEAD:people/${name}.md`], { encoding: 'utf8' }).stdout;
  try {
    const run = async (step: string, args: string[]) => {
      const child = Bun.spawn([process.execPath, '--no-env-file', resolve('src/cli.ts'), ...args], { cwd: brain.home, env: brain.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]), exit = await child.exited;
      const said = settled(stdout, brain);
      seen.push({ step, exit, stdout: said.startsWith('{') ? JSON.parse(said) : said, stderr: settled(stderr, brain), inFile: FACTS.filter(t => file('alice-example').includes(t)), inCommit: FACTS.filter(t => committed('alice-example').includes(t)) });
      try { return { exit, stdout, answer: JSON.parse(stdout) as Outcome }; } catch { return { exit, stdout, answer: {} as Outcome }; }
    };
    const confirmed = async (token: string, more: string[] = []) => {
      const id = String(brain.ids[token]), { answer: dry } = await run(`preview ${token}`, ['forget', id, '--purge', '--dry-run', '--json', '--source', 'notes']);
      return ['forget', id, '--purge', '--yes', '--request-id', String(dry.request_id), '--expected-revision', String(dry.expected_revision), '--source', 'notes', ...more];
    };
    const status = (request: string, more: string[] = []) => ['forget', '--purge', '--status', '--request-id', request, ...more];
    // Nothing in the way.
    const first = await confirmed('ALPHATOKEN', ['--json']);
    await run('refused without a preview', ['forget', String(brain.ids.ALPHATOKEN), '--purge', '--yes', '--request-id', randomUUID(), '--source', 'notes', '--json']);
    await run('purge', first);
    await run('status', status(first[5]!, ['--json']));
    await run('status as text', status(first[5]!));
    await run('the same request again', first);
    // Another process writes in the page folder.
    let third: string[] = [];
    const second = await confirmed('BETATOKEN'), other = (await acquireNativeLock(brain.lock))!;
    try {
      await run('purge while the folder is in use', second);
      await run('status while the folder is in use', status(second[5]!, ['--json']));
      third = await confirmed('GAMMATOKEN');
      await run('a purge behind it', third);
    } finally { await other.release(); }
    await run('continue', status(second[5]!, ['--continue', '--json']));
    await run('the purge behind it again', third);
    await run('its status', status(third[5]!, ['--json']));
    // The user commits the page folder, as GBrain does only where Git durability is on.
    commit('purges done');
    await run('its status after a commit', status(third[5]!, ['--json']));
    const purge = async (name: string) => ['delete', `people/${name}`, '--purge', '--request-id', randomUUID(), '--expected-revision', revisionOf(brain, name), '--source', 'notes', '--json'];
    const left = (name: string) => seen.push({ step: `files of ${name}`, left: existsSync(join(brain.root, 'people', `${name}.md`)), committed: committed(name) !== '' });
    const bob = await purge('bob-example');
    const { answer } = await run('page purge', bob);
    left('bob-example');
    await run('the same page purge again', bob);
    const printed = /To do it, run: (git .*)$/m.exec((answer.next as string[]).join('\n'))![1]!;
    // The user has other changes in the folder, staged and not: the printed command commits the purged file and nothing else.
    writeFileSync(join(brain.root, 'people', 'alice-example.md'), `${file('alice-example')}\nUser edit.\n`);
    for (const name of ['staged.md', 'unstaged.md']) writeFileSync(join(brain.root, name), 'Mine.\n');
    const git = (...args: string[]) => spawnSync('git', ['-C', brain.root, ...args], { env: { ...process.env, HOME: brain.home }, encoding: 'utf8' }).stdout;
    git('add', 'staged.md', 'people/alice-example.md');
    const changes = () => git('status', '--porcelain').split('\n').filter(line => line && !line.endsWith('people/bob-example.md')), before = changes();
    expect(before).toEqual(['M  people/alice-example.md', 'A  staged.md', '?? unstaged.md']);
    expect(spawnSync('sh', ['-c', printed], { env: { ...process.env, HOME: brain.home } }).status).toBe(0);
    expect(git('show', '--name-status', '--format=', 'HEAD').trim()).toBe('D\tpeople/bob-example.md');
    expect(changes()).toEqual(before);
    await run('page status after the printed commit', status(bob[4]!, ['--json']));
    left('bob-example');
    // Deleted for 72 hours first, then for good.
    await run('plain delete', ['delete', 'people/carol-example', '--force', '--request-id', randomUUID(), '--source', 'notes', '--json']);
    await run('page purge after a plain delete', await purge('carol-example'));
    left('carol-example');
    if (serve) expect(serve.child.exitCode).toBeNull();
  } finally { await serve?.stop(); await brain.close(); }
  return seen;
}

describe.each(testBackends())('purges with and without a server (%s)', kind => {
  test('exit codes, answers, wording and finished work are the same', async () => {
    // A command that ends with work left for Git says so; with a server, that one does the work.
    const left = '[gbrain] 2 saved page changes have not reached Git yet (commit and push); the next gbrain command or a running `gbrain serve` tries again. Status: gbrain sources writer status --json\n';
    const ran = await runPurges(kind, false), served = await runPurges(kind, true), says = (seen: typeof ran) => seen.filter(s => String(s.stderr).includes(left)).map(s => s.step);
    expect([says(ran), says(served)]).toEqual([['purge while the folder is in use', 'a purge behind it'], []]);
    const alone = ran.map(s => typeof s.stderr === 'string' ? { ...s, stderr: s.stderr.replace(left, '') } : s);
    expect(alone.map(s => s.exit === undefined ? [s.step] : [s.step, s.exit, (s.inFile as string[]).length, (s.inCommit as string[]).length])).toEqual([
      ['preview ALPHATOKEN', 0, 3, 3], ['refused without a preview', 3, 3, 3],
      ['purge', 19, 2, 3], ['status', 19, 2, 3], ['status as text', 19, 2, 3], ['the same request again', 19, 2, 3],
      ['preview BETATOKEN', 0, 2, 3], ['purge while the folder is in use', 10, 2, 3], ['status while the folder is in use', 10, 2, 3],
      ['preview GAMMATOKEN', 0, 2, 3], ['a purge behind it', 75, 2, 3],
      ['continue', 19, 1, 3], ['the purge behind it again', 19, 0, 3], ['its status', 19, 0, 3], ['its status after a commit', 19, 0, 0],
      ['page purge', 19, 0, 0], ['files of bob-example'], ['the same page purge again', 19, 0, 0], ['page status after the printed commit', 19, 0, 0], ['files of bob-example'],
      ['plain delete', 0, 0, 0], ['page purge after a plain delete', 19, 0, 0], ['files of carol-example'],
    ]);
    expect(alone.filter(s => String(s.step).startsWith('files of')).map(s => [s.left, s.committed])).toEqual([[false, true], [false, false], [false, true]]);
    const answer = (step: string) => alone.find(s => s.step === step)!.stdout as Outcome, heldBy = 'The last commit of the page folder still has it in people/alice-example.md, until the change is committed.';
    expect(answer('purge').last_commit).toEqual(['people/alice-example']);
    expect(answer('purge').message).toStartWith(`The fact is deleted from the database. ${heldBy}`);
    expect(answer('status while the folder is in use').message).toContain(`The fact is deleted from the database. Until queued work has run, it can still be read in the file of people/alice-example. ${heldBy}`);
    expect(answer('its status after a commit').message).toStartWith('The fact is deleted. ');
    expect(answer('its status after a commit').last_commit).toBeUndefined();
    for (const [step, path] of [['page purge', 'people/bob-example.md'], ['the same page purge again', 'people/bob-example.md'], ['page purge after a plain delete', 'people/carol-example.md']] as const) {
      expect(answer(step)).toMatchObject({ status: 'purged', page_deleted: true, completion: 'incomplete', incomplete_reason: 'last_commit_not_updated', exit_code: 19, last_commit: [path.slice(0, -3)] });
      expect(answer(step).message).toStartWith(`The page is deleted from the database. The last commit of the page folder still has what the page stated in ${path}, until the change is committed.`);
    }
    expect((answer('page purge').next as string[]).join('\n')).toContain('Older commits keep the text.');
    expect(answer('page status after the printed commit')).toMatchObject({ page_deleted: true, completion: 'incomplete', incomplete_reason: 'text_removal_not_supported', exit_code: 19 });
    // Which process does queued work is all that differs, and it is said.
    const waits = (worker: boolean) => [worker ? 'A running gbrain process does the queued work, usually within a minute. To check, run gbrain forget --purge --status --request-id <uuid> --brain host. To finish it now, run gbrain forget --purge --status --request-id <uuid> --continue --brain host.' : 'No running gbrain process does the queued work. To finish it, run gbrain forget --purge --status --request-id <uuid> --continue --brain host.', `"worker":${worker}`];
    const text = (seen: Array<Record<string, unknown>>) => seen.map(s => JSON.stringify(s));
    const [aloneText, servedText] = [text(alone), text(served)], both = (all: string[], worker: boolean) => all.map(s => waits(worker).filter(w => s.includes(w)).length);
    expect(both(servedText, true)).toEqual(both(aloneText, false));
    expect(both(aloneText, false).reduce((a, b) => a + b)).toBe(3);
    const same = (all: string[], worker: boolean) => all.map(s => JSON.parse(waits(worker).reduce((t, w, i) => t.replaceAll(w, i ? '"worker":null' : '<who does the queued work>'), s)) as unknown);
    // Only the process that ran a page purge still has its claims, so only that one's full store list searched other pages for them.
    const replayed = (steps: unknown[]) => (steps as Array<{ step: string; stdout: Outcome }>).map(s => s.step === 'the same page purge again' ? { ...s, stdout: { ...s.stdout, receipt: null, purge: null } } : s);
    // With a server running, either the command or the server may do the queued page purge. A receipt the server built
    // has no claims, so its store list names the tables in inventory order, leaves out the probes the claims feed, and
    // says `source_prose` was not probed. That list is the one field allowed to differ; the stores named may differ by
    // that entry alone, and everything else in every answer (exit code, what is left, wording) still matches.
    type PurgeStores = Array<{ store: string; status: string; reason?: string }>;
    const unprobed = { store: 'source_prose', status: 'unverified', reason: 'prose_probe_unavailable', detail: "The receipt was built by another process than the purge, so other pages were not searched for the purged page's claims." };
    const withoutStores = (steps: unknown[]) => (steps as Array<{ step: string; stdout: Outcome }>).map(s => ['page purge', 'page purge after a plain delete'].includes(s.step)
      ? { ...s, stdout: { ...s.stdout, receipt: { ...(s.stdout.receipt as Outcome), stores: null } } } : s);
    expect(replayed(withoutStores(same(servedText, true)))).toEqual(replayed(withoutStores(same(aloneText, false))));
    const storesOf = (steps: unknown[], step: string) => ((steps as Array<{ step: string; stdout: Outcome }>).find(s => s.step === step)!.stdout.receipt as { stores: PurgeStores }).stores;
    for (const step of ['page purge', 'page purge after a plain delete']) {
      const [mine, theirs] = [storesOf(same(aloneText, false), step), storesOf(same(servedText, true), step)];
      const unprobedOf = (stores: PurgeStores) => stores.filter(e => e.store === 'source_prose' && e.reason === 'prose_probe_unavailable');
      // A receipt the command built has its claims: both lists are compared in full.
      if (!unprobedOf(theirs).length) { expect(theirs).toEqual(mine); continue; }
      expect(unprobedOf(theirs)).toEqual([unprobed]);
      const names = (stores: PurgeStores) => [...new Set(stores.filter(e => e.store !== 'source_prose').map(e => e.store))].sort();
      expect(names(theirs)).toEqual(names(mine));
      expect(theirs.filter(e => e.status === 'incomplete')).toEqual([]);
    }
  }, 600_000);

  test.each([['without', false], ['with', true]] as const)('where Git durability is on, a page purge %s a server leaves the last commit clean, and otherwise the command it prints finishes it', async (_name, server) => {
    const brain = await fileBrain(kind, true), serve = server ? await startServeHttp({ cwd: brain.home, env: brain.env }) : null, held = join(brain.root, '.git', 'refs', 'heads', 'main.lock');
    const run = (args: string[]) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, ['--no-env-file', resolve('src/cli.ts'), ...args], { cwd: brain.home, env: brain.env, encoding: 'utf8', timeout: 120_000 });
      try { return { exit: status, answer: JSON.parse(stdout) as Outcome }; } catch { throw new Error(`${status} ${stdout}${stderr}`); }
    };
    const remove = (name: string) => ['delete', `people/${name}`, '--force', '--request-id', randomUUID(), '--source', 'notes', '--json'];
    const committed = (name: string) => spawnSync('git', ['-C', brain.root, 'show', `HEAD:people/${name}.md`]).status === 0;
    try {
      expect(committed('bob-example')).toBe(true);
      const shown = (argv: string[]) => run([...argv, '--json']).answer as Outcome & { command: string };
      const bob = run([...shown(finishPurgeArgv('notes', 'people/bob-example').slice(1)).command.split(' ').slice(1), '--json']);
      expect({ exit: bob.exit, reason: bob.answer.incomplete_reason, deleted: bob.answer.page_deleted, committed: committed('bob-example') }).toEqual({ exit: 19, reason: 'text_removal_not_supported', deleted: true, committed: false });
      for (const name of ['carol-example', 'dave-example']) {
        writeFileSync(held, '');
        // A lock that a git still holds: the worker clears an empty one that is a few seconds old (#14114).
        utimesSync(held, new Date(), new Date(Date.now() + 3_600_000));
        // dave-example is deleted for 72 hours first: the commit that removes its file belongs to that delete.
        if (name === 'dave-example') expect(run(remove(name)).answer.status).toBe('soft_deleted');
        const waits = run([...shown(['delete', `people/${name}`, '--purge', '--dry-run', '--source', 'notes']).command.split(' ').slice(1), '--json']);
        expect({ exit: waits.exit, deleted: waits.answer.page_deleted, completion: waits.answer.completion, last_commit: waits.answer.last_commit, left: existsSync(join(brain.root, 'people', `${name}.md`)), committed: committed(name) })
          .toEqual({ exit: 10, deleted: true, completion: 'committed', last_commit: [`people/${name}`], left: false, committed: true });
        const printed = /To finish it(?: now)?, run gbrain (forget --purge --status --request-id \S+ --continue)\.$/m.exec((waits.answer.next as string[]).join('\n'))![1]!;
        rmSync(held);
        const done = run([...printed.split(' '), '--json']);
        expect({ exit: done.exit, deleted: done.answer.page_deleted, reason: done.answer.incomplete_reason, last_commit: done.answer.last_commit, committed: committed(name) }).toEqual({ exit: 19, deleted: true, reason: 'text_removal_not_supported', last_commit: undefined, committed: false });
      }
      if (serve) expect(serve.child.exitCode).toBeNull();
    } finally { await serve?.stop(); await brain.close(); }
  }, 600_000);

  test('an attached file the purge could not delete is named, and no later command deletes it', async () => {
    const brain = await fileBrain(kind, true, ['people/bob-example/plan.pdf']), storage = join(brain.home, 'storage'), config = join(brain.home, '.gbrain', 'config.json'), object = join(storage, 'people', 'bob-example', 'plan.pdf');
    const run = (args: string[]) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, ['--no-env-file', resolve('src/cli.ts'), ...args], { cwd: brain.home, env: brain.env, encoding: 'utf8', timeout: 120_000 });
      try { const answer = JSON.parse(stdout) as Outcome; return { exit: status, deleted: answer.page_deleted, reason: answer.incomplete_reason, named: String(answer.message).includes('people/bob-example/plan.pdf'), next: (answer.next as string[]).join('\n'), id: String(answer.request_id) }; } catch { throw new Error(`${status} ${stdout}${stderr}`); }
    };
    const left = { exit: 19, deleted: true, reason: 'attached_file_present', named: true };
    try {
      const first = run(['delete', 'people/bob-example', '--purge', '--expected-revision', revisionOf(brain, 'bob-example'), '--source', 'notes', '--json']), status = ['forget', '--purge', '--status', '--request-id', first.id, '--json'];
      expect(first).toMatchObject(left);
      expect(first.next).toContain('delete those files there, unless another page uses them');
      expect(run(status)).toMatchObject(left);
      mkdirSync(join(storage, 'people', 'bob-example'), { recursive: true });
      writeFileSync(object, 'attached');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), storage: { backend: 'local', bucket: 'files', localPath: storage } }), { mode: 0o600 });
      expect(run([...status, '--continue'])).toMatchObject(left);
      expect(existsSync(object)).toBe(true);
    } finally { await brain.close(); }
  }, 600_000);
});
