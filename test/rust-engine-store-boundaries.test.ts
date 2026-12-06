import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
// @ts-expect-error -- plain ESM script with no type declarations
import { stripRust } from '../rust/scripts/check-store-boundaries.mjs';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SCRIPT = join(REPO_ROOT, 'rust', 'scripts', 'check-store-boundaries.mjs');
const DATA = join(REPO_ROOT, 'rust', 'scripts', 'store-boundaries');
const FIXTURES = join(DATA, 'fixtures');
const tempDirs: string[] = [];

setDefaultTimeout(30_000);

function run(...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, GBRAIN_GUARD_ROOT: '' },
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function copyOfGood(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-store-boundaries-'));
  tempDirs.push(dir);
  cpSync(join(FIXTURES, 'good'), dir, { recursive: true });
  return dir;
}

function tsvRows(path: string): string[][] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    .map((l) => l.split('\t'));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('check-store-boundaries.mjs', () => {
  it('passes on the allowlisted fixture and fails each bad fixture (--self-test)', () => {
    const r = run('--self-test');
    expect(r.stdout).toContain('ok    good fixture passes');
    expect(r.stdout).toContain('ok    bad-new-use fixture fails');
    expect(r.stdout).toContain('ok    bad-new-path fixture fails');
    expect(r.stdout).toContain('ok    bad-serde-attribute fixture fails');
    expect(r.stdout).toContain('ok    bad-unmapped-module fixture fails');
    expect(r.code).toBe(0);
  });

  it('fails when a new cross-domain import appears, and passes once the pair is allowlisted', () => {
    const root = copyOfGood();
    expect(run('--root', root).code).toBe(0);

    appendFileSync(join(root, 'rust/crates/gbrain-store/src/pages.rs'), '\nuse crate::facts::FactRecord;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain(
      'FAIL  rust/crates/gbrain-store/src/pages.rs:18 imports `crate::facts::FactRecord`: pages (pages) -> facts (facts) crosses a domain boundary',
    );

    appendFileSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'), 'pages\tfacts\n');
    const allowed = run('--root', root);
    expect(allowed.stdout).toContain('all on the allowlist');
    expect(allowed.code).toBe(0);
  });

  it('allows imports into core without an allowlist row', () => {
    const root = copyOfGood();
    appendFileSync(join(root, 'rust/crates/gbrain-store/src/facts.rs'), '\nuse crate::kv::Kv;\n');
    expect(run('--root', root).code).toBe(0);
  });

  it('exits 2 when the domain files are missing', () => {
    const root = copyOfGood();
    rmSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'));
    expect(run('--root', root).code).toBe(2);
  });

  it('passes on the store crate of this checkout', () => {
    const r = run();
    expect(r.stdout).toContain('all on the allowlist');
    expect(r.code).toBe(0);
  });

  it('maps each module to one domain and lists only cross-domain pairs of mapped modules', () => {
    const domains = tsvRows(join(DATA, 'domains.tsv'));
    const domainOf = new Map<string, string>();
    for (const [module, domain] of domains) {
      expect(domainOf.has(module)).toBe(false);
      domainOf.set(module, domain);
    }
    expect(new Set(domainOf.values()).size).toBeLessThanOrEqual(8);
    for (const [from, to] of tsvRows(join(DATA, 'allowlist.tsv'))) {
      expect(domainOf.has(from)).toBe(true);
      expect(domainOf.has(to)).toBe(true);
      expect(domainOf.get(from)).not.toBe(domainOf.get(to));
      expect(domainOf.get(to)).not.toBe('core');
    }
  });

  const STORE_SRC = 'rust/crates/gbrain-store/src';

  it('requires a domain for a new inline top-level module, and ignores nested and test-only ones', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[cfg(test)]\nmod tests {\n    mod helper;\n}\n');
    expect(run('--root', root).code).toBe(0);

    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod links {\n    pub fn run() {}\n}\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('top-level module `links` has no domain');
  });

  it('follows a renamed root re-export to the domain it came from', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub use facts::FactRecord as SharedFact;\n');
    appendFileSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'), '(root)\tfacts\n');
    expect(run('--root', root).code).toBe(0);

    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::SharedFact;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('follows a chained root re-export, in either order', () => {
    for (const lines of [
      '\npub use facts::FactRecord as SharedFact;\npub use crate::SharedFact as OtherFact;\n',
      '\npub use crate::SharedFact as OtherFact;\npub use facts::FactRecord as SharedFact;\n',
    ]) {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'lib.rs'), lines);
      appendFileSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'), '(root)\tfacts\n');
      expect(run('--root', root).code).toBe(0);

      appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::OtherFact;\n');
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
    }
  });

  it('does not read a bare path in a nested lib.rs module as a top-level module', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'lib.rs'),
      '\n#[cfg(test)]\nmod tests {\n    mod facts {\n        pub fn go() {}\n    }\n    #[test]\n    fn helper() {\n        facts::go();\n    }\n}\n',
    );
    const r = run('--root', root);
    expect(r.stdout).toContain('all on the allowlist');
    expect(r.code).toBe(0);
  });

  it('passes its self-test on a CRLF checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-store-boundaries-crlf-'));
    tempDirs.push(dir);
    const scripts = join(dir, 'rust', 'scripts');
    mkdirSync(scripts, { recursive: true });
    cpSync(SCRIPT, join(scripts, 'check-store-boundaries.mjs'));
    cpSync(DATA, join(scripts, 'store-boundaries'), { recursive: true });
    const toCrlf = (path: string) => {
      for (const name of readdirSync(path)) {
        const p = join(path, name);
        if (statSync(p).isDirectory()) toCrlf(p);
        else writeFileSync(p, readFileSync(p, 'utf8').replace(/\r?\n/g, '\r\n'));
      }
    };
    toCrlf(join(scripts, 'store-boundaries', 'fixtures'));
    const r = spawnSync(process.execPath, [join(scripts, 'check-store-boundaries.mjs'), '--self-test'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, GBRAIN_GUARD_ROOT: '' },
    });
    expect(r.stdout).toContain('ok    bad-new-use fixture fails');
    expect(r.stdout).not.toContain('FAIL');
    expect(r.status).toBe(0);
  });

  it('checks a bare-path use in lib.rs like its crate:: spelling', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nuse facts::FactRecord;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('(root) (core) -> facts (facts) crosses a domain boundary');
  });

  it('reads a raw identifier path (r#facts) as the plain module', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::r#facts::FactRecord;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('does not count documentation text, and survives a #[path] test module outside src', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[doc = "crate::facts::FactRecord"]\npub struct Documented;\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[cfg(test)]\n#[path = "../tests/common/mod.rs"]\nmod common;\n');
    const r = run('--root', root);
    expect(r.stdout).toContain('all on the allowlist');
    expect(r.code).toBe(0);
  });

  it('keeps reading serde paths in an attribute that also carries a doc string', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'pages.rs'),
      '\n#[derive(serde::Deserialize)]\nstruct Incoming {\n    #[cfg_attr(all(), doc = "value", serde(deserialize_with = "crate::facts::de_fact"))]\n    value: String,\n}\n',
    );
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('follows a self-qualified root re-export to the domain it came from', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub use self::facts::FactRecord as SharedFact;\n');
    appendFileSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'), '(root)\tfacts\n');
    expect(run('--root', root).code).toBe(0);

    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::SharedFact;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('ignores a function-local use when it resolves root names, and a test-only alias in production code', () => {
    const root = copyOfGood();
    appendFileSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'), '(root)\tfacts\n');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nfn local() {\n    use crate::facts::FactRecord as Store;\n}\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::Store;\n');
    expect(run('--root', root).code).toBe(0);

    const root2 = copyOfGood();
    appendFileSync(join(root2, 'rust/scripts/store-boundaries/allowlist.tsv'), '(root)\tfacts\n');
    appendFileSync(
      join(root2, STORE_SRC, 'lib.rs'),
      '\npub use facts::FactRecord as Shared;\n#[cfg(test)]\npub use kv::Kv as Shared;\n',
    );
    appendFileSync(join(root2, STORE_SRC, 'pages.rs'), '\nuse crate::Shared;\n');
    const bad = run('--root', root2);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('does not demand a domain for a block-local module or a cfg(all(test, ..)) module', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'lib.rs'),
      '\nfn local() {\n    mod helper {\n        pub fn go() {}\n    }\n}\n\n#[cfg(all(test, unix))]\nmod platform_tests {\n    pub fn go() {}\n}\n',
    );
    const r = run('--root', root);
    expect(r.stdout).toContain('all on the allowlist');
    expect(r.code).toBe(0);
  });

  it('reads a leading :: as an external crate, not a local module of the same name', () => {
    const root = copyOfGood();
    writeFileSync(join(root, STORE_SRC, 'serde.rs'), 'pub struct Local;\n');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod serde;\n');
    appendFileSync(join(root, 'rust/scripts/store-boundaries/domains.tsv'), 'serde\tfacts\n');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nuse ::serde::Serialize;\n');
    const r = run('--root', root);
    expect(r.stdout).toContain('all on the allowlist');
    expect(r.code).toBe(0);
  });

  it('exits 2 on a data row with a missing field instead of dropping the module', () => {
    const root = copyOfGood();
    appendFileSync(join(root, 'rust/scripts/store-boundaries/domains.tsv'), 'broken\n');
    const r = run('--root', root);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('two tab-separated fields');
  });

  it('prints every row even when the reader of its output is slow', () => {
    const fast = run('--edges').stdout.split('\n').filter(Boolean).length;
    const slow = spawnSync('bash', ['-c', `"$0" "$1" --edges | (sleep 1; wc -l)`, process.execPath, SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, GBRAIN_GUARD_ROOT: '' },
    });
    expect(Number(slow.stdout.trim())).toBe(fast);
    expect(fast).toBeGreaterThan(100);
  });

  it('blanks comments, strings and char literals but keeps lines and lifetimes', () => {
    const src = [
      'use a::b; // crate::x',
      'let s = "crate::y"; let r = r#"crate::z"#;',
      "let c = '\\''; fn f<'a>(_: &'a str) {}",
      '/* outer /* crate::w */ still comment */ crate::v::f();',
    ].join('\n');
    const out: string = stripRust(src);
    expect(out.split('\n').length).toBe(4);
    expect(out).not.toMatch(/crate::[xyzw]/);
    expect(out).toContain('crate::v::f()');
    expect(out).toContain("<'a>");
  });
});
