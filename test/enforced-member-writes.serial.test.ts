/**
 * GST-2476 G2: enforced member mode (GBRAIN_ENFORCED_MEMBER) as real CLI subprocesses against a repo-less brain on
 * disk (PGLite, and Postgres when DATABASE_URL is set): writes. Points 1 and 2 also hold for the two files split from this one to
 * keep each under the pool's per-file wall clock: test/enforced-member-receipts.serial.test.ts (receipts, --source,
 * mentions) and test/enforced-member-commit-push.serial.test.ts (git commit-push and sync on a repo brain). Reads live in
 * test/enforced-member.serial.test.ts, refusals in test/enforced-member-refusals.serial.test.ts; each file seeds its own brain.
 *
 * 1. Protects: writes refuse a page or source the member cannot read and every label change, and an allowed write lands exactly
 *    as a trusted local write (an owner-bound key reads it); write-request shows only the member's own receipts;
 *    timeline-add refuses a gbrain fence; --source reads carry the scope; entity mentions leave a hidden page out;
 *    commit-push refuses a hidden file, a label change and a policy file.
 * 2. Fails when: a write reaches a hidden page or changes a label, a mode write lands member-private, another
 *    member's receipt is distinguishable from an unknown id, or commit-push commits a refused path.
 * 3. Existing coverage: test/enforced-member.serial.test.ts (reads), test/enforced-member-writes-off.test.ts (the key).
 * 4. Real seams: src/cli.ts dispatch, local writes, MCP dispatch as an owner-bound key.
 */
import { describe, expect, test } from 'bun:test';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { enforcedMemberBrain, FIRST, MEMBER, PAGES, REMEMBER_FIRST, REMEMBER_RETRY } from './helpers/enforced-member-brain.ts';

for (const kind of testBackends()) {
  describe('enforced member mode: writes (' + kind + ', repo-less)', () => {
    const brain = enforcedMemberBrain(kind);
    const { cli, withBrain } = brain;

    test('writes refuse a hidden target and every label change', async () => {
      const page = (title: string, fm = '') => '---\ntype: note\ntitle: ' + title + '\n' + fm + '---\n# ' + title + '\n\nBody text.\n';
      const refused: Array<[string[], string, string | undefined]> = [
        [['put', PAGES.other.slug], 'put', page('Overwrite')],
        [['put', PAGES.folder.slug], 'put', page('Overwrite')],
        [['put', 'team-b/new-example'], 'put', page('New under rule')],
        [['put', 'notes/labelled-example'], 'put', page('Labelled', 'readable_by: [alice-example]\n')],
        [['put', 'notes/private-new-example'], 'put', page('Private new', 'visibility: private\n')],
        [['put', PAGES.open.slug], 'put', page('Open example plan', 'visibility: private\n')],
        [['link', PAGES.open.slug, PAGES.other.slug], 'link', undefined],
        [['tag', PAGES.priv.slug, 'x'], 'tag', undefined],
        [['remember', 'A fact', '--entity', PAGES.open.slug, '--provenance', 'test', '--visibility', 'private'], 'remember', undefined],
        [['remember', 'A fact', '--entity', PAGES.open.slug, '--provenance', 'test', '--facet', 'diet'], 'remember', undefined],
      ];
      for (const [args, command, stdin] of refused) {
        const r = await cli(args, { stdin });
        expect({ args: args.join(' '), exit: r.exitCode, first: r.stderr.split('\n')[0] }).toEqual({ args: args.join(' '), exit: 3, first: FIRST(MEMBER, command) });
        expect(r.stderr.toLowerCase()).not.toContain('exists');
      }
      for (const args of [['remember', 'A fact', '--provenance', 'test'], ['remember', 'A fact', '--entity', PAGES.other.slug, '--provenance', 'test'], ['remember', 'A fact', '--entity', 'Notes/Open-Example', '--provenance', 'test']]) {
        const r = await cli(args);
        const lines = r.stderr.split('\n');
        expect({ args: args.join(' '), exit: r.exitCode, first: lines[0], second: lines[1], out: r.stdout }).toEqual({ args: args.join(' '), exit: 3, first: REMEMBER_FIRST, second: REMEMBER_RETRY, out: '' });
        expect(r.stderr).toContain('Recovery: nothing was saved, so retrying with --entity is safe.');
        expect(r.stderr.toLowerCase()).not.toContain('exists');
      }
      await withBrain(async engine => {
        const rows = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE fact = 'A fact'");
        expect(rows[0]!.n).toBe(0);
      });
      const control = await cli(['get', PAGES.other.slug], { member: null });
      expect(control.stdout).toContain(PAGES.other.canary);
    }, 600_000);

    test('sources outside the member\'s scope refuse alike', async () => {
      const page = '---\ntype: note\ntitle: New example\n---\n# New example\n\nBody.\n';
      await withBrain(engine => engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('owner-notes', 'owner-notes', '{"owner_only": true}'::jsonb)`));
      for (const source of ['owner-notes', 'nosuch-example']) {
        const refused: Array<[string[], string, string | undefined]> = [
          [['put', 'notes/new-example', '--source', source], 'put', page], [['get', 'notes/new-example', '--source', source], 'get', undefined], [['sync', '--source', source, '--no-pull'], 'sync', undefined]];
        for (const [args, command, stdin] of refused) {
          const r = await cli(args, { stdin });
          expect({ args: args.join(' '), exit: r.exitCode, first: r.stderr.split('\n')[0], out: r.stdout }).toEqual({ args: args.join(' '), exit: 3, first: FIRST(MEMBER, command), out: '' });
        }
      }
      const rows = () => withBrain(engine => engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'owner-notes'"));
      const file = join(tmpdir(), `gb-enforced-long-${process.pid}.md`);
      writeFileSync(file, page + 'Harbor ledger line.\n'.repeat(1_300_000));
      try {
        for (const args of [['put', 'notes/long-example', '--source', 'owner-notes', '--file', file], ['put', 'notes/long-example', '--file', file]]) {
          const r = await cli(args);
          expect({ args: args.slice(0, 4).join(' '), exit: r.exitCode, first: r.stderr.split('\n')[0], out: r.stdout }).toEqual({ args: args.slice(0, 4).join(' '), exit: 3, first: FIRST(MEMBER, 'put'), out: '' });
        }
      } finally { rmSync(file); }
      expect(await withBrain(engine => engine.executeRaw("SELECT slug FROM pages WHERE slug = 'notes/long-example'"))).toEqual([]);
      expect(await rows()).toEqual([]);
      const control = await cli(['put', 'notes/new-example', '--source', 'owner-notes'], { member: null, stdin: page });
      expect({ exit: control.exitCode, rows: (await rows()).map(r => r.slug) }).toEqual({ exit: 0, rows: ['notes/new-example'] });
    }, 300_000);

    test('an allowed write lands as a trusted local write, readable by an owner-bound key', async () => {
      const put = await cli(['put', 'notes/alice-example-draft'], { stdin: '---\ntype: note\ntitle: Alice draft\n---\n# Alice draft\n\nDraft canaryemdraft.\n' });
      expect({ exit: put.exitCode, err: put.exitCode === 0 ? '' : put.stderr }).toEqual({ exit: 0, err: '' });
      const remember = await cli(['remember', 'Harbor ledger fact canaryemremember', '--entity', PAGES.open.slug, '--provenance', 'test turn']);
      expect({ exit: remember.exitCode, err: remember.exitCode === 0 ? '' : remember.stderr }).toEqual({ exit: 0, err: '' });
      await withBrain(async engine => {
        const [row] = await engine.executeRaw<{ frontmatter: unknown }>("SELECT frontmatter FROM pages WHERE slug = 'notes/alice-example-draft'");
        const fm = (typeof row!.frontmatter === 'string' ? JSON.parse(row!.frontmatter) : row!.frontmatter) as Record<string, unknown>;
        expect(fm.readable_by).toBeUndefined();
        expect(fm.visibility).toBeUndefined();
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        const auth = await provider.verifyAccessToken(brain.ownerToken) as unknown as AuthInfo;
        const call = async (op: string, params: Record<string, unknown>) => (await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] })).content.map(c => c.text).join('\n');
        expect(await call('get_page', { slug: 'notes/alice-example-draft' })).toContain('canaryemdraft');
        expect(await call('recall', { entity: PAGES.open.slug })).toContain('canaryemremember');
      });
    }, 300_000);

    test('timeline-add refuses a gbrain fence in its summary, detail or source', async () => {
      const takes = '<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | Injected take canaryemtake | take | owner-example | 0.9 | 2026-01 | test |\n<!--- gbrain:takes:end -->';
      const facts = '<!-- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Injected canaryeminj | fact | 0.9 | private | high | 2026-01-05 |  | x |  |\n<!-- gbrain:facts:end -->';
      for (const args of [
        ['timeline-add', PAGES.open.slug, '2026-01-03', 'Event summary', '--detail', '\n' + takes + '\n'],
        ['timeline-add', PAGES.open.slug, '2026-01-04', 'Event two', '--detail', '\n' + facts + '\n'],
        ['timeline-add', PAGES.open.slug, '2026-01-05', 'Event three <!--- gbrain:takes:begin -->'],
        ['timeline-add', PAGES.open.slug, '2026-01-06', 'Event four', '--source', '<!---gbrain:facts:end -->'],
      ]) {
        const r = await cli(args);
        expect({ date: args[2], exit: r.exitCode, first: r.stderr.split('\n')[0] }).toEqual({ date: args[2], exit: 3, first: FIRST(MEMBER, 'timeline-add') });
      }
      const plain = await cli(['timeline-add', PAGES.open.slug, '2026-01-07', 'A plain event']);
      expect({ exit: plain.exitCode, err: plain.exitCode === 0 ? '' : plain.stderr }).toEqual({ exit: 0, err: '' });
      await withBrain(async engine => {
        const t = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM takes WHERE claim LIKE '%canaryemtake%'");
        const f = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE fact LIKE '%canaryeminj%'");
        const e = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM timeline_entries WHERE summary LIKE 'Event%'");
        expect({ takes: t[0]!.n, facts: f[0]!.n, entries: e[0]!.n }).toEqual({ takes: 0, facts: 0, entries: 0 });
      });
    }, 300_000);
  });
}
