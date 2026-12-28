/**
 * GST-2476 G2: enforced member mode (GBRAIN_ENFORCED_MEMBER) link and unlink by an old name on a writer-managed
 * checkout, as real CLI subprocesses (PGLite, and Postgres when DATABASE_URL is set). Split from
 * test/enforced-member-commit-push.serial.test.ts: the two suites share no brain or checkout, and one file running
 * both took 226 s of the serial pool's 300 s per-file wall clock and was killed at 300 s in run 52000607997.
 *
 * 1. Protects: link and unlink follow an old name before the check, and answer for a hidden page exactly as for a
 *    missing one, and change nothing.
 * 2. Fails when: a refused command writes or links a hidden page, or answers for a hidden page differently than for
 *    a missing one.
 * 3. Existing coverage: test/enforced-member-commit-push.serial.test.ts (git commit-push and sync).
 * 4. Real seams: src/cli.ts dispatch, a real git checkout.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { enforcedMemberBrain, FIRST, MEMBER } from './helpers/enforced-member-brain.ts';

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
