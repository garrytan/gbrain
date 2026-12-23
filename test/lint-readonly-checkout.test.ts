/**
 * #13794: lint only reports in a checkout gbrain never writes.
 *
 * gbrain pulls a clone it made (`sources add --url`) and a read-only mirror
 * (`mirror_read_only`) with `git pull --ff-only`, which refuses once a file
 * upstream edited has a local change. The nightly lint repaired such files.
 *
 * Protects: on an unmanaged brain the cycle's lint phase and the lint and
 * lint-fix jobs leave the files of both kinds of checkout as they are, report
 * the findings and say why, and the next pull goes through; an ordinary
 * checkout is still repaired. On PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseLint } from '../src/core/cycle.ts';
import { makeLintHandler } from '../src/core/minions/handlers/lint.ts';
import { makeLintFixHandler } from '../src/core/minions/handlers/lint-fix.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const PAGE = '---\ntitle: Widget\ntype: concept\ncreated: 2026-01-02\n---\nOf course. Here is a detailed brain page for Widget.\n\n# Widget\n\nContent that stays.\n';
const dir = mkdtempSync(join(tmpdir(), 'gbrain-lint-readonly-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

beforeAll(async () => {
  const pglite = new PGLiteEngine();
  await pglite.connect({ database_path: join(dir, 'db') });
  await pglite.initSchema();
  engines.push(pglite);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  for (const engine of engines) await engine.disconnect();
  await closePostgres?.();
  rmSync(dir, { recursive: true, force: true });
});

/** An upstream repository with one page that has a fixable finding, and a checkout of it registered with `config`. */
async function checkout(engine: BrainEngine, config: Record<string, unknown>) {
  const id = `lint-${randomUUID().slice(0, 8)}`;
  const upstream = join(dir, `${id}-upstream`), root = join(dir, id);
  execFileSync('git', ['init', '-q', '-b', 'main', upstream]);
  writeFileSync(join(upstream, 'widget.md'), PAGE);
  git(upstream, 'add', 'widget.md');
  git(upstream, 'commit', '-q', '-m', 'page');
  execFileSync('git', ['clone', '-q', upstream, root]);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, root, JSON.stringify(config)]);
  const file = join(root, 'widget.md');
  return { id, root, file, read: () => readFileSync(file, 'utf8'),
    pullUpstreamEdit() {
      writeFileSync(join(upstream, 'widget.md'), PAGE.replace('Content that stays.', 'Content upstream changed.'));
      git(upstream, 'commit', '-q', '-am', 'edit');
      git(root, 'pull', '-q', '--ff-only');
    } };
}

const job = (data: Record<string, unknown>) => ({ data, signal: undefined }) as never;
const KINDS = [['url_clone', { url_clone: true }], ['mirror_read_only', { mirror_read_only: true }]] as const;

describe('lint in a checkout gbrain never writes', () => {
  for (const [kind, config] of KINDS) {
    test(`${kind}: the cycle's lint phase reports, writes nothing, and the next pull goes through`, async () => {
      for (const engine of engines) {
        const c = await checkout(engine, config);
        const phase = await runPhaseLint(c.root, false, engine, undefined, c.id);
        expect(c.read()).toBe(PAGE);
        expect(phase.status).toBe('warn');
        expect(phase.summary).toContain('report-only');
        expect(phase.summary).toContain(kind);
        expect(phase.details).toMatchObject({ issues: 1, fixed: 0, write_path: 'none', read_only: kind });
        c.pullUpstreamEdit();
        expect(c.read()).toContain('Content upstream changed.');
      }
    }, 60_000);

    test(`${kind}: the lint-fix and lint jobs report and write nothing, with and without a source id, for a file too`, async () => {
      for (const engine of engines) {
        const c = await checkout(engine, config);
        for (const data of [{ dir: c.root, sourceId: c.id }, { dir: c.root }, { dir: c.file }]) {
          for (const run of [makeLintFixHandler(engine)(job(data)), makeLintHandler(engine)(job({ ...data, fix: true }))]) {
            expect(await run).toMatchObject({ total_issues: 1, total_fixable: 1, total_fixed: 0, write_path: 'none', read_only: kind });
          }
        }
        expect(c.read()).toBe(PAGE);
      }
    }, 60_000);
  }

  test('an ordinary checkout is still repaired by the phase and the job', async () => {
    for (const engine of engines) {
      const a = await checkout(engine, {});
      const phase = await runPhaseLint(a.root, false, engine, undefined, a.id);
      expect(phase.details).toMatchObject({ fixed: 1, write_path: 'filesystem' });
      expect(phase.details).not.toHaveProperty('read_only');
      expect(a.read()).not.toContain('Of course');
      const b = await checkout(engine, {});
      expect(await makeLintFixHandler(engine)(job({ dir: b.root, sourceId: b.id }))).toMatchObject({ total_fixed: 1, write_path: 'filesystem' });
      expect(b.read()).not.toContain('Of course');
    }
  }, 60_000);
});
