/**
 * Two folds move a page's Facts rows onto another page and retire the page: the dream cycle's phantom redirect and a
 * classic sync rename onto a slug a live page holds. On a classic brain every fact extract_facts reads from a Facts
 * table carries a derivation edge to that page; the fold must move the edge, or the retention purge of the retired
 * page strips the moved facts from the surviving page's file and tombstones them (#12022).
 * Guard: a fact derived from a page that is purged is still scrubbed.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runCycle } from '../src/core/cycle.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore' });
const commit = (cwd: string, msg: string) => { git(cwd, 'add', '-A'); git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg); };
const fence = (who: string) => ['## Facts', '', '<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  `| 1 | ${who} speaks Russian and Portuguese | fact | 1.0 | world | medium | 2026-01-01 |  | notes |  |`,
  `| 2 | ${who} prefers tea over coffee | preference | 0.9 | world | low | 2026-01-01 |  | notes |  |`,
  '<!--- gbrain:facts:end -->'].join('\n');

let engine: PGLiteEngine;
let home: string;
beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-fold-purge-')));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

async function source(sourceId: string, files: Record<string, string>) {
  const repo = mkdtempSync(join(home, 'repo-'));
  git(repo, 'init', '-q');
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); }
  commit(repo, 'notes');
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [sourceId, repo]);
  const inHome = <T,>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, fn);
  return {
    repo,
    sync: () => inHome(() => performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1 } as never)) as Promise<{ renamed?: number }>,
    extractFacts: () => inHome(() => runCycle(engine, { brainDir: repo, phases: ['extract_facts'], sourceId } as never)),
    purgeAfterRetention: async () => {
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE source_id = $1 AND deleted_at IS NOT NULL`, [sourceId]);
      await inHome(() => runCycle(engine, { brainDir: repo, phases: ['purge'] } as never));
    },
    active: async (slug: string) => (await engine.executeRaw<{ fact: string }>(
      `SELECT fact FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL ORDER BY fact`, [sourceId, slug])).map(r => r.fact),
    fileRows: (slug: string) => existsSync(join(repo, `${slug}.md`)) ? readFileSync(join(repo, `${slug}.md`), 'utf8').split('\n').filter(l => /^\| \d+ \|/.test(l)).length : -1,
    tombstones: async () => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM fact_purges WHERE source_id = $1`, [sourceId]))[0]!.n,
  };
}

test('the facts the phantom redirect folded into the person page survive the purge of the stub', async () => {
  const s = await source('fold-phantom', { 'dmitri.md': `---\ntitle: Dmitri\ntype: person\n---\n# Dmitri\n\n${fence('Dmitri')}\n` });
  await s.sync();
  await s.extractFacts();
  expect(await s.active('dmitri')).toEqual(['Dmitri prefers tea over coffee', 'Dmitri speaks Russian and Portuguese']);
  mkdirSync(join(s.repo, 'people'), { recursive: true });
  writeFileSync(join(s.repo, 'people', 'dmitri-example.md'), '---\ntitle: Dmitri Example\ntype: person\n---\n# Dmitri Example\n\nRuns procurement at Acme.\n');
  commit(s.repo, 'person page');
  await s.sync();
  await s.extractFacts();
  expect(existsSync(join(s.repo, 'dmitri.md'))).toBe(false);
  expect(await s.active('people/dmitri-example')).toEqual(['Dmitri prefers tea over coffee', 'Dmitri speaks Russian and Portuguese']);
  expect(s.fileRows('people/dmitri-example')).toBe(2);

  await s.purgeAfterRetention();
  await s.extractFacts();
  await s.sync();
  expect(await s.active('people/dmitri-example')).toEqual(['Dmitri prefers tea over coffee', 'Dmitri speaks Russian and Portuguese']);
  expect(s.fileRows('people/dmitri-example')).toBe(2);
  expect(await s.tombstones()).toBe(0);
}, 240_000);

test('the facts a sync rename onto a live slug carried survive the purge of the retired row', async () => {
  const s = await source('fold-rename', { 'people/robert-example.md': `---\ntitle: Robert Example\ntype: person\n---\nRobert runs the Lisbon office.\n\n${fence('Robert')}\n` });
  await s.sync();
  await s.extractFacts();
  await importFromContent(engine, 'people/bob-example', '---\ntitle: Bob Example\ntype: person\n---\nStub.\n', { sourceId: 'fold-rename', noEmbed: true });
  git(s.repo, 'mv', 'people/robert-example.md', 'people/bob-example.md'); commit(s.repo, 'robert is bob');
  expect((await s.sync()).renamed).toBe(1);
  await s.extractFacts();
  expect(await s.active('people/bob-example')).toEqual(['Robert prefers tea over coffee', 'Robert speaks Russian and Portuguese']);
  expect(s.fileRows('people/bob-example')).toBe(2);

  await s.purgeAfterRetention();
  await s.extractFacts();
  await s.sync();
  expect(await s.active('people/bob-example')).toEqual(['Robert prefers tea over coffee', 'Robert speaks Russian and Portuguese']);
  expect(s.fileRows('people/bob-example')).toBe(2);
  expect(await s.tombstones()).toBe(0);
}, 240_000);

test('guard (#12022): a fact derived from a page is still scrubbed when that page is purged', async () => {
  const sourceId = 'fold-guard';
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [sourceId]);
  await engine.putPage('meetings/q4-review', { type: 'meeting', title: 'Q4 Review', compiled_truth: '# Q4 Review\n\nNotes.', timeline: '', frontmatter: {} }, { sourceId });
  await engine.putPage('companies/acme-example', { type: 'company', title: 'Acme Example', timeline: '', frontmatter: {},
    compiled_truth: `# Acme Example\n\n${fence('Acme')}` }, { sourceId });
  await runExtractFacts(engine, { sourceId, slugs: ['companies/acme-example'], deferEmbedding: true } as never);
  const [derived] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 AND fact = 'Acme speaks Russian and Portuguese'`, [sourceId]);
  const [meeting] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/q4-review'`, [sourceId]);
  await recordDerivationInputs(engine as never, { table: 'facts', id: Number(derived!.id), sourceId }, [{ table: 'pages', id: Number(meeting!.id) }]);
  await engine.softDeletePage('meetings/q4-review', { sourceId });
  await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE source_id = $1 AND deleted_at IS NOT NULL`, [sourceId]);
  await withEnv({ GBRAIN_HOME: home }, () => runCycle(engine, { phases: ['purge'] } as never));
  const left = await engine.executeRaw<{ fact: string }>(`SELECT fact FROM facts WHERE source_id = $1 AND source_markdown_slug = 'companies/acme-example' AND expired_at IS NULL`, [sourceId]);
  expect(left.map(r => r.fact)).toEqual(['Acme prefers tea over coffee']);
  const [tomb] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM fact_purges WHERE source_id = $1`, [sourceId]);
  expect(tomb!.n).toBe(1);
}, 240_000);
