/**
 * scripts/check-remote-flag-reads.ts: a new `ctx.remote` read in src/core/ops
 * (or verbs) outside scripts/remote-flag-reads-baseline.tsv fails, a row above
 * the current count fails as stale, a grown ceiling (or rows summing above it)
 * fails, and a clean tree passes. Builds tiny fixture trees under mkdtemp and
 * runs the script with GBRAIN_GUARD_ROOT, like test/scripts/chunk-visibility-ratchet.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..');
const GUARD = join(REPO, 'scripts', 'check-remote-flag-reads.ts');
const BASELINE = 'scripts/remote-flag-reads-baseline.tsv';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const OPS = [
  '/** Doc comment: keyed on ctx.remote, counted with its declaration. */',
  'export async function gate(ctx: { remote?: boolean }) {',
  '  return ctx.remote === false;',
  '}',
  'export const op = {',
  "  name: 'get_thing',",
  '  handler: async (ctx: { remote?: boolean }) => (ctx?.remote ? 1 : 2),',
  '};',
].join('\n');
const CLEAN_ROWS = 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t1\tOPEN\tTODO\n';

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-remote-flag-reads-'));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function baseline(ceiling: number, rows: string): string {
  return `# test baseline\n# ceiling: ${ceiling}\n${rows}`;
}

function run(root: string, args: string[] = []) {
  const r = spawnSync('bun', [GUARD, ...args], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe('check-remote-flag-reads.ts', () => {
  test('a clean tree passes (code and comment reads counted per function and op name)', () => {
    const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    const r = run(root);
    expect(r.out).toContain('check-remote-flag-reads: ok (2 rows, 3 reads, ceiling 3)');
    expect(r.code).toBe(0);
  });

  test('a new ctx.remote read in an ops file fails with its line and the visibility helpers', () => {
    const root = tree({
      'src/core/ops/things.ts': `${OPS}\nexport function leak(ctx: { remote?: boolean }) {\n  return ctx.remote === false ? 'all' : 'some';\n}\n`,
      [BASELINE]: baseline(3, CLEAN_ROWS),
    });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: src/core/ops/things.ts:10 1 ctx.remote read(s) in leak (lines 10), the allowlist allows 0');
    expect(r.out).toContain('appliesHiddenCitationPolicy(ctx)');
    expect(r.out).toContain('See:  docs/ci-guards.md#remote-flag-reads');
  });

  test('a new read in an already listed function, in verbs.ts and in verbs/ also fails', () => {
    const root = tree({
      'src/core/ops/things.ts': `${OPS}\n// one more mention of ctx.remote in module prose\n`,
      'src/core/verbs.ts': 'export const f = (ctx: { remote?: boolean }) => ctx.remote;\n',
      'src/core/verbs/more.ts': 'export function g(ctx: { remote?: boolean }) { return ctx.remote; }\n',
      [BASELINE]: baseline(3, CLEAN_ROWS),
    });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('in <module> (lines 9), the allowlist allows 0');
    expect(r.out).toContain('src/core/verbs.ts:1 1 ctx.remote read(s) in f');
    expect(r.out).toContain('src/core/verbs/more.ts:1 1 ctx.remote read(s) in g');
    const grown = tree({ 'src/core/ops/things.ts': OPS.replace('ctx.remote === false', 'ctx.remote === false && ctx.remote !== undefined'), [BASELINE]: baseline(3, CLEAN_ROWS) });
    const g = run(grown);
    expect(g.code).toBe(1);
    expect(g.out).toContain('3 ctx.remote read(s) in gate (lines 1, 3, 3), the allowlist allows 2');
  });

  test('a stale row (count above the reads) fails and --prune lowers it with the ceiling', () => {
    const rows = 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t5\tOPEN\tTODO\nsrc/core/ops/gone.ts\told\t1\tOPEN\tTODO\n';
    const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(8, rows) });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('stale row: op:get_thing reads ctx.remote 1 time(s), the allowlist says 5');
    expect(r.out).toContain('stale row: src/core/ops/gone.ts old no longer reads ctx.remote');
    const p = run(root, ['--prune']);
    expect(p.code).toBe(0);
    expect(run(root).code).toBe(0);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toContain('# ceiling: 3\n');
  });

  test('a grown ceiling or rows summing above it fail; a ceiling above the sum is stale', () => {
    const grown = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(2, CLEAN_ROWS) });
    const g = run(grown);
    expect(g.code).toBe(1);
    expect(g.out).toContain('the allowlist grew: its rows sum to 3, the ceiling is 2');
    const raised = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(9, CLEAN_ROWS) });
    const r = run(raised);
    expect(r.code).toBe(1);
    expect(r.out).toContain('stale ceiling: the rows sum to 3, the ceiling is 9');
    const missing = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: CLEAN_ROWS });
    const m = run(missing);
    expect(m.code).toBe(1);
    expect(m.out).toContain("missing the header line '# ceiling: <N>'");
  });

  test('duplicate, unsorted, malformed and unknown-class rows fail', () => {
    const rows = 'src/core/ops/things.ts\top:get_thing\t1\tOPEN\tTODO\nsrc/core/ops/things.ts\tgate\t2\tBOGUS\tx\nsrc/core/ops/things.ts\tgate\t2\tOPEN\tTODO\nsrc/core/ops/things.ts\tgate\t0\tOPEN\tTODO\n';
    const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, rows) });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain("unknown class 'BOGUS'");
    expect(r.out).toContain('out of byte order');
    expect(r.out).toContain("count '0' is not a positive integer");
  });

  test('--write regenerates keeping class and note, marks new keys OPEN/TODO, and refuses to exceed the ceiling', () => {
    const root = tree({
      'src/core/ops/things.ts': OPS,
      'src/core/verbs/more.ts': 'export function g(ctx: { remote?: boolean }) { return ctx.remote; }\n',
      [BASELINE]: baseline(4, CLEAN_ROWS),
    });
    expect(run(root, ['--write']).code).toBe(0);
    const text = readFileSync(join(root, BASELINE), 'utf8');
    expect(text).toContain('# ceiling: 4\n');
    expect(text).toContain('src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\n');
    expect(text).toContain('src/core/verbs/more.ts\tg\t1\tOPEN\tTODO\n');
    expect(run(root).code).toBe(0);

    const tight = tree({
      'src/core/ops/things.ts': OPS,
      'src/core/verbs/more.ts': 'export function g(ctx: { remote?: boolean }) { return ctx.remote; }\n',
      [BASELINE]: baseline(3, CLEAN_ROWS),
    });
    const before = readFileSync(join(tight, BASELINE), 'utf8');
    const refused = run(tight, ['--write']);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('refusing to write: the tree reads ctx.remote 4 time(s), above the ceiling 3');
    expect(readFileSync(join(tight, BASELINE), 'utf8')).toBe(before);
    expect(run(tight, ['--write', '--raise-ceiling']).code).toBe(0);
    expect(readFileSync(join(tight, BASELINE), 'utf8')).toContain('# ceiling: 4\n');
    expect(run(tight, ['--raise-ceiling']).code).toBe(1);
  });
});
