/**
 * GST-2476 G2: enforced member mode (GBRAIN_ENFORCED_MEMBER) as real CLI subprocesses against a repo-less brain on
 * disk (PGLite, and Postgres when DATABASE_URL is set): refusals, hook, doctor and help. Split from
 * test/enforced-member.serial.test.ts (reads) to keep each serial file well under the pool's per-file wall clock; each
 * file seeds its own brain (test/helpers/enforced-member-brain.ts).
 *
 * 1. Protects: every refused class, an unknown member, an empty value and the owner id refuse with the exact first
 *    line; hook succeeds silently; doctor prints only names, statuses and counts; help never runs a command.
 * 2. Fails when: a refusal prints anything else first, exits 0 or changes a row, or doctor names a page or source.
 * 3. Existing coverage: test/enforced-member-classes.test.ts (the classification, in process).
 * 4. Real seams: src/cli.ts and src/cli/main.ts dispatch, local reads.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testBackends } from './helpers/test-backends.ts';
import { enforcedMemberBrain, FIRST, HIDDEN_FACT, leaks, MEMBER, NOTICE, OWNER, PAGES } from './helpers/enforced-member-brain.ts';

for (const kind of testBackends()) {
  describe('enforced member mode (' + kind + ', repo-less)', () => {
    const brain = enforcedMemberBrain(kind);
    const { cli, withBrain } = brain;

    test('each refused class refuses with the exact first line, exit 3', async () => {
      const cases: Array<[string[], string]> = [
        [['config', 'show'], 'config'], [['doctor', '--fix'], 'doctor'], [['call', 'get_page', '{}'], 'call'], [['serve'], 'serve'],
        [['sources', 'list'], 'sources list'], [['sources', 'status'], 'sources status'], [['sync', 'status'], 'sync status'],
        [['auth', 'list'], 'auth'], [['access', 'member', 'list'], 'access'], [['search', 'modes'], 'search modes'],
        [['stats', '--json'], 'stats'], [['get', PAGES.open.slug, '--as', MEMBER], 'get'], [['context-pack', 'harbor'], 'context-pack'],
        [['put-pages'], 'put-pages'], [['status'], 'status'], [['jobs', 'list'], 'jobs'],
        [['upgrade'], 'upgrade'], [['autopilot', 'status'], 'autopilot'], [['repair', 'frontmatter'], 'repair'], [['delete', PAGES.open.slug], 'delete'],
        [['reindex'], 'reindex'], [['embed', '--stale'], 'embed'], [['dream'], 'dream'], [['write-requests'], 'write-requests'],
        [['sources', 'writer', 'status'], 'sources writer'], [['recall', '--since-last-run', '--json'], 'recall'],
        [['access', 'owner', 'reads-restricted', 'on'], 'access'], [['access', 'rule', 'add', '--slug', PAGES.open.slug, '--readers', MEMBER], 'access'],
        [['repair', 'visibility', '--slug', PAGES.open.slug], 'repair'], [['trust', 'backfill', '--label-lowerings'], 'trust'],
      ];
      for (const [args, command] of cases) {
        const r = await cli(args);
        expect({ args: args.join(' '), exit: r.exitCode, first: r.stderr.split('\n')[0] }).toEqual({ args: args.join(' '), exit: 3, first: FIRST(MEMBER, command) });
        expect(r.stderr).toContain('Recovery: do not retry here; nothing was changed.');
        expect(r.stderr).toContain('docs/guides/enforced-member.md#refused');
      }
    }, 600_000);

    test('an unknown member, an empty value and the owner id refuse every read', async () => {
      for (const [who, label] of [['nobody-example', 'nobody-example'], ['', ''], [OWNER, OWNER], ['Not Valid!', '<invalid>']] as const) {
        for (const args of [['search', 'harbor ledger'], ['list'], ['recall', PAGES.open.slug]]) {
          const r = await cli(args, { member: who });
          expect({ who, args: args[0], exit: r.exitCode, first: r.stderr.split('\n')[0], out: r.stdout }).toEqual({ who, args: args[0], exit: 3, first: FIRST(label, args[0]!), out: '' });
        }
      }
    }, 600_000);

    test('hook succeeds silently: nothing on stdout, the constant line, exit 0', async () => {
      for (const event of ['session-start', 'user-prompt']) {
        const r = await cli(['hook', event]);
        expect({ event, exit: r.exitCode, out: r.stdout, err: r.stderr }).toEqual({ event, exit: 0, out: '', err: NOTICE + '\n' });
      }
    }, 120_000);

    test('doctor under the mode prints only check names, statuses and counts', async () => {
      const trusted = await cli(['doctor', '--json'], { member: null });
      const r = await cli(['doctor', '--json']);
      expect({ exit: r.exitCode, leaks: leaks(r.stdout + r.stderr) }).toEqual({ exit: trusted.exitCode, leaks: [] });
      for (const mark of ['bob-dm', 'team-b', 'notes/']) expect({ mark, seen: (r.stdout + r.stderr).includes(mark) }).toEqual({ mark, seen: false });
      const report = JSON.parse(r.stdout) as { status: string; checks: Array<Record<string, string>>; counts: Record<string, number> };
      expect(Object.keys(report).sort()).toEqual(['checks', 'counts', 'status']);
      expect(report.checks.length).toBe((JSON.parse(trusted.stdout).checks as unknown[]).length);
      for (const c of report.checks) expect({ keys: Object.keys(c).sort(), name: /^[a-z0-9_]+$/.test(c.name!), status: /^[a-z0-9_]+$/.test(c.status!) }).toEqual({ keys: ['name', 'status'], name: true, status: true });
      expect(Object.values(report.counts).reduce((a, b) => a + b, 0)).toBe(report.checks.length);
      expect(r.stderr).toBe('gbrain: doctor shows check names, statuses and counts only under GBRAIN_ENFORCED_MEMBER\n');
      const plain = await cli(['doctor']);
      const lines = plain.stdout.trim().split('\n');
      expect(lines.slice(0, -1).every(l => /^[a-z0-9_]+ [a-z0-9_]+$/.test(l))).toBe(true);
      expect(leaks(plain.stdout + plain.stderr)).toEqual([]);
    }, 300_000);

    test('sync and sources refresh take only their listed flags and a source the member reads', async () => {
      const other = join(brain.root, 'other-checkout');
      mkdirSync(join(other, 'notes'), { recursive: true });
      writeFileSync(join(other, 'notes', 'other-diary.md'), '---\ntype: note\ntitle: Other diary canaryemdiary\n---\n# Other diary\n\nBody canaryemdiary.\n');
      const before = await withBrain(engine => engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages'));
      const cases: Array<[string[], string]> = [
        [['sync', '--repo', other, '--no-pull', '--no-embed'], 'sync'], [['sync', '--source', 'default', '--repo', other, '--no-pull'], 'sync'],
        [['sync', '--all'], 'sync'], [['sync', '--source', 'default', '--full'], 'sync'], [['sync', '--watch'], 'sync'],
        [['sync', '--source', 'default', '--include-gitignored'], 'sync'], [['sync', 'unblock', '--source', 'default'], 'sync'],
        [['sync', '--source', 'bob-dm', '--no-pull'], 'sync'], [['sync', '--source', 'nosuch-example', '--no-pull'], 'sync'],
        [['sources', 'refresh', 'bob-dm'], 'sources refresh'], [['sources', 'refresh', 'nosuch-example'], 'sources refresh'],
        [['sources', 'refresh', 'default', '--resume'], 'sources refresh'],
      ];
      const errors = new Map<string, string>();
      for (const [args, command] of cases) {
        const r = await cli(args);
        errors.set(args.join(' '), r.stderr);
        expect({ args: args.join(' '), exit: r.exitCode, first: r.stderr.split('\n')[0], out: r.stdout }).toEqual({ args: args.join(' '), exit: 3, first: FIRST(MEMBER, command), out: '' });
      }
      expect(errors.get('sync --source nosuch-example --no-pull')!).toBe(errors.get('sync --source bob-dm --no-pull')!);
      await withBrain(async engine => {
        const after = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
        expect(after[0]!.n).toBe(before[0]!.n);
        const src = await engine.executeRaw<{ id: string; local_path: string | null }>("SELECT id, local_path FROM sources WHERE id IN ('default', 'bob-dm') ORDER BY id");
        expect(src.map(s => s.local_path)).toEqual([null, null]);
      });
    }, 600_000);

    test('remember --replaces is refused, for any id', async () => {
      const ids = await withBrain(engine => engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact LIKE '%' || $1", [HIDDEN_FACT]));
      const runs = [];
      for (const id of [String(ids[0]!.id), '99999']) {
        const r = await cli(['remember', 'Replacement fact', '--entity', PAGES.open.slug, '--provenance', 'test', '--replaces', id]);
        expect({ id, exit: r.exitCode, first: r.stderr.split('\n')[0], leaks: leaks(r.stdout + r.stderr) }).toEqual({ id, exit: 3, first: FIRST(MEMBER, 'remember'), leaks: [] });
        runs.push(r.stderr);
      }
      expect(runs[0]).toBe(runs[1]);
      await withBrain(async engine => {
        const rows = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE superseded_by IS NOT NULL OR fact = 'Replacement fact'");
        expect(rows[0]!.n).toBe(0);
      });
    }, 300_000);

    test('--help: a refused command refuses, an allowed one prints its static help and runs nothing', async () => {
      const mountPath = join(brain.root, 'help-mount');
      const refused: Array<[string[], string]> = [
        [['creds', 'list', '--json', '--help'], 'creds'], [['google', 'status', '--json', '--help'], 'google'],
        [['mounts', 'add', 'help-mount', '--path', mountPath, '--engine', 'pglite', '--db-path', join(brain.root, 'help.db'), '--help'], 'mounts'],
        [['sources', 'list', '--json', '--help'], 'sources list'], [['sync', 'status', '--help'], 'sync status'], [['config', 'show', '--help'], 'config'],
        [['friction', 'log', '--kind', 'friction', '--message', 'x', '--help'], 'friction'],
      ];
      for (const [args, command] of refused) {
        const r = await cli(args);
        expect({ args: args[0], exit: r.exitCode, first: r.stderr.split('\n')[0] }).toEqual({ args: args[0], exit: 3, first: FIRST(MEMBER, command) });
      }
      for (const args of [['sync', '--help'], ['sync', '--json', '--help'], ['doctor', '--help'], ['recall', '--since', '30d', '--help'], ['search', '--help'], ['remember', '--help']]) {
        const r = await cli(args);
        expect({ args: args.join(' '), exit: r.exitCode, ran: /withheld|results limited|doctor shows/.test(r.stderr), help: /gbrain|Usage/i.test(r.stdout + r.stderr) })
          .toEqual({ args: args.join(' '), exit: 0, ran: false, help: true });
      }
      const { existsSync } = await import('node:fs');
      expect({ mount: existsSync(mountPath), db: existsSync(join(brain.root, 'help.db')) }).toEqual({ mount: false, db: false });
    }, 300_000);
  });
}
