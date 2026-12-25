/**
 * GST-2476 G2: enforced member mode (GBRAIN_ENFORCED_MEMBER) as real CLI subprocesses on a repo brain on disk (PGLite, and
 * Postgres when DATABASE_URL is set): git commit-push and sync, and link and unlink by an old name. Split from test/enforced-member-writes.serial.test.ts to
 * keep each serial file well under the pool's per-file wall clock; it seeds its own brain and git remote.
 *
 * 1. Protects: commit-push refuses a hidden file, a label change and a policy file; sync runs with its output withheld;
 *    link and unlink follow an old name before the check, and answer for a hidden page exactly as for a missing one.
 * 2. Fails when: commit-push commits a refused path, or a refused command writes.
 * 3. Existing coverage: test/enforced-member-writes.serial.test.ts (writes on a repo-less brain).
 * 4. Real seams: src/cli.ts dispatch, a real git remote.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { CLI, enforcedMemberBrain, FIRST, MEMBER, WRITES_OFF_FIRST } from './helpers/enforced-member-brain.ts';

for (const kind of testBackends()) {
  describe('enforced member mode: git commit-push and sync (' + kind + ')', () => {
    let root: string, home: string, checkout: string;
    let config: Record<string, unknown>;
    let closePg: (() => Promise<void>) | null = null;

    function env(member: string | null): Record<string, string> {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) out[k] = v;
      for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'GEMINI_API_KEY', 'GBRAIN_ENFORCED_MEMBER']) delete out[k];
      return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_CLI_SOCKET: '0',
        GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid', ...(member === null ? {} : { GBRAIN_ENFORCED_MEMBER: member }) };
    }
    async function cli(args: string[], member: string | null = MEMBER) {
      const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: checkout, env: env(member), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, exitCode };
    }
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { env: env(null), stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const note = (title: string, fm = '') => '---\ntype: note\ntitle: ' + title + '\n' + fm + '---\n# ' + title + '\n\nHarbor notes.\n';

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'gb-enforced-git-'));
      home = join(root, 'home');
      checkout = join(root, 'checkout');
      const remote = join(root, 'remote.git');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
      execFileSync('git', ['clone', '-q', remote, checkout], { stdio: 'ignore' });
      mkdirSync(join(checkout, 'notes'), { recursive: true });
      writeFileSync(join(checkout, 'notes', 'open-git.md'), note('Open git'));
      writeFileSync(join(checkout, 'notes', 'bob-git.md'), note('Bob git', 'readable_by: [bob-example]\n'));
      git('checkout', '-q', '-b', 'main');
      git('add', '-A');
      git('commit', '-qm', 'synthetic content');
      git('push', '-q', 'origin', 'main');
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        await pg.engine.disconnect();
        config = { engine: 'postgres', database_url: pg.databaseUrl };
        closePg = pg.close;
      } else {
        config = { engine: 'pglite', database_path: join(root, 'db') };
      }
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
      const engine = await createEngine(config as never);
      await engine.connect(config as never);
      try {
        if (kind === 'pglite') await engine.initSchema();
        for (const id of [MEMBER, 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
        await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('repo-src', 'repo-src', $1)", [checkout]);
      } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
      const synced = await cli(['sync', '--source', 'repo-src', '--no-pull', '--no-embed'], null);
      expect({ exit: synced.exitCode, err: synced.exitCode === 0 ? '' : synced.stderr }).toEqual({ exit: 0, err: '' });
    }, 300_000);

    afterAll(async () => {
      rmSync(root, { recursive: true, force: true });
      await closePg?.();
    }, 60_000);

    test('commit-push refuses a hidden file, a label change, a policy file and the refused modes', async () => {
      writeFileSync(join(checkout, 'notes', 'bob-git.md'), note('Bob git', 'readable_by: [bob-example]\n') + 'More.\n');
      writeFileSync(join(checkout, 'notes', 'open-git.md'), note('Open git', 'visibility: private\n'));
      mkdirSync(join(checkout, '.gbrain'), { recursive: true });
      writeFileSync(join(checkout, '.gbrain', 'access.yml'), 'rules: []\n');
      const cases: string[][] = [
        ['git', 'commit-push', '--path', checkout, '-m', 'x', '--', 'notes/bob-git.md'],
        ['git', 'commit-push', '--path', checkout, '-m', 'x', '--', 'notes/open-git.md'],
        ['git', 'commit-push', '--path', checkout, '-m', 'x', '--', 'notes'],
        ['git', 'commit-push', '--path', checkout, '-m', 'x', '--', '.gbrain/access.yml'],
        ['git', 'commit-push', '--path', checkout, '--pending'],
        ['git', 'commit-push', '--path', checkout, '--push-only'],
        ['git', 'guard', '--install'],
      ];
      for (const args of cases) {
        const r = await cli(args);
        const command = args[1] === 'guard' ? 'git guard' : 'git commit-push';
        expect({ args: args.slice(-1)[0], exit: r.exitCode, first: r.stderr.split('\n')[0] }).toEqual({ args: args.slice(-1)[0], exit: 3, first: FIRST(MEMBER, command) });
      }
      expect(git('status', '--porcelain')).toContain('notes/bob-git.md');
      git('checkout', '-q', '--', 'notes');
      rmSync(join(checkout, '.gbrain'), { recursive: true, force: true });
    }, 300_000);

    test('commit-push of a readable new file and --pull run with their output withheld', async () => {
      writeFileSync(join(checkout, 'notes', 'alice-git.md'), note('Alice git'));
      const r = await cli(['git', 'commit-push', '--path', checkout, '-m', 'alice note', '--', 'notes/alice-git.md']);
      expect({ exit: r.exitCode, out: r.stdout, err: r.stderr }).toEqual({ exit: 0, out: '', err: 'gbrain: git commit-push finished; its output is withheld under GBRAIN_ENFORCED_MEMBER\n' });
      expect(git('log', '--format=%s', '-1').trim()).toBe('alice note');
      const pull = await cli(['git', 'commit-push', '--path', checkout, '--pull']);
      expect({ exit: pull.exitCode, out: pull.stdout, err: pull.stderr }).toEqual({ exit: 0, out: '', err: 'gbrain: git commit-push finished; its output is withheld under GBRAIN_ENFORCED_MEMBER\n' });
    }, 300_000);

    test('access.enforced_member_writes: refuse closes named-path commit-push, refuse_pages keeps it; --pull, --dry-run and sync run under both', async () => {
      const setKey = async (value: string) => {
        const r = await cli(['config', 'set', 'access.enforced_member_writes', value], null);
        expect({ value, exit: r.exitCode, err: r.exitCode === 0 ? '' : r.stderr }).toEqual({ value, exit: 0, err: '' });
      };
      const WITHHELD = (command: string) => 'gbrain: ' + command + ' finished; its output is withheld under GBRAIN_ENFORCED_MEMBER\n';
      const stillRuns = async (mode: string) => {
        const pull = await cli(['git', 'commit-push', '--path', checkout, '--pull']);
        expect({ mode, exit: pull.exitCode, out: pull.stdout, err: pull.stderr }).toEqual({ mode, exit: 0, out: '', err: WITHHELD('git commit-push') });
        const dry = await cli(['git', 'commit-push', '--path', checkout, '--dry-run', '-m', 'dry', '--', 'notes/alice-git-mode.md']);
        expect({ mode, exit: dry.exitCode, out: dry.stdout, err: dry.stderr }).toEqual({ mode, exit: 0, out: '', err: WITHHELD('git commit-push') });
        const sync = await cli(['sync', '--source', 'repo-src', '--no-pull', '--no-embed']);
        expect({ mode, exit: sync.exitCode, out: sync.stdout, err: sync.stderr }).toEqual({ mode, exit: 0, out: '', err: WITHHELD('sync') });
      };
      try {
        writeFileSync(join(checkout, 'notes', 'alice-git-mode.md'), note('Alice git mode'));
        await setKey('refuse');
        const headBefore = git('rev-parse', 'HEAD').trim();
        const texts = new Set<string>();
        for (const path of ['notes/alice-git-mode.md', 'notes/bob-git.md', 'notes/never-written-git.md']) {
          const r = await cli(['git', 'commit-push', '--path', checkout, '-m', 'x', '--', path]);
          expect({ path, exit: r.exitCode, first: r.stderr.split('\n')[0], out: r.stdout }).toEqual({ path, exit: 3, first: WRITES_OFF_FIRST, out: '' });
          texts.add(r.stderr);
        }
        expect(texts.size).toBe(1);
        expect([...texts][0]).toContain('turned off member writes');
        expect(git('rev-parse', 'HEAD').trim()).toBe(headBefore);
        await stillRuns('refuse');
        await setKey('refuse_pages');
        const r = await cli(['git', 'commit-push', '--path', checkout, '-m', 'alice note under refuse_pages', '--', 'notes/alice-git-mode.md']);
        expect({ exit: r.exitCode, out: r.stdout, err: r.stderr }).toEqual({ exit: 0, out: '', err: WITHHELD('git commit-push') });
        expect(git('log', '--format=%s', '-1').trim()).toBe('alice note under refuse_pages');
        const hidden = await cli(['git', 'commit-push', '--path', checkout, '-m', 'x', '--', 'notes/bob-git.md']);
        expect({ exit: hidden.exitCode, first: hidden.stderr.split('\n')[0] }).toEqual({ exit: 3, first: FIRST(MEMBER, 'git commit-push') });
        await stillRuns('refuse_pages');
      } finally {
        const engine = await createEngine(config as never);
        await engine.connect(config as never);
        try { await engine.executeRaw("DELETE FROM config WHERE key = 'access.enforced_member_writes'"); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
      }
    }, 300_000);

    test('sync runs with its output withheld; sync status is refused', async () => {
      const r = await cli(['sync', '--source', 'repo-src', '--no-pull', '--no-embed']);
      expect({ exit: r.exitCode, out: r.stdout, err: r.stderr }).toEqual({ exit: 0, out: '', err: 'gbrain: sync finished; its output is withheld under GBRAIN_ENFORCED_MEMBER\n' });
      const json = await cli(['sync', '--source', 'repo-src', '--no-pull', '--no-embed', '--json']);
      expect({ exit: json.exitCode, out: json.stdout, err: json.stderr }).toEqual({ exit: 0, out: '', err: 'gbrain: sync finished; its output is withheld under GBRAIN_ENFORCED_MEMBER\n' });
      for (const args of [['sync', '--source', 'repo-src', '--repo', root, '--no-pull'], ['sync', '--repo', checkout], ['sync', '--source', 'repo-src', '--reset-checkpoint']]) {
        const refused = await cli(args);
        expect({ args: args.join(' '), exit: refused.exitCode, first: refused.stderr.split('\n')[0] }).toEqual({ args: args.join(' '), exit: 3, first: FIRST(MEMBER, 'sync') });
      }
      const status = await cli(['sync', 'status', '--source', 'repo-src']);
      expect({ exit: status.exitCode, first: status.stderr.split('\n')[0] }).toEqual({ exit: 3, first: FIRST(MEMBER, 'sync status') });
    }, 300_000);
  });
}

for (const kind of testBackends()) {
  describe('enforced member mode: link and unlink on a writer-managed checkout (' + kind + ')', () => {
    const brain = enforcedMemberBrain(kind);
    const { withBrain } = brain;
    const cli = (args: string[], opts: { member?: string | null } = {}) => brain.cli(args, { ...opts, env: { GBRAIN_SOURCE: 'repo-src' } });
    let checkout: string;
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const note = (title: string, fm: string) => '---\ntype: note\ntitle: ' + title + '\n' + fm + '---\n# ' + title + '\n\nHarbor notes.\n';

    beforeAll(async () => {
      checkout = join(brain.root, 'checkout');
      mkdirSync(join(checkout, 'notes'), { recursive: true });
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'synthetic root');
      await withBrain(engine => withEnv({ HOME: join(brain.root, 'home'), GBRAIN_HOME: join(brain.root, 'home') }, async () => {
        await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('repo-src', 'repo-src', $1)", [checkout]);
        await claimWorktree(engine, 'repo-src', checkout);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      }));
    }, 240_000);

    test('link and unlink by an old name answer for a hidden page exactly as for a missing one, and change nothing', async () => {
      const commit = async (message: string) => {
        git('add', '-A', 'notes');
        git('commit', '-qm', message);
        const synced = await cli(['sync', '--source', 'repo-src', '--no-pull', '--no-embed'], { member: null });
        expect({ exit: synced.exitCode, err: synced.exitCode === 0 ? '' : synced.stderr }).toEqual({ exit: 0, err: '' });
      };
      const HUB = 'notes/hub-git', HIDDEN_OLD = 'notes/bob-old-git', HIDDEN_NEW = 'notes/bob-new-git', TWIN = 'notes/twin-git', SURVIVOR = 'notes/bob-survivor-git';
      const OPEN_OLD = 'notes/open-old-git', OPEN_NEW = 'notes/open-new-git', MISSING = 'notes/never-written-git';
      const BOB = 'readable_by: [bob-example]\n';
      for (const [slug, title, fm] of [[HUB, 'Hub git', ''], [HIDDEN_OLD, 'Bob renamed git', BOB], [TWIN, 'Twin git', ''], [SURVIVOR, 'Bob survivor git', BOB], [OPEN_OLD, 'Open renamed git', '']] as const) {
        writeFileSync(join(checkout, slug + '.md'), note(title, fm));
      }
      await commit('link endpoints');
      for (const target of [HIDDEN_OLD, OPEN_OLD]) {
        const linked = await cli(['link', HUB, target, '--link-type', 'mentions'], { member: null });
        expect({ target, exit: linked.exitCode, err: linked.exitCode === 0 ? '' : linked.stderr }).toEqual({ target, exit: 0, err: '' });
      }
      git('mv', HIDDEN_OLD + '.md', HIDDEN_NEW + '.md');
      git('mv', OPEN_OLD + '.md', OPEN_NEW + '.md');
      git('rm', '-q', TWIN + '.md');
      await commit('rename endpoints');
      await withBrain(async engine => {
        const attribution = await maintenanceAttribution(engine);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['repo-src'], () => tx.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('repo-src', $1, $2, 'twin_merge')", [TWIN, SURVIVOR]), attribution));
      });
      const state = () => withBrain(async engine => ({
        links: await engine.executeRaw<{ f: string; t: string }>("SELECT f.slug AS f, t.slug AS t FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = 'repo-src' ORDER BY 1, 2"),
        hub: (await engine.getPage(HUB, { sourceId: 'repo-src' }))!.compiled_truth,
      }));
      const before = await state();
      expect(before.links).toEqual([{ f: HUB, t: HIDDEN_NEW }, { f: HUB, t: OPEN_NEW }]);
      const unlinked = await cli(['unlink', HUB, HIDDEN_OLD, '--json']);
      const twinned = await cli(['link', HUB, TWIN, '--link-type', 'mentions', '--json']);
      const after = await state();
      expect({ removed: JSON.parse(unlinked.stdout).removed, linked: JSON.parse(twinned.stdout).status, links: after.links, survivorNamed: after.hub.includes(SURVIVOR) })
        .toEqual({ removed: undefined, linked: undefined, links: before.links, survivorNamed: false });
      for (const command of ['link', 'unlink']) {
        for (const json of [[], ['--json']]) {
          for (const ends of [(slug: string) => [HUB, slug], (slug: string) => [slug, HUB]]) {
            const missing = await cli([command, ...ends(MISSING), ...json]);
            expect({ command, exit: missing.exitCode, first: missing.stderr.split('\n')[0] }).toEqual({ command, exit: 3, first: FIRST(MEMBER, command) });
            for (const slug of [HIDDEN_OLD, HIDDEN_OLD.toUpperCase(), HIDDEN_NEW, TWIN, SURVIVOR]) {
              expect({ command, slug, json, ...await cli([command, ...ends(slug), ...json]) }).toEqual({ command, slug, json, ...missing });
            }
          }
        }
      }
      expect(await state()).toEqual(before);
      const allowed = await cli(['unlink', HUB, OPEN_OLD, '--json']);
      expect({ exit: allowed.exitCode, removed: JSON.parse(allowed.stdout).removed }).toEqual({ exit: 0, removed: 1 });
      const relinked = await cli(['link', HUB, OPEN_NEW, '--link-type', 'mentions']);
      expect({ exit: relinked.exitCode, err: relinked.exitCode === 0 ? '' : relinked.stderr }).toEqual({ exit: 0, err: '' });
      expect((await state()).links).toEqual(before.links);
      const stamped = await withBrain(engine => engine.executeRaw<{ operation: string; member: string | null }>(
        "SELECT DISTINCT operation, authority->>'enforcedMember' AS member FROM persistence_requests WHERE operation IN ('add_link', 'remove_link') AND slug = $1 AND authority->>'enforcedMember' IS NOT NULL ORDER BY 1", [HUB]));
      expect(stamped).toEqual([{ operation: 'add_link', member: MEMBER }, { operation: 'remove_link', member: MEMBER }]);
    }, 600_000);
  });
}
