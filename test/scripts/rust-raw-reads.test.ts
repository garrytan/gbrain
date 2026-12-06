/**
 * scripts/check-rust-raw-reads.ts: a raw-SQL call on the Rust-served surface needs a typed member, a capability
 * test, or a baseline row with a real reason. Fixture trees live under test/fixtures/guards/check-rust-raw-reads.ts
 * (the guard self-test in `bun run verify` runs the same trees).
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..', '..');
const GUARD = join(REPO, 'scripts', 'check-rust-raw-reads.ts');
const FIXTURES = join(REPO, 'test', 'fixtures', 'guards', 'check-rust-raw-reads.ts');

function run(root: string, args: string[] = []) {
  const r = spawnSync('bun', [GUARD, ...args], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe('check-rust-raw-reads.ts', () => {
  test('a new raw read with no row fails, naming file:line and how to fix it', () => {
    const r = run(join(FIXTURES, 'bad'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('src/core/ops/new-read.ts:2 readNames() calls executeRaw');
    expect(r.out).toContain('read through a typed BrainEngine member');
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv');
  });

  test('a rethrow of the refusal is not an answer: the duplicate-import shape that broke `sources add` fails', () => {
    const r = run(join(FIXTURES, 'bad-rethrow'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('src/core/duplicate-import-check.ts:5 findPrior() calls executeRaw');
  });

  test('typed member path, capability test, and explained rows pass; engine files, forwarders and other areas are not counted', () => {
    const r = run(join(FIXTURES, 'good'));
    expect(r.code).toBe(0);
    expect(r.out).toContain('4 raw call(s)');
    expect(r.out).toContain('4 baseline row(s)');
    expect(r.out).toContain('1 known-gap');
  });

  test('a stale row (the call is gone) fails', () => {
    const r = run(join(FIXTURES, 'bad-stale'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv:2 stale row: src/core/ops/gone.ts readGone()');
  });

  test('a placeholder reason fails as an unexplained row', () => {
    const r = run(join(FIXTURES, 'bad-unexplained'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('unexplained row');
  });

  test('a refusal-handled row must cite a line that handles the refusal', () => {
    const r = run(join(FIXTURES, 'bad-cite'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('reason does not hold: src/core/ops/new-read.ts:1');
  });

  test('a row in the old six-column shape fails as malformed, naming the eight columns', () => {
    const r = run(join(FIXTURES, 'bad-columns'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv:2 malformed row: want path, function, callee, count, kind, c1, user_visible, reason (8 tab columns)');
  });

  test('c1 and user_visible must each be yes or no; an invalid or empty flag fails', () => {
    const r = run(join(FIXTURES, 'bad-flags'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv:2 c1 must be yes or no, got "maybe"');
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv:2 user_visible must be yes or no, got ""');
  });

  test('a c1=yes row must cite the call chain as src/path.ts:LINE', () => {
    const r = run(join(FIXTURES, 'bad-c1-cite'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv:2 c1=yes row must cite how C1 reaches the call as src/path.ts:LINE');
  });

  test('a known-gap reason must name the refusal the user sees (engine_capability_missing)', () => {
    const r = run(join(FIXTURES, 'bad-refusal-shape'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('scripts/rust-raw-reads-baseline.tsv:2 known-gap reason must name the refusal the user sees (engine_capability_missing)');
  });

  test('a `.kind` test that is not about the engine (config.kind, ref.kind) or does not cover the call exempts nothing', () => {
    const r = run(join(FIXTURES, 'bad-kind-lookalike'));
    expect(r.code).toBe(1);
    for (const [line, fn] of [[4, 'connectorLookalike'], [8, 'refLookalike'], [12, 'otherReceiver'], [16, 'wrongLiteral'], [19, 'testAfterTheCall'], [24, 'testOnAnotherPath']] as const) {
      expect(r.out).toContain(`src/core/ops/new-read.ts:${line} ${fn}() calls executeRaw`);
    }
    expect(r.out).toContain('6 violation(s)');
  });

  test('a comment that names a capability test (servesRawSql, requireRawSql, lacksRawSql, hasCapability, \'raw_sql\') exempts nothing: line, block, doc and trailing comments', () => {
    const r = run(join(FIXTURES, 'bad-capability-comment'));
    expect(r.code).toBe(1);
    for (const [line, fn] of [[4, 'lineComment'], [8, 'blockComment'], [14, 'docComment'], [17, 'trailingComment'], [22, 'quotedInComment']] as const) {
      expect(r.out).toContain(`src/core/ops/new-read.ts:${line} ${fn}() calls executeRaw`);
    }
    expect(r.out).toContain('5 violation(s)');
  });

  test('a refusal-handled row whose cited lines only hold a comment naming a capability test or a catch fails', () => {
    const r = run(join(FIXTURES, 'bad-cite-comment'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('reason does not hold: src/core/ops/new-read.ts:3');
  });

  test('a capability test in code still exempts after comments are stripped: next to a string or template that holds comment markers, and a quoted \'raw_sql\'', () => {
    const r = run(join(FIXTURES, 'good-capability-code'));
    expect(r.code).toBe(0);
    expect(r.out).toContain('0 raw call(s)');
  });

  test('a real engine-kind test that covers the call still exempts it: early return, branch, ternary, &&, a variable holding the kind, ctx.engine and this.engine', () => {
    const r = run(join(FIXTURES, 'good-kind-guards'));
    expect(r.code).toBe(0);
    expect(r.out).toContain('0 raw call(s)');
  });

  test('--print lists the unexplained-or-not sites as file:line, function, callee', () => {
    const r = run(join(FIXTURES, 'bad'), ['--print']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('src/core/ops/new-read.ts:2\treadNames\texecuteRaw');
  });

  test('the repository tree passes with its committed baseline', () => {
    const r = run(REPO);
    expect(r.out).toContain('check-rust-raw-reads: ok');
    expect(r.code).toBe(0);
  });
});
