/**
 * A page with no date of its own is dated by its file, and `search --since` and recency ranking read that date. An
 * export gives the file its page's date, and a managed import or first sync reads the file's date, as an unmanaged
 * import does; a later edit does not move it.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExport } from '../src/commands/export.ts';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const OLD = new Date('2020-03-04T10:00:00.000Z');
const UNDATED = 'notes/undated-example';
const DATED = 'notes/dated-example';
const EXPECTED = { [DATED]: ['2021-05-06T00:00:00.000Z', 'date'], [UNDATED]: [OLD.toISOString(), 'fallback'] };

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'undated-page-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function notes(root: string): string {
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, `${UNDATED}.md`), '---\ntype: note\ntitle: Undated Example\n---\n\nAn undated note about the widget plan.\n');
  writeFileSync(join(root, `${DATED}.md`), '---\ntype: note\ntitle: Dated Example\ndate: 2021-05-06\n---\n\nA dated note about the widget plan.\n');
  for (const slug of [UNDATED, DATED]) utimesSync(join(root, `${slug}.md`), OLD, OLD);
  return root;
}

async function dates(engine: BrainEngine): Promise<Record<string, Array<string | null>>> {
  const rows = await engine.executeRaw<{ slug: string; at: Date | string; source: string | null }>(
    "SELECT slug, effective_date AS at, effective_date_source AS source FROM pages WHERE slug LIKE 'notes/%' ORDER BY slug");
  return Object.fromEntries(rows.map(row => [row.slug, [new Date(row.at).toISOString(), row.source]]));
}

for (const kind of testBackends()) {
  const databaseUrl = kind === 'postgres' ? process.env.DATABASE_URL : undefined;
  const plainBrain = async (run: (engine: BrainEngine) => Promise<void>) => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try { await run(engine); } finally { await close(); }
  };

  test(`${kind}: an undated page keeps its date through export and import`, async () => {
    const out = join(dir, 'out');
    await plainBrain(async engine => {
      await runImport(engine, [notes(join(dir, 'in')), '--no-embed']);
      expect(await dates(engine)).toEqual(EXPECTED);
      await runExport(engine, ['--dir', out]);
    });
    expect(statSync(join(out, `${UNDATED}.md`)).mtime.toISOString()).toBe(OLD.toISOString());
    expect(statSync(join(out, `${DATED}.md`)).mtime.getTime()).toBeGreaterThan(OLD.getTime());
    await plainBrain(async engine => {
      await runImport(engine, [out, '--no-embed']);
      expect(await dates(engine)).toEqual(EXPECTED);
    });
    await managedBrain(async ({ engine }) => {
      expect((await runImport(engine, [out, '--no-embed', '--json'])).errors).toBe(0);
      expect(await dates(engine)).toEqual(EXPECTED);
      appendFileSync(join(out, `${UNDATED}.md`), '\nOne more line about the widget plan.\n');
      expect((await runImport(engine, [out, '--no-embed', '--json'])).errors).toBe(0);
      expect(await dates(engine)).toEqual(EXPECTED);
    }, { databaseUrl });
  }, 180_000);

  test(`${kind}: the first sync into a managed brain dates an undated page by its file, and a later edit keeps that date`, () => managedBrain(async ({ engine, root }) => {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
    const sync = () => performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    git('init', '-q', '-b', 'main');
    notes(root);
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');
    await sync();
    expect(await dates(engine)).toEqual(EXPECTED);
    appendFileSync(join(root, `${UNDATED}.md`), '\nOne more line about the widget plan.\n');
    git('commit', '-q', '-a', '-m', 'edit');
    await sync();
    expect((await engine.getPage(UNDATED, { sourceId: 'default' }))!.compiled_truth).toContain('One more line');
    expect(await dates(engine)).toEqual(EXPECTED);
  }, { databaseUrl }), 120_000);
}
