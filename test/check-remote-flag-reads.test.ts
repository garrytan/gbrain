/**
 * scripts/check-remote-flag-reads.ts: a new `ctx.remote` read anywhere under src/
 * (or plugins/) outside scripts/remote-flag-reads-baseline.tsv fails, a row above
 * the current count fails as stale, a grown ceiling (or rows summing above it)
 * fails, and a clean tree passes. Builds tiny fixture trees under mkdtemp and
 * runs the script with GBRAIN_GUARD_ROOT, like test/scripts/chunk-visibility-ratchet.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const CLEAN_ROWS = 'src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\nsrc/core/ops/things.ts\top:get_thing\t1\tTRANSPORT\treads the transport\n';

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
    expect(text).toContain('src/core/ops/things.ts\tgate\t2\tWRITE-TRUST\tgates a write\n');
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
    expect(run(root).code).toBe(0);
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
});
