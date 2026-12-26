/**
 * GST-2476 G2: enforced member mode (GBRAIN_ENFORCED_MEMBER) as real CLI subprocesses against a repo-less brain on
 * disk (PGLite, and Postgres when DATABASE_URL is set): write receipts, --source reads and entity mentions. Split from
 * test/enforced-member-writes.serial.test.ts to keep each serial file well under the pool's per-file wall clock; each
 * file seeds its own brain (test/helpers/enforced-member-brain.ts).
 *
 * 1. Protects: write-request shows only the member's own receipts; --source reads carry the scope; entity mentions leave
 *    a hidden page out.
 * 2. Fails when: another member's receipt or source is distinguishable from an unknown one, or a mention names a hidden page.
 * 3. Existing coverage: test/enforced-member.serial.test.ts (reads), test/enforced-member-writes.serial.test.ts (writes).
 * 4. Real seams: src/cli.ts dispatch, local reads and writes.
 */
import { describe, expect, test } from 'bun:test';
import { importFromContent } from '../src/core/import-file.ts';
import { testBackends } from './helpers/test-backends.ts';
import { enforcedMemberBrain } from './helpers/enforced-member-brain.ts';

for (const kind of testBackends()) {
  describe('enforced member mode: receipts, sources and mentions (' + kind + ', repo-less)', () => {
    const { cli, withBrain } = enforcedMemberBrain(kind);

    test("write-request reads the member's own receipts; any other id answers exactly as an unknown one", async () => {
      const body = '---\ntype: note\ntitle: Receipt example\n---\n# Receipt example\n\nBody.\n';
      const own = await cli(['put', 'notes/alice-example-receipt', '--json'], { stdin: body });
      expect(own.exitCode).toBe(0);
      const ownId = JSON.parse(own.stdout).request_id as string;
      const other = await cli(['put', 'notes/owner-example-receipt', '--json'], { member: null, stdin: body });
      const otherId = JSON.parse(other.stdout).request_id as string;
      expect({ ownId: typeof ownId, otherId: typeof otherId, same: ownId === otherId }).toEqual({ ownId: 'string', otherId: 'string', same: false });
      expect((await cli(['write-request', otherId], { member: null })).exitCode).toBe(0);
      for (const json of [false, true]) {
        const flag = json ? ['--json'] : [];
        const mine = await cli(['write-request', ownId, ...flag]);
        expect({ json, exit: mine.exitCode, id: mine.stdout.includes(ownId) }).toEqual({ json, exit: 0, id: true });
        const unknown = await cli(['write-request', crypto.randomUUID(), ...flag]);
        expect(unknown.exitCode).not.toBe(0);
        for (const id of [otherId, otherId.toUpperCase(), 'not-a-request-id']) {
          const r = await cli(['write-request', id, ...flag]);
          expect({ json, id, exit: r.exitCode, out: r.stdout, err: r.stderr }).toEqual({ json, id, exit: unknown.exitCode, out: unknown.stdout, err: unknown.stderr });
          expect((r.stdout + r.stderr).toLowerCase()).not.toContain('exists');
          expect(r.stdout + r.stderr).not.toContain('owner-example-receipt');
        }
      }
    }, 300_000);

    test('--source on a read carries the scope like a remote credential; an unknown source refuses like a hidden one', async () => {
      await withBrain(async engine => {
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-src', 'team-src') ON CONFLICT DO NOTHING");
        await importFromContent(engine, 'notes/team-src-page', '---\ntype: note\ntitle: Team source page\n---\n# Team source page\n\nHarbor team body canaryemteamsrc.\n', { sourceId: 'team-src', noEmbed: true });
      });
      for (const args of [['get', 'notes/team-src-page', '--source', 'team-src'], ['list', '--source', 'team-src', '--json'], ['search', 'harbor team', '--source', 'team-src', '--json']]) {
        const r = await cli(args);
        expect({ args: args[0], exit: r.exitCode, seen: /team-src-page|canaryemteamsrc/.test(r.stdout), nudge: /sole non-default|routing to source/.test(r.stderr) })
          .toEqual({ args: args[0], exit: 0, seen: true, nudge: false });
      }
      const hidden = await cli(['get', 'notes/never-written-example', '--source', 'bob-dm']);
      for (const args of [['get', 'notes/never-written-example', '--source', 'nosuch-example'], ['get', 'notes/never-written-example', '--source-id', 'nosuch-example']]) {
        const r = await cli(args);
        expect({ args: args.join(' '), exit: r.exitCode, err: r.stderr, out: r.stdout }).toEqual({ args: args.join(' '), exit: hidden.exitCode, err: hidden.stderr, out: hidden.stdout });
      }
      expect(hidden.exitCode).toBe(3);
    }, 300_000);

    test("entity text_mentions lists a visible page that names the entity and leaves a hidden one out", async () => {
      const page = (slug: string, type: string, title: string, fm: string, body: string) =>
        '---\ntype: ' + type + '\ntitle: ' + JSON.stringify(title) + '\n' + fm + '---\n# ' + title + '\n\n' + body + '\n';
      await withBrain(async engine => {
        await importFromContent(engine, 'people/carol-example', page('people/carol-example', 'person', 'Carol Example', '', 'A person page.'), { sourceId: 'default', noEmbed: true });
        await importFromContent(engine, 'notes/bob-carol-memo', page('notes/bob-carol-memo', 'note', 'Bob memo canaryemtmhidden', 'readable_by: [bob-example]\n', 'Met Carol Example about the canaryemtmhidden plan.'), { sourceId: 'default', noEmbed: true });
        await importFromContent(engine, 'notes/open-carol-memo', page('notes/open-carol-memo', 'note', 'Open memo canaryemtmopen', '', 'Met Carol Example about the open plan.'), { sourceId: 'default', noEmbed: true });
      });
      const marks = ['notes/bob-carol-memo', 'Bob memo canaryemtmhidden', 'canaryemtmhidden'];
      const trusted = JSON.parse((await cli(['entity', 'Carol Example', '--json'], { member: null })).stdout);
      expect({ control: trusted.card?.text_mentions?.pages?.map((x: { slug: string }) => x.slug).sort() }).toEqual({ control: ['notes/bob-carol-memo', 'notes/open-carol-memo'] });
      const r = await cli(['entity', 'Carol Example', '--json']);
      const tm = JSON.parse(r.stdout).card?.text_mentions;
      expect({ exit: r.exitCode, slugs: tm?.pages?.map((x: { slug: string }) => x.slug), total: tm?.total, leaks: marks.filter(m => (r.stdout + r.stderr).includes(m)) })
        .toEqual({ exit: 0, slugs: ['notes/open-carol-memo'], total: 1, leaks: [] });
      const human = await cli(['entity', 'Carol Example']);
      expect({ exit: human.exitCode, open: human.stdout.includes('notes/open-carol-memo'), count: /text of 1 other page/.test(human.stdout), leaks: marks.filter(m => (human.stdout + human.stderr).includes(m)) })
        .toEqual({ exit: 0, open: true, count: true, leaks: [] });
    }, 300_000);
  });
}
