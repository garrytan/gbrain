/**
 * scripts/stress/plan.ts: the planning half of `bun run test:stress`, the
 * PR stress gate and the race hunt (docs/TESTING.md#stress-gate).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';
import { withEnv } from '../helpers/with-env.ts';
import {
  HELPER_FAN_IN_LIMIT, SPECIAL_FILES, allTestFiles, changedFiles, defaultSeed, directImporters, expandHelper, iterationEstimateMs,
  loadWeights, stressNeedsAddon, mineStressIterations, notStressedReason, parseFileList, planShards, profileFor, redact, reproduceLine, seededSample, validRef, replacementsFor,
} from '../../scripts/stress/plan.ts';

const REPO = join(import.meta.dir, '..', '..');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-stress-plan-'));
  dirs.push(root);
  const git = (...args: string[]) => { const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'master');
  git('config', 'user.email', 'stress@example.invalid');
  git('config', 'user.name', 'stress');
  git('config', 'commit.gpgsign', 'false');
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  git('add', '-A');
  git('commit', '-qm', 'base');
  return root;
}
const sh = (root: string, ...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout.trim();

describe('execution profiles', () => {
  test('suffix and location pick the lane; a gated arm with Postgres runs both arms', () => {
    expect(profileFor('test/a.test.ts', { armed: false, postgres: true })).toMatchObject({ name: 'unit', env: 'no-database', arm: 'pglite', timeoutMs: 60_000 });
    expect(profileFor('test/a.serial.test.ts', { armed: false, postgres: true })).toMatchObject({ name: 'serial', env: 'no-database', timeoutMs: 120_000 });
    expect(profileFor('test/a.slow.test.ts', { armed: false, postgres: false })).toMatchObject({ name: 'slow', env: 'no-database' });
    expect(profileFor('test/e2e/a.test.ts', { armed: false, postgres: false })).toMatchObject({ name: 'e2e', env: 'database', arm: 'postgres' });
    expect(profileFor('test/a.serial.test.ts', { armed: true, postgres: true })).toMatchObject({ name: 'postgres-arm', env: 'database', arm: 'pglite+postgres', timeoutMs: 120_000 });
    expect(profileFor('test/a.test.ts', { armed: true, postgres: false })).toMatchObject({ name: 'unit', env: 'no-database' });
  });

  test('slow-file specifics mirror the workflow values a pull request uses', () => {
    const wf = load(readFileSync(join(REPO, '.github/workflows/test.yml'), 'utf8')) as { jobs: Record<string, { steps: Array<{ run?: string; env?: Record<string, string> }> }> };
    const exportStep = wf.jobs['slow-entity-resolve-perf']!.steps.find(s => s.run?.includes('test/export-scale.slow.test.ts'))!;
    const pages = runInNewContext(exportStep.env!.GBRAIN_TEST_EXPORT_SCALE_PAGES!.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), { github: { event_name: 'pull_request' } });
    expect(profileFor('test/export-scale.slow.test.ts', { armed: true, postgres: false }).vars).toEqual({ GBRAIN_TEST_EXPORT_SCALE_PAGES: pages });
    expect(exportStep.run).toContain('--timeout=900000');
    expect(SPECIAL_FILES['test/export-scale.slow.test.ts']!.timeoutMs).toBe(900_000);
    const oldBinary = wf.jobs['shared-skills-compatibility']!.steps.find(s => s.run?.includes('test/persistence-skill-old-binary.slow.test.ts'))!;
    expect(Object.keys(oldBinary.env!)).toContain('GBRAIN_TEST_OLD_BINARY');
    expect(oldBinary.run).toContain('--timeout 180000');
    expect(profileFor('test/persistence-skill-old-binary.slow.test.ts', { armed: false, postgres: false })).toMatchObject({ prereq: 'old-binary', timeoutMs: 180_000 });
  });

  test('paid-provider files are listed as not stressed with the reason', () => {
    expect(notStressedReason('test/e2e/x.live.test.ts', new Set())).toContain('paid-provider');
    expect(notStressedReason('test/live/x.test.ts', new Set())).toContain('paid-provider');
    expect(notStressedReason('test/e2e/voyage.test.ts', new Set(['test/e2e/voyage.test.ts']))).toContain('e2e-live-key-only.txt');
    expect(notStressedReason('test/a.test.ts', new Set())).toBeNull();
  });
});

describe('reproduce lines and inputs', () => {
  test('a reproduce line is the local command with every replay value and no credential', () => {
    expect(reproduceLine({ file: 'test/a.test.ts', iterations: 10, firstIteration: 7, seed: 123, postgres: true })).toBe('bun run test:stress test/a.test.ts --iterations 10 --first-iteration 7 --seed 123 --postgres');
    expect(reproduceLine({ file: 'test/a.test.ts', iterations: 3, firstIteration: 1, seed: 5, postgres: false, randomize: true })).toBe('bun run test:stress test/a.test.ts --iterations 3 --seed 5 --randomize');
    expect(redact('DATABASE_URL=postgres://gbrain_test:hunter2@127.0.0.1:5432/gbrain_test bun test')).toBe('DATABASE_URL=postgres://gbrain_test:***@127.0.0.1:5432/gbrain_test bun test');
    expect(redact('PGPASSWORD=hunter2 GH_TOKEN=abc')).toBe('PGPASSWORD=*** GH_TOKEN=***');
    expect(defaultSeed('a'.repeat(40), 'test/a.test.ts')).toBe(defaultSeed('a'.repeat(40), 'test/a.test.ts'));
    expect(defaultSeed('a'.repeat(40), 'test/a.test.ts')).not.toBe(defaultSeed('b'.repeat(40), 'test/a.test.ts'));
  });

  test('dispatch values are validated: test paths only, refs by git check-ref-format or 40-hex', () => {
    expect(parseFileList('test/a.test.ts, test/b/c.serial.test.ts test/a.test.ts')).toEqual({ files: ['test/a.test.ts', 'test/b/c.serial.test.ts'], invalid: [] });
    expect(parseFileList('test/a.test.ts;rm -rf / ../x.test.ts test/../etc.test.ts').invalid).toEqual(['test/a.test.ts;rm', '-rf', '/', '../x.test.ts', 'test/../etc.test.ts']);
    expect(validRef('origin/master')).toBe(true);
    expect(validRef('a'.repeat(40))).toBe(true);
    expect(validRef('$(id)')).toBe(false);
    expect(validRef('-x')).toBe(false);
    expect(validRef('a..b')).toBe(false);
  });
});

describe('changed files', () => {
  test('added, modified and renamed tests count at their new path; deletions and fixtures do not', () => {
    const root = repo({ 'test/keep.test.ts': 'a', 'test/old-name.test.ts': 'x'.repeat(200), 'test/gone.test.ts': 'g', 'test/helpers/h.ts': 'h', 'src/a.ts': '1' });
    const base = sh(root, 'rev-parse', 'HEAD');
    writeFileSync(join(root, 'test/keep.test.ts'), 'b');
    spawnSync('git', ['mv', 'test/old-name.test.ts', 'test/new-name.test.ts'], { cwd: root });
    rmSync(join(root, 'test/gone.test.ts'));
    mkdirSync(join(root, 'test/fixtures'), { recursive: true });
    writeFileSync(join(root, 'test/fixtures/f.test.ts'), 'f');
    writeFileSync(join(root, 'test/added.serial.test.ts'), 'n');
    writeFileSync(join(root, 'test/helpers/h.ts'), 'h2');
    spawnSync('git', ['add', '-A'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'change'], { cwd: root });
    const changed = changedFiles(root, base, 'HEAD');
    expect(changed.error).toBeUndefined();
    expect(changed.tests).toEqual(['test/added.serial.test.ts', 'test/keep.test.ts', 'test/new-name.test.ts']);
    expect(changed.helpers).toEqual(['test/helpers/h.ts']);
  });

  test('a local run without --head includes working-tree and untracked test files', () => {
    const root = repo({ 'test/a.test.ts': 'a' });
    writeFileSync(join(root, 'test/a.test.ts'), 'b');
    writeFileSync(join(root, 'test/new.test.ts'), 'n');
    expect(changedFiles(root, 'master').tests).toEqual(['test/a.test.ts', 'test/new.test.ts']);
  });

  test('an unreachable merge base fails with the next step instead of guessing', () => {
    const root = repo({ 'test/a.test.ts': 'a' });
    const changed = changedFiles(root, 'origin/master', 'HEAD');
    expect(changed.error).toContain('cannot compute the merge base');
    expect(changed.error).toContain('git fetch --no-tags origin master');
  });
});

describe('helper fan-in', () => {
  const importer = (i: number) => [`test/imp-${String(i).padStart(2, '0')}.test.ts`, `import { h } from './helpers/wide.ts';\n`] as const;

  test('direct importers resolve relative specifiers with or without the extension', () => {
    const root = repo({ 'test/helpers/wide.ts': '', 'test/a.test.ts': "import x from './helpers/wide';\n", 'test/sub/b.test.ts': "const m = await import('../helpers/wide.ts');\n", 'test/c.test.ts': "import y from './helpers/other.ts';\n" });
    expect(directImporters(root, 'test/helpers/wide.ts', allTestFiles(root))).toEqual(['test/a.test.ts', 'test/sub/b.test.ts']);
  });

  test('at most 25 importers are all stressed', () => {
    const files = Object.fromEntries([['test/helpers/wide.ts', ''], ...Array.from({ length: HELPER_FAN_IN_LIMIT }, (_, i) => importer(i))]);
    const root = repo(files);
    const exp = expandHelper(root, 'test/helpers/wide.ts', allTestFiles(root), 'a'.repeat(40));
    expect(exp).toMatchObject({ mode: 'all-importers', importers: 25, listedOnly: [] });
    expect(exp.stressed).toHaveLength(25);
  });

  test('above 25: its own tests plus 10 importers sampled by the head SHA, the rest listed', () => {
    const files = Object.fromEntries([['test/helpers/wide.ts', ''], ['test/wide.test.ts', "import { h } from './helpers/wide.ts';\n"], ...Array.from({ length: 40 }, (_, i) => importer(i))]);
    const root = repo(files);
    const tests = allTestFiles(root);
    const a = expandHelper(root, 'test/helpers/wide.ts', tests, 'a'.repeat(40));
    expect(a.mode).toBe('sampled');
    expect(a.importers).toBe(41);
    expect(a.stressed).toContain('test/wide.test.ts');
    expect(a.stressed).toHaveLength(11);
    expect(a.listedOnly).toHaveLength(30);
    expect(expandHelper(root, 'test/helpers/wide.ts', tests, 'a'.repeat(40)).stressed).toEqual(a.stressed);
    expect(expandHelper(root, 'test/helpers/wide.ts', tests, 'b'.repeat(40)).stressed).not.toEqual(a.stressed);
    expect(seededSample([1, 2, 3, 4, 5], 3, 'x')).toEqual(seededSample([1, 2, 3, 4, 5], 3, 'x'));
  });

  test('only a file that a sample picked gets replacements, and they are the next importers in the same order', () => {
    const files = Object.fromEntries([['test/helpers/wide.ts', ''], ['test/wide.test.ts', "import { h } from './helpers/wide.ts';\n"], ...Array.from({ length: 40 }, (_, i) => importer(i))]);
    const root = repo(files);
    const helper = expandHelper(root, 'test/helpers/wide.ts', allTestFiles(root), 'a'.repeat(40));
    expect(helper.sample).toHaveLength(10);
    expect(helper.spares).toHaveLength(10);
    expect(helper.stressed).toEqual(expect.arrayContaining(helper.sample));
    expect(helper.listedOnly).toEqual(expect.arrayContaining(helper.spares));

    const all = replacementsFor(root, [], [helper]);
    expect([...all.keys()]).toEqual(helper.sample);
    expect(all.get(helper.sample[0]!)).toEqual(helper.spares);
    expect(all.get(helper.sample[1]!)![0]).toBe(helper.spares[1]!);
    expect(all.has('test/wide.test.ts')).toBe(false);
    expect(replacementsFor(root, [helper.sample[0]!], [helper]).has(helper.sample[0]!)).toBe(false);
    expect(replacementsFor(root, [], [helper], f => f !== helper.spares[0]).get(helper.sample[0]!)).toEqual(helper.spares.slice(1));

    const narrow = { ...helper, helper: 'test/helpers/narrow.ts', stressed: [helper.sample[2]!], listedOnly: [], sample: [], spares: [], mode: 'all-importers' as const };
    expect(replacementsFor(root, [], [helper, narrow]).has(helper.sample[2]!)).toBe(false);
  });

  test('a replacement needs the same setup as the file it stands in for', () => {
    const names = Array.from({ length: 40 }, (_, i) => i % 2 ? `test/e2e/imp-${i}.test.ts` : `test/imp-${i}.test.ts`);
    const root = repo({ 'test/helpers/wide.ts': '', ...Object.fromEntries(names.map(n => [n, `import { h } from '${n.includes('e2e') ? '../' : './'}helpers/wide.ts';\n`])) });
    const helper = expandHelper(root, 'test/helpers/wide.ts', allTestFiles(root), 'a'.repeat(40));
    for (const [file, spares] of replacementsFor(root, [], [helper])) {
      expect(spares.every(s => s.includes('e2e') === file.includes('e2e')), `${file}: ${spares.join(' ')}`).toBe(true);
    }
  });
});

describe('shards', () => {
  test('files pack into the fewest shards under the budget, and every iteration is planned exactly once', () => {
    const shards = planShards([{ file: 'test/a.test.ts', perIterationMs: 57_000 }, { file: 'test/b.test.ts', perIterationMs: 7_000 }, { file: 'test/c.test.ts', perIterationMs: 1_000 }], 10, 25 * 60_000);
    expect(shards.every(s => s.estimateMs <= 25 * 60_000)).toBe(true);
    for (const file of ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']) {
      const its = shards.flatMap(s => s.items).filter(i => i.file === file).flatMap(i => Array.from({ length: i.count }, (_, k) => i.first + k)).sort((x, y) => x - y);
      expect(its).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
  });

  test('a file whose ten iterations exceed the budget is split by iteration, never skipped', () => {
    const shards = planShards([{ file: 'test/huge.slow.test.ts', perIterationMs: 6 * 60_000 }], 10, 25 * 60_000);
    expect(shards.length).toBeGreaterThan(1);
    expect(shards.every(s => s.estimateMs <= 25 * 60_000)).toBe(true);
    expect(shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(10);
  });

  test('a single iteration longer than the budget still gets its own shard', () => {
    const shards = planShards([{ file: 'test/giant.slow.test.ts', perIterationMs: 40 * 60_000 }], 2, 25 * 60_000);
    expect(shards).toHaveLength(2);
  });

  test('a measured stress iteration outranks the lane weight, so a file slower under stress than in its lane splits', () => {
    // #6963: recovery-budget-ceiling weighs ~150 s in its arms lane but runs ~228 s a stress iteration; nine packed
    // into one 25-minute shard ran past the 35-minute job timeout.
    const log = [
      '2026-10-18T05:23:43.7Z   ✓ test/large-pages/x.slow.test.ts iteration 1 (seed 43165) 239.1s, 2 executed',
      '2026-10-18T05:27:44.2Z   ✓ test/large-pages/x.slow.test.ts iteration 2 (seed 43166) 227.5s, 2 executed',
      '2026-10-18T05:31:01.0Z   ✗ test/large-pages/x.slow.test.ts iteration 3 (seed 43167) 199.8s, 2 executed',
      '2026-10-18T05:31:02.0Z   ✓ test/large-pages/y.test.ts iteration 1 (seed 1) 5.0s, 1 executed',
    ].join('\n');
    const mined = mineStressIterations([log]);
    expect(Object.fromEntries(mined)).toEqual({ 'test/large-pages/x.slow.test.ts': 227_500, 'test/large-pages/y.test.ts': 5_000 });
    const lane = { unit: new Map(), serialSeconds: new Map(), e2e: new Map(), arms: new Map([['test/large-pages/x.slow.test.ts', 150_000]]) };
    expect(iterationEstimateMs('test/large-pages/x.slow.test.ts', 'postgres-arm', lane)).toBe(150_000);
    const measured = { ...lane, stress: mined };
    const per = iterationEstimateMs('test/large-pages/x.slow.test.ts', 'postgres-arm', measured);
    expect(per).toBe(227_500);
    const shards = planShards([{ file: 'test/large-pages/x.slow.test.ts', perIterationMs: per }], 10, 25 * 60_000);
    expect(shards.map(s => s.items.reduce((n, i) => n + i.count, 0))).toEqual([6, 4]);
    expect(iterationEstimateMs('test/other.test.ts', 'postgres-arm', measured)).toBe(150_000);
  });

  test('loadWeights falls back cleanly on a cold or corrupt cache and reads stress iteration weights from .context/shard-weights', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-stress-weights-'));
    dirs.push(dir);
    await withEnv({ GBRAIN_SHARD_WEIGHTS_DIR: undefined }, () => {
      const cold = loadWeights(dir);
      expect(cold.stress?.size ?? 0).toBe(0);
      expect(iterationEstimateMs('test/a.serial.test.ts', 'serial', cold)).toBe(30_000);
      const shards26 = planShards(
        Array.from({ length: 26 }, (_, i) => ({
          file: `test/s${i}.serial.test.ts`,
          perIterationMs: iterationEstimateMs(`test/s${i}.serial.test.ts`, 'serial', cold),
        })),
        10,
        25 * 60_000,
      );
      expect(shards26.length).toBeLessThan(25);
      mkdirSync(join(dir, '.context', 'shard-weights'), { recursive: true });
      writeFileSync(join(dir, '.context', 'shard-weights', 'stress-iteration-weights.json'), JSON.stringify({ 'test/a.test.ts': 12345 }) + '\n');
      writeFileSync(join(dir, '.context', 'shard-weights', 'test-weights.json'), '{not-valid-json');
      const warm = loadWeights(dir);
      expect(warm.stress?.get('test/a.test.ts')).toBe(12345);
      expect(warm.unit.size).toBe(0);
    });
  });

  test('a single slow file with 9 iterations splits across parallel shards with total iterations strictly equal to 9', () => {
    const file = 'test/concurrent-facts-consistency.test.ts';
    const shards = planShards([{ file, perIterationMs: 75_656 }], 9, 12 * 60_000, 1, {
      maxIterationsPerChunk: 3,
      minSplitFileMs: 3 * 60_000,
    });
    expect(shards).toHaveLength(3);
    expect(shards.map(s => s.items.map(i => [i.first, i.count]))).toEqual([[[1, 3]], [[4, 3]], [[7, 3]]]);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(shards.every(s => s.estimateMs <= 12 * 60_000)).toBe(true);
    const its = shards.flatMap(s => s.items).flatMap(i => Array.from({ length: i.count }, (_, k) => i.first + k)).sort((a, b) => a - b);
    expect(its).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('split chunks of one file never repack onto the same shard even when their sum fits under budget', () => {
    const file = 'test/concurrent-facts-consistency.test.ts';
    const shards = planShards([{ file, perIterationMs: 50_000, maxIterations: 3 }], 9, 12 * 60_000);
    expect(shards).toHaveLength(3);
    expect(shards.every(s => s.items.length === 1 && s.items[0]!.count === 3)).toBe(true);
    const its = shards.flatMap(s => s.items).flatMap(i => Array.from({ length: i.count }, (_, k) => i.first + k)).sort((a, b) => a - b);
    expect(its).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('minSplitFileMs keeps fast files unsplit while splitting slow files across distinct shards', () => {
    const shards = planShards(
      [
        { file: 'test/slow-db.test.ts', perIterationMs: 75_656 },
        { file: 'test/fast-unit.test.ts', perIterationMs: 500 },
      ],
      10,
      12 * 60_000,
      1,
      { maxIterationsPerChunk: 3, minSplitFileMs: 3 * 60_000 },
    );
    expect(shards).toHaveLength(4);
    for (const shard of shards) {
      const slowItems = shard.items.filter(i => i.file === 'test/slow-db.test.ts');
      expect(slowItems.length).toBeLessThanOrEqual(1);
      expect(slowItems.reduce((n, i) => n + i.count, 0)).toBeLessThanOrEqual(3);
    }
    const fastItems = shards.flatMap(s => s.items).filter(i => i.file === 'test/fast-unit.test.ts');
    expect(fastItems).toHaveLength(1);
    expect(fastItems[0]!.count).toBe(10);
    for (const file of ['test/slow-db.test.ts', 'test/fast-unit.test.ts']) {
      const its = shards.flatMap(s => s.items).filter(i => i.file === file).flatMap(i => Array.from({ length: i.count }, (_, k) => i.first + k)).sort((a, b) => a - b);
      expect(its).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
  });

  test('mixed addon and non-addon slow files preserve addon isolation and forward chunk-splitting options', () => {
    const shards = planShards(
      [
        { file: 'test/addon-slow.test.ts', perIterationMs: 60_000, addon: true },
        { file: 'test/regular-slow.test.ts', perIterationMs: 60_000, addon: false },
      ],
      10,
      12 * 60_000,
      1,
      { maxIterationsPerChunk: 3, minSplitFileMs: 3 * 60_000 },
    );
    expect(shards).toHaveLength(8);
    for (const shard of shards) {
      const filesOnShard = new Set(shard.items.map(i => i.file));
      expect(filesOnShard.size).toBe(1);
      expect(shard.items.every(i => i.count <= 3)).toBe(true);
    }
    for (const file of ['test/addon-slow.test.ts', 'test/regular-slow.test.ts']) {
      const its = shards.flatMap(s => s.items).filter(i => i.file === file).flatMap(i => Array.from({ length: i.count }, (_, k) => i.first + k)).sort((a, b) => a - b);
      expect(its).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
  });

  test('PlanShardsOptions sanitizes invalid/fractional caps and respects exact minSplitFileMs boundary including setupMs', () => {
    for (const invalidCap of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      const shards = planShards([{ file: 'test/slow.test.ts', perIterationMs: 50_000 }], 10, 12 * 60_000, 1, {
        maxIterationsPerChunk: invalidCap,
        minSplitFileMs: 3 * 60_000,
      });
      expect(shards).toHaveLength(1);
      expect(shards[0]!.items[0]!.count).toBe(10);
    }

    const floored = planShards([{ file: 'test/slow.test.ts', perIterationMs: 50_000 }], 10, 12 * 60_000, 1, {
      maxIterationsPerChunk: 2.9,
      minSplitFileMs: 3 * 60_000,
    });
    expect(floored).toHaveLength(5);
    expect(floored.every(s => s.items[0]!.count === 2)).toBe(true);

    // fullEstimateMs = setupMs (100_000) + 10 * (5_000 + 3_000) = 180_000; one ms less stays unsplit.
    const below = planShards([{ file: 'test/border.test.ts', perIterationMs: 4_999, setupMs: 100_000 }], 10, 12 * 60_000, 1, {
      maxIterationsPerChunk: 3,
      minSplitFileMs: 180_000,
    });
    expect(below).toHaveLength(1);
    const atBoundary = planShards([{ file: 'test/border.test.ts', perIterationMs: 5_000, setupMs: 100_000 }], 10, 12 * 60_000, 1, {
      maxIterationsPerChunk: 3,
      minSplitFileMs: 180_000,
    });
    expect(atBoundary).toHaveLength(4);
    expect(atBoundary.every(s => s.items[0]!.count <= 3)).toBe(true);
  });

  test('an irreducible single-item over-budget shard does not force other split slow files onto individual shards', () => {
    const files = [
      { file: 'test/giant.slow.test.ts', perIterationMs: 13 * 60_000 },
      ...Array.from({ length: 50 }, (_, i) => ({ file: `test/slow-${i}.test.ts`, perIterationMs: 30_000 })),
    ];
    const shards = planShards(files, 10, 12 * 60_000, 1, {
      maxIterationsPerChunk: 3,
      minSplitFileMs: 3 * 60_000,
    });
    // Without the single-item guard, 10 giant items + 50*4 slow chunks would explode to 210 shards.
    expect(shards.length).toBeLessThanOrEqual(45);
    expect(shards.every(s => s.estimateMs <= 12 * 60_000 || s.items.length === 1)).toBe(true);
    expect(shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(510);
  });
});


test('addon stress work uses enabled costs, stays separate and caps seed-piece chunks at five', () => {
  const empty = { unit: new Map(), serialSeconds: new Map(), e2e: new Map(), arms: new Map(), stress: new Map([['test/shadow-seed-pieces.test.ts', 731]]) };
  const file = 'test/shadow-seed-pieces.test.ts';
  expect(stressNeedsAddon(file)).toBe(true);
  expect(stressNeedsAddon('test/e2e/shadow-write-compare-stdio.test.ts')).toBe(true);
  expect(stressNeedsAddon('test/e2e/shadow-write-compare.test.ts')).toBe(true);
  expect(iterationEstimateMs('test/e2e/shadow-write-compare.test.ts', 'e2e', empty)).toBe(180_000);
  expect(stressNeedsAddon('test/scripts/nightly-e2e.test.ts')).toBe(false);
  const perIterationMs = iterationEstimateMs(file, 'unit', empty);
  expect(perIterationMs).toBe(111_000);
  expect(iterationEstimateMs('test/shadow-write-compare.test.ts', 'unit', empty)).toBe(96_000);
  const shards = planShards([
    { file, perIterationMs, addon: true, setupMs: 180_000, maxIterations: 5 },
    { file: 'test/a.test.ts', perIterationMs: 1_000, addon: false },
  ], 10, 12 * 60_000);
  const pieces = shards.flatMap(s => s.items).filter(i => i.file === file);
  expect(pieces.map(i => i.count)).toEqual([4, 4, 2]);
  expect(pieces.reduce((n, i) => n + i.count, 0)).toBe(10);
  expect(shards.every(s => s.items.every(i => i.file === file) || s.items.every(i => i.file !== file))).toBe(true);
  expect(shards.every(s => s.estimateMs <= 12 * 60_000)).toBe(true);
});
