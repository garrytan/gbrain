/**
 * A file that comes in without most of its Timeline still counts, and the owner is told: the sync says once which page,
 * how many entries went and the command that brings the page back; the doctor says it while the Timeline is that short.
 * That command is run here. A local put_page that drops entries answers with the same command. An ordinary edit says nothing.
 *
 * Real seams: performSync on a Git checkout and on a plain folder, the operations, the doctor check, the purge of old
 * checkpoints; PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timelineCutEntry } from '../src/commands/doctor/checks/timeline-cut.ts';
import type { Check } from '../src/commands/doctor.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Row = Record<string, any>;
const SLUG = 'companies/acme-example', OTHER = 'companies/widget-co';
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
const entry = (n: number, year = 2024) => `- **${year}-${String(1 + Math.floor(n / 28)).padStart(2, '0')}-${String(1 + n % 28).padStart(2, '0')}** | Meeting ${n} with the team.`;
const page = (entries: number, year = 2024, text = 'Acme makes bolts.') => `---\ntype: company\ntitle: Acme Example\n---\n\n${text}\n\n## Timeline\n\n${Array.from({ length: entries }, (_, n) => entry(n, year)).join('\n')}\n`;
const file = (root: string, slug = SLUG) => join(root, `${slug}.md`);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
  const sync = async (engine: BrainEngine, root: string) => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-timeline-cut-'));
    try {
      return await withEnv({ GBRAIN_SYNC_FAILURES_DIR: home }, () => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
    } finally { rmSync(home, { recursive: true, force: true }); }
  };
  const told = (result: Awaited<ReturnType<typeof sync>>) => (result.reason_notices ?? []).filter(notice => notice.code === 'timeline_cut_by_file');
  const rows = async (engine: BrainEngine, slug = SLUG) => Number((await engine.executeRaw<Row>("SELECT count(*) AS n FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1", [slug]))[0]!.n);
  const doctor = async (engine: BrainEngine) => (await timelineCutEntry.run({ engine, sourceIds: null } as never) as Check[])[0]!;
  const call = async (engine: BrainEngine, tool: string, params: Row) => {
    const answer = await dispatchToolCall(engine, tool, params, { remote: false, sourceId: 'default' } as never);
    const text = (answer.content[0] as { text: string }).text;
    if (answer.isError) throw new Error(text);
    return JSON.parse(text) as Row;
  };
  /** Runs the printed `gbrain revert <page> <version> --source-id <source> --expected-revision <revision>`. */
  const runRevert = (engine: BrainEngine, argv: readonly string[]) => {
    expect([argv[0], argv[1], argv[4], argv[6]]).toEqual(['gbrain', 'revert', '--source-id', '--expected-revision']);
    return call(engine, 'revert_version', { slug: argv[2], version_id: Number(argv[3]), source_id: argv[5], expected_revision: argv[7] });
  };
  const brain = (entries: number, repository: boolean, body: (engine: BrainEngine, root: string, change: (content: string, message: string) => Promise<Awaited<ReturnType<typeof sync>>>, ctx: OperationContext) => Promise<void>) => managedBrain(async ({ engine, root, ctx }) => {
    await sync(engine, root);
    expect(await rows(engine)).toBe(entries);
    await body(engine, root, async (content, message) => {
      writeFileSync(file(root), content);
      if (repository) commit(root, message);
      return sync(engine, root);
    }, ctx);
  }, { ...(databaseUrl ? { databaseUrl } : {}), setup: ({ root }) => {
    mkdirSync(join(root, 'companies'), { recursive: true });
    writeFileSync(file(root), page(entries)); writeFileSync(file(root, OTHER), '---\ntype: company\ntitle: Widget Co\n---\n\nWidget Co buys bolts.\n');
    if (repository) { git(root, 'init', '-q'); commit(root, 'pages'); }
  } });

  describe(`a file that lost most of its Timeline (${backend})`, () => {
    for (const repository of [true, false]) {
      test(`${repository ? 'a Git checkout' : 'a plain folder'}: the sync says it once, the doctor until it is made good, and the command brings the page back`, () => brain(40, repository, async (engine, root, change) => {
        const notices = told(await change(page(6), 'a cut file'));
        expect(await rows(engine)).toBe(6);
        expect(notices).toHaveLength(1);
        expect(notices[0]!.why).toContain(`${SLUG} (34 of 40 entries gone)`);
        expect(notices[0]!.why).toContain(`gbrain revert ${SLUG} `);
        const found = await doctor(engine);
        expect([found.status, found.details!.count]).toEqual(['warn', 1]);

        const later = told(await change(page(6, 2024, 'Acme makes bolts and nuts.'), 'an ordinary edit'));
        expect(later).toEqual([]);
        const fix = (await doctor(engine)).fix as { argv: string[] };
        await runRevert(engine, fix.argv);
        expect(await rows(engine)).toBe(40);
        if (repository) await settleManagedGitEffects(engine);
        expect(readFileSync(file(root), 'utf8')).toContain('Meeting 39 with the team.');
        expect((await doctor(engine)).status).toBe('ok');
        expect(told(await sync(engine, root))).toEqual([]);
        expect(await rows(engine)).toBe(40);
      }), 180_000);
    }

    test('a read-only mirror: the notice says to put the file back, and the page follows its file again', () => brain(40, true, async (engine, _root, change) => {
      await engine.executeRaw(`UPDATE sources SET config = config || '{"mirror_read_only": true}'::jsonb WHERE id = 'default'`);
      const [notice] = told(await change(page(6), 'a cut file'));
      const found = await doctor(engine);
      for (const text of [notice!.why, found.message]) {
        expect(text).not.toContain('gbrain revert');
        expect(text).toContain(`put the file of ${SLUG} from before back`);
      }
      expect(notice!.fix!.argv!.slice(0, 2)).toEqual(['gbrain', 'history']);
      await change(page(40), 'the file from before');
      expect(await rows(engine)).toBe(40);
      await change(page(41), 'the next edit');
      expect(await rows(engine)).toBe(41);
      expect((await doctor(engine)).status).toBe('ok');
    }), 180_000);

    test('ordinary edits say nothing: a third of the entries removed, nine of twelve removed, every date corrected', () => brain(30, true, async (engine, _root, change) => {
      expect(told(await change(page(20), 'ten of thirty removed'))).toEqual([]);
      expect(told(await change(page(12), 'eight more'))).toEqual([]);
      expect(told(await change(page(3), 'nine of twelve'))).toEqual([]);
      expect(told(await change(page(30), 'all back'))).toEqual([]);
      expect(told(await change(page(30, 2025), 'every date corrected'))).toEqual([]);
      expect(await rows(engine)).toBe(30);
      expect((await doctor(engine)).status).toBe('ok');
    }), 180_000);

    test('cut twice: the command still brings back the page from before the first cut', () => brain(60, true, async (engine, _root, change) => {
      expect(told(await change(page(25), 'cut'))[0]!.why).toContain('35 of 60 entries gone');
      const again = told(await change(page(2), 'cut again'));
      expect(again[0]!.why).toContain('58 of 60 entries gone');
      await runRevert(engine, again[0]!.fix!.argv!);
      expect(await rows(engine)).toBe(60);
    }), 180_000);

    test('deleted and then back without most of it: the command brings the page back and does not delete it again', () => brain(40, true, async (engine, root, change) => {
      rmSync(file(root)); commit(root, 'deleted'); await sync(engine, root);
      expect((await engine.executeRaw<Row>('SELECT deleted_at IS NOT NULL AS gone FROM pages WHERE slug = $1', [SLUG]))[0]!.gone).toBe(true);
      const [notice] = told(await change(page(6), 'back, cut short'));
      expect(notice!.why).toContain(`${SLUG} (34 of 40 entries gone)`);
      await runRevert(engine, notice!.fix!.argv!);
      expect((await engine.executeRaw<Row>('SELECT deleted_at IS NOT NULL AS gone FROM pages WHERE slug = $1', [SLUG]))[0]!.gone).toBe(false);
      expect(await rows(engine)).toBe(40);
      await settleManagedGitEffects(engine);
      expect(readFileSync(file(root), 'utf8')).toContain('Meeting 39 with the team.');
    }), 180_000);

    test('a page too large for revert: the notice says to put the file back, and names no command that is refused', () => brain(40, true, async (engine, _root, change) => {
      const big = Array.from({ length: 30_000 }, (_, n) => `Line ${n}: Acme makes bolts of size ${n} for the widget line.`).join('\n\n');
      await change(page(40, 2024, big), 'grown');
      const [notice] = told(await change(page(6, 2024, big), 'a cut file'));
      const found = await doctor(engine);
      for (const text of [notice!.why, found.message]) {
        expect(text).toContain(`${SLUG} (34 of 40 entries gone)`);
        expect(text).not.toContain('gbrain revert');
        expect(text).toContain(`put the file of ${SLUG} from before back`);
      }
      expect([notice!.fix!.argv!.slice(0, 2), (found.fix as { argv: string[] }).argv.slice(0, 2)]).toEqual([['gbrain', 'history'], ['gbrain', 'history']]);
      await change(page(40, 2024, big), 'the file from before');
      expect(await rows(engine)).toBe(40);
      expect((await doctor(engine)).status).toBe('ok');
    }), 180_000);

    test('the cleanup of old checkpoints keeps it for 30 days', () => brain(40, true, async (engine, _root, change) => {
      await change(page(6), 'a cut file');
      const age = (days: number) => engine.executeRaw(`UPDATE op_checkpoints SET updated_at = now() - interval '${days} days' WHERE op = 'timeline-cut'`);
      await age(20); await purgeStaleCheckpoints(engine, 7);
      expect((await doctor(engine)).status).toBe('warn');
      await age(31);
      expect((await doctor(engine)).status).toBe('ok');
      await purgeStaleCheckpoints(engine, 7);
      expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op = 'timeline-cut'")).toEqual([]);
    }), 180_000);

    test('a local put_page that drops entries answers with the command that brings them back, also over a deleted page', () => brain(1, true, async (engine, _root, _change, ctx) => {
      const put = (content: string, expected_revision?: string) => operationsByName.put_page!.handler(ctx, { slug: 'companies/fund-a', content, ...(expected_revision ? { expected_revision } : {}) }) as Promise<Row>;
      const saved = await put(page(6), (await put(page(40))).revision);
      expect(saved.timeline_rows_removed.count).toBe(34);
      const { command, mcp } = saved.timeline_rows_removed.bring_back;
      expect([mcp.tool, mcp.arguments.expected_revision]).toEqual(['revert_version', saved.revision]);
      await runRevert(engine, command.split(' '));
      expect(await rows(engine, 'companies/fund-a')).toBe(40);
      const [{ revision }] = await engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE slug = 'companies/fund-a'") as [{ revision: string }];
      const gone = await call(engine, 'delete_page', { slug: 'companies/fund-a', expected_revision: revision });
      const anew = await put(page(6), gone.revision);
      await runRevert(engine, anew.timeline_rows_removed.bring_back.command.split(' '));
      expect(await engine.executeRaw("SELECT deleted_at FROM pages WHERE slug = 'companies/fund-a'")).toEqual([{ deleted_at: null }]);
      expect(await rows(engine, 'companies/fund-a')).toBe(40);
    }), 180_000);
  });
}
