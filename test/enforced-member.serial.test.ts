/**
 * GST-2476 G2: enforced member mode (GBRAIN_ENFORCED_MEMBER) as real CLI subprocesses against a repo-less brain on
 * disk (PGLite, and Postgres when DATABASE_URL is set): reads. Refusals, hook and
 * doctor live in test/enforced-member-refusals.serial.test.ts, writes in test/enforced-member-writes.serial.test.ts and access.enforced_member_writes in
 * test/enforced-member-writes-setting.serial.test.ts; each file seeds its own brain (test/helpers/enforced-member-brain.ts).
 *
 * 1. Protects: under the mode every read-filtered command shows no slug, title, body, fact or count of a page the member
 *    cannot read (another member's readers, visibility: private, a folder rule it does not satisfy, another member's
 *    personal source); a hidden page reads like a missing one; unset changes nothing.
 * 2. Fails when: any of those reads names a hidden page, or the variable unset changes output.
 * 3. Existing coverage: test/access-as.serial.test.ts (--as, which keeps ctx.remote false and is refused here).
 * 4. Real seams: src/cli.ts and src/cli/main.ts dispatch, local reads.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { OPERATION_CLASSES } from '../src/cli/enforced-member-classes.ts';
import { testBackends } from './helpers/test-backends.ts';
import { enforcedMemberBrain, FIRST, HIDDEN, leaks, MEMBER, NOTICE, OPEN_FACT, PAGES, VISIBLE, type Key } from './helpers/enforced-member-brain.ts';

/** Every read-class operation with arguments, so a read op added to the allow-list without a row here fails. */
const READS: Array<[op: string, args: string[]]> = [
  ['search', ['search', 'harbor ledger', '--json']],
  ['query', ['query', 'harbor ledger', '--no-expand', '--json']],
  ['search_exact', ['search', '--exact', 'harbor', '--json']],
  ['list_pages', ['list', '--json']],
  ['find_pages', ['find', 'notes/*', '--json']],
  ['get_page', ['get', PAGES.open.slug]],
  ['get_backlinks', ['backlinks', PAGES.open.slug, '--json']],
  ['get_timeline', ['timeline', PAGES.open.slug, '--json']],
  ['get_links', ['links', PAGES.open.slug, '--json']],
  ['get_tags', ['tags', PAGES.open.slug]],
  ['get_versions', ['history', PAGES.open.slug]],
  ['get_stats', ['stats', '--by', 'type', '--json']],
  ['whoami', ['whoami', '--json']],
  ['entity', ['entity', PAGES.open.slug, '--json']],
  ['whois', ['whois', 'Bob example', '--json']],
  ['traverse_graph', ['graph', PAGES.open.slug, '--json']],
];
/** recall (a CLI-only read): its facts arms and its page arm. */
const RECALLS: string[][] = [
  ['recall', PAGES.open.slug, '--json'],
  ['recall', PAGES.other.slug, '--json'],
  ['recall', '--since', '30d', '--json'],
  ['recall', '--question', 'harbor ledger canary', '--json'],
  ['recall', '--query', 'harbor ledger', '--json'],
];

test('every read-class operation has a no-trace row', () => {
  const classified = Object.entries(OPERATION_CLASSES).filter(([, c]) => c === 'read').map(([op]) => op).sort();
  expect([...new Set(READS.map(([op]) => op))].sort()).toEqual(classified);
});

for (const kind of testBackends()) {
  describe('enforced member mode (' + kind + ', repo-less)', () => {
    const brain = enforcedMemberBrain(kind);
    const { cli } = brain;
    /** A read more than one case checks, run once: this file writes nothing after the seed, so its answer never changes. */
    const answers = new Map<string, ReturnType<typeof cli>>();
    const read = (args: string[], opts: { member?: null } = {}) => {
      const key = JSON.stringify([args, opts]);
      if (!answers.has(key)) answers.set(key, cli(args, opts));
      return answers.get(key)!;
    };

    test('fixture control: the trusted CLI (variable unset) reads the hidden pages', async () => {
      const r = await read(['list', '--json'], { member: null });
      expect(r.exitCode).toBe(0);
      for (const key of ['other', 'priv', 'folder'] as Key[]) expect(r.stdout).toContain(PAGES[key].slug);
      const personal = await cli(['get', PAGES.personal.slug, '--source', 'bob-dm'], { member: null });
      expect(personal.stdout).toContain(PAGES.personal.canary);
      const search = await cli(['search', 'harbor ledger', '--json'], { member: null });
      expect(search.stdout).toContain(PAGES.other.slug);
    }, 120_000);

    test("another member's personal source is out of scope for reads and writes", async () => {
      const cases: Array<[string[], string, string | undefined]> = [
        [['list', '--source', 'bob-dm'], 'list', undefined],
        [['get', PAGES.personal.slug, '--source', 'bob-dm'], 'get', undefined],
        [['search', 'harbor ledger', '--source', 'bob-dm'], 'search', undefined],
        [['put', 'notes/alice-example-dm', '--source', 'bob-dm'], 'put', '---\ntype: note\ntitle: X\n---\n# X\n\nBody.\n'],
      ];
      for (const [args, command, stdin] of cases) {
        const r = await cli(args, { stdin });
        expect({ args: args.join(' '), exit: r.exitCode, first: r.stderr.split('\n')[0], leaks: leaks(r.stdout + r.stderr) }).toEqual({ args: args.join(' '), exit: 3, first: FIRST(MEMBER, command), leaks: [] });
      }
    }, 300_000);

    test('every read-filtered command shows no trace of a page the member cannot read, and prints the constant line', async () => {
      for (const [op, args] of READS) {
        const r = await read(args);
        expect({ op, leaks: leaks(r.stdout + r.stderr), exit: r.exitCode, notice: r.stderr.includes(NOTICE), withheld: r.stderr.includes('output is withheld') })
          .toEqual({ op, leaks: [], exit: 0, notice: true, withheld: false });
        if (['search', 'search_exact', 'list_pages', 'find_pages'].includes(op)) expect({ op, open: r.stdout.includes(PAGES.open.slug) }).toEqual({ op, open: true });
      }
    }, 600_000);

    test('visible pages still read under the mode', async () => {
      const list = await read(['list', '--json']);
      for (const key of VISIBLE) expect({ key, seen: list.stdout.includes(PAGES[key].slug) }).toEqual({ key, seen: true });
      const stats = await read(['stats', '--by', 'type', '--json']);
      expect(JSON.parse(stats.stdout).total_pages).toBe(VISIBLE.length);
      const get = await cli(['get', PAGES.mine.slug]);
      expect(get.stdout).toContain(PAGES.mine.canary);
    }, 240_000);

    test('recall shows no hidden fact or page on its facts arms and its page arm', async () => {
      for (const args of RECALLS) {
        const r = await read(args);
        expect({ args: args.join(' '), leaks: leaks(r.stdout + r.stderr), notice: r.stderr.includes(NOTICE) }).toEqual({ args: args.join(' '), leaks: [], notice: true });
      }
      const open = await read(['recall', PAGES.open.slug, '--json']);
      expect(open.stdout).toContain(OPEN_FACT);
    }, 300_000);

    test('a hidden page reads exactly like a missing one', async () => {
      const missing = await cli(['get', 'notes/never-written-example']);
      for (const key of HIDDEN) {
        const r = await cli(['get', PAGES[key].slug]);
        const norm = (t: string) => t.split(PAGES[key].slug).join('<slug>').split('notes/never-written-example').join('<slug>');
        expect({ key, exit: r.exitCode, out: norm(r.stdout), err: norm(r.stderr) }).toEqual({ key, exit: missing.exitCode, out: norm(missing.stdout), err: norm(missing.stderr) });
      }
    }, 240_000);

    test('entity prints no mention coverage count under the mode', async () => {
      const trusted = JSON.parse((await cli(['entity', PAGES.open.slug, '--json'], { member: null })).stdout);
      expect(typeof trusted.card?.coverage?.pending_pages).toBe('number');
      const r = await read(['entity', PAGES.open.slug, '--json']);
      const card = JSON.parse(r.stdout).card;
      expect({ exit: r.exitCode, coverage: typeof card.coverage, pending: card.coverage?.pending_pages, counted: /\d+ page\(s\) have not been scanned/.test(r.stdout + r.stderr) })
        .toEqual({ exit: 0, coverage: 'object', pending: undefined, counted: false });
      const human = await cli(['entity', PAGES.open.slug]);
      expect({ exit: human.exitCode, pending: /page\(s\) pending/.test(human.stdout) }).toEqual({ exit: 0, pending: false });
    }, 300_000);

    // A failed lookup read is not a miss: under the mode, `entity` still says so (the degraded marker survives the in-process
    // dispatch) and GBRAIN_FAIL_ON_EMPTY=1 does not turn it into exit 12. Fails one real read of the CLI with a preload.
    test('entity: a failed lookup read carries the marker and is not exit 12', async () => {
      if (kind !== 'pglite') return; // the preload patches PGlite; the marker path is engine-agnostic
      const fault = { preload: join(import.meta.dir, 'helpers', 'pglite-sql-fault-preload.ts'), env: { GBRAIN_FAIL_ON_EMPTY: '1', GBRAIN_TEST_FAIL_SQL: 'lower\\(title\\) = \\$2' } };
      const failed = await brain.cli(['entity', 'Nobody Example', '--json'], fault);
      const out = JSON.parse(failed.stdout);
      expect({ exit: failed.exitCode, found: out.found, degraded: out.degraded }).toEqual({ exit: 0, found: false, degraded: { reasons: ['entity_lookup_failed'] } });
      expect(failed.stdout).not.toContain('injected_entity_lookup'); // the raw read error stays on the operator's stderr only
      const healthy = await brain.cli(['entity', 'Nobody Example', '--json'], { env: { GBRAIN_FAIL_ON_EMPTY: '1' } });
      expect({ exit: healthy.exitCode, found: JSON.parse(healthy.stdout).found, degraded: JSON.parse(healthy.stdout).degraded }).toEqual({ exit: 12, found: false, degraded: undefined });
    }, 300_000);

    test('variable unset: output is unchanged', async () => {
      for (const args of [['list', '--json'], ['get', PAGES.other.slug], ['stats', '--json']]) {
        const a = await cli(args, { member: null });
        const b = await read(args, { member: null });
        expect({ args: args[0], exit: a.exitCode, out: a.stdout }).toEqual({ args: args[0], exit: b.exitCode, out: b.stdout });
        expect(a.stderr).not.toContain('GBRAIN_ENFORCED_MEMBER');
      }
    }, 300_000);
  });
}
