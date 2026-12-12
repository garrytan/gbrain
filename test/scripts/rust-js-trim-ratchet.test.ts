/**
 * scripts/check-rust-js-trim-ratchet.ts counts raw Rust trim and is_whitespace calls per file under
 * rust/crates/gbrain-store/src and fails when a count rises above its baseline row, when a file has no row, or when
 * a count falls without its row falling too. It shares the runner in scripts/lib/count-ratchet.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { countFile } from '../../scripts/check-rust-js-trim-ratchet.ts';

const REPO = resolve(import.meta.dir, '..', '..');
const GUARD = join(REPO, 'scripts', 'check-rust-js-trim-ratchet.ts');
const BASELINE = 'scripts/rust-js-trim-baseline.tsv';
const SRC = 'rust/crates/gbrain-store/src';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(baseline: string, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-rust-js-trim-ratchet-'));
  dirs.push(root);
  for (const [rel, body] of Object.entries({ [BASELINE]: baseline, ...files })) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function run(root: string, args: string[] = []) {
  const r = spawnSync('bun', [GUARD, ...args], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe('check-rust-js-trim-ratchet.ts: what counts', () => {
  test('counts trim, trim_start, trim_end and the whitespace predicates', () => {
    const c = countFile([
      'fn f(s: &str) -> bool {',
      '    let a = s.trim();',
      '    let b = s.trim_start().trim_end();',
      '    s.chars().any(|c| c.is_whitespace()) || s.split_whitespace().count() > 1',
      '}',
    ].join('\n'));
    expect(c).toEqual({ trim: 3, whitespace: 2 });
  });

  test('comments, strings, chars and cfg(test) items never count', () => {
    const c = countFile([
      '// s.trim()',
      '/* s.trim() /* nested s.trim() */ s.trim() */',
      'fn f(s: &str) -> &str {',
      '    let _doc = "call .trim() here";',
      '    let _raw = r#"x.trim() "quoted""#;',
      "    let _c = '\"';",
      "    let _lifetime: &'static str = s;",
      '    s.trim()',
      '}',
      '#[cfg(test)]',
      'mod tests {',
      '    fn t(s: &str) { s.trim(); s.is_whitespace(); }',
      '}',
      'fn after(s: &str) -> &str { s.trim_end() }',
    ].join('\n'));
    expect(c).toEqual({ trim: 2, whitespace: 0 });
  });

  test('function-path references count: map(str::trim) and split_inclusive(char::is_whitespace)', () => {
    const c = countFile('fn f(t: &str) { t.split(\'x\').map(str::trim).count(); t.split_inclusive(char::is_whitespace).count(); }');
    expect(c).toEqual({ trim: 1, whitespace: 1 });
  });

  test('a raw byte string with an embedded quote does not swallow the code after it', () => {
    const c = countFile(['fn f(s: &str) -> &str {', '    let _b = br#"say "hi" s.trim()"#;', '    s.trim()', '}'].join('\n'));
    expect(c).toEqual({ trim: 1, whitespace: 0 });
  });

  test('a cfg(test) struct field, argument or variant ends at its comma, not at the next brace', () => {
    const c = countFile([
      'struct S {',
      '    #[cfg(test)]',
      '    probe: Vec<(u8, u8)>,',
      '    kept: u8,',
      '}',
      'fn f(s: &str) -> &str { s.trim() }',
      '#[cfg(test)]',
      'fn t<A, B>(a: A, b: B) { "x".trim(); }',
    ].join('\n'));
    expect(c).toEqual({ trim: 1, whitespace: 0 });
  });

  test('a last cfg(test) parameter and an array length inside a cfg(test) item keep the boundaries right', () => {
    const last = countFile('fn f(s: &str, #[cfg(test)] flag: bool) -> &str { s.trim() }');
    expect(last).toEqual({ trim: 1, whitespace: 0 });
    const array = countFile(['#[cfg(test)]', 'fn t(k: [u8; 32]) { "x".trim(); }', 'fn g(s: &str) -> &str { s.trim() }'].join('\n'));
    expect(array).toEqual({ trim: 1, whitespace: 0 });
  });

  test('js_trim and trim_matches are not raw trims', () => {
    expect(countFile('fn f(s: &str) { js_trim(s); s.trim_matches(is_js_whitespace); s.trim_start_matches(\'x\'); }'))
      .toEqual({ trim: 0, whitespace: 0 });
  });
});

describe('check-rust-js-trim-ratchet.ts: the baseline', () => {
  const body = 'pub fn f(s: &str) -> &str { s.trim() }\n';

  test('passes when the counts match the rows', () => {
    const root = tree('# baseline\n' + `${SRC}/a.rs\ttrim\t1\n`, { [`${SRC}/a.rs`]: body });
    expect(run(root).code).toBe(0);
  });

  test('a file with no row fails', () => {
    const root = tree('# baseline\n', { [`${SRC}/a.rs`]: body });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${SRC}/a.rs trim: baseline 0, actual 1`);
  });

  test('a rise above the row fails', () => {
    const root = tree('# baseline\n' + `${SRC}/a.rs\ttrim\t1\n`, { [`${SRC}/a.rs`]: 'pub fn f(s: &str) -> usize { s.trim().len() + s.trim_end().len() }\n' });
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('baseline 1, actual 2');
  });

  test('a fall below the row fails until the row is lowered, and --prune lowers it', () => {
    const root = tree('# baseline\n' + `${SRC}/a.rs\ttrim\t2\n`, { [`${SRC}/a.rs`]: body });
    expect(run(root).code).toBe(1);
    expect(run(root, ['--prune']).code).toBe(0);
    expect(readFileSync(join(root, BASELINE), 'utf8')).toContain(`${SRC}/a.rs\ttrim\t1`);
    expect(run(root).code).toBe(0);
  });

  test('test files and js_text.rs are not scanned', () => {
    const root = tree('# baseline\n', {
      [`${SRC}/js_text.rs`]: body,
      [`${SRC}/a_tests.rs`]: body,
      [`${SRC}/tests.rs`]: body,
      [`${SRC}/sub/tests/case.rs`]: body,
      [`${SRC}/test_support.rs`]: body,
    });
    expect(run(root).code).toBe(0);
  });

  test('the repository baseline matches the tree', () => {
    expect(run(REPO).out).toContain('check-rust-js-trim-ratchet: ok');
  });
});
