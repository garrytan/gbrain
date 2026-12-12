/**
 * scripts/check-remote-flag-reads.ts: a new `ctx.remote` read anywhere under src/
 * (or plugins/) outside scripts/remote-flag-reads-baseline.tsv fails, a row above
 * the current count fails as stale, a grown ceiling (or rows summing above it)
 * fails, and a clean tree passes. Builds tiny fixture trees under mkdtemp and
 * runs the script with GBRAIN_GUARD_ROOT, like test/scripts/chunk-visibility-ratchet.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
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
const CLEAN_ROWS = 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\t1\nsrc/core/ops/things.ts\top:get_thing\t1\tTRANSPORT\treads the transport\n';

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-remote-flag-reads-'));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function baseline(ceiling: number, rows: string, ops = ceiling): string {
  return `# test baseline\n# ceiling: ${ceiling}\n# ceiling-ops: ${ops}\n${rows}`;
}

function git(root: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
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
    const rows = 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t5\tTRANSPORT\treads the transport\nsrc/core/ops/gone.ts\told\t1\tTRANSPORT\treads the transport\n';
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

  test('--write never touches an existing allowlist; --prune only shrinks it: it lowers counts, keeps class and note, and refuses a new key or a total above the ceiling', () => {
    const more = 'export function g(ctx: { remote?: boolean }) { return ctx.remote; }\n';
    const root = tree({ 'src/core/ops/things.ts': OPS, 'src/core/verbs/more.ts': more, [BASELINE]: baseline(4, CLEAN_ROWS) });
    const before = readFileSync(join(root, BASELINE), 'utf8');
    const added = run(root, ['--write']);
    expect(added.code).toBe(1);
    expect(added.out).toContain(`refusing to overwrite ${BASELINE}`);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    const pruned = run(root, ['--prune']);
    expect(pruned.code).toBe(1);
    expect(pruned.out).toContain('refusing to write: src/core/verbs/more.ts g reads ctx.remote 1 time(s), the allowlist allows 0');
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);

    const rows = 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t4\tTRANSPORT\treads the transport\n';
    const shrink = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(6, rows) });
    const shrinkBefore = readFileSync(join(shrink, BASELINE), 'utf8');
    expect(run(shrink, ['--write']).code).toBe(1);
    expect(readFileSync(join(shrink, BASELINE), 'utf8')).toBe(shrinkBefore);
    expect(run(shrink, ['--prune']).code).toBe(0);
    const text = readFileSync(join(shrink, BASELINE), 'utf8');
    expect(text).toContain('# ceiling: 3\n# ceiling-ops: 3\n');
    expect(text).toContain('src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\t1\n');
    expect(text).toContain('src/core/ops/things.ts\top:get_thing\t1\tTRANSPORT\treads the transport\n');
    expect(run(shrink).code).toBe(0);

    const tight = tree({ 'src/core/ops/things.ts': OPS, 'src/core/verbs/more.ts': more, [BASELINE]: baseline(3, CLEAN_ROWS) });
    const tightBefore = readFileSync(join(tight, BASELINE), 'utf8');
    const refused = run(tight, ['--prune']);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('refusing to write: the tree reads ctx.remote 4 time(s), above the ceiling 3');
    expect(readFileSync(join(tight, BASELINE), 'utf8')).toBe(tightBefore);
    expect(run(tight, ['--write']).code).toBe(1);
    expect(readFileSync(join(tight, BASELINE), 'utf8')).toBe(tightBefore);
    expect(run(tight, ['--write', '--raise-ceiling']).code).toBe(1);
    expect(readFileSync(join(tight, BASELINE), 'utf8')).toBe(tightBefore);
    expect(run(tight, ['--raise-ceiling']).code).toBe(1);
  });

  test('--raise-ceiling and any other unknown flag are rejected, alone or with --write, and leave the file untouched', () => {
    const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    const before = readFileSync(join(root, BASELINE), 'utf8');
    for (const args of [['--raise-ceiling'], ['--write', '--raise-ceiling'], ['--prune', '--raise-ceiling'], ['--force']]) {
      const r = run(root, args);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`unknown flag '${args[args.length - 1]}'`);
      expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    }
  });

  test('a row with an empty, TODO or GUESS note, or the class OPEN, fails: every row names its reason and no row stays open', () => {
    for (const note of ['TODO', 'GUESS', '', ' ']) {
      const rows = `src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\t${note}\nsrc/core/ops/things.ts\top:get_thing\t1\tTRANSPORT\tx\n`;
      const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, rows) });
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain("row 'src/core/ops/things.ts gate' has no reason");
    }
    const short = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\nsrc/core/ops/things.ts\top:get_thing\t1\tTRANSPORT\tx\n') });
    const s = run(short);
    expect(s.code).toBe(1);
    expect(s.out).toContain("row 'src/core/ops/things.ts gate' has no reason");
    const open = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t1\tOPEN\treads visibility, still to convert\n') });
    const o = run(open);
    expect(o.code).toBe(1);
    expect(o.out).toContain("row 'src/core/ops/things.ts op:get_thing' is OPEN");
  });

  test('the other spellings of the flag count as reads: opts.remote, a compared remote, a destructured remote and isRemoteCaller(', () => {
    const root = tree({
      'src/core/ops/things.ts': OPS,
      'src/core/a.ts': 'export function passed(opts: { remote?: boolean }) { return opts.remote ? 1 : 2; }\n',
      'src/core/b.ts': 'export function compared(access: { remote?: boolean }) { return access.remote !== true; }\n',
      'src/core/c.ts': 'export function destructured(ctx: { remote?: boolean }) { const { remote } = ctx; return remote; }\n',
      'src/core/d.ts': 'export function bound({ remote: r }: { remote?: boolean }) { return r; }\n',
      'src/core/e.ts': 'import { isRemoteCaller } from \'./x\';\nexport function asked(ctx: unknown) { return isRemoteCaller(ctx); }\n',
      [BASELINE]: baseline(3, CLEAN_ROWS),
    });
    const r = run(root);
    expect(r.code).toBe(1);
    for (const unit of ['src/core/a.ts:1 1 ctx.remote read(s) in passed', 'src/core/b.ts:1 1 ctx.remote read(s) in compared', 'src/core/c.ts:1 1 ctx.remote read(s) in destructured', 'src/core/d.ts:1 1 ctx.remote read(s) in bound', 'src/core/e.ts:2 1 ctx.remote read(s) in asked']) {
      expect(r.out).toContain(`FAIL: ${unit}`);
    }
    expect(r.out).toContain('check-remote-flag-reads: 5 violation(s)');
  });

  test('swapping a removed comment for a new read elsewhere fails even with the total unchanged: by hand, through --write and through --prune', () => {
    const a = 'export function code(ctx: { remote?: boolean }) { return ctx.remote; }\n// closing prose about ctx.remote\n';
    const rows = 'src/core/a.ts\t<module>\t1\tCOMMENT\tprose\nsrc/core/a.ts\tcode\t1\tTRANSPORT\tx\n';
    const root = tree({ 'src/core/a.ts': a, [BASELINE]: baseline(2, rows, 0) });
    git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'first');
    expect(run(root).code).toBe(0);
    writeFileSync(join(root, 'src/core/a.ts'), 'export function code(ctx: { remote?: boolean }) { return ctx.remote; }\n');
    writeFileSync(join(root, 'src/core/b.ts'), 'export function leak(ctx: { remote?: boolean }) { return ctx.remote === false; }\n');
    const before = readFileSync(join(root, BASELINE), 'utf8');
    const w = run(root, ['--write']);
    expect(w.code).toBe(1);
    expect(w.out).toContain(`refusing to overwrite ${BASELINE}`);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    const p = run(root, ['--prune']);
    expect(p.code).toBe(1);
    expect(p.out).toContain('refusing to write: src/core/b.ts leak reads ctx.remote 1 time(s), the allowlist allows 0');
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    writeFileSync(join(root, BASELINE), baseline(2, 'src/core/a.ts\tcode\t1\tTRANSPORT\tx\nsrc/core/b.ts\tleak\t1\tTRANSPORT\treads the transport\n', 0));
    const dirty = run(root);
    expect(dirty.code).toBe(1);
    expect(dirty.out).toContain('a new row src/core/b.ts leak (1) appeared in the working tree');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'swap');
    const swap = git(root, 'rev-parse', 'HEAD');
    const committed = run(root);
    expect(committed.code).toBe(1);
    expect(committed.out).toContain(`a new row src/core/b.ts leak (1) appeared in commit ${swap}`);
    writeFileSync(join(root, BASELINE), baseline(2, 'src/core/a.ts\tcode\t2\tTRANSPORT\tx\n', 0));
    writeFileSync(join(root, 'src/core/a.ts'), 'export function code(ctx: { remote?: boolean }) { return ctx.remote && ctx.remote; }\n');
    git(root, 'rm', '-q', 'src/core/b.ts'); git(root, 'commit', '-qam', 'raise a row');
    const bump = git(root, 'rev-parse', 'HEAD');
    const raised = run(root);
    expect(raised.code).toBe(1);
    expect(raised.out).toContain(`the row src/core/a.ts code rose from 1 to 2 in commit ${bump}`);
  });

  test('--prune never raises a ceiling: a grown allowlist is refused and its bytes kept', () => {
    const grown = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(2, CLEAN_ROWS) });
    const before = readFileSync(join(grown, BASELINE), 'utf8');
    const p = run(grown, ['--prune']);
    expect(p.code).toBe(1);
    expect(p.out).toContain('refusing to write: the tree reads ctx.remote 3 time(s), above the ceiling 2');
    expect(readFileSync(join(grown, BASELINE), 'utf8')).toBe(before);
    const core = 'export function coreWrite(ctx: { remote?: boolean }) { return ctx.remote === false; }\n';
    const opsGrown = tree({ 'src/core/ops/things.ts': OPS, 'src/core/persistence/w.ts': core,
      [BASELINE]: baseline(5, `${CLEAN_ROWS}src/core/persistence/w.ts\tcoreWrite\t2\tWRITE-TRUST\tgates a write\n`, 2) });
    const opsBefore = readFileSync(join(opsGrown, BASELINE), 'utf8');
    const o = run(opsGrown, ['--prune']);
    expect(o.code).toBe(1);
    expect(o.out).toContain('refusing to write: the kept src/core/ops and src/core/verbs rows sum to 3, above the ceiling-ops 2');
    expect(readFileSync(join(opsGrown, BASELINE), 'utf8')).toBe(opsBefore);
  });

  test('a new ctx.remote read anywhere under src or plugins fails, not only in ops and verbs', () => {
    const read = (name: string) => `export function ${name}(ctx: { remote?: boolean }) { return ctx.remote === false; }\n`;
    const root = tree({
      'src/core/ops/things.ts': OPS,
      'src/core/persistence/thing-write.ts': read('coreLeak'),
      'src/cli/thing-cli.ts': read('cliLeak'),
      'src/mcp/thing-mcp.ts': read('mcpLeak'),
      'src/commands/doctor/thing-check.ts': read('commandLeak'),
      'plugins/thing-plugin/src/thing.ts': read('pluginLeak'),
      'src/core/thing.d.ts': 'export declare function typed(ctx: { remote?: boolean }): typeof ctx.remote;\n',
      [BASELINE]: baseline(3, CLEAN_ROWS),
    });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: src/core/persistence/thing-write.ts:1 1 ctx.remote read(s) in coreLeak (lines 1), the allowlist allows 0');
    expect(r.out).toContain('FAIL: src/cli/thing-cli.ts:1 1 ctx.remote read(s) in cliLeak (lines 1), the allowlist allows 0');
    expect(r.out).toContain('FAIL: src/mcp/thing-mcp.ts:1 1 ctx.remote read(s) in mcpLeak (lines 1), the allowlist allows 0');
    expect(r.out).toContain('FAIL: src/commands/doctor/thing-check.ts:1 1 ctx.remote read(s) in commandLeak (lines 1), the allowlist allows 0');
    expect(r.out).toContain('FAIL: plugins/thing-plugin/src/thing.ts:1 1 ctx.remote read(s) in pluginLeak (lines 1), the allowlist allows 0');
    expect(r.out).not.toContain('thing.d.ts');
    expect(r.out).toContain('check-remote-flag-reads: 5 violation(s)');
  });

  test('the repository allowlist names no open read-visibility row: every row is WRITE-TRUST, TRANSPORT or COMMENT with a reason', () => {
    const text = readFileSync(join(REPO, BASELINE), 'utf8');
    const rows = text.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#')).map((l) => l.split('\t'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r[3] !== 'WRITE-TRUST' && r[3] !== 'TRANSPORT' && r[3] !== 'COMMENT').map((r) => `${r[0]} ${r[1]} ${r[3]}`)).toEqual([]);
    expect(text).toMatch(/^# ceiling-ops: \d+$/m);
    expect(text.match(/^# scope-change: [0-9a-f]{40}$/gm)?.length).toBe(1);
    expect(rows.filter((r) => !r[4] || r[4].trim() === '' || r[4] === 'TODO').map((r) => `${r[0]} ${r[1]}`)).toEqual([]);
    expect(rows.some((r) => !r[0].startsWith('src/core/ops/') && !r[0].startsWith('src/core/verbs'))).toBe(true);
  });

  test('the ops and verbs subtotal has its own ceiling: it fails when it grows even while the whole total stays under its ceiling', () => {
    const core = 'export function coreWrite(ctx: { remote?: boolean }) { return ctx.remote === false; }\n';
    const ok = tree({ 'src/core/ops/things.ts': OPS, 'src/core/persistence/w.ts': core,
      [BASELINE]: baseline(4, `${CLEAN_ROWS}src/core/persistence/w.ts\tcoreWrite\t1\tWRITE-TRUST\tgates a write\n`, 3) });
    const r = run(ok);
    expect(r.out).toContain('check-remote-flag-reads: ok (3 rows, 4 reads, ceiling 4); ops and verbs 3 reads, ceiling-ops 3');
    expect(r.code).toBe(0);
    const moreOps = `${OPS}\nexport function other(ctx: { remote?: boolean }) { return ctx.remote; }\n`;
    const grown = tree({ 'src/core/ops/things.ts': moreOps,
      [BASELINE]: baseline(4, 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t1\tTRANSPORT\tx\nsrc/core/ops/things.ts\tother\t1\tTRANSPORT\tx\n', 3) });
    const g = run(grown);
    expect(g.code).toBe(1);
    expect(g.out).toContain('the ops and verbs allowlist grew: its rows sum to 4, the ceiling-ops is 3');
    const stale = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS, 5) });
    const st = run(stale);
    expect(st.code).toBe(1);
    expect(st.out).toContain('stale ceiling-ops: the ops and verbs rows sum to 3, the ceiling-ops is 5');
    const missing = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: `# ceiling: 3\n${CLEAN_ROWS}` });
    const m = run(missing);
    expect(m.code).toBe(1);
    expect(m.out).toContain("missing the header line '# ceiling-ops: <N>'");
  });

  test('the create path never overwrites an existing allowlist; it creates one only where none exists, with rows the check fails until classed', () => {
    const root = tree({ 'src/core/ops/things.ts': `${OPS}\nexport function other(ctx: { remote?: boolean }) { return ctx.remote; }\n`, [BASELINE]: baseline(9, CLEAN_ROWS) });
    const before = readFileSync(join(root, BASELINE), 'utf8');
    const refused = run(root, ['--write']);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(`refusing to overwrite ${BASELINE}`);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    const flagged = run(root, ['--write', '--raise-ceiling']);
    expect(flagged.code).toBe(1);
    expect(flagged.out).toContain("unknown flag '--raise-ceiling'");
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    const fresh = tree({ 'src/core/ops/things.ts': OPS, 'src/core/persistence/w.ts': 'export const w = (ctx: { remote?: boolean }) => ctx.remote;\n' });
    expect(existsSync(join(fresh, BASELINE))).toBe(false);
    expect(run(fresh, ['--write']).code).toBe(0);
    const made = readFileSync(join(fresh, BASELINE), 'utf8');
    expect(made).toContain('# ceiling: 4\n# ceiling-ops: 3\n');
    const unclassed = run(fresh);
    expect(unclassed.code).toBe(1);
    expect(unclassed.out).toContain("row 'src/core/persistence/w.ts w' has no reason (note 'TODO')");
  });

  test('a ceiling that rises in a later commit fails unless that commit is the one named scope change', () => {
    const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'first');
    expect(run(root).code).toBe(0);
    const core = 'export function coreWrite(ctx: { remote?: boolean }) { return ctx.remote === false; }\n';
    writeFileSync(join(root, 'src/core/persistence-w.ts'), core);
    const raisedRows = `${CLEAN_ROWS}src/core/persistence-w.ts\tcoreWrite\t1\tWRITE-TRUST\tgates a write\n`;
    writeFileSync(join(root, BASELINE), baseline(4, raisedRows, 3));
    const dirty = run(root);
    expect(dirty.code).toBe(1);
    expect(dirty.out).toContain('the ceiling rose from 3 to 4 in the working tree');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'raise');
    const raise = git(root, 'rev-parse', 'HEAD');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`the ceiling rose from 3 to 4 in commit ${raise}`);
    writeFileSync(join(root, BASELINE), baseline(4, raisedRows, 3).replace('# ceiling: 4', `# scope-change: ${raise}\n# ceiling: 4`));
    git(root, 'commit', '-qam', 'name the scope change');
    // A sha named after the fact is forgeable (anyone can name any past rise), so only the one sha pinned in the script is honoured.
    const named = run(root);
    expect(named.code).toBe(1);
    expect(named.out).toContain('not the one commit pinned in the script');
    expect(named.out).toContain(`the ceiling rose from 3 to 4 in commit ${raise}`);
    writeFileSync(join(root, BASELINE), baseline(4, raisedRows, 3));
    git(root, 'commit', '-qam', 'unname it again');
    writeFileSync(join(root, BASELINE), baseline(4, raisedRows, 4).replace('# ceiling: 4', `# scope-change: ${raise}\n# ceiling: 4`));
    git(root, 'commit', '-qam', 'raise ops');
    const opsRaise = git(root, 'rev-parse', 'HEAD');
    const o = run(root);
    expect(o.code).toBe(1);
    expect(o.out).toContain(`the ceiling-ops rose from 3 to 4 in commit ${opsRaise}`);
    const two = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS).replace('# ceiling: 3', `# scope-change: ${raise}\n# scope-change: ${opsRaise}\n# ceiling: 3`) });
    const t = run(two);
    expect(t.code).toBe(1);
    expect(t.out).toContain('more than one scope-change line');
  });

  test('a COMMENT row may only cover reads that sit in comments', () => {
    const src = 'export function code(ctx: { remote?: boolean }) { return ctx.remote; }\n/** keyed on ctx.remote once */\nexport function documented() { return 1; }\n// closing prose about ctx.remote\n';
    const ok = tree({ 'src/core/x.ts': src,
      [BASELINE]: baseline(3, 'src/core/x.ts\t<module>\t1\tCOMMENT\tprose\nsrc/core/x.ts\tcode\t1\tTRANSPORT\tx\nsrc/core/x.ts\tdocumented\t1\tCOMMENT\tdoc\n', 0) });
    const r = run(ok);
    expect(r.out).toContain('check-remote-flag-reads: ok');
    expect(r.code).toBe(0);
    const bad = tree({ 'src/core/x.ts': src,
      [BASELINE]: baseline(3, 'src/core/x.ts\t<module>\t1\tCOMMENT\tprose\nsrc/core/x.ts\tcode\t1\tCOMMENT\tx\nsrc/core/x.ts\tdocumented\t1\tCOMMENT\tdoc\n', 0) });
    const b = run(bad);
    expect(b.code).toBe(1);
    expect(b.out).toContain('src/core/x.ts code is classed COMMENT but reads ctx.remote in code (lines 1)');
  });

  // Astra mu-137: guard-self-test.sh runs this guard on the committed fixtures; the good one must pass and each bad one must
  // fail for its own named reason only, not for a header every fixture lacks.
  test('the committed guard fixtures: good passes, and each bad one fails only for the reason it names', () => {
    const fixtures = join(REPO, 'test/fixtures/guards/check-remote-flag-reads.ts');
    const fails = (variant: string) => {
      const r = spawnSync('bun', [GUARD], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: join(fixtures, variant) } });
      return { code: r.status, fails: `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => l.startsWith('FAIL:')) };
    };
    expect(fails('good')).toEqual({ code: 0, fails: [] });
    expect(fails('bad')).toEqual({ code: 1, fails: ['FAIL: src/core/ops/pages.ts:3 1 ctx.remote read(s) in op:get_page (lines 3), the allowlist allows 0'] });
    expect(fails('bad-ceiling')).toEqual({ code: 1, fails: ['FAIL: scripts/remote-flag-reads-baseline.tsv:1 the allowlist grew: its rows sum to 1, the ceiling is 0'] });
  });

  // ---- round 20: the ratchet could be bypassed through history, class swaps, scanner gaps and a forgeable marker ----

  const SCRIPT = 'scripts/check-remote-flag-reads.ts';
  const CORE = 'export function coreWrite(ctx: { remote?: boolean }) { return ctx.remote === false; }\n';
  const RAISED_ROWS = `${CLEAN_ROWS}src/core/persistence-w.ts\tcoreWrite\t1\tWRITE-TRUST\tgates a write\n`;
  const scannerStub = (version: number): string => `// stub of the scanner for history tests\nexport const SCANNER_VERSION = ${version};\n`;
  const MARKER = '# scope-change: scanner=2 ceiling=3->4 the scanner now also reads core writes';
  const withMarkers = (text: string, ...markers: string[]): string => text.replace('# ceiling: ', `${markers.join('\n')}\n# ceiling: `);

  function repo(files: Record<string, string>): string {
    const root = tree(files);
    git(root, 'init', '-q', '-b', 'main'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'first');
    return root;
  }
  function commitAll(root: string, message: string): string {
    git(root, 'add', '-A'); git(root, 'commit', '-qm', message);
    return git(root, 'rev-parse', 'HEAD');
  }

  test('deleting the allowlist in one commit and re-creating it with a higher ceiling and new rows in the next fails', () => {
    const root = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    expect(run(root).code).toBe(0);
    git(root, 'rm', '-q', BASELINE);
    const deleted = commitAll(root, 'delete the allowlist');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(root, BASELINE), baseline(4, RAISED_ROWS, 3));
    const recreated = commitAll(root, 're-create it, higher');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`commit ${deleted} deleted ${BASELINE}`);
    expect(r.out).toContain(`the ceiling rose from 3 to 4 in commit ${recreated}`);
    expect(r.out).toContain('a new row src/core/persistence-w.ts coreWrite (1)');
  });

  test('deleting the allowlist fails even when a later commit puts the same bytes back, and in the working tree', () => {
    const root = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    const original = readFileSync(join(root, BASELINE), 'utf8');
    git(root, 'rm', '-q', BASELINE);
    const deleted = commitAll(root, 'delete the allowlist');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, BASELINE), original);
    commitAll(root, 'put it back unchanged');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`commit ${deleted} deleted ${BASELINE}`);

    const live = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    rmSync(join(live, BASELINE));
    const w = run(live);
    expect(w.code).toBe(1);
    expect(w.out).toContain(`the working tree deleted ${BASELINE}`);
  });

  test('a row cannot change class: COMMENT to TRANSPORT at the same count fails, and so does any other change except classing an OPEN row', () => {
    const quiet = '/** keyed on ctx.remote once */\nexport function documented(ctx: { remote?: boolean }) { return 1; }\n';
    const live = 'export function documented(ctx: { remote?: boolean }) { return ctx.remote ? 1 : 2; }\n';
    const root = repo({ 'src/core/x.ts': quiet, [BASELINE]: baseline(1, 'src/core/x.ts\tdocumented\t1\tCOMMENT\tprose\n', 0) });
    expect(run(root).code).toBe(0);
    writeFileSync(join(root, 'src/core/x.ts'), live);
    writeFileSync(join(root, BASELINE), baseline(1, 'src/core/x.ts\tdocumented\t1\tTRANSPORT\treads the transport\n', 0));
    const dirty = run(root);
    expect(dirty.code).toBe(1);
    expect(dirty.out).toContain('the row src/core/x.ts documented changed class from COMMENT to TRANSPORT in the working tree');
    const swap = commitAll(root, 'swap a comment for a live read');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`the row src/core/x.ts documented changed class from COMMENT to TRANSPORT in commit ${swap}`);

    const trust = repo({ 'src/core/x.ts': live, [BASELINE]: baseline(1, 'src/core/x.ts\tdocumented\t1\tWRITE-TRUST\tgates a write\n', 0) });
    writeFileSync(join(trust, BASELINE), baseline(1, 'src/core/x.ts\tdocumented\t1\tTRANSPORT\treads the transport\n', 0));
    const moved = commitAll(trust, 'reclassify');
    const t = run(trust);
    expect(t.code).toBe(1);
    expect(t.out).toContain(`changed class from WRITE-TRUST to TRANSPORT in commit ${moved}`);

    const open = repo({ 'src/core/x.ts': live, [BASELINE]: baseline(1, 'src/core/x.ts\tdocumented\t1\tOPEN\tTODO\n', 0) });
    writeFileSync(join(open, BASELINE), baseline(1, 'src/core/x.ts\tdocumented\t1\tTRANSPORT\treads the transport\n', 0));
    commitAll(open, 'class the open row');
    const o = run(open);
    expect(o.out).toContain('check-remote-flag-reads: ok');
    expect(o.code).toBe(0);
  });

  test('a shallow clone fails closed: the history cannot be read, and the message says how to fetch it', () => {
    const root = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(root, 'src/core/ops/things.ts'), `${OPS}\n`);
    commitAll(root, 'second');
    const full = mkdtempSync(join(tmpdir(), 'gbrain-remote-flag-reads-clone-'));
    const shallow = mkdtempSync(join(tmpdir(), 'gbrain-remote-flag-reads-clone-'));
    dirs.push(full, shallow);
    rmSync(full, { recursive: true }); rmSync(shallow, { recursive: true });
    git(root, 'clone', '-q', `file://${root}`, full);
    git(root, 'clone', '-q', '--depth', '1', `file://${root}`, shallow);
    expect(git(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true');
    const f = run(full);
    expect(f.out).toContain('check-remote-flag-reads: ok');
    expect(f.code).toBe(0);
    const s = run(shallow);
    expect(s.code).toBe(1);
    expect(s.out).toContain('history cannot be read');
    expect(s.out).toContain('shallow');
    expect(s.out).toContain('git fetch --unshallow');
    expect(s.out).toContain('fetch-depth: 0');
  });

  test('the scanner also counts ctx[\'remote\'], a computed destructured key, a .remote on a parameter typed as an operation context, and aliased or re-exported isRemoteCaller', () => {
    const OC = "import type { OperationContext } from './ops/contract.ts';\n";
    const root = tree({
      'src/core/ops/things.ts': OPS,
      'src/core/p1.ts': "export function bracket(ctx: { remote?: boolean }) { return ctx['remote']; }\n",
      'src/core/p2.ts': 'export function doubleQuoted(ctx: any) { return ctx["remote"]; }\n',
      'src/core/p3.ts': "export function optsBracket(opts: any) { return opts['remote']; }\n",
      'src/core/p4.ts': "export function optionalBracket(ctx: any) { return ctx?.['remote']; }\n",
      'src/core/p5.ts': "export function computed(ctx: any) { const { ['remote']: r } = ctx; return r; }\n",
      'src/core/p6.ts': `${OC}export function typed(c: OperationContext) { return c.remote; }\n`,
      'src/core/p7.ts': "import type { OperationContext as OC } from './ops/contract.ts';\nexport function aliasedType(context: OC) { return context?.remote; }\n",
      'src/core/p8.ts': `${OC}type Ctx = Readonly<OperationContext>;\nexport const arrow = (x: Ctx) => x.remote;\n`,
      'src/core/p9.ts': "export const other = {\n  name: 'other',\n  handler: async (c, p) => c.remote,\n};\n",
      'src/core/p10.ts': "import { isRemoteCaller as irc } from './remote-caller.ts';\nexport function viaImport(ctx: unknown) { return irc(ctx); }\n",
      'src/core/p11.ts': "import { isRemoteCaller } from './remote-caller.ts';\nexport { isRemoteCaller as callerIsRemote };\n",
      'src/core/p12.ts': "import { callerIsRemote } from './p11.ts';\nexport function viaReexport(ctx: unknown) { return callerIsRemote(ctx); }\n",
      'src/core/p13.ts': "export async function dynamic(ctx: unknown) { const { isRemoteCaller: q } = await import('./remote-caller.ts'); return q(ctx); }\n",
      'src/core/p14.ts': "import { isRemoteCaller } from './remote-caller.ts';\nconst f = isRemoteCaller;\nexport function viaConst(ctx: unknown) { return f(ctx); }\n",
      'src/core/n1.ts': "declare const git: (a: string, b: string[]) => string;\nexport const probe = git('r', ['remote']);\nexport function notAFlag(reader: { remote: boolean }, c: SomethingElse) { return reader.remote && c.remote; }\n",
      [BASELINE]: baseline(3, CLEAN_ROWS),
    });
    const r = run(root);
    expect(r.code).toBe(1);
    for (const hit of [
      'src/core/p1.ts:1 1 ctx.remote read(s) in bracket', 'src/core/p2.ts:1 1 ctx.remote read(s) in doubleQuoted',
      'src/core/p3.ts:1 1 ctx.remote read(s) in optsBracket', 'src/core/p4.ts:1 1 ctx.remote read(s) in optionalBracket',
      'src/core/p5.ts:1 1 ctx.remote read(s) in computed', 'src/core/p6.ts:2 1 ctx.remote read(s) in typed',
      'src/core/p7.ts:2 1 ctx.remote read(s) in aliasedType', 'src/core/p8.ts:3 1 ctx.remote read(s) in arrow',
      'src/core/p9.ts:3 1 ctx.remote read(s) in op:other',
      'src/core/p10.ts:1 1 ctx.remote read(s) in <module>', 'src/core/p10.ts:2 1 ctx.remote read(s) in viaImport',
      'src/core/p11.ts:2 1 ctx.remote read(s) in <module>', 'src/core/p12.ts:2 1 ctx.remote read(s) in viaReexport',
      'src/core/p13.ts:1 2 ctx.remote read(s) in dynamic', 'src/core/p14.ts:2 1 ctx.remote read(s) in f', 'src/core/p14.ts:3 1 ctx.remote read(s) in viaConst',
    ]) {
      expect(r.out).toContain(`FAIL: ${hit}`);
    }
    expect(r.out).not.toContain('src/core/n1.ts');
  });

  test('a scope change survives a squash merge: a content marker with the exact ceiling, in a commit that also bumps the scanner version, authorizes the rise; ceiling-ops never rises', () => {
    const files = { 'scripts/check-remote-flag-reads.ts': scannerStub(1), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) };
    const widen = (root: string): void => {
      writeFileSync(join(root, SCRIPT), scannerStub(2));
      writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
      writeFileSync(join(root, BASELINE), withMarkers(baseline(4, RAISED_ROWS, 3), MARKER));
    };
    const linear = repo(files);
    widen(linear);
    commitAll(linear, 'widen the scanner and raise the ceiling');
    const l = run(linear);
    expect(l.out).toContain('check-remote-flag-reads: ok');
    expect(l.code).toBe(0);

    const squashed = repo(files);
    git(squashed, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(squashed, SCRIPT), scannerStub(2));
    commitAll(squashed, 'widen the scanner');
    writeFileSync(join(squashed, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(squashed, BASELINE), withMarkers(baseline(4, RAISED_ROWS, 3), MARKER));
    commitAll(squashed, 'raise the ceiling');
    git(squashed, 'checkout', '-q', 'main');
    git(squashed, 'merge', '-q', '--squash', 'feature');
    git(squashed, 'commit', '-qm', 'squash merge');
    const s = run(squashed);
    expect(s.out).toContain('check-remote-flag-reads: ok');
    expect(s.code).toBe(0);

    const ops = repo(files);
    writeFileSync(join(ops, SCRIPT), scannerStub(2));
    writeFileSync(join(ops, 'src/core/ops/more.ts'), CORE);
    writeFileSync(join(ops, BASELINE), withMarkers(baseline(4, `${CLEAN_ROWS}src/core/ops/more.ts\tcoreWrite\t1\tWRITE-TRUST\tgates a write\n`, 4), MARKER));
    const opsCommit = commitAll(ops, 'raise ops too');
    const o = run(ops);
    expect(o.code).toBe(1);
    expect(o.out).toContain(`the ceiling-ops rose from 3 to 4 in commit ${opsCommit}`);
  });

  // Astra mu-106 / mu-136: a squash of the whole branch onto the trunk it forked from is one first-parent step from a
  // tree with neither the scanner nor the allowlist to the branch's final files (old-form file, the one-time widening to
  // ceiling-ops and a marker all folded in). The step creates the files, so it passes; the bypass tests stay red.
  test('a squash onto a trunk that has neither the scanner nor the allowlist passes: the step creates them with their markers', () => {
    const root = repo({ 'src/core/ops/things.ts': OPS });
    git(root, 'checkout', '-q', '-b', 'feature');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, SCRIPT), scannerStub(1));
    writeFileSync(join(root, BASELINE), `# old-form baseline: one ceiling, over the ops and verbs rows only\n# ceiling: 3\n${CLEAN_ROWS}`);
    commitAll(root, 'the old-form allowlist');
    writeFileSync(join(root, BASELINE), baseline(3, CLEAN_ROWS));
    commitAll(root, 'the one-time widening to ceiling-ops');
    writeFileSync(join(root, SCRIPT), scannerStub(2));
    writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(root, BASELINE), withMarkers(baseline(4, RAISED_ROWS, 3), MARKER));
    commitAll(root, 'widen the scanner and raise the ceiling');
    const branch = run(root);
    expect(branch.out).toContain('check-remote-flag-reads: ok');
    expect(branch.code).toBe(0);
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--squash', 'feature');
    const squash = commitAll(root, 'squash merge');
    expect(git(root, 'rev-list', '--count', 'HEAD')).toBe('2');
    expect(git(root, 'show', '--name-only', '--format=', squash).split('\n').sort()).toEqual([BASELINE, SCRIPT, 'src/core/persistence-w.ts'].sort());
    const s = run(root);
    expect(s.out).toContain('check-remote-flag-reads: ok');
    expect(s.code).toBe(0);
  });

  test('a scope-change marker cannot be forged: without a scanner bump, with other numbers, as a second marker, as a pinned-sha line, or edited or removed later', () => {
    const files = { 'scripts/check-remote-flag-reads.ts': scannerStub(1), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) };
    const raise = (root: string, markers: string[], ceiling = 4): void => {
      writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
      writeFileSync(join(root, BASELINE), withMarkers(baseline(ceiling, RAISED_ROWS, 3), ...markers));
    };

    const noBump = repo(files);
    raise(noBump, [MARKER]);
    const nb = commitAll(noBump, 'marker without touching the scanner');
    const a = run(noBump);
    expect(a.code).toBe(1);
    expect(a.out).toContain(`the scope-change marker added in commit ${nb} needs the scanner to be widened in the same commit`);
    expect(a.out).toContain(`the ceiling rose from 3 to 4 in commit ${nb}`);

    const sameVersion = repo(files);
    writeFileSync(join(sameVersion, SCRIPT), `${scannerStub(1)}// a comment edit is not a widening\n`);
    raise(sameVersion, [MARKER]);
    commitAll(sameVersion, 'edit the script without bumping');
    expect(run(sameVersion).out).toContain('needs the scanner to be widened in the same commit');

    const wrong = repo(files);
    writeFileSync(join(wrong, SCRIPT), scannerStub(2));
    raise(wrong, ['# scope-change: scanner=2 ceiling=3->9 nine is plenty']);
    const w = commitAll(wrong, 'marker names other numbers');
    const b = run(wrong);
    expect(b.code).toBe(1);
    expect(b.out).toContain('the scope-change marker says ceiling 3->9 but the ceiling went 3->4');
    expect(b.out).toContain(`the ceiling rose from 3 to 4 in commit ${w}`);

    const two = repo(files);
    writeFileSync(join(two, SCRIPT), scannerStub(2));
    raise(two, [MARKER, '# scope-change: scanner=2 ceiling=4->5 and one more']);
    commitAll(two, 'two markers at once');
    expect(run(two).out).toContain('more than one new scope-change marker');

    const sha = repo(files);
    raise(sha, []);
    const raised = commitAll(sha, 'plain raise');
    writeFileSync(join(sha, BASELINE), readFileSync(join(sha, BASELINE), 'utf8').replace('# ceiling: 4', `# scope-change: ${raised}\n# ceiling: 4`));
    commitAll(sha, 'name it afterwards');
    const c = run(sha);
    expect(c.code).toBe(1);
    expect(c.out).toContain('not the one commit pinned in the script');

    const edited = repo(files);
    writeFileSync(join(edited, SCRIPT), scannerStub(2));
    raise(edited, [MARKER]);
    commitAll(edited, 'the real scope change');
    expect(run(edited).code).toBe(0);
    writeFileSync(join(edited, BASELINE), readFileSync(join(edited, BASELINE), 'utf8').replace('ceiling=3->4', 'ceiling=3->40'));
    const rewritten = commitAll(edited, 'edit the marker');
    const e = run(edited);
    expect(e.code).toBe(1);
    expect(e.out).toContain(`a scope-change marker was edited or removed in commit ${rewritten}`);
    writeFileSync(join(edited, BASELINE), readFileSync(join(edited, BASELINE), 'utf8').replace(/^# scope-change:.*\n/m, ''));
    const removed = commitAll(edited, 'remove the marker');
    expect(run(edited).out).toContain(`a scope-change marker was edited or removed in commit ${removed}`);
  });
  // ---- round 20, carbon review: rule 7 for every class, merges, and one test per scanner bypass ----

  // A row may carry a sixth column: how many of its reads sit in comments. The rest are code reads, and a row never
  // allows more code reads than count minus that number, so a comment read cannot be swapped for a code read in any class.
  const MIXED = '/** keyed on ctx.remote once */\nexport function mixed(ctx: { remote?: boolean }) { return ctx.remote ? 1 : 2; }\n';
  const SWAPPED = 'export function mixed(ctx: { remote?: boolean }) { return ctx.remote ? ctx.remote : 2; }\n';
  const mixedRow = (cls: string, comments: string = '\t1'): string => `src/core/x.ts\tmixed\t2\t${cls}\tnote${comments}\n`;

  for (const cls of ['TRANSPORT', 'WRITE-TRUST']) {
    test(`a ${cls} row cannot swap a comment read for a code read, by hand or in a commit; dropping its comment cover later fails too`, () => {
      const root = repo({ 'src/core/x.ts': MIXED, [BASELINE]: baseline(2, mixedRow(cls), 0) });
      const ok = run(root);
      expect(ok.out).toContain('check-remote-flag-reads: ok');
      expect(ok.code).toBe(0);
      writeFileSync(join(root, 'src/core/x.ts'), SWAPPED);
      const dirty = run(root);
      expect(dirty.code).toBe(1);
      expect(dirty.out).toContain('src/core/x.ts mixed reads ctx.remote in code 2 time(s), the row allows 1');
      commitAll(root, 'swap the comment for a second code read');
      const swapped = run(root);
      expect(swapped.code).toBe(1);
      expect(swapped.out).toContain('src/core/x.ts mixed reads ctx.remote in code 2 time(s), the row allows 1');

      const cover = repo({ 'src/core/x.ts': MIXED, [BASELINE]: baseline(2, mixedRow(cls), 0) });
      writeFileSync(join(cover, BASELINE), baseline(2, mixedRow(cls, ''), 0));
      const dropped = commitAll(cover, 'drop the comment cover');
      const d = run(cover);
      expect(d.code).toBe(1);
      expect(d.out).toContain(`the row src/core/x.ts mixed allows more code reads (from 1 to 2) in commit ${dropped}`);

      const bad = repo({ 'src/core/x.ts': MIXED, [BASELINE]: baseline(2, mixedRow(cls, '\t5'), 0) });
      const b = run(bad);
      expect(b.code).toBe(1);
      expect(b.out).toContain('comments column');
    });
  }

  test('--prune keeps the comment column in step with the reads it lowers', () => {
    const root = tree({ 'src/core/x.ts': 'export function mixed(ctx: { remote?: boolean }) { return ctx.remote ? 1 : 2; }\n', [BASELINE]: baseline(2, mixedRow('TRANSPORT'), 0) });
    expect(run(root).code).toBe(1);
    const p = run(root, ['--prune']);
    expect(p.code).toBe(0);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toContain('src/core/x.ts\tmixed\t1\tTRANSPORT\tnote\n');
    expect(run(root).code).toBe(0);
  });

  test('a unit with no code read must be classed COMMENT, whatever class its row has', () => {
    const quiet = '/** keyed on ctx.remote once */\nexport function documented(ctx: { remote?: boolean }) { return 1; }\n';
    for (const cls of ['TRANSPORT', 'WRITE-TRUST']) {
      const root = tree({ 'src/core/x.ts': quiet, [BASELINE]: baseline(1, `src/core/x.ts\tdocumented\t1\t${cls}\tnote\t1\n`, 0) });
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`src/core/x.ts documented is classed ${cls} but reads ctx.remote only in comments: class it COMMENT`);
    }
    const ok = tree({ 'src/core/x.ts': quiet, [BASELINE]: baseline(1, 'src/core/x.ts\tdocumented\t1\tCOMMENT\tprose\n', 0) });
    expect(run(ok).code).toBe(0);
  });

  test('the repository allowlist: every row with a comment read carries its comment count, no live row sits on comments only, and sources_list is COMMENT', async () => {
    const { scanTree } = await import('../scripts/check-remote-flag-reads.ts');
    const reads = new Map(scanTree(REPO).map((u) => [`${u.path}\t${u.unit}`, { code: u.codeLines.length, comments: u.lines.length - u.codeLines.length }]));
    const rows = readFileSync(join(REPO, BASELINE), 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#')).map((l) => l.split('\t'));
    const noCode = rows.filter((r) => r[3] !== 'COMMENT' && reads.get(`${r[0]}\t${r[1]}`)?.code === 0).map((r) => `${r[0]} ${r[1]} ${r[3]}`);
    expect(noCode).toEqual([]);
    const uncovered = rows.filter((r) => r[3] !== 'COMMENT' && (reads.get(`${r[0]}\t${r[1]}`)?.comments ?? 0) > 0 && Number(r[5]) !== reads.get(`${r[0]}\t${r[1]}`)!.comments).map((r) => `${r[0]} ${r[1]}`);
    expect(uncovered).toEqual([]);
    expect(rows.find((r) => r[0] === 'src/core/ops/sources.ts' && r[1] === 'op:sources_list')?.[3]).toBe('COMMENT');
  });

  test('the notes of the search, get_page body and valid-time rows name the read that remains, not a forward to a policy helper that no longer gets it', () => {
    const rows = readFileSync(join(REPO, BASELINE), 'utf8').split('\n').filter((l) => /^src\/core\/ops\/(search|get-page-body|valid-time-read)\.ts\t/.test(l)).map((l) => l.split('\t'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => /preview-aware helper\/policy answer: (Forwards ctx\.remote to (resolveExcludePrivatePages|worldOnlyFacts)|heldRowsForCaller)/.test(r[4] ?? '')).map((r) => `${r[0]} ${r[1]}`)).toEqual([]);
  });

  test('a merge commit that puts back a shrunk version fails, because history is read with merges kept (--full-history -m)', () => {
    const root = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    const first = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(root, 'README.md'), 'side work\n');
    commitAll(root, 'side work');
    git(root, 'checkout', '-q', 'main');
    writeFileSync(join(root, 'src/core/ops/things.ts'), OPS.replace('  handler: async (ctx: { remote?: boolean }) => (ctx?.remote ? 1 : 2),', '  handler: async () => 1,'));
    writeFileSync(join(root, BASELINE), baseline(2, 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\t1\n'));
    commitAll(root, 'shrink: the op no longer reads the flag');
    expect(run(root).code).toBe(0);
    git(root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
    git(root, 'checkout', first, '--', 'src/core/ops/things.ts', BASELINE);
    git(root, 'commit', '-qm', 'merge side, and put the old files back');
    const merge = git(root, 'rev-parse', 'HEAD');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`the ceiling rose from 2 to 3 in commit ${merge}`);
  });

  const bypasses: Array<[string, Record<string, string>, string]> = [
    ["ctx['remote']", { 'src/core/q.ts': "export function f(ctx: any) { return ctx['remote']; }\n" }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ['a computed destructured key', { 'src/core/q.ts': "export function f(ctx: any) { const { ['remote']: r } = ctx; return r; }\n" }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ['an assignment destructuring: ({ remote } = ctx)', { 'src/core/q.ts': 'export function f(ctx: any) { let remote; ({ remote } = ctx); return remote; }\n' }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ['an assignment destructuring with a rename: ({ remote: r } = ctx)', { 'src/core/q.ts': 'export function f(ctx: any) { let r; ({ remote: r } = ctx); return r; }\n' }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ["an assignment destructuring with a computed key: ({ ['remote']: r } = ctx)", { 'src/core/q.ts': "export function f(ctx: any) { let r; ({ ['remote']: r } = ctx); return r; }\n" }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ['a reversed comparison: false === c.remote', { 'src/core/q.ts': 'export function f(c: any) { return false === c.remote; }\n' }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ['a reversed comparison with a bare name: true !== remote', { 'src/core/q.ts': 'export function f(remote: boolean) { return true !== remote; }\n' }, 'src/core/q.ts:1 1 ctx.remote read(s) in f'],
    ['a bare isRemoteCaller passed as a callback', { 'src/core/q.ts': "import { isRemoteCaller } from './rc.ts';\nexport function f(xs: Array<() => boolean>) { return xs.filter(isRemoteCaller); }\n" }, 'src/core/q.ts:2 1 ctx.remote read(s) in f'],
    ['a bare isRemoteCaller passed as an argument', { 'src/core/q.ts': "import { isRemoteCaller } from './rc.ts';\ndeclare function guard(a: string, p: () => boolean): void;\nexport function f() { guard('m', isRemoteCaller); }\n" }, 'src/core/q.ts:3 1 ctx.remote read(s) in f'],
    ['an import alias of isRemoteCaller', { 'src/core/q.ts': "import { isRemoteCaller as irc } from './rc.ts';\nexport function f(ctx: unknown) { return irc(ctx); }\n" }, 'src/core/q.ts:2 1 ctx.remote read(s) in f'],
    ['a re-export alias of isRemoteCaller used in another file', { 'src/core/q.ts': "export { isRemoteCaller as callerIsRemote } from './rc.ts';\n", 'src/core/r.ts': "import { callerIsRemote } from './q.ts';\nexport function g(ctx: unknown) { return callerIsRemote(ctx); }\n" }, 'src/core/r.ts:2 1 ctx.remote read(s) in g'],
    ['a destructured alias of isRemoteCaller', { 'src/core/q.ts': "export async function f(ctx: unknown) { const { isRemoteCaller: q } = await import('./rc.ts'); return q(ctx); }\n" }, 'src/core/q.ts:1 2 ctx.remote read(s) in f'],
    ['.remote on a parameter typed as an operation context', { 'src/core/q.ts': "import type { OperationContext } from './ops/contract.ts';\nexport function f(c: OperationContext) { return c.remote; }\n" }, 'src/core/q.ts:2 1 ctx.remote read(s) in f'],
  ];
  for (const [name, files, hit] of bypasses) {
    test(`the scanner counts ${name}`, () => {
      const r = run(tree({ ...files, [BASELINE]: baseline(0, '', 0) }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(`FAIL: ${hit}`);
    });
  }

  test('the scanner does not count a git remote object compared in reverse, a mention of the name remote in an array, or reader.remote left uncompared', () => {
    const r = run(tree({
      'src/core/n.ts': "declare const git: (a: string, b: string[]) => string;\nexport const probe = git('r', ['remote']);\nexport function g(remote: { sha: string }, s: string) { return s !== remote.sha; }\nexport function h(reader: { remote: boolean }) { return reader.remote; }\n",
      [BASELINE]: baseline(0, '', 0),
    }));
    expect(r.out).toContain('check-remote-flag-reads: ok');
    expect(r.code).toBe(0);
  });

  // ---- round 21: marker problems are reported, ceiling-ops stays, call/apply/bind and parameter defaults are reads, scanner history is monotonic ----

  test('N1: a malformed scope-change line fails the check instead of passing silently', () => {
    for (const line of [
      '# scope-change: scanner=2 ceiling=3->4',
      '# scope-change: scanner=two ceiling=3->4 words',
      '# scope-change: scanner=2 ceiling=3=>4 words',
      '# scope-change: whatever it was',
    ]) {
      const root = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: withMarkers(baseline(3, CLEAN_ROWS), line) });
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain('is neither the pinned legacy sha nor');
      expect(r.out).toContain(`'${line}'`);
    }
    const good = tree({ 'src/core/ops/things.ts': OPS, [BASELINE]: withMarkers(baseline(3, CLEAN_ROWS), '# scope-change: scanner=2 ceiling=2->3 a well-formed marker') });
    const g = run(good);
    expect(g.out).toContain('check-remote-flag-reads: ok');
    expect(g.code).toBe(0);
  });

  const noOps = (text: string): string => text.replace(/^# ceiling-ops: \d+\n/m, '');

  test('N2: once the allowlist has `# ceiling-ops:` no commit may remove it, so a remove-then-re-add cannot reach the ceiling-ops widening excuse', () => {
    const root = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(root, BASELINE), noOps(baseline(3, CLEAN_ROWS)));
    const removed = commitAll(root, 'remove the ceiling-ops line');
    writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(root, BASELINE), baseline(4, RAISED_ROWS, 3));
    commitAll(root, 're-add ceiling-ops with a higher ceiling and a new row');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`removed '# ceiling-ops:' in commit ${removed}`);

    const live = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(live, BASELINE), noOps(baseline(3, CLEAN_ROWS)));
    const l = run(live);
    expect(l.code).toBe(1);
    expect(l.out).toContain("removed '# ceiling-ops:' in the working tree");

    // The one-time widening (a file that never had ceiling-ops gains it) stays excused by its shape.
    const legacy = repo({ 'src/core/ops/things.ts': OPS, [BASELINE]: noOps(baseline(3, CLEAN_ROWS)) });
    writeFileSync(join(legacy, BASELINE), baseline(3, CLEAN_ROWS));
    commitAll(legacy, 'introduce ceiling-ops');
    const k = run(legacy);
    expect(k.out).toContain('check-remote-flag-reads: ok');
    expect(k.code).toBe(0);
  });

  test('N3: isRemoteCaller.call, .apply and .bind, bare or through an alias, are reads', () => {
    for (const method of ['call', 'apply', 'bind']) {
      const args = method === 'apply' ? 'null, [ctx]' : method === 'call' ? 'null, ctx' : 'null';
      const bare = run(tree({
        'src/core/q.ts': `import { isRemoteCaller } from './rc.ts';\nexport function f(ctx: unknown) { return isRemoteCaller.${method}(${args}); }\n`,
        [BASELINE]: baseline(0, '', 0),
      }));
      expect(bare.code).toBe(1);
      expect(bare.out).toContain('FAIL: src/core/q.ts:2 1 ctx.remote read(s) in f');
      const aliased = run(tree({
        'src/core/q.ts': `import { isRemoteCaller as irc } from './rc.ts';\nexport function f(ctx: unknown) { return irc.${method}(${args}); }\n`,
        [BASELINE]: baseline(0, '', 0),
      }));
      expect(aliased.code).toBe(1);
      expect(aliased.out).toContain('FAIL: src/core/q.ts:2 1 ctx.remote read(s) in f');
    }
    const named = run(tree({
      'src/core/q.ts': "import { isRemoteCaller } from './rc.ts';\nexport function f() { return isRemoteCaller.name; }\n",
      [BASELINE]: baseline(0, '', 0),
    }));
    expect(named.out).not.toContain('in f');
  });

  test('K5b: a .remote read in a default value of a context-typed parameter is a read: the type scopes the whole function, not only its body', () => {
    const OC = "import type { OperationContext } from './ops/contract.ts';\n";
    const cases: Array<[string, string, string]> = [
      ['a function declaration', `${OC}export function f(c: OperationContext, r = c.remote) { return r; }\n`, 'src/core/q.ts:2 1 ctx.remote read(s) in f'],
      ['an arrow function', `${OC}export const g = (c: OperationContext, r = c.remote) => r;\n`, 'src/core/q.ts:2 1 ctx.remote read(s) in g'],
      ['an operation handler', "export const h = {\n  name: 'dflt',\n  handler: async (c: any, r = c.remote) => r,\n};\n", 'src/core/q.ts:3 1 ctx.remote read(s) in op:dflt'],
    ];
    for (const [, src, hit] of cases) {
      const r = run(tree({ 'src/core/q.ts': src, [BASELINE]: baseline(0, '', 0) }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(`FAIL: ${hit}`);
    }
  });

  const STALE_SRC = '/** keyed on ctx.remote once */\n// and again, ctx.remote, in prose\nexport function mixed(ctx: { remote?: boolean }) { return ctx.remote ? 1 : 2; }\n';
  const STALE_ROW = (comments: string): string => `src/core/x.ts\tmixed\t3\tTRANSPORT\tnote${comments}\n`;

  test('K5a: a code allowance above the code reads is stale (a slot that went from code to a comment must not go back to code), and --prune raises the comment column to cover it', () => {
    // One code read and two comments, but the row still allows two code reads (count 3, comments 1).
    const root = tree({ 'src/core/x.ts': STALE_SRC, [BASELINE]: baseline(3, STALE_ROW('\t1'), 0) });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('src/core/x.ts mixed allows 2 code read(s) but the unit reads ctx.remote in code 1 time(s)');
    const p = run(root, ['--prune']);
    expect(p.code).toBe(0);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toContain('src/core/x.ts\tmixed\t3\tTRANSPORT\tnote\t2\n');
    expect(run(root).code).toBe(0);
    // The slot cannot go back to code: a second code read in place of a comment now fails.
    writeFileSync(join(root, 'src/core/x.ts'), '/** keyed on ctx.remote once */\nexport function mixed(ctx: { remote?: boolean }) { return ctx.remote ? ctx.remote : 2; }\n');
    const back = run(root);
    expect(back.code).toBe(1);
    expect(back.out).toContain('src/core/x.ts mixed reads ctx.remote in code 2 time(s), the row allows 1');
    // A row with the exact comment column passes, and a COMMENT row is not held to the allowance rule.
    const exact = tree({ 'src/core/x.ts': STALE_SRC, [BASELINE]: baseline(3, STALE_ROW('\t2'), 0) });
    expect(run(exact).code).toBe(0);
    const quiet = '/** keyed on ctx.remote once */\nexport function documented() { return 1; }\n';
    const comment = tree({ 'src/core/x.ts': quiet, [BASELINE]: baseline(1, 'src/core/x.ts\tdocumented\t1\tCOMMENT\tprose\n', 0) });
    expect(run(comment).code).toBe(0);
  });

  const stub = scannerStub;
  const MARKER3 = '# scope-change: scanner=3 ceiling=3->4 the scanner now also reads core writes';
  const widened = (root: string, version: number, marker: string): string => {
    writeFileSync(join(root, SCRIPT), stub(version));
    writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(root, BASELINE), withMarkers(baseline(4, RAISED_ROWS, 3), marker));
    return commitAll(root, `widen the scanner to ${version} and add the marker`);
  };

  test('K3 (1): the scanner version before a marker step is the script as of the previous baseline version: lowering SCANNER_VERSION in one commit and restoring it with a marker in the next fails', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(root, SCRIPT), stub(1));
    const lowered = commitAll(root, 'lower the scanner version, baseline untouched');
    const y = widened(root, 2, MARKER);
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`the scope-change marker added in commit ${y} needs the scanner to be widened in the same commit: it names scanner=2, and ${SCRIPT} was already at SCANNER_VERSION 2 before it`);
    expect(r.out).toContain(lowered);
  });

  test('K3 (1): a scanner bump in one commit and its marker in the next is one widening, judged against the script at the previous baseline version', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(root, SCRIPT), stub(3));
    commitAll(root, 'bump the scanner version first');
    widened(root, 3, MARKER3);
    const r = run(root);
    expect(r.out).toContain('check-remote-flag-reads: ok');
    expect(r.code).toBe(0);
  });

  test('K3 (2): a new marker must name a scanner version above every marker already in the file, not only above the script', () => {
    const earlier = '# scope-change: scanner=3 ceiling=2->3 an earlier widening';
    const root = repo({ [SCRIPT]: stub(1), 'src/core/ops/things.ts': OPS, [BASELINE]: withMarkers(baseline(3, CLEAN_ROWS), earlier) });
    const y = widened(root, 2, `${earlier}\n${MARKER}`);
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`in commit ${y}`);
    expect(r.out).toContain('at or below the scanner version 3 an earlier marker already names');
  });

  test('K3 (3): SCANNER_VERSION never decreases across the script history, whatever the baseline did, and not in the working tree', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    expect(run(root).code).toBe(0);
    writeFileSync(join(root, SCRIPT), stub(1));
    const lowered = commitAll(root, 'lower the scanner version');
    writeFileSync(join(root, SCRIPT), stub(2));
    commitAll(root, 'restore it');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${SCRIPT}:1 SCANNER_VERSION decreased from 2 to 1 in commit ${lowered}`);

    const up = repo({ [SCRIPT]: stub(1), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(up, SCRIPT), stub(2));
    commitAll(up, 'raise the scanner version');
    writeFileSync(join(up, SCRIPT), `${stub(2)}// same version\n`);
    commitAll(up, 'edit the script, same version');
    const u = run(up);
    expect(u.out).toContain('check-remote-flag-reads: ok');
    expect(u.code).toBe(0);

    const live = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    writeFileSync(join(live, SCRIPT), stub(1));
    const l = run(live);
    expect(l.code).toBe(1);
    expect(l.out).toContain(`${SCRIPT}:1 SCANNER_VERSION decreased from 2 to 1 in the working tree`);
  });

  // Gemini round 8 G2: a commit that deleted or renamed the script handed the next step a scanner version of 0, so restoring
  // the script at the same version with a marker passed as a widening. The script is never deleted or renamed, and the
  // version a step starts from is the highest the script ever declared up to the previous baseline version.
  const touchBaseline = (root: string): void => {
    writeFileSync(join(root, BASELINE), readFileSync(join(root, BASELINE), 'utf8').replace('# test baseline', '# test baseline (touched)'));
  };
  const restoredWithMarker = (root: string): string => {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, SCRIPT), stub(2));
    writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(root, BASELINE), withMarkers(baseline(4, RAISED_ROWS, 3), MARKER));
    return commitAll(root, 'restore the script at the same version and add a marker');
  };

  test('G2: deleting the script in one commit and restoring it at the same version with a marker in the next fails', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    expect(run(root).code).toBe(0);
    git(root, 'rm', '-q', SCRIPT);
    touchBaseline(root);
    const deleted = commitAll(root, 'delete the script, touch the baseline');
    const y = restoredWithMarker(root);
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${SCRIPT}:1 commit ${deleted} deleted or renamed ${SCRIPT}`);
    expect(r.out).toContain(`the scope-change marker added in commit ${y} needs the scanner to be widened in the same commit: it names scanner=2, and ${SCRIPT} was already at SCANNER_VERSION 2 before it`);
  });

  test('G2: renaming the script with git mv in one commit and restoring it with a marker in the next fails', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    git(root, 'mv', SCRIPT, 'scripts/check-remote-flag-reads-old.ts');
    touchBaseline(root);
    const renamed = commitAll(root, 'rename the script, touch the baseline');
    git(root, 'rm', '-q', 'scripts/check-remote-flag-reads-old.ts');
    const y = restoredWithMarker(root);
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${SCRIPT}:1 commit ${renamed} deleted or renamed ${SCRIPT}`);
    expect(r.out).toContain(`the scope-change marker added in commit ${y} needs the scanner to be widened in the same commit: it names scanner=2, and ${SCRIPT} was already at SCANNER_VERSION 2 before it`);
  });

  test('G2: a script restored in a commit that leaves the baseline alone still starts the next marker step at its highest version', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    git(root, 'rm', '-q', SCRIPT);
    touchBaseline(root);
    commitAll(root, 'delete the script, touch the baseline');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, SCRIPT), stub(2));
    commitAll(root, 'restore the script, baseline untouched');
    writeFileSync(join(root, 'src/core/persistence-w.ts'), CORE);
    writeFileSync(join(root, BASELINE), withMarkers(baseline(4, RAISED_ROWS, 3), MARKER));
    const y = commitAll(root, 'add a marker, scanner unchanged');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`the scope-change marker added in commit ${y} needs the scanner to be widened in the same commit: it names scanner=2, and ${SCRIPT} was already at SCANNER_VERSION 2 before it`);
  });

  test('G2: the working tree may not delete the script either', () => {
    const root = repo({ [SCRIPT]: stub(2), 'src/core/ops/things.ts': OPS, [BASELINE]: baseline(3, CLEAN_ROWS) });
    rmSync(join(root, SCRIPT));
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${SCRIPT}:1 the working tree deleted or renamed ${SCRIPT}`);
  });

  // ---- round 23: scanner gaps (interface heritage, exported aliases, call spellings), prune allowance, exclusive create ----

  const RC_IMPORT = "import { isRemoteCaller } from './remote-caller.ts';\n";
  const unitsOfSource = async (source: string, aliasExports: string[] = []): Promise<Record<string, number>> => {
    const { scanSource } = await import('../scripts/check-remote-flag-reads.ts');
    return Object.fromEntries(scanSource('src/core/a.ts', source, new Set(aliasExports)).map((u) => [u.unit, u.count]));
  };

  test('mu-105/mu-133: .remote on a parameter typed by an interface that extends an operation context is a read (also through a chain, an import alias, a qualified name and a wrapped type argument)', async () => {
    const OC = "import type { OperationContext, ForwardedOperationContext as FOC } from './ops/contract.ts';\nimport type * as C from './ops/contract.ts';\n";
    expect(await unitsOfSource(`${OC}interface Preview extends OperationContext {}\nexport function inspect(c: Preview) { return c.remote; }\n`)).toEqual({ inspect: 1 });
    expect(await unitsOfSource(`${OC}interface A extends OperationContext { extra: number }\ninterface B extends A {}\nexport const viaChain = (c: B) => c?.remote;\n`)).toEqual({ viaChain: 1 });
    expect(await unitsOfSource(`${OC}interface P extends FOC {}\nexport function aliased(c: P) { return c['remote']; }\n`)).toEqual({ aliased: 1 });
    expect(await unitsOfSource(`${OC}interface Q extends C.OperationContext {}\nexport function qualified(c: Q) { return c.remote; }\n`)).toEqual({ qualified: 1 });
    expect(await unitsOfSource(`${OC}interface R extends Readonly<OperationContext> {}\nexport function wrapped(c: R) { return c.remote; }\n`)).toEqual({ wrapped: 1 });
    // an interface that extends something unrelated stays unflagged
    expect(await unitsOfSource("interface Other extends Base {}\nexport function plain(c: Other) { return c.remote; }\n")).toEqual({});
  });

  test('mu-134: an exported alias of isRemoteCaller (export const, a same-name export specifier of a local alias) makes importing consumers visible', async () => {
    const { scanTree } = await import('../scripts/check-remote-flag-reads.ts');
    const root = tree({
      'src/core/a1.ts': `${RC_IMPORT}export const callerCheck = isRemoteCaller;\n`,
      'src/core/b1.ts': "import { callerCheck } from './a1.ts';\nexport function useConst(ctx: unknown) { return callerCheck(ctx); }\n",
      'src/core/a2.ts': `${RC_IMPORT}const localCheck = isRemoteCaller;\nexport { localCheck };\n`,
      'src/core/b2.ts': "import { localCheck } from './a2.ts';\nexport function useSpecifier(ctx: unknown) { return localCheck(ctx); }\n",
      'src/core/a3.ts': `${RC_IMPORT}export let letCheck = isRemoteCaller, other = 1;\n`,
      'src/core/b3.ts': "import { letCheck as lc } from './a3.ts';\nexport function useLet(ctx: unknown) { return lc(ctx); }\n",
      'src/core/a4.ts': "import { callerCheck } from './a1.ts';\nexport const second = callerCheck;\n",
      'src/core/b4.ts': "import { second } from './a4.ts';\nexport function useChain(ctx: unknown) { return second(ctx); }\n",
      'src/core/n1.ts': "const unrelated = (x: unknown) => x;\nexport { unrelated };\n",
      'src/core/n2.ts': "import { unrelated } from './n1.ts';\nexport function noRead(ctx: unknown) { return unrelated(ctx); }\n",
    });
    const reads = new Set(scanTree(root).map((u) => `${u.path} ${u.unit} ${u.count}`));
    for (const hit of ['src/core/b1.ts useConst 1', 'src/core/b2.ts useSpecifier 1', 'src/core/b3.ts useLet 1', 'src/core/b4.ts useChain 1']) expect(reads).toContain(hit);
    expect([...reads].filter((r) => r.startsWith('src/core/n'))).toEqual([]);
    // the same-name specifier of isRemoteCaller itself stays visible to its importers (they call it under its own name)
    const same = tree({
      'src/core/a.ts': `${RC_IMPORT}export { isRemoteCaller };\n`,
      'src/core/b.ts': "import { isRemoteCaller } from './a.ts';\nexport function useSame(ctx: unknown) { return isRemoteCaller(ctx); }\n",
    });
    expect(scanTree(same).map((u) => `${u.path} ${u.unit} ${u.count}`)).toContain('src/core/b.ts useSame 1');
  });

  test('mu-135: isRemoteCaller called with whitespace, a comment or an optional call before the paren counts one read, like isRemoteCaller(ctx), bare or through a namespace or alias', async () => {
    const call = (spelling: string): string => `${RC_IMPORT}export function example(ctx: unknown) { return ${spelling}; }\n`;
    for (const spelling of ['isRemoteCaller(ctx)', 'isRemoteCaller (ctx)', 'isRemoteCaller\t(ctx)', 'isRemoteCaller\n  (ctx)', 'isRemoteCaller /* why */ (ctx)', 'isRemoteCaller // why\n  (ctx)', 'isRemoteCaller?.(ctx)', 'isRemoteCaller ?. (ctx)', 'isRemoteCaller!(ctx)', 'ns.isRemoteCaller (ctx)', 'ns.isRemoteCaller?.(ctx)']) {
      expect({ spelling, units: await unitsOfSource(call(spelling)) }).toEqual({ spelling, units: { example: 1 } });
    }
    // an aliased call with the same spellings is still one read, and the import line is its own
    expect(await unitsOfSource("import { isRemoteCaller as irc } from './remote-caller.ts';\nexport function viaAlias(ctx: unknown) { return irc?.(ctx) && irc (ctx); }\n")).toEqual({ '<module>': 1, viaAlias: 2 });
    // end to end: the check fails the new read in a CLI run
    const r = run(tree({ 'src/core/q.ts': call('isRemoteCaller (ctx)'), [BASELINE]: baseline(0, '', 0) }));
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: src/core/q.ts:2 1 ctx.remote read(s) in example');
  });

  test('mu-138: --prune never raises the executable-read allowance: a row of count 2 with 1 comment over a unit with 2 code reads is refused and left untouched', () => {
    const src = 'export function mixed(ctx: { remote?: boolean }) { return ctx.remote ? ctx.remote : 2; }\n';
    const row = 'src/core/x.ts\tmixed\t2\tTRANSPORT\tnote\t1\n';
    const root = tree({ 'src/core/x.ts': src, [BASELINE]: baseline(2, row, 0) });
    const before = readFileSync(join(root, BASELINE), 'utf8');
    const first = run(root);
    expect(first.code).toBe(1);
    expect(first.out).toContain('src/core/x.ts mixed reads ctx.remote in code 2 time(s), the row allows 1');
    const p = run(root, ['--prune']);
    expect(p.code).toBe(1);
    expect(p.out).toContain('refusing to write');
    expect(p.out).toContain('src/core/x.ts mixed');
    expect(readFileSync(join(root, BASELINE), 'utf8')).toBe(before);
    expect(run(root).code).toBe(1);
    // a shrink that only lowers the count keeps working, and a comment slot may still be turned into a code-free count
    const ok = tree({ 'src/core/x.ts': src, [BASELINE]: baseline(3, 'src/core/x.ts\tmixed\t3\tTRANSPORT\tnote\t1\n', 0) });
    expect(run(ok, ['--prune']).code).toBe(0);
    expect(readFileSync(join(ok, BASELINE), 'utf8')).toContain('src/core/x.ts\tmixed\t2\tTRANSPORT\tnote\n');
    expect(run(ok).code).toBe(0);
  });

  test('mu-139: --write creates the baseline exclusively: one created by another process between the existence check and the write is not overwritten', async () => {
    const root = tree({ 'src/core/ops/.keep': '' });
    const fifo = join(root, 'src/core/a.ts');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const child = spawn('bun', [GUARD, '--write'], { env: { ...process.env, GBRAIN_GUARD_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout!.on('data', (d) => { output += d; });
    child.stderr!.on('data', (d) => { output += d; });
    const exited = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
    // The scan blocks reading the pipe, so the existence check is behind it once a reader has the pipe open.
    let fd = -1;
    const deadline = Date.now() + 30_000;
    while (fd < 0) {
      try { fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK); } catch (e) {
        if (Date.now() > deadline) { child.kill(); throw e; }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const classified = baseline(1, 'src/core/a.ts\tgate\t1\tWRITE-TRUST\tgates a write\n', 0);
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, BASELINE), classified);
    writeSync(fd, 'export function gate(ctx: { remote?: boolean }) { return ctx.remote === false; }\n');
    closeSync(fd);
    const code = await exited;
    expect({ code, wrote: readFileSync(join(root, BASELINE), 'utf8') }).toEqual({ code: 1, wrote: classified });
    expect(output).toContain('refusing to overwrite');
    expect(output).not.toContain('check-remote-flag-reads: created');
  }, 60_000);
});
