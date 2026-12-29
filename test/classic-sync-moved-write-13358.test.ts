/**
 * #13358: on a brain where the classic sync runs (`gbrain init --db-only` with a connected folder), a note gbrain wrote since
 * the last sync, committed and then moved, is the same note: its page moves with it, raw data and all, also under --full.
 *
 * PGLite only: on Postgres gbrain writes no files into a folder it doesn't manage. No embeddings.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const note = (title: string, text: string) => `---\ntitle: ${title}\ntype: note\n---\n${text}\n`;
const HIRING = note('Hiring', 'Two engineers by June, one of them in Lisbon.');
const LAUNCH = 'The launch is in May. The banner is blue, the hall is booked and the speakers are confirmed.';

describe('classic sync, a note gbrain wrote and a commit held, moved before the next sync', () => {
  const brain = (run: (b: { root: string; commit: () => void; move: (edit?: string) => void; sync: (full?: boolean) => Promise<string>; pages: () => Promise<Record<string, [number, number]>> }) => Promise<void>) => async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-classic-move-')), root = join(home, 'notes');
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
    const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };
    mkdirSync(join(root, 'projects'), { recursive: true });
    writeFileSync(join(root, 'plan.md'), note('Plan', 'A plan.'));
    git('init', '-q'); commit();
    const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, async () => {
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        await engine.setConfig('sync.repo_path', root);
        const sync = async (full = false) => (await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, full })).status;
        const call = (name: string, params: object) => operationsByName[name]!.handler({ engine, config: { engine: 'pglite' }, logger: console, dryRun: false, remote: false, sourceId: 'default' } as never, params as never);
        await sync();
        await call('put_page', { slug: 'inbox/idea', content: note('Idea', LAUNCH), request_id: randomUUID() });
        await call('put_raw_data', { slug: 'inbox/idea', source: 'example', data: { stage: 'signed' } });
        commit();
        await run({ root, commit, sync,
          move: edit => { renameSync(join(root, 'inbox/idea.md'), join(root, 'projects/idea.md')); if (edit) appendFileSync(join(root, 'projects/idea.md'), edit); commit(); },
          pages: async () => Object.fromEntries((await engine.executeRaw<{ slug: string; id: number; raw: number }>(`SELECT slug, id::int AS id, (SELECT count(*)::int FROM raw_data r WHERE r.page_id=p.id) AS raw
            FROM pages p WHERE source_id='default' AND deleted_at IS NULL ORDER BY slug`)).map(page => [page.slug, [page.id, page.raw]])) });
      });
    } finally { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); }
  };

  for (const full of [false, true]) for (const [how, edit] of [['as it is', undefined], ['with an edit', '\nOwner: Alice.\n']] as const) {
    test(`its page and raw data move with it, ${how}${full ? ', under --full' : ''}`, brain(async b => {
      const { 'inbox/idea': idea, plan } = await b.pages();
      expect(idea![1]).toBe(1);
      b.move(edit);
      await b.sync(full);
      expect(await b.pages()).toEqual({ plan: plan!, 'projects/idea': idea! });
      expect(await b.sync()).toBe('up_to_date');
    }), 120_000);
  }

  /** What the user does instead, the page the raw data then belongs to, and the pages that must have none. */
  const reused: Array<[string, (b: { root: string; commit: () => void; move: () => void }) => void, string[]]> = [
    ['its old file is back in a later commit', b => { b.move(); copyFileSync(join(b.root, 'projects/idea.md'), join(b.root, 'inbox/idea.md')); b.commit(); }, ['projects/idea']],
    ['another note had the name after it and moved too', b => {
      b.move(); writeFileSync(join(b.root, 'inbox/idea.md'), HIRING); b.commit();
      renameSync(join(b.root, 'inbox/idea.md'), join(b.root, 'projects/hiring.md')); b.commit();
    }, ['projects/idea', 'projects/hiring']],
    ['it was deleted, and another note got its name and moved', b => {
      rmSync(join(b.root, 'inbox/idea.md')); b.commit(); writeFileSync(join(b.root, 'inbox/idea.md'), HIRING); b.commit();
      renameSync(join(b.root, 'inbox/idea.md'), join(b.root, 'projects/hiring.md')); b.commit();
    }, ['projects/hiring']],
    ['another note replaced it at its new place', b => { b.move(); writeFileSync(join(b.root, 'projects/idea.md'), HIRING); b.commit(); }, ['projects/idea']],
    ['another note replaced it before the move', b => { writeFileSync(join(b.root, 'inbox/idea.md'), HIRING); b.commit(); b.move(); }, ['projects/idea']],
    ['another note replaced it there in a merge', b => {
      const git = (...args: string[]) => execFileSync('git', ['-C', b.root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
      git('branch', 'other'); b.move(); git('checkout', '-q', 'other');
      writeFileSync(join(b.root, 'plan.md'), note('Plan', 'A newer plan.')); b.commit();
      git('checkout', '-q', '-'); git('merge', '-q', '--no-commit', 'other');
      writeFileSync(join(b.root, 'projects/idea.md'), HIRING); b.commit();
    }, ['projects/idea']],
  ];
  for (const [how, change, others] of reused) test(`${how}: the page and its raw data go to no other note`, brain(async b => {
    const { 'inbox/idea': idea } = await b.pages();
    change(b);
    await b.sync();
    const after = await b.pages();
    if (after['inbox/idea']) expect(after['inbox/idea']).toEqual(idea!);
    for (const slug of others) { expect(after[slug]![0]).not.toBe(idea![0]); expect(after[slug]![1]).toBe(0); }
  }), 120_000);
});
