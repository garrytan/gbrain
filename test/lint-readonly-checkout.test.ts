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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseLint } from '../src/core/cycle.ts';
import { makeLintHandler } from '../src/core/minions/handlers/lint.ts';
import { makeLintFixHandler } from '../src/core/minions/handlers/lint-fix.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const PAGE = '---\ntitle: Widget\ntype: concept\ncreated: 2026-01-02\n---\nOf course. Here is a detailed brain page for Widget.\n\n# Widget\n\nContent that stays.\n';
/** What an unattended run repairs by itself (#13987): the whole page in a fence, no preamble. */
const WRAPPED = `\`\`\`markdown\n${PAGE.replace('Of course. Here is a detailed brain page for Widget.\n\n', '')}\`\`\`\n`;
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
async function checkout(engine: BrainEngine, config: Record<string, unknown>, page = PAGE) {
  const id = `lint-${randomUUID().slice(0, 8)}`;
  const upstream = join(dir, `${id}-upstream`), root = join(dir, id);
  execFileSync('git', ['init', '-q', '-b', 'main', upstream]);
  writeFileSync(join(upstream, 'widget.md'), page);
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

  test('gbrain lint --fix on the command line: reports and says why; an ordinary checkout is repaired', async () => {
    for (const engine of engines) {
      const [database] = engine.kind === 'postgres' ? await engine.executeRaw<{ name: string }>('SELECT current_database() AS name') : [];
      const home = mkdtempSync(join(dir, 'home-'));
      const url = database && new URL(process.env.DATABASE_URL!);
      if (url) url.pathname = `/${database!.name}`;
      mkdirSync(join(home, '.gbrain'));
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(url ? { engine: 'postgres', database_url: url.toString() } : { engine: 'pglite', database_path: join(dir, 'db') }));
      const targets = [...await Promise.all(KINDS.map(([, config]) => checkout(engine, config))), await checkout(engine, {})];
      if (!url) await engine.disconnect();
      try {
        for (const [i, c] of targets.entries()) {
          for (const target of [c.file, c.root]) {
            const r = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, '../src/cli.ts'), 'lint', target, '--fix'], { cwd: home, env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_DISABLE_UPDATE_CHECK: '1' } });
            const out = r.stdout.toString();
            expect(r.exitCode, `${out}${r.stderr}`).toBe(0);
            if (i < KINDS.length) {
              expect(out).toContain(`Nothing was fixed: gbrain only pulls into this checkout (${KINDS[i]![0]})`);
              expect(c.read()).toBe(PAGE);
            } else expect(c.read()).not.toContain('Of course');
          }
        }
      } finally { if (!url) await engine.connect({ database_path: join(dir, 'db') }); }
    }
  }, 180_000);

  test('while another gbrain holds the brain: a clone in gbrain\'s own folder is left alone, elsewhere lint says it could not check', async () => {
    const home = mkdtempSync(join(dir, 'held-'));
    const lint = (target: string) => {
      const r = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, '../src/cli.ts'), 'lint', target, '--fix'], { cwd: home, env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_DISABLE_UPDATE_CHECK: '1' } });
      return { out: r.stdout.toString(), err: r.stderr.toString() };
    };
    mkdirSync(join(home, '.gbrain', 'clones', 'team'), { recursive: true });
    mkdirSync(join(home, 'notes'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(dir, 'db') }));
    const [clone, own] = [join(home, '.gbrain', 'clones', 'team', 'widget.md'), join(home, 'notes', 'widget.md')];
    for (const file of [clone, own]) writeFileSync(file, PAGE);
    expect(lint(clone).out).toContain('Nothing was fixed: gbrain only pulls into this checkout (url_clone)');
    expect(readFileSync(clone, 'utf8')).toBe(PAGE);
    expect(lint(own).err).toContain('lint could not check whether gbrain only pulls into this checkout');
    expect(readFileSync(own, 'utf8')).not.toContain('Of course');
  }, 120_000);

  const unreachable: Record<string, (home: string) => object> = {
    'the brain is missing': home => ({ engine: 'pglite', database_path: join(home, 'gone', 'db') }),
    'the brain is on another machine': () => ({ engine: 'postgres', remote_mcp: { issuer_url: 'https://brain.example.invalid', mcp_url: 'https://brain.example.invalid/mcp' } }),
    'no brain is configured': () => ({}),
  };
  for (const [why, config] of Object.entries(unreachable)) test(`gbrain's own clones folder is left alone when ${why}`, () => {
    const home = mkdtempSync(join(dir, 'missing-'));
    const clone = join(home, '.gbrain', 'clones', 'team', 'widget.md');
    mkdirSync(join(home, '.gbrain', 'clones', 'team'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config(home)));
    writeFileSync(clone, PAGE);
    Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, '../src/cli.ts'), 'lint', clone, '--fix'], { cwd: home, env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_DISABLE_UPDATE_CHECK: '1' } });
    expect(readFileSync(clone, 'utf8')).toBe(PAGE);
  }, 60_000);

  test('an ordinary checkout is still repaired by the phase and the job', async () => {
    for (const engine of engines) {
      const a = await checkout(engine, {}, WRAPPED);
      const phase = await runPhaseLint(a.root, false, engine, undefined, a.id);
      expect(phase.details).toMatchObject({ fixed: 1, write_path: 'filesystem' });
      expect(phase.details).not.toHaveProperty('read_only');
      expect(a.read()).toStartWith('---\ntitle: Widget');
      const b = await checkout(engine, {}, WRAPPED);
      expect(await makeLintFixHandler(engine)(job({ dir: b.root, sourceId: b.id }))).toMatchObject({ total_fixed: 1, write_path: 'filesystem' });
      expect(b.read()).toStartWith('---\ntitle: Widget');
    }
  }, 60_000);
});
