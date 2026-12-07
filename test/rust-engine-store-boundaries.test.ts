import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
// @ts-expect-error -- plain ESM script with no type declarations
import { analyzeCrate, crossDomainEdges, loadData, stripRust } from '../rust/scripts/check-store-boundaries.mjs';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SCRIPT = join(REPO_ROOT, 'rust', 'scripts', 'check-store-boundaries.mjs');
const DATA = join(REPO_ROOT, 'rust', 'scripts', 'store-boundaries');
const FIXTURES = join(DATA, 'fixtures');
const tempDirs: string[] = [];

setDefaultTimeout(30_000);

export function runStoreBoundaryTest(script: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, GBRAIN_GUARD_ROOT: '' },
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function run(...args: string[]) {
  return runStoreBoundaryTest(SCRIPT, ...args);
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

function addDomain(root: string, module: string, domain: string) {
  appendFileSync(join(root, 'rust/scripts/store-boundaries/domains.tsv'), `${module}\t${domain}\n`);
}

function allow(root: string, from: string, to: string) {
  appendFileSync(join(root, 'rust/scripts/store-boundaries/allowlist.tsv'), `${from}\t${to}\n`);
}

function removeAllowed(root: string, from: string, to: string) {
  const path = join(root, 'rust/scripts/store-boundaries/allowlist.tsv');
  writeFileSync(path, readFileSync(path, 'utf8').replace(new RegExp(`^${from}\\t${to}\\r?\\n`, 'm'), ''));
}

function domainOfFixtureModule(module: string) {
  if (module === '(root)') return 'core';
  if (module === 'chunk_queries') return 'search';
  if (module === 'pages') return 'pages';
  return 'facts';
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

  const bypassCases: Array<{
    name: string;
    setup: (root: string) => void;
    owner?: string;
    ownerDomain?: string;
    target?: string;
    targetDomain?: string;
  }> = [
    {
      name: 'resolves crate glob imports before facts::FactRecord',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::*;\nfn globbed() { let _: facts::FactRecord; }\n'),
    },
    {
      name: 'resolves a super glob import before facts::FactRecord',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse super::*;\nfn globbed() { let _: facts::FactRecord; }\n'),
    },
    {
      name: 'resolves super as a module-root alias',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse super as root;\nfn aliased() { let _: root::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves crate self as a module-root alias',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::{self as root};\nfn aliased() { let _: root::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves an extern crate self alias',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nextern crate self as gstore;\nfn aliased() { let _: gstore::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves a crate alias',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate as c;\nfn aliased() { let _: c::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves a super alias',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse super as s;\nfn aliased() { let _: s::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves self super interleaving',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nfn interleaved() { let _: self::super::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves a chained glob re-export to its real owner',
      setup: (root) => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod exports { pub use crate::facts::*; }\npub mod again { pub use crate::exports::*; }\n');
        addDomain(root, 'exports', 'core');
        addDomain(root, 'again', 'core');
        allow(root, 'exports', 'facts');
        allow(root, 'again', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::again::FactRecord;\n');
      },
    },
    {
      name: 'resolves a core-owned non-root re-export to its real owner',
      setup: (root) => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod core_forward { pub use crate::facts::FactRecord; }\n');
        addDomain(root, 'core_forward', 'core');
        allow(root, 'core_forward', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::core_forward::FactRecord;\n');
      },
    },
    {
      name: 'resolves an allowlisted non-root re-export to its real owner',
      setup: (root) => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod fact_forward { pub use crate::facts::FactRecord; }\n');
        writeFileSync(join(root, STORE_SRC, 'search.rs'), 'use crate::fact_forward::FactRecord;\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod search;\n');
        addDomain(root, 'fact_forward', 'pages');
        addDomain(root, 'search', 'search');
        allow(root, 'search', 'fact_forward');
        allow(root, 'fact_forward', 'facts');
      },
      owner: 'search',
      ownerDomain: 'search',
    },
    {
      name: 'resolves a root pub use facts glob to its real owner',
      setup: (root) => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub use facts::*;\n');
        allow(root, '(root)', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::FactRecord;\n');
      },
    },
    {
      name: 'resolves raw identifiers in serde path strings',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = "crate::r#facts::de_fact")]\nstruct RawSerde;\n'),
    },
    {
      name: 'resolves a bare root serde path string',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[serde(deserialize_with = "facts::de_fact")]\nstruct RootSerde;\n'),
      owner: '(root)',
    },
    {
      name: 'does not let comments mask a sibling serde dependency',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = /* doc = " */ "crate::facts::de_fact")]\nstruct CommentedSerde;\n'),
    },
    {
      name: 'resolves turbofish paths in serde attribute strings',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = "crate::facts::de::<String>")]\nstruct TurbofishSerde;\n'),
    },
    {
      name: 'resolves a $crate macro path',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nmacro_rules! fact { () => { $crate::facts::FactRecord }; }\n'),
    },
    {
      name: 'loads a production #[path] module outside src',
      setup: (root) => {
        const external = join(root, 'rust/crates/gbrain-store/external.rs');
        writeFileSync(external, 'pub fn edge() { let _: crate::facts::FactRecord; }\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[path = "../external.rs"]\npub mod external;\n');
        addDomain(root, 'external', 'pages');
      },
      owner: 'external',
      ownerDomain: 'pages',
    },
    {
      name: 'loads a cfg_attr path module',
      setup: (root) => {
        writeFileSync(join(root, 'rust/crates/gbrain-store/cfg_external.rs'), 'pub fn edge() { let _: crate::facts::FactRecord; }\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[cfg_attr(unix, path = "../cfg_external.rs")]\npub mod cfg_external;\n');
        addDomain(root, 'cfg_external', 'pages');
      },
      owner: 'cfg_external',
      ownerDomain: 'pages',
    },
    {
      name: 'loads a raw #[path] module name',
      setup: (root) => {
        writeFileSync(join(root, 'rust/crates/gbrain-store/raw_external.rs'), 'pub fn edge() { let _: crate::facts::FactRecord; }\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[path = r#"../raw_external.rs"#]\npub mod raw_external;\n');
        addDomain(root, 'raw_external', 'pages');
      },
      owner: 'raw_external',
      ownerDomain: 'pages',
    },
    {
      name: 'loads include targets with a non-Rust extension',
      setup: (root) => {
        writeFileSync(join(root, STORE_SRC, 'included.inc'), 'let _: crate::facts::FactRecord;\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nfn included() { include!("included.inc"); }\n');
      },
    },
    {
      name: 'resolves Unicode module names',
      setup: (root) => {
        writeFileSync(join(root, STORE_SRC, '事实.rs'), 'pub struct Record;\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod 事实;\n');
        addDomain(root, '事实', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::事实::Record;\n');
      },
      owner: 'pages',
      target: '事实',
    },
    {
      name: 'checks root cfg(test) globs under the root owner',
      setup: (root) => {
        removeAllowed(root, '(root)', 'facts');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[cfg(test)]\nmod root_tests { use crate::*; fn edge() { let _: facts::FactRecord; } }\n');
      },
      owner: '(root)',
    },
    {
      name: 'surfaces chunk_queries through the facts owner-only re-export',
      setup: (root) => {
        writeFileSync(join(root, STORE_SRC, 'owner_only.rs'), 'pub struct OwnerOnlySources;\n');
        writeFileSync(join(root, STORE_SRC, 'chunk_queries.rs'), 'use crate::facts::OwnerOnlySources;\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod owner_only;\npub mod chunk_queries;\n');
        appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\npub use crate::owner_only::OwnerOnlySources;\n');
        addDomain(root, 'owner_only', 'access');
        addDomain(root, 'chunk_queries', 'search');
        allow(root, 'facts', 'owner_only');
        allow(root, 'chunk_queries', 'facts');
      },
      owner: 'chunk_queries',
      target: 'owner_only',
      targetDomain: 'access',
    },
    {
      name: 'surfaces memory and question reads through the facts generations re-export',
      setup: (root) => {
        writeFileSync(join(root, STORE_SRC, 'generations.rs'), 'pub struct Hidden;\n');
        writeFileSync(join(root, STORE_SRC, 'memory_mutation_reads.rs'), 'use crate::facts::hidden_by_rederive;\n');
        writeFileSync(join(root, STORE_SRC, 'question_reads.rs'), 'use crate::facts::hidden_by_rederive;\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod generations;\npub mod memory_mutation_reads;\npub mod question_reads;\n');
        appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\npub use crate::generations::Hidden as hidden_by_rederive;\n');
        addDomain(root, 'generations', 'pages');
        addDomain(root, 'memory_mutation_reads', 'facts');
        addDomain(root, 'question_reads', 'facts');
        allow(root, 'facts', 'generations');
      },
      owner: 'memory_mutation_reads',
      target: 'generations',
      targetDomain: 'pages',
    },
  ];

  for (const { name, setup, owner = 'pages', ownerDomain = domainOfFixtureModule(owner), target = 'facts', targetDomain = 'facts' } of bypassCases) {
    it(`fails on the real owner when it ${name}`, () => {
      const root = copyOfGood();
      setup(root);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain(`${owner} (${ownerDomain}) -> ${target} (${targetDomain}) crosses a domain boundary`);
      if (name.includes('memory and question')) {
        expect(bad.stdout).toContain('question_reads (facts) -> generations (pages) crosses a domain boundary');
      }
    });
  }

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

  it('keeps the allowlist at 685 used rows and exactly synchronized with Appendix A', () => {
    const allowlist = new Set(tsvRows(join(DATA, 'allowlist.tsv')).map(([from, to]) => `${from}\t${to}`));
    expect(allowlist.size).toBeLessThanOrEqual(685);
    const data = loadData(REPO_ROOT);
    expect(data).not.toBeNull();
    if (!data || 'error' in data) throw new Error('boundary data must load');
    const usedPairs = new Set<string>(
      crossDomainEdges(analyzeCrate(join(REPO_ROOT, 'rust/crates/gbrain-store')), data.domainOf).map(({ from, to }: { from: string; to: string }) => `${from}\t${to}`),
    );
    expect(allowlist).toEqual(usedPairs);
    const appendix = readFileSync(join(REPO_ROOT, 'docs/designs/RUST_STORE_CRATE_BOUNDARIES.md'), 'utf8').split('## Appendix A:')[1];
    const appendixRows = new Set([...appendix.matchAll(/^\| `([^`]+)` \| `([^`]+)` \|/gm)].map(([, from, to]) => `${from}\t${to}`));
    expect(appendixRows).toEqual(allowlist);
  });

  const STORE_SRC = 'rust/crates/gbrain-store/src';

  it('requires a domain for a new inline top-level module, and ignores nested and test-only ones', () => {
    const root = copyOfGood();
    mkdirSync(join(root, STORE_SRC, 'tests'), { recursive: true });
    writeFileSync(join(root, STORE_SRC, 'tests/helper.rs'), 'pub fn harmless() {}\n');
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
    mkdirSync(join(root, 'rust/crates/gbrain-store/tests/common'), { recursive: true });
    writeFileSync(join(root, 'rust/crates/gbrain-store/tests/common/mod.rs'), 'pub fn harmless() {}\n');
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

  it('prefers an explicit local binding over a glob and keeps sibling block bindings separate', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'pages.rs'),
      '\nuse crate::*;\nuse crate::kv as facts;\nfn explicit_wins() { let _: facts::Kv; }\nfn first() { use crate::facts; let _: facts::FactRecord; }\nfn second() { use crate::kv as facts; let _: facts::Kv; }\n',
    );
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
    expect(bad.stdout).not.toContain('explicit_wins');
  });

  it('excludes raw doc strings, comments, and harmless strings from dependencies', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'pages.rs'),
      '\n#[doc = r#"crate::facts::FactRecord"#]\npub struct RawDocs;\n// crate::facts::FactRecord\nconst HARMLESS: &str = r#"crate::facts::FactRecord"#;\n',
    );
    expect(run('--root', root).code).toBe(0);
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
