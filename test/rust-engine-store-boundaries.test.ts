import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
