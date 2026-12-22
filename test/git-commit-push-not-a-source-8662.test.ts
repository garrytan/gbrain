/**
 * #8662: `gbrain git commit-push` resolves its checkout from the working directory, so a wrapper that cd'd into some other
 * repository made it act there: a path outside that repository was refused as `commit_paths_invalid` with nothing saying
 * the checkout was the wrong one, and a path that also existed there was committed and pushed to it. On a host whose brain
 * records source checkouts, a checkout that is none of them (and carries no gbrain source marker) is now refused
 * `checkout_not_a_source`, naming the resolved path and the registered checkouts, before anything is staged.
 * Seams: none; the real CLI against temp repositories and a managed-root registry under a temp GBRAIN_HOME.
 */
import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalFilesystemPath, recordManagedRoots } from '../src/core/persistence/root-registry.ts';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { pathOverlapsSubtree, unpushedCommitsTouchingSubtrees } from '../src/core/git/remote-origin.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-8662-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const identity = { GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repository with a pushed first commit and an uncommitted notes/a.md, like a code checkout a wrapper cd'd into. */
function otherRepo(name: string): string {
  const remote = join(dir, `${name}.git`), root = join(dir, name);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, root], { stdio: 'ignore' });
  git(root, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'code\n');
  git(root, 'add', 'README.md'); git(root, 'commit', '-qm', 'init'); git(root, 'push', '-q', 'origin', 'main');
  mkdirSync(join(root, 'notes'));
  writeFileSync(join(root, 'notes', 'a.md'), 'not a brain page\n');
  return root;
}

/** A GBRAIN_HOME whose managed-root registry records one brain checkout (source-a) with an uncommitted page. */
function brainHome(name: string): { home: string; brain: string } {
  const home = join(dir, `${name}-home`), brain = join(dir, `${name}-brain`);
  mkdirSync(join(brain, 'people'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', brain]);
  writeFileSync(join(brain, 'README.md'), 'brain\n');
  git(brain, 'add', 'README.md'); git(brain, 'commit', '-qm', 'init');
  writeFileSync(join(brain, 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nA page.\n');
  withEnv({ GBRAIN_HOME: home }, () => { recordManagedRoots('00000000-0000-4000-8000-000000008662', [{ local_path: brain, source_id: 'source-a' }]); });
  return { home, brain };
}

const commitPush = (cwd: string, home: string, ...rest: string[]) => runCli(['git', 'commit-push', '--json', '-m', 'add page', ...rest], { cwd, home, env: identity });

test('a checkout that is not a registered source is refused checkout_not_a_source, naming it and the registered checkouts', async () => {
  const { home, brain } = brainHome('refused');
  const other = otherRepo('refused-code');
  const before = git(other, 'rev-parse', 'HEAD');
  for (const paths of [['notes/a.md'], [join(brain, 'people', 'alice-example.md')]]) {
    const result = await commitPush(other, home, '--', ...paths);
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stdout) as { code: string; message: string; fix?: { next: string; command?: string } };
    expect(envelope.code).toBe('checkout_not_a_source');
    expect(envelope.message).toContain(other);
    expect(envelope.message).toContain(canonicalFilesystemPath(brain));
    expect(envelope.fix?.next).toBe('tell_user_to_run');
    expect(envelope.fix?.command).toContain(`--path ${canonicalFilesystemPath(brain)}`);
  }
  expect(git(other, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(other, 'status', '--porcelain')).toBe('?? notes/');
  // The fix and verify it prescribes run as given: a dry run of the named checkout, with no paths, writes nothing.
  const dry = await runCli(['git', 'commit-push', '--json', '--dry-run', '--path', canonicalFilesystemPath(brain)], { cwd: other, home, env: identity });
  expect(dry.exitCode).toBe(0);
  expect(JSON.parse(dry.stdout)).toMatchObject({ dry_run: true, paths: [] });
}, 60_000);

test('the registered checkout still commits, a gbrain source marker admits its checkout, and an explicit --path is not checked', async () => {
  const { home, brain } = brainHome('admitted');
  const result = await commitPush(dir, home, '--path', brain, '--', 'people/alice-example.md');
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ outcome: 'committed_local', paths: ['people/alice-example.md'] });
  expect(git(brain, 'log', '-1', '--format=%s')).toBe('add page');
  const marked = otherRepo('admitted-marked');
  git(marked, 'config', '--local', 'gbrain.sourceRoot', 'notes');
  const published = await commitPush(marked, home, '--', 'notes/a.md');
  expect(published.exitCode).toBe(0);
  expect(JSON.parse(published.stdout)).toMatchObject({ outcome: 'pushed', paths: ['notes/a.md'] });
  // A legacy source checkout hardened by gbrain (its committed helper calls commit-push from the checkout with no --path).
  for (const [name, mark] of [['admitted-clipath', (root: string) => git(root, 'config', '--local', 'gbrain.cliPath', '/usr/local/bin/gbrain')],
    ['admitted-helper', (root: string) => { mkdirSync(join(root, 'scripts')); writeFileSync(join(root, 'scripts', 'brain-commit-push.sh'), '#!/bin/sh\n'); }]] as const) {
    const hardened = otherRepo(name);
    mark(hardened);
    const committed = await commitPush(hardened, home, '--', 'notes/a.md');
    expect(committed.exitCode).toBe(0);
    expect(JSON.parse(committed.stdout)).toMatchObject({ outcome: 'pushed', paths: ['notes/a.md'] });
  }
  // An explicit --path names its checkout: a legacy source the managed-root record does not list still commits.
  const legacy = otherRepo('admitted-legacy');
  const named = await commitPush(dir, home, '--path', legacy, '--', 'notes/a.md');
  expect(named.exitCode).toBe(0);
  expect(JSON.parse(named.stdout)).toMatchObject({ outcome: 'pushed', paths: ['notes/a.md'] });
}, 60_000);

test('a host whose brain records no source checkout commits in any checkout as before', async () => {
  const other = otherRepo('unregistered-code');
  const result = await commitPush(other, join(dir, 'empty-home'), '--', 'notes/a.md');
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ outcome: 'pushed', paths: ['notes/a.md'] });
}, 60_000);

test('GST-1623: a repository that only encloses a registered checkout is refused; a registered subdirectory of the checkout admits it', async () => {
  const outer = otherRepo('enclosing-code');
  const home = join(dir, 'enclosing-home'), brain = join(outer, 'brain');
  mkdirSync(join(brain, 'people'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', brain]);
  writeFileSync(join(brain, 'README.md'), 'brain\n');
  git(brain, 'add', 'README.md'); git(brain, 'commit', '-qm', 'init');
  withEnv({ GBRAIN_HOME: home }, () => { recordManagedRoots('00000000-0000-4000-8000-000000001623', [{ local_path: brain, source_id: 'source-a' }]); });
  const before = git(outer, 'rev-parse', 'HEAD');
  const refused = await commitPush(outer, home, '--', 'notes/a.md');
  expect(refused.exitCode).toBe(1);
  expect((JSON.parse(refused.stdout) as { code: string }).code).toBe('checkout_not_a_source');
  expect(git(outer, 'rev-parse', 'HEAD')).toBe(before);
  const tracked = otherRepo('subdir-source');
  const subHome = join(dir, 'subdir-home');
  withEnv({ GBRAIN_HOME: subHome }, () => { recordManagedRoots('00000000-0000-4000-8000-000000001624', [{ local_path: join(tracked, 'notes'), source_id: 'source-a' }]); });
  git(tracked, 'add', 'notes/a.md'); git(tracked, 'commit', '-qm', 'track notes');
  writeFileSync(join(tracked, 'notes', 'a.md'), 'an edited page\n');
  const admitted = await commitPush(tracked, subHome, '--', 'notes/a.md');
  expect(admitted.exitCode).toBe(0);
  expect(JSON.parse(admitted.stdout)).toMatchObject({ outcome: 'committed_local', paths: ['notes/a.md'] });
}, 60_000);

test('GST-1623: a stale gbrain-managed.json an older gbrain left in the enclosing repository does not admit it', async () => {
  const outer = otherRepo('stale-marker-code');
  const home = join(dir, 'stale-marker-home'), brain = join(outer, 'brain');
  mkdirSync(join(brain, 'people'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', brain]);
  writeFileSync(join(brain, 'README.md'), 'brain\n');
  git(brain, 'add', 'README.md'); git(brain, 'commit', '-qm', 'init');
  withEnv({ GBRAIN_HOME: home }, () => { recordManagedRoots('00000000-0000-4000-8000-000000001625', [{ local_path: brain, source_id: 'source-a' }]); });
  // The marker gbrain before #7988 wrote into an enclosing repository for a root it does not track (filesystem-guard.ts: stale).
  writeFileSync(join(outer, '.git', 'gbrain-managed.json'), JSON.stringify({ root: canonicalFilesystemPath(brain) }));
  const before = git(outer, 'rev-parse', 'HEAD');
  const refused = await commitPush(outer, home, '--', 'notes/a.md');
  expect(refused.exitCode).toBe(1);
  expect((JSON.parse(refused.stdout) as { code: string }).code).toBe('checkout_not_a_source');
  expect(git(outer, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(outer, 'diff', '--cached', '--name-only')).toBe('');
}, 60_000);

test('GST-1623: a managed-root registry that cannot be listed is refused with a typed error, not a raw one', async () => {
  const other = otherRepo('registry-unreadable');
  const home = join(dir, 'registry-unreadable-home');
  mkdirSync(join(home, '.gbrain', 'persistence'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'persistence', 'managed-roots'), 'not a directory\n');
  const before = git(other, 'rev-parse', 'HEAD');
  const result = await commitPush(other, home, '--', 'notes/a.md');
  expect(result.exitCode).toBe(1);
  const envelope = JSON.parse(result.stdout) as { code: string; message: string; suggestion?: string };
  expect(envelope.code).toBe('writer_coordinator_required');
  expect(envelope.message).toContain('cannot be listed');
  expect(git(other, 'rev-parse', 'HEAD')).toBe(before);
}, 60_000);

test('GST-7048: secondary sparse clone sharing origin with a registered canonical checkout refuses checkout_not_a_source even with scripts/brain-commit-push.sh and explicit --path', async () => {
  const remote = join(dir, 'gst7048-shared.git');
  const canonical = join(dir, 'gst7048-canonical');
  const secondary = join(dir, 'gst7048-sparse');
  const home = join(dir, 'gst7048-home');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, canonical], { stdio: 'ignore' });
  git(canonical, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(canonical, 'docs'), { recursive: true });
  mkdirSync(join(canonical, 'people'), { recursive: true });
  mkdirSync(join(canonical, 'scripts'), { recursive: true });
  writeFileSync(join(canonical, 'docs', 'index.md'), 'docs\n');
  writeFileSync(join(canonical, 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nCanonical.\n');
  writeFileSync(join(canonical, 'scripts', 'brain-commit-push.sh'), '#!/bin/sh\n');
  git(canonical, 'add', '.');
  git(canonical, 'commit', '-qm', 'init');
  git(canonical, 'push', '-q', '-u', 'origin', 'main');

  execFileSync('git', ['clone', '-q', '--sparse', remote, secondary], { stdio: 'ignore' });
  git(secondary, 'sparse-checkout', 'set', '--cone', 'docs', 'scripts');
  git(secondary, 'config', '--local', 'gbrain.sourceRoot', 'people');
  mkdirSync(join(secondary, 'people'), { recursive: true });
  writeFileSync(join(secondary, 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nOut-of-cone tracked edit.\n');
  writeFileSync(join(secondary, 'people', 'new-example.md'), '---\ntitle: New\n---\nOut-of-cone untracked write.\n');

  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000007048', [{ local_path: canonical, source_id: 'source-canon' }]);
  });

  const beforeHead = git(secondary, 'rev-parse', 'HEAD');
  const beforeRemote = git(remote, 'rev-parse', 'refs/heads/main');
  for (const args of [
    ['--', 'people/alice-example.md'],
    ['--', 'people/new-example.md'],
    ['--path', secondary, '--', 'people/alice-example.md'],
    ['--path', secondary, '--', 'people/new-example.md'],
    ['--dry-run', '--', 'people/alice-example.md'],
    ['--dry-run', '--', 'people/new-example.md'],
    ['--dry-run', '--path', secondary, '--', 'people/alice-example.md'],
    ['--dry-run', '--path', secondary, '--', 'people/new-example.md'],
  ]) {
    const res = await commitPush(secondary, home, ...args);
    expect(res.exitCode, `expected refusal for ${args.join(' ')}: ${res.stdout} ${res.stderr}`).toBe(1);
    const envelope = JSON.parse(res.stdout) as { code: string; message: string; fix?: { command?: string } };
    expect(envelope.code).toBe('checkout_not_a_source');
    expect(envelope.message).toContain(canonicalFilesystemPath(canonical));
    expect(envelope.fix?.command).toContain(`--path ${canonicalFilesystemPath(canonical)}`);
  }
  expect(git(secondary, 'rev-parse', 'HEAD')).toBe(beforeHead);
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(beforeRemote);

  // R4: linked Git worktree and nested sparse clone INSIDE the registered canonical checkout must also refuse checkout_not_a_source.
  const nestedClone = join(canonical, 'tmp-nested-sparse');
  execFileSync('git', ['clone', '-q', '--sparse', remote, nestedClone], { stdio: 'ignore' });
  git(nestedClone, 'sparse-checkout', 'set', '--cone', 'docs');
  writeFileSync(join(nestedClone, 'docs', 'index.md'), 'nested edit\n');
  const nestedRes = await commitPush(nestedClone, home, '--', 'docs/index.md');
  expect(nestedRes.exitCode).toBe(1);
  expect(JSON.parse(nestedRes.stdout).code).toBe('checkout_not_a_source');

  const linkedWt = join(canonical, '.worktrees', 'wt-example');
  git(canonical, 'worktree', 'add', '-q', '-b', 'wt-branch', linkedWt);
  writeFileSync(join(linkedWt, 'docs', 'index.md'), 'worktree edit\n');
  const wtRes = await commitPush(linkedWt, home, '--', 'docs/index.md');
  expect(wtRes.exitCode).toBe(1);
  expect(JSON.parse(wtRes.stdout).code).toBe('checkout_not_a_source');
}, 60_000);

test('monorepo sibling sparse checkout with explicit --path admits strictly non-brain paths and refuses brain subtree touches', async () => {
  const remote = join(dir, 'monorepo-shared.git');
  const canonicalRepo = join(dir, 'monorepo-canonical');
  const canonicalBrain = join(canonicalRepo, 'brain');
  const sibling = join(dir, 'monorepo-sibling-sparse');
  const home = join(dir, 'monorepo-home');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, canonicalRepo], { stdio: 'ignore' });
  git(canonicalRepo, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(canonicalBrain, 'people'), { recursive: true });
  mkdirSync(join(canonicalRepo, 'scripts'), { recursive: true });
  mkdirSync(join(canonicalRepo, 'tests'), { recursive: true });
  mkdirSync(join(canonicalRepo, 'docs'), { recursive: true });
  mkdirSync(join(canonicalRepo, 'extras'), { recursive: true });
  mkdirSync(join(canonicalRepo, 'brain-tools'), { recursive: true });
  writeFileSync(join(canonicalBrain, 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nCanonical.\n');
  writeFileSync(join(canonicalRepo, 'scripts', 'checker.ts'), 'export const v = 1;\n');
  writeFileSync(join(canonicalRepo, 'tests', 'local.test.ts'), 'export const t = 1;\n');
  writeFileSync(join(canonicalRepo, 'docs', 'old.md'), 'remove me\n');
  writeFileSync(join(canonicalRepo, 'extras', 'outside.ts'), 'export const o = 1;\n');
  writeFileSync(join(canonicalRepo, 'brain-tools', 'helper.ts'), 'export const h = 1;\n');
  git(canonicalRepo, 'add', '.');
  git(canonicalRepo, 'commit', '-qm', 'seed monorepo');
  git(canonicalRepo, 'push', '-q', '-u', 'origin', 'main');

  execFileSync('git', ['clone', '-q', '--sparse', remote, sibling], { stdio: 'ignore' });
  git(sibling, 'sparse-checkout', 'set', '--cone', 'scripts', 'tests', 'docs', 'brain-tools');

  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008681', [{ local_path: canonicalBrain, source_id: 'brain-sub' }]);
  });

  // Preserve an unrelated local test edit in sibling while committing scripts/checker.ts.
  writeFileSync(join(sibling, 'scripts', 'checker.ts'), 'export const v = 2;\n');
  writeFileSync(join(sibling, 'tests', 'local.test.ts'), 'export const t = 2; // preserve me\n');
  writeFileSync(join(sibling, 'brain-tools', 'helper.ts'), 'export const h = 2;\n');

  // 1. Ambient cwd (no --path) stays refused checkout_not_a_source even for non-brain paths.
  const ambientRes = await commitPush(sibling, home, '--', 'scripts/checker.ts');
  expect(ambientRes.exitCode).toBe(1);
  expect(JSON.parse(ambientRes.stdout).code).toBe('checkout_not_a_source');

  // 2. Explicit --path admits dry-run and real commit+push of non-brain paths (and prefix-adjacent brain-tools/).
  const dryOk = await runCli(['git', 'commit-push', '--json', '--dry-run', '--path', sibling, '--', 'scripts/checker.ts', 'brain-tools/helper.ts'], { cwd: dir, home, env: identity });
  expect(dryOk.exitCode, dryOk.stdout + dryOk.stderr).toBe(0);
  expect(JSON.parse(dryOk.stdout)).toMatchObject({ dry_run: true, paths: ['scripts/checker.ts', 'brain-tools/helper.ts'] });

  const pushOk = await commitPush(dir, home, '--path', sibling, '--', 'scripts/checker.ts', 'brain-tools/helper.ts');
  expect(pushOk.exitCode, pushOk.stdout + pushOk.stderr).toBe(0);
  expect(JSON.parse(pushOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/checker.ts', 'brain-tools/helper.ts'] });
  // Local test edit stayed preserved and unstaged.
  expect(git(sibling, 'diff', '--cached', '--name-only')).toBe('');
  expect(git(sibling, 'diff', '--name-only')).toBe('tests/local.test.ts');

  // 3. Brain subtree paths and mixed batches refuse checkout_not_a_source before staging (real and dry-run).
  mkdirSync(join(sibling, 'brain', 'people'), { recursive: true });
  writeFileSync(join(sibling, 'brain', 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nBad edit.\n');
  writeFileSync(join(sibling, 'scripts', 'checker.ts'), 'export const v = 3;\n');
  const beforeHead = git(sibling, 'rev-parse', 'HEAD');
  for (const args of [
    ['--path', sibling, '--', 'brain/people/alice-example.md'],
    ['--path', sibling, '--', 'scripts/checker.ts', 'brain/people/alice-example.md'],
    ['--dry-run', '--path', sibling, '--', 'brain/people/alice-example.md'],
    ['--dry-run', '--path', sibling, '--', 'scripts/checker.ts', 'brain/people/alice-example.md'],
    ['--untrack', '--path', sibling, '--', 'brain/people/alice-example.md'],
  ]) {
    const res = await commitPush(dir, home, ...args);
    expect(res.exitCode, `expected refusal for ${args.join(' ')}`).toBe(1);
    expect(JSON.parse(res.stdout).code).toBe('checkout_not_a_source');
  }
  expect(git(sibling, 'rev-parse', 'HEAD')).toBe(beforeHead);
  expect(git(sibling, 'diff', '--cached', '--name-only')).toBe('');
  rmSync(join(sibling, 'brain'), { recursive: true, force: true });

  // 4. --untrack on a non-brain path succeeds with explicit --path.
  const untrackOk = await commitPush(dir, home, '--untrack', '--path', sibling, '--', 'docs/old.md');
  expect(untrackOk.exitCode, untrackOk.stdout + untrackOk.stderr).toBe(0);
  expect(JSON.parse(untrackOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['docs/old.md'] });

  // 5. --pull with explicit --path succeeds while ambient --pull refuses checkout_not_a_source.
  const ambientPull = await runCli(['git', 'commit-push', '--json', '--pull'], { cwd: sibling, home, env: identity });
  expect(ambientPull.exitCode).toBe(1);
  expect(JSON.parse(ambientPull.stdout).code).toBe('checkout_not_a_source');

  git(canonicalRepo, 'pull', '-q', '--ff-only', 'origin', 'main');
  writeFileSync(join(canonicalBrain, 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nUpdated canon.\n');
  git(canonicalRepo, 'add', 'brain/people/alice-example.md');
  git(canonicalRepo, 'commit', '-qm', 'canon brain update');
  git(canonicalRepo, 'push', '-q', 'origin', 'main');

  const explicitPull = await runCli(['git', 'commit-push', '--json', '--pull', '--path', sibling], { cwd: dir, home, env: identity });
  expect(explicitPull.exitCode, explicitPull.stdout + explicitPull.stderr).toBe(0);
  expect(JSON.parse(explicitPull.stdout)).toMatchObject({ status: 'advanced' });

  // 5b. Concurrent remote brain push merges cleanly in memory when sibling publishes disjoint non-brain paths.
  writeFileSync(join(canonicalBrain, 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nConcurrent canon push.\n');
  git(canonicalRepo, 'add', 'brain/people/alice-example.md');
  git(canonicalRepo, 'commit', '-qm', 'concurrent canon brain push');
  git(canonicalRepo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(sibling, 'brain-tools', 'helper.ts'), 'export const h = 3;\n');
  const concurrentOk = await commitPush(dir, home, '--path', sibling, '--', 'brain-tools/helper.ts');
  expect(concurrentOk.exitCode, concurrentOk.stdout + concurrentOk.stderr).toBe(0);
  expect(JSON.parse(concurrentOk.stdout)).toMatchObject({ outcome: 'pushed', integrated: 1, paths: ['brain-tools/helper.ts'] });

  // 6. --push-only admits clean non-brain commits and refuses when any unpushed commit touches brain/.
  git(sibling, 'add', '--', 'scripts/checker.ts');
  git(sibling, 'commit', '--only', '-qm', 'local checker commit', '--', 'scripts/checker.ts');
  const pushOnlyOk = await runCli(['git', 'commit-push', '--json', '--push-only', '--path', sibling], { cwd: dir, home, env: identity });
  expect(pushOnlyOk.exitCode, pushOnlyOk.stdout + pushOnlyOk.stderr).toBe(0);
  expect(JSON.parse(pushOnlyOk.stdout)).toMatchObject({ outcome: 'pushed' });

  // Simulate an out-of-band bare commit touching brain/ in sibling (widen cone temporarily to commit it).
  const remoteBeforeBad = git(remote, 'rev-parse', 'refs/heads/main');
  git(sibling, 'sparse-checkout', 'add', 'brain');
  writeFileSync(join(sibling, 'brain', 'people', 'alice-example.md'), '---\ntitle: Alice\n---\nStray local brain commit.\n');
  git(sibling, 'add', '--', 'brain/people/alice-example.md');
  git(sibling, 'commit', '--only', '-qm', 'stray brain commit', '--', 'brain/people/alice-example.md');
  const pushOnlyBad = await runCli(['git', 'commit-push', '--json', '--push-only', '--path', sibling], { cwd: dir, home, env: identity });
  expect(pushOnlyBad.exitCode).toBe(1);
  expect(JSON.parse(pushOnlyBad.stdout).code).toBe('checkout_not_a_source');
  // Even committing a clean non-brain path refuses while that unpushed brain commit sits on HEAD.
  writeFileSync(join(sibling, 'scripts', 'checker.ts'), 'export const v = 4;\n');
  const commitBlockedByHistory = await commitPush(dir, home, '--path', sibling, '--', 'scripts/checker.ts');
  expect(commitBlockedByHistory.exitCode).toBe(1);
  expect(JSON.parse(commitBlockedByHistory.stdout).code).toBe('checkout_not_a_source');
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(remoteBeforeBad);

  // Reset sibling back to origin/main (keeping tests/local.test.ts) and verify sparse_out_of_cone + --pending + nested clone.
  git(sibling, 'reset', '--soft', 'origin/main');
  git(sibling, 'restore', '--staged', '--', 'brain/people/alice-example.md');
  git(sibling, 'checkout', '--', 'brain/people/alice-example.md');
  git(sibling, 'sparse-checkout', 'set', '--cone', 'scripts', 'tests', 'docs', 'brain-tools');

  // 7. Out-of-cone non-brain tracked file still refuses commit_paths_skipped (sparse_out_of_cone).
  mkdirSync(join(sibling, 'extras'), { recursive: true });
  writeFileSync(join(sibling, 'extras', 'outside.ts'), 'export const o = 2;\n');
  const sparseRes = await commitPush(dir, home, '--path', sibling, '--', 'extras/outside.ts');
  expect(sparseRes.exitCode).toBe(1);
  const sparseEnv = JSON.parse(sparseRes.stdout) as { code: string; detail?: string };
  expect(sparseEnv.code).toBe('commit_paths_skipped');
  expect(sparseEnv.detail).toContain('sparse_out_of_cone');

  // 8. --pending stays refused checkout_not_a_source on a sibling checkout.
  const pendingRes = await runCli(['git', 'commit-push', '--json', '--pending', '--path', sibling], { cwd: dir, home, env: identity });
  expect(pendingRes.exitCode).toBe(1);
  expect(JSON.parse(pendingRes.stdout).code).toBe('checkout_not_a_source');

  // 9. Secondary clone nested physically inside canonical brain dir stays refused even with --path and non-brain path.
  const nestedInBrain = join(canonicalBrain, 'tmp-nested-sibling');
  execFileSync('git', ['clone', '-q', '--sparse', remote, nestedInBrain], { stdio: 'ignore' });
  git(nestedInBrain, 'sparse-checkout', 'set', '--cone', 'scripts');
  writeFileSync(join(nestedInBrain, 'scripts', 'checker.ts'), 'export const v = 99;\n');
  const nestedInBrainRes = await commitPush(dir, home, '--path', nestedInBrain, '--', 'scripts/checker.ts');
  expect(nestedInBrainRes.exitCode).toBe(1);
  expect(JSON.parse(nestedInBrainRes.stdout).code).toBe('checkout_not_a_source');
}, 120_000);

test('canonical checkout at repo root with gbrain.sourceRoot admits disjoint sibling non-brain paths and refuses brain paths or ancestor dirs', async () => {
  const remote = join(dir, 'root-scoper.git');
  const canonical = join(dir, 'root-scoper-canon');
  const sibling = join(dir, 'root-scoper-sibling');
  const home = join(dir, 'root-scoper-home');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, canonical], { stdio: 'ignore' });
  git(canonical, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(canonical, 'nested', 'brain'), { recursive: true });
  mkdirSync(join(canonical, 'scripts'), { recursive: true });
  writeFileSync(join(canonical, 'nested', 'brain', 'note.md'), 'note\n');
  writeFileSync(join(canonical, 'scripts', 'run.ts'), 'export const r = 1;\n');
  git(canonical, 'add', '.');
  git(canonical, 'commit', '-qm', 'seed');
  git(canonical, 'push', '-q', '-u', 'origin', 'main');
  git(canonical, 'config', '--local', 'gbrain.sourceRoot', 'nested/brain');

  execFileSync('git', ['clone', '-q', '--sparse', remote, sibling], { stdio: 'ignore' });
  git(sibling, 'sparse-checkout', 'set', '--cone', 'scripts', 'nested');

  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008682', [{ local_path: canonical, source_id: 'root-scoped' }]);
  });

  // Ancestor dir 'nested' overlaps protected subtree 'nested/brain' -> refused.
  writeFileSync(join(sibling, 'nested', 'other.md'), 'other\n');
  const ancestorRes = await commitPush(dir, home, '--path', sibling, '--', 'nested');
  expect(ancestorRes.exitCode).toBe(1);
  expect(JSON.parse(ancestorRes.stdout).code).toBe('checkout_not_a_source');

  // Staged rename from nested/brain/note.md -> scripts/moved.md must be refused even when only scripts/moved.md is named.
  git(sibling, 'mv', 'nested/brain/note.md', 'scripts/moved.md');
  const renameDry = await runCli(['git', 'commit-push', '--json', '--dry-run', '--path', sibling, '--', 'scripts/moved.md'], { cwd: dir, home, env: identity });
  expect(renameDry.exitCode).toBe(1);
  expect(JSON.parse(renameDry.stdout).code).toBe('checkout_not_a_source');
  const renameReal = await commitPush(dir, home, '--path', sibling, '--', 'scripts/moved.md');
  expect(renameReal.exitCode).toBe(1);
  expect(JSON.parse(renameReal.stdout).code).toBe('checkout_not_a_source');
  git(sibling, 'reset', '--hard', 'HEAD');

  // Strictly disjoint non-brain path scripts/run.ts succeeds with explicit --path.
  writeFileSync(join(sibling, 'scripts', 'run.ts'), 'export const r = 2;\n');
  const ok = await commitPush(dir, home, '--path', sibling, '--', 'scripts/run.ts');
  expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
  expect(JSON.parse(ok.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/run.ts'] });

  // Multiple registered canonical checkouts sharing origin: if a second canonical root owns another subdir, both subtrees are protected.
  const secondBrain = join(canonical, 'second-brain');
  mkdirSync(secondBrain, { recursive: true });
  writeFileSync(join(secondBrain, 'page.md'), 'page\n');
  git(canonical, 'pull', '-q', '--ff-only', 'origin', 'main');
  git(canonical, 'add', 'second-brain/page.md');
  git(canonical, 'commit', '-qm', 'add second-brain');
  git(canonical, 'push', '-q', 'origin', 'main');
  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008682', [
      { local_path: canonical, source_id: 'root-scoped' },
      { local_path: secondBrain, source_id: 'second-sub' },
    ]);
  });
  git(sibling, 'sparse-checkout', 'add', 'second-brain');
  git(sibling, 'pull', '-q', '--ff-only', 'origin', 'main');
  writeFileSync(join(sibling, 'second-brain', 'page.md'), 'bad edit\n');
  const secondSubRefused = await commitPush(dir, home, '--path', sibling, '--', 'second-brain/page.md');
  expect(secondSubRefused.exitCode).toBe(1);
  expect(JSON.parse(secondSubRefused.stdout).code).toBe('checkout_not_a_source');

  // Mixed canonical registrations sharing origin (one subdir + one whole-repo without local gbrain.sourceRoot) fail closed.
  const wholeRepoCanon = join(dir, 'root-scoper-whole-canon');
  execFileSync('git', ['clone', '-q', remote, wholeRepoCanon], { stdio: 'ignore' });
  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008682', [
      { local_path: secondBrain, source_id: 'second-sub' },
      { local_path: wholeRepoCanon, source_id: 'whole-repo' },
    ]);
  });
  writeFileSync(join(sibling, 'scripts', 'run.ts'), 'export const r = 3;\n');
  const mixedRefused = await commitPush(dir, home, '--path', sibling, '--', 'scripts/run.ts');
  expect(mixedRefused.exitCode).toBe(1);
  expect(JSON.parse(mixedRefused.stdout).code).toBe('checkout_not_a_source');

  // Global GIT_CONFIG_GLOBAL gbrain.sourceRoot must NOT narrow a whole-repo canonical checkout (--local only).
  const globalCfg = join(dir, 'global-sourceroot.gitconfig');
  writeFileSync(globalCfg, '[gbrain]\n\tsourceRoot = nested/brain\n');
  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008682', [{ local_path: wholeRepoCanon, source_id: 'whole-repo' }]);
  });
  const globalCfgRefused = await runCli(['git', 'commit-push', '--json', '--path', sibling, '-m', 'bypass', '--', 'scripts/run.ts'], {
    cwd: dir, home, env: { ...identity, GIT_CONFIG_GLOBAL: globalCfg },
  });
  expect(globalCfgRefused.exitCode).toBe(1);
  expect(JSON.parse(globalCfgRefused.stdout).code).toBe('checkout_not_a_source');
}, 90_000);

test('sibling commit-push refuses merge -s ours, missing/rewound remote bases, enclosing siblings, and unnormalized/case-aliased subtrees', async () => {
  // 1. pathOverlapsSubtree collapses //, /./, and .. segments and fails closed on root/escape.
  expect(pathOverlapsSubtree('nested/brain/a.md', 'nested//brain')).toBe(true);
  expect(pathOverlapsSubtree('nested/brain/a.md', 'nested/./brain/')).toBe(true);
  expect(pathOverlapsSubtree('scripts/../brain/a.md', 'brain')).toBe(true);
  expect(pathOverlapsSubtree('scripts/a.md', 'brain/..')).toBe(true);
  expect(pathOverlapsSubtree('scripts/a.md', 'a/../../b')).toBe(true);
  expect(pathOverlapsSubtree('BRAIN/people/alice.md', 'brain', true)).toBe(true);
  expect(pathOverlapsSubtree('brain-tools/a.ts', 'brain', true)).toBe(false);

  const remote = join(dir, 'security-edge.git');
  const canonRepo = join(dir, 'security-edge-canon');
  const canonBrain = join(canonRepo, 'brain');
  const sibling = join(dir, 'security-edge-sibling');
  const home = join(dir, 'security-edge-home');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, canonRepo], { stdio: 'ignore' });
  git(canonRepo, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(canonBrain, 'people'), { recursive: true });
  mkdirSync(join(canonRepo, 'scripts'), { recursive: true });
  writeFileSync(join(canonBrain, 'people', 'alice-example.md'), 'v1\n');
  writeFileSync(join(canonRepo, 'scripts', 'app.ts'), 'export const a = 1;\n');
  git(canonRepo, 'add', '.');
  git(canonRepo, 'commit', '-qm', 'seed');
  git(canonRepo, 'push', '-q', '-u', 'origin', 'main');
  const c1 = git(canonRepo, 'rev-parse', 'HEAD');

  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008683', [{ local_path: canonBrain, source_id: 'sec-brain' }]);
  });

  // 2. merge -s ours reverting a canonical brain commit on origin/main must refuse checkout_not_a_source.
  execFileSync('git', ['clone', '-q', '--sparse', remote, sibling], { stdio: 'ignore' });
  git(sibling, 'sparse-checkout', 'set', '--cone', 'scripts');
  writeFileSync(join(canonBrain, 'people', 'alice-example.md'), 'v2-canon\n');
  git(canonRepo, 'add', 'brain/people/alice-example.md');
  git(canonRepo, 'commit', '-qm', 'canon v2');
  git(canonRepo, 'push', '-q', 'origin', 'main');
  const c2 = git(remote, 'rev-parse', 'refs/heads/main');

  git(sibling, 'fetch', '-q', 'origin', 'main');
  git(sibling, 'merge', '-q', '-s', 'ours', '-m', 'discard canon brain edit', 'origin/main');
  const mergeOursRes = await runCli(['git', 'commit-push', '--json', '--push-only', '--path', sibling], { cwd: dir, home, env: identity });
  expect(mergeOursRes.exitCode).toBe(1);
  expect(JSON.parse(mergeOursRes.stdout).code).toBe('checkout_not_a_source');
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(c2);

  // 3. Single-branch clone of a feature branch holding a brain edit pushing --push-only --branch main must refuse inside publish().
  git(canonRepo, 'checkout', '-q', '-b', 'feature-brain');
  writeFileSync(join(canonBrain, 'people', 'alice-example.md'), 'v3-feature-brain\n');
  git(canonRepo, 'add', 'brain/people/alice-example.md');
  git(canonRepo, 'commit', '-qm', 'feature brain edit');
  git(canonRepo, 'push', '-q', 'origin', 'feature-brain');
  git(canonRepo, 'checkout', '-q', 'main');

  const singleBranchSibling = join(dir, 'security-edge-single-branch');
  execFileSync('git', ['clone', '-q', '--single-branch', '--branch', 'feature-brain', remote, singleBranchSibling], { stdio: 'ignore' });
  const branchPushRes = await runCli(['git', 'commit-push', '--json', '--push-only', '--branch', 'main', '--path', singleBranchSibling], { cwd: dir, home, env: identity });
  expect(branchPushRes.exitCode).toBe(1);
  expect(JSON.parse(branchPushRes.stdout).code).toBe('checkout_not_a_source');
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(c2);

  // 4. Rewound origin/main (C2 -> C1) must refuse inside publish() before re-pushing dropped brain commit C2.
  const rewoundSibling = join(dir, 'security-edge-rewound');
  execFileSync('git', ['clone', '-q', '--sparse', remote, rewoundSibling], { stdio: 'ignore' });
  git(rewoundSibling, 'sparse-checkout', 'set', '--cone', 'scripts');
  // Rewind bare remote refs/heads/main back to C1 (before canon v2).
  execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', c1]);
  writeFileSync(join(rewoundSibling, 'scripts', 'app.ts'), 'export const a = 2;\n');
  const rewoundRes = await commitPush(dir, home, '--path', rewoundSibling, '--', 'scripts/app.ts');
  expect(rewoundRes.exitCode).toBe(1);
  expect(JSON.parse(rewoundRes.stdout).code).toBe('checkout_not_a_source');
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(c1);

  // 5. core.ignorecase=true rejects uppercase BRAIN/... path against lowercase 'brain' protected subtree.
  execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', c2]);
  const icSibling = join(dir, 'security-edge-ignorecase');
  execFileSync('git', ['clone', '-q', remote, icSibling], { stdio: 'ignore' });
  git(icSibling, 'config', '--local', 'core.ignorecase', 'true');
  mkdirSync(join(icSibling, 'BRAIN', 'people'), { recursive: true });
  writeFileSync(join(icSibling, 'BRAIN', 'people', 'bob-example.md'), 'uppercase\n');
  const icRes = await commitPush(dir, home, '--path', icSibling, '--', 'BRAIN/people/bob-example.md');
  expect(icRes.exitCode).toBe(1);
  expect(JSON.parse(icRes.stdout).code).toBe('checkout_not_a_source');

  // 6. Sibling checkout enclosing a separately cloned canonical checkout fails closed (subtrees: null).
  const enclosingSibling = join(dir, 'security-edge-enclosing');
  execFileSync('git', ['clone', '-q', remote, enclosingSibling], { stdio: 'ignore' });
  const nestedCanon = join(enclosingSibling, 'nested-canon');
  execFileSync('git', ['clone', '-q', remote, nestedCanon], { stdio: 'ignore' });
  const enclosingHome = join(dir, 'security-edge-enclosing-home');
  withEnv({ GBRAIN_HOME: enclosingHome }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008684', [{ local_path: join(nestedCanon, 'brain'), source_id: 'nested-sub' }]);
  });
  writeFileSync(join(enclosingSibling, 'scripts', 'app.ts'), 'export const a = 3;\n');
  const enclosingRes = await commitPush(dir, enclosingHome, '--path', enclosingSibling, '--', 'scripts/app.ts');
  expect(enclosingRes.exitCode).toBe(1);
  expect(JSON.parse(enclosingRes.stdout).code).toBe('checkout_not_a_source');
}, 120_000);

test('p2 merge-tree equivalence, publish secret-ordering, diverged remote, commitPathsOnly, and 100-ref performance', async () => {
  const remote = join(dir, 'p2-edge-origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const canon = join(dir, 'p2-edge-canon');
  execFileSync('git', ['clone', '-q', remote, canon], { stdio: 'ignore' });
  git(canon, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(canon, 'brain', 'people'), { recursive: true });
  mkdirSync(join(canon, 'scripts'), { recursive: true });
  writeFileSync(join(canon, 'brain', 'people', 'alice-example.md'), 'v1\n');
  writeFileSync(join(canon, 'scripts', 'app.ts'), 'export const v = 1;\n');
  git(canon, 'add', '.');
  git(canon, 'commit', '-qm', 'c1');
  git(canon, 'push', '-q', 'origin', 'main');
  const c1 = git(canon, 'rev-parse', 'HEAD');

  const home = join(dir, 'p2-edge-home');
  withEnv({ GBRAIN_HOME: home }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008685', [{ local_path: join(canon, 'brain'), source_id: 'p2-sub' }]);
  });

  // 1. Rewound remote where disallowed brain commit holds a synthetic token refuses checkout_not_a_source BEFORE redactUnpushed rewrites HEAD.
  const synthSecret = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
  writeFileSync(join(canon, 'brain', 'people', 'alice-example.md'), `token=${synthSecret}\n`);
  git(canon, 'add', 'brain/people/alice-example.md');
  git(canon, 'commit', '-qm', 'c2 brain with synthetic token');
  git(canon, 'push', '-q', 'origin', 'main');
  const c2 = git(canon, 'rev-parse', 'HEAD');

  const secretSibling = join(dir, 'p2-edge-secret-sib');
  execFileSync('git', ['clone', '-q', '--sparse', remote, secretSibling], { stdio: 'ignore' });
  git(secretSibling, 'sparse-checkout', 'set', '--cone', 'scripts');
  execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', c1]);
  writeFileSync(join(secretSibling, 'scripts', 'app.ts'), 'export const v = 2;\n');
  const secretRes = await commitPush(dir, home, '--path', secretSibling, '--', 'scripts/app.ts');
  expect(secretRes.exitCode).toBe(1);
  expect(JSON.parse(secretRes.stdout).code).toBe('checkout_not_a_source');
  expect(git(secretSibling, 'rev-parse', 'HEAD^')).toBe(c2);
  expect(git(secretSibling, 'for-each-ref', 'refs/gbrain/backup')).toBe('');

  // 2. Diverged remote (rewound + divergent canonical commit) refuses at publish() pre-integrate guard without merging or rewriting remote.
  git(canon, 'reset', '--hard', '-q', c1);
  writeFileSync(join(canon, 'brain', 'people', 'alice-example.md'), 'v2-divergent\n');
  git(canon, 'add', 'brain/people/alice-example.md');
  git(canon, 'commit', '-qm', 'c2-div');
  git(canon, 'push', '-q', 'origin', 'main');
  const c2Div = git(canon, 'rev-parse', 'HEAD');
  const divRes = await runCli(['git', 'commit-push', '--json', '--push-only', '--path', secretSibling], { cwd: dir, home, env: identity });
  expect(divRes.exitCode).toBe(1);
  expect(JSON.parse(divRes.stdout).code).toBe('checkout_not_a_source');
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(c2Div);

  // 3. commitAndPush -> commitManagedPaths -> commitPathsOnly forwards assertAllowedPaths.
  const managedSibling = join(dir, 'p2-edge-managed-paths');
  execFileSync('git', ['clone', '-q', remote, managedSibling], { stdio: 'ignore' });
  const managedHome = join(dir, 'p2-edge-managed-home');
  writeFileSync(join(managedSibling, 'scripts', 'app.ts'), 'export const v = 3;\n');
  withEnv({ GBRAIN_HOME: managedHome }, () => {
    recordManagedRoots('00000000-0000-4000-8000-000000008686', [{ local_path: managedSibling, source_id: 'p2-managed' }]);
    expect(() => commitAndPush({
      repo: managedSibling,
      cwd: managedSibling,
      paths: ['scripts/app.ts'],
      message: 'blocked test',
      assertAllowedPaths: (paths) => { throw new Error(`guard-hit:${paths.join(',')}`); },
    })).toThrow('guard-hit:scripts/app.ts');
  });

  // 4. Clean git merge --no-ff origin/main on sibling checkout is NOT falsely refused.
  const noffSibling = join(dir, 'p2-edge-noff');
  execFileSync('git', ['clone', '-q', remote, noffSibling], { stdio: 'ignore' });
  git(noffSibling, 'reset', '--hard', '-q', c1);
  git(noffSibling, 'fetch', '-q', 'origin', 'main');
  git(noffSibling, 'merge', '-q', '--no-ff', '-m', 'clean no-ff merge', 'origin/main');
  expect(unpushedCommitsTouchingSubtrees(noffSibling, 'HEAD', 'refs/remotes/origin/main', 'origin', ['brain'])).toEqual({ ok: true, offending: [] });

  // 5. New-branch merge -s ours of a local commit descending from origin/main IS refused.
  const nbSibling = join(dir, 'p2-edge-newbranch');
  execFileSync('git', ['clone', '-q', remote, nbSibling], { stdio: 'ignore' });
  git(nbSibling, 'checkout', '-q', '-b', 'on-c2');
  writeFileSync(join(nbSibling, 'scripts', 'app.ts'), 'export const v = 10;\n');
  git(nbSibling, 'add', 'scripts/app.ts');
  git(nbSibling, 'commit', '-qm', 'local non-brain on c2');
  git(nbSibling, 'checkout', '-q', '-b', 'new-branch', c1);
  writeFileSync(join(nbSibling, 'scripts', 'other.ts'), 'export const o = 1;\n');
  git(nbSibling, 'add', 'scripts/other.ts');
  git(nbSibling, 'commit', '-qm', 'l1');
  git(nbSibling, 'merge', '-q', '-s', 'ours', '-m', 'discard on-c2 brain', 'on-c2');
  const nbCheck = unpushedCommitsTouchingSubtrees(nbSibling, 'HEAD', 'refs/remotes/origin/new-branch', 'origin', ['brain']);
  expect(nbCheck.ok).toBe(true);
  if (nbCheck.ok) expect(nbCheck.offending).toEqual(['brain/people/alice-example.md']);

  // 6. Clean criss-cross merge & multi-remote-parent new-branch merge pass; criss-cross merge -s ours refuses.
  const ccSibling = join(dir, 'p2-edge-crisscross');
  execFileSync('git', ['clone', '-q', remote, ccSibling], { stdio: 'ignore' });
  git(ccSibling, 'checkout', '-q', '-b', 'feat', c1);
  writeFileSync(join(ccSibling, 'scripts', 'feat.ts'), 'export const f = 1;\n');
  git(ccSibling, 'add', 'scripts/feat.ts');
  git(ccSibling, 'commit', '-qm', 'l1 feat');
  git(ccSibling, 'push', '-q', 'origin', 'feat');
  // Clean multi-remote-parent merge pushed as a new branch feat-2.
  git(ccSibling, 'merge', '-q', '-m', 'clean merge main into feat', 'origin/main');
  expect(unpushedCommitsTouchingSubtrees(ccSibling, 'HEAD', 'refs/remotes/origin/feat-2', 'origin', ['brain'])).toEqual({ ok: true, offending: [] });
  // Criss-cross: origin/main merges feat (M_rem), while ccSibling already has M_loc(L1, C2).
  git(canon, 'fetch', '-q', 'origin', 'feat');
  git(canon, 'merge', '-q', '-m', 'canon merge feat', 'origin/feat');
  git(canon, 'push', '-q', 'origin', 'main');
  git(ccSibling, 'fetch', '-q', 'origin', 'main');
  expect(unpushedCommitsTouchingSubtrees(ccSibling, 'HEAD', 'refs/remotes/origin/main', 'origin', ['brain'])).toEqual({ ok: true, offending: [] });
  // Criss-cross merge -s ours of local commit on C2 into L1 against M_rem MUST refuse.
  git(ccSibling, 'checkout', '-q', '-b', 'on-c2-cc', c2Div);
  writeFileSync(join(ccSibling, 'scripts', 'app.ts'), 'export const v = 20;\n');
  git(ccSibling, 'add', 'scripts/app.ts');
  git(ccSibling, 'commit', '-qm', 'local on c2-div');
  git(ccSibling, 'checkout', '-q', '-b', 'bad-cc', 'origin/feat');
  git(ccSibling, 'merge', '-q', '-s', 'ours', '-m', 'criss-cross discard brain', 'on-c2-cc');
  const badCc = unpushedCommitsTouchingSubtrees(ccSibling, 'HEAD', 'refs/remotes/origin/main', 'origin', ['brain']);
  expect(badCc.ok).toBe(true);
  if (badCc.ok) expect(badCc.offending).toEqual(['brain/people/alice-example.md']);

  // 7. Performance: 100 remote branches + 10 clean local merges pushed as new branch completes well under 2000ms.
  const perfSibling = join(dir, 'p2-edge-perf');
  execFileSync('git', ['clone', '-q', remote, perfSibling], { stdio: 'ignore' });
  const headSha = git(perfSibling, 'rev-parse', 'HEAD');
  const refUpdates = Array.from({ length: 100 }, (_, i) => `create refs/remotes/origin/branch-${i} ${headSha}`).join('\n') + '\n';
  execFileSync('git', ['-C', perfSibling, 'update-ref', '--stdin'], { input: refUpdates, stdio: ['pipe', 'ignore', 'pipe'] });
  git(perfSibling, 'checkout', '-q', '-b', 'perf-new');
  for (let i = 0; i < 10; i++) {
    git(perfSibling, 'checkout', '-q', '-b', `side-${i}`, 'perf-new');
    writeFileSync(join(perfSibling, 'scripts', `side-${i}.ts`), `export const s = ${i};\n`);
    git(perfSibling, 'add', `scripts/side-${i}.ts`);
    git(perfSibling, 'commit', '-qm', `side ${i}`);
    git(perfSibling, 'checkout', '-q', 'perf-new');
    git(perfSibling, 'merge', '-q', '--no-ff', '-m', `merge side ${i}`, `side-${i}`);
  }
  const t0 = Date.now();
  const perfRes = unpushedCommitsTouchingSubtrees(perfSibling, 'HEAD', 'refs/remotes/origin/perf-new', 'origin', ['brain']);
  const elapsed = Date.now() - t0;
  expect(perfRes).toEqual({ ok: true, offending: [] });
  expect(elapsed).toBeLessThan(2000);
}, 120_000);

