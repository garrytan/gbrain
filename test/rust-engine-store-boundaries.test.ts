import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
// @ts-expect-error -- plain ESM script with no type declarations
import { analyzeCrate, crossDomainEdges, loadData, stripRust } from '../rust/scripts/check-store-boundaries.mjs';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SCRIPT = join(REPO_ROOT, 'rust', 'scripts', 'check-store-boundaries.mjs');
const DATA = join(REPO_ROOT, 'rust', 'scripts', 'store-boundaries');
const FIXTURES = join(DATA, 'fixtures');
const tempDirs: string[] = [];

setDefaultTimeout(60_000);

export function runStoreBoundaryTest(script: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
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
  appendFileSync(join(root, 'rust/scripts/store-boundaries/baseline.tsv'), `${from}\t${to}\n`);
}

function removeAllowed(root: string, from: string, to: string) {
  const path = join(root, 'rust/scripts/store-boundaries/allowlist.tsv');
  writeFileSync(path, readFileSync(path, 'utf8').replace(new RegExp(`^${from}\\t${to}\\r?\\n`, 'm'), ''));
}

function exposeFactsThroughRootGlob(root: string) {
  appendFileSync(join(root, 'rust/crates/gbrain-store/src', 'lib.rs'), '\npub use facts::*;\n');
  allow(root, '(root)', 'facts');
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

    allow(root, 'pages', 'facts');
    const allowed = run('--root', root);
    expect(allowed.stdout).toContain('all on the allowlist');
    expect(allowed.code).toBe(0);
  });

  const bypassCases: Array<{
    name: string;
    setup: (root: string) => void;
    review?: number;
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
      name: 'resolves a bare root item through a super glob',
      setup: (root) => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub use facts::FactRecord as RootFact;\n');
        allow(root, '(root)', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse super::*;\nfn aliased(_: RootFact) {}\n');
      },
    },
    {
      name: 'resolves self super interleaving',
      setup: (root) => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nfn interleaved() { let _: self::super::facts::FactRecord; }\n'),
    },
    {
      name: 'resolves a chained glob re-export to its real owner',
      review: 1,
      setup: (root) => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod exports { pub use crate::facts::*; }\npub mod again { pub use crate::exports::*; }\n');
        addDomain(root, 'exports', 'core');
        addDomain(root, 'again', 'core');
        allow(root, 'exports', 'facts');
        allow(root, 'again', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::again::*;\nfn chained(_: FactRecord) {}\n');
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
      review: 1,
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
      review: 9,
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

  for (const { name, setup, review, owner = 'pages', ownerDomain = domainOfFixtureModule(owner), target = 'facts', targetDomain = 'facts' } of bypassCases) {
    it(`${review ? `review ${review}: ` : ''}fails on the real owner when it ${name}`, () => {
      const root = copyOfGood();
      setup(root);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      const banned = name.includes('serde path strings') || name.includes('turbofish') ? '[invalid_attribute_path]'
        : name.includes('#[path]') || name.includes('cfg_attr path') ? '[banned_module_path]'
        : name.includes('include targets') ? '[banned_include]' : null;
      expect(bad.stdout).toContain(banned ?? `${owner} (${ownerDomain}) -> ${target} (${targetDomain}) crosses a domain boundary`);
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
    const rows = tsvRows(join(DATA, 'allowlist.tsv'));
    const allowlist = new Set(rows.map(([from, to]) => `${from}\t${to}`));
    expect(allowlist.size).toBe(rows.length);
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

  it('review 10: freezes the production 685-pair baseline at the reviewed allowance digest', () => {
    const normalized = tsvRows(join(DATA, 'baseline.tsv')).map((row) => row.join('\t')).sort().join('\n') + '\n';
    expect(createHash('sha256').update(normalized).digest('hex')).toBe('4847e5100d04710e8cfb9f6a5000df9f893b0b660bfe5ca6090b97739ba1120c');
  });

  it('review 10: rejects duplicate, cap-breaking, and baseline-unbacked allowance rows', () => {
    const root = copyOfGood();
    const path = join(root, 'rust/scripts/store-boundaries/allowlist.tsv');
    appendFileSync(path, 'facts\tpages\nfacts\tpages\npages\tkv\n');
    appendFileSync(path, 'pages\tkv\n'.repeat(683));
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('FAIL  policy: duplicate_allowance:');
    expect(bad.stdout).toContain('FAIL  policy: outside_baseline: pages -> kv');
    expect(bad.stdout).toContain('FAIL  policy: allowance_cap:');
  });

  it('review 10: rejects duplicate Appendix A pairs in the standalone checker', () => {
    const root = copyOfGood();
    const docs = join(root, 'docs/designs');
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, 'RUST_STORE_CRATE_BOUNDARIES.md'), '## Appendix A: fixture pairs\n| `pages` | `kv` |\n| `pages` | `kv` |\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('duplicate_appendix');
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
    allow(root, '(root)', 'facts');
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
      allow(root, '(root)', 'facts');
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

  it('ignores documentation text but rejects a #[path] test module outside its directory', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[doc = "crate::facts::FactRecord"]\npub struct Documented;\n');
    mkdirSync(join(root, 'rust/crates/gbrain-store/tests/common'), { recursive: true });
    writeFileSync(join(root, 'rust/crates/gbrain-store/tests/common/mod.rs'), 'pub fn harmless() {}\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[cfg(test)]\n#[path = "../tests/common/mod.rs"]\nmod common;\n');
    const r = run('--root', root);
    expect(r.stdout).toContain('[banned_module_path]');
    expect(r.code).toBe(1);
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
    allow(root, '(root)', 'facts');
    expect(run('--root', root).code).toBe(0);

    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::SharedFact;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('ignores a function-local use when it resolves root names, and a test-only alias in production code', () => {
    const root = copyOfGood();
    allow(root, '(root)', 'facts');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nfn local() {\n    use crate::facts::FactRecord as Store;\n}\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::Store;\n');
    expect(run('--root', root).code).toBe(0);

    const root2 = copyOfGood();
    allow(root2, '(root)', 'facts');
    appendFileSync(
      join(root2, STORE_SRC, 'lib.rs'),
      '\npub use facts::FactRecord as Shared;\n#[cfg(test)]\npub use kv::Kv as Shared;\n',
    );
    appendFileSync(join(root2, STORE_SRC, 'pages.rs'), '\nuse crate::Shared;\n');
    const bad = run('--root', root2);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('review 11: pins the nonvacuous explicit-alias assertion and exact failure line', () => {
    const source = readFileSync(join(REPO_ROOT, 'test/rust-engine-store-boundaries.test.ts'), 'utf8');
    expect(source).toContain("expect(bad.stdout).not.toContain('facts::Kv')");
    expect(source).toContain("pages.rs:21 imports `crate::facts::FactRecord`");
    expect(source).not.toContain("expect(bad.stdout).not.toContain(" + "'explicit_wins')");
  });

  it('review 11: does not mistake facts::Kv for a facts-domain edge when an explicit alias wins', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'pages.rs'),
      '\nuse crate::*;\nuse crate::kv as facts;\nfn explicit_wins() { let _: facts::Kv; }\n',
    );
    const clean = run('--root', root);
    expect(clean.code).toBe(0);
    expect(clean.stdout).not.toContain('facts::Kv');

    appendFileSync(join(root, STORE_SRC, 'pages.rs'), 'fn real_edge() { let _: crate::facts::FactRecord; }\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages.rs:21 imports `crate::facts::FactRecord`: pages (pages) -> facts (facts) crosses a domain boundary');
    expect(bad.stdout).not.toContain('facts::Kv');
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

  it('ship round 2: lets a lexical module binding shadow a crate-root alias', () => {
    const root = copyOfGood();
    allow(root, 'kv', 'facts');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nextern crate self as store_root;\n');
    appendFileSync(join(root, STORE_SRC, 'kv.rs'), '\npub mod store_root { pub use crate::facts::FactRecord; }\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::kv::store_root;\nfn local(_: store_root::FactRecord) {}\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
    expect(bad.stdout).toContain('store_root::FactRecord');
  });

  it('ship round 2: does not re-export a private sibling import through a glob', () => {
    const root = copyOfGood();
    allow(root, 'kv', 'facts');
    appendFileSync(join(root, STORE_SRC, 'kv.rs'), '\nuse crate::facts::FactRecord;\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::kv::*;\n');
    const clean = run('--root', root);
    expect(clean.code).toBe(0);
    expect(clean.stdout).not.toContain('pages (pages) -> facts (facts)');
  });

  it('known limit: rejects pub(self) re-exports through a sibling glob', () => {
    const root = copyOfGood();
    allow(root, 'kv', 'facts');
    appendFileSync(join(root, STORE_SRC, 'kv.rs'), '\npub(self) use crate::facts::FactRecord;\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::kv::*;\n');
    const rejected = run('--root', root);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('review 9: strips comments inside a serde path string', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = "crate::/* */facts::de_fact")] struct SerdeComment;\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('[invalid_attribute_path]');
  });

  it('review 2: keeps a value-namespace fn named facts from shadowing the facts module path', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::*;\nfn facts() {}\nfn reads_module() { let _: facts::FactRecord; }\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('review 3: resolves $crate imports and aliases inside macro_rules bodies', () => {
    for (const source of [
      'macro_rules! m { () => { use $crate::{facts::FactRecord}; }; }',
      'macro_rules! m { () => { use $crate::*; let _: facts::FactRecord; }; }',
      'macro_rules! m { () => { use $crate as c; let _: c::facts::FactRecord; }; }',
    ]) {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\n`);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('[banned_macro_domain_path]');
    }
  });

  it('review 4: fails closed with computed_macro_path diagnostics for computed macro paths', () => {
    for (const source of ['macro_rules! m { ($m:ident) => { crate::$m::FactRecord }; }', 'macro_rules! m { ($m:ident, $t:ident) => { $crate::$m::$t }; }', 'concat_idents!(crate, facts);', 'paste::paste! { [<crate facts>]::FactRecord; }']) {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\n`);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('[computed_macro_path]');
    }
  });

  it('review 5: follows parenthesized, bracketed, braced, std-, core-, and leading-qualified include! forms', () => {
    for (const [name, invocation] of [['a.inc', 'include!("a.inc")'], ['b.inc', 'std::include!["b.inc"]'], ['c.inc', '::core::include!{"c.inc"}'], ['d.inc', 'include!["d.inc"]'], ['e.inc', 'include!{"e.inc"}'], ['f.inc', 'core::include!("f.inc")']] as const) {
      const root = copyOfGood();
      writeFileSync(join(root, STORE_SRC, name), 'let _: crate::facts::FactRecord;\n');
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${invocation};\n`);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('[banned_include]');
    }
  });

  it('review 6: resolves extern crate self aliases crate-wide, including leading :: paths', () => {
    for (const source of ['use store_root::facts::FactRecord;', 'use ::store_root::facts::FactRecord;', 'let _: ::store_root::facts::FactRecord;', 'use store_root::*; fn glob(_: facts::FactRecord) {}', 'fn direct(_: store_root::facts::FactRecord) {}']) {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nextern crate self as store_root;\n');
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\n`);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
    }
  });

  it('review 7: follows an inline #[path] directory rather than its harmless default file', () => {
    const root = copyOfGood();
    mkdirSync(join(root, STORE_SRC, 'alt'), { recursive: true });
    writeFileSync(join(root, STORE_SRC, 'alt/child.rs'), 'pub fn edge() { let _: crate::facts::FactRecord; }\n');
    writeFileSync(join(root, STORE_SRC, 'differently_named.rs'), 'pub fn harmless() {}\n');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[path = "alt"]\nmod differently_named { mod child; }\n');
    addDomain(root, 'differently_named', 'pages');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('[banned_module_path]');
  });

  it('review 7: follows a cfg_attr path union with its default module alternative', () => {
    const root = copyOfGood();
    writeFileSync(join(root, STORE_SRC, 'configured.rs'), 'pub fn edge() { let _: crate::facts::FactRecord; }\n');
    writeFileSync(join(root, STORE_SRC, 'decoy.rs'), 'pub fn harmless() {}\n');
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[cfg_attr(any(), path = "decoy.rs")]\nmod configured;\n');
    addDomain(root, 'configured', 'pages');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('configured (pages) -> facts (facts) crosses a domain boundary');
  });

  it('review 8: resolves range bounds and macro in-paths without treating pub(in) as a dependency', () => {
    for (const source of [
      'pub(in crate::pages) struct Scoped; fn ranges() { let _ = 0..crate::facts::MAX; }',
      'pub(in crate::pages) struct Scoped; fn ranges() { let _ = 0..=crate::facts::MAX; }',
      'pub(in crate::pages) struct Scoped; Foo { ..crate::facts::default() };',
      'pub(in crate::pages) struct Scoped; m!(in crate::facts::FactRecord);',
    ]) {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\n`);
      const bad = run('--root', root);
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
      expect(bad.stdout).not.toContain('crate::pages');
    }
  });

  it('review 12: resolves a root-glob name through a distinct nested re-export bypass', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\npub mod public_api { pub use crate::facts::FactRecord; }\npub use public_api::*;\n');
    addDomain(root, 'public_api', 'core');
    allow(root, 'public_api', 'facts');
    allow(root, '(root)', 'facts');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::*;\nfn bypass() { let _: FactRecord; }\n');
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('pages (pages) -> facts (facts) crosses a domain boundary');
  });

  it('review 15: selfTest accepts an explicit fixture directory independent of the script location', () => {
    const fixtures = mkdtempSync(join(tmpdir(), 'gbrain-store-boundaries-fixtures-'));
    tempDirs.push(fixtures);
    cpSync(FIXTURES, fixtures, { recursive: true });
    const runner = `import { selfTest } from ${JSON.stringify(pathToFileURL(SCRIPT).href)}; process.exitCode = selfTest(${JSON.stringify(fixtures)});`;
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', runner], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok    good fixture passes');
  });

  it('review 15: selfTest rejects an explicit fixture directory without bad cases or with an empty EXPECTED', () => {
    const fixtures = mkdtempSync(join(tmpdir(), 'gbrain-store-boundaries-invalid-fixtures-'));
    tempDirs.push(fixtures);
    cpSync(join(FIXTURES, 'good'), join(fixtures, 'good'), { recursive: true });
    const invoke = () => spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', `import { selfTest } from ${JSON.stringify(pathToFileURL(SCRIPT).href)}; process.exitCode = selfTest(${JSON.stringify(fixtures)});`],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    const noBad = invoke();
    expect(noBad.status).toBe(1);
    expect(noBad.stdout).toContain('at least one bad fixture');
    cpSync(join(FIXTURES, 'bad-new-use'), join(fixtures, 'bad-empty'), { recursive: true });
    writeFileSync(join(fixtures, 'bad-empty', 'EXPECTED'), '');
    const emptyExpected = invoke();
    expect(emptyExpected.status).toBe(1);
    expect(emptyExpected.stdout).toContain('bad-empty fixture');
  });

  it('review 16: ignores doc/deprecated/prose attribute paths while still enforcing serde paths', () => {
    const root = copyOfGood();
    appendFileSync(
      join(root, STORE_SRC, 'pages.rs'),
      '\n#[doc(alias = "crate::facts::FactRecord")]\n#[deprecated(note = "crate::facts::FactRecord")]\n#[reason = "crate::facts::FactRecord"]\n#[serde(deserialize_with = "crate::facts::de_fact")]\nstruct AttributePaths;\n',
    );
    const bad = run('--root', root);
    expect(bad.code).toBe(1);
    expect(bad.stdout.match(/pages \(pages\) -> facts \(facts\) crosses a domain boundary/g)?.length).toBe(1);
  });

  const decidingCases: Array<{ label: string; setup: (root: string) => void; expected: string }> = [
    {
      label: 'deciding 1a nonmodule glob direct facts::FactKind::*',
      setup: root => {
        appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\npub enum FactKind { One }\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::facts::FactKind::*;\n');
      },
      expected: 'pages (pages) -> facts (facts) crosses a domain boundary',
    },
    {
      label: 'deciding 1b nonmodule glob reexport kv::FactKind::*',
      setup: root => {
        appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\npub enum FactKind { One }\n');
        appendFileSync(join(root, STORE_SRC, 'kv.rs'), '\npub use crate::facts::FactKind;\n');
        allow(root, 'kv', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::kv::FactKind::*;\n');
      },
      expected: 'pages (pages) -> facts (facts) crosses a domain boundary',
    },




    {
      label: 'deciding 4a dead cfg struct facts cannot shadow a module',
      setup: root => {
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::*;\n#[cfg(any())]\nstruct facts;\nfn reads(_: facts::FactRecord) {}\n');
      },
      expected: '[conditional_binding_shadow]',
    },
    {
      label: 'deciding 4b dead cfg use kv as facts cannot shadow a module',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::*;\n#[cfg(any())]\nuse crate::kv as facts;\nfn reads(_: facts::FactRecord) {}\n'),
      expected: '[conditional_binding_shadow]',
    },

    {
      label: 'deciding 5 inline directory path is banned',
      setup: root => {
        mkdirSync(join(root, STORE_SRC, 'physical'), { recursive: true });
        writeFileSync(join(root, STORE_SRC, 'physical/child.rs'), 'fn edge() { let _: crate::facts::FactRecord; }\n');
        mkdirSync(join(root, STORE_SRC, 'pages/physical'), { recursive: true });
        writeFileSync(join(root, STORE_SRC, 'pages/physical/child.rs'), 'fn harmless() {}\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[path = "physical"] mod inline_path { mod child; }\n');
      },
      expected: '[banned_module_path]',
    },
    {
      label: 'deciding 6 core include import alias is rejected',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse core::include as load;\n'),
      expected: '[aliased_include]',
    },
    {
      label: 'deciding 6 std include import alias is rejected',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse std::include as load;\n'),
      expected: '[aliased_include]',
    },
    {
      label: 'deciding 7a escaped module hex path rejects a valid Rust source spelling',
      setup: root => {
        writeFileSync(join(root, STORE_SRC, 'ext.rs'), 'pub fn edge() { let _: crate::facts::FactRecord; }\n');
        writeFileSync(join(root, STORE_SRC, '\\x65xt.rs'), 'pub fn decoy() {}\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[path = "\\\\x65xt.rs"]\nmod escaped_path;\n');
        addDomain(root, 'escaped_path', 'pages');
      },
      expected: '[escaped_path_string]',
    },
    {
      label: 'deciding 7a escaped include hex path rejects a valid Rust source spelling',
      setup: root => {
        writeFileSync(join(root, STORE_SRC, 'ext.inc'), 'let _: crate::facts::FactRecord;\n');
        writeFileSync(join(root, STORE_SRC, '\\x65xt.inc'), 'let _ = 0;\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nfn reads() { include!("\\\\x65xt.inc"); }\n');
      },
      expected: '[banned_include]',
    },
    {
      label: 'deciding 7a escaped serde path is rejected',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = "crate::f\\\\x61cts::de_fact")] struct EscapedSerde;\n'),
      expected: '[escaped_path_string]',
    },
    {
      label: 'deciding 7b leading absolute serde path is rejected',
      setup: root => {
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\nextern crate self as store_root;\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = "::store_root::facts::de_fact")] struct AbsoluteSerde;\n');
      },
      expected: '[absolute_attribute_path]',
    },
    {
      label: 'deciding 7c bare serde module resolves through a crate glob',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::*;\n#[serde(with = "facts")] struct BareSerde;\n'),
      expected: 'pages (pages) -> facts (facts) crosses a domain boundary',
    },
    {
      label: 'deciding 8 macro arguments inspect crate paths but not pub(in)',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nm!(pub(in crate::facts));\n'),
      expected: 'pages (pages) -> facts (facts) crosses a domain boundary',
    },
    {
      label: 'deciding 8 dot-prefixed macro argument retains its crate path',
      setup: root => appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nm!(.crate::facts::FactRecord);\n'),
      expected: 'pages (pages) -> facts (facts) crosses a domain boundary',
    },
    {
      label: 'deciding 9 imported exported macro crosses domains',
      setup: root => {
        appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\n#[macro_export]\nmacro_rules! make_fact { () => { () } }\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nuse crate::make_fact;\nmake_fact!();\n');
      },
      expected: '[macro_export_cross_domain]',
    },
    {
      label: 'deciding 9 qualified exported macro call crosses domains',
      setup: root => {
        appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\n#[macro_export]\nmacro_rules! make_fact { () => { () } }\n');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\ncrate::make_fact!();\n');
      },
      expected: '[macro_export_cross_domain]',
    },
    {
      label: 'deciding 9 macro_use bare call crosses domains',
      setup: root => {
        writeFileSync(join(root, STORE_SRC, 'macros.rs'), 'macro_rules! make_fact { () => { () } }\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[macro_use]\nmod macros;\n');
        addDomain(root, 'macros', 'facts');
        appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nmake_fact!();\n');
      },
      expected: '[macro_export_cross_domain]',
    },
    {
      label: 'deciding 10 realpath source outside rust is rejected',
      setup: root => {
        writeFileSync(join(root, 'outside.rs'), 'pub fn harmless() {}\n');
        appendFileSync(join(root, STORE_SRC, 'lib.rs'), '\n#[path = "../../../../outside.rs"]\nmod outside;\n');
        addDomain(root, 'outside', 'pages');
      },
      expected: '[banned_module_path]',
    },
  ];

  for (const [label, source] of [
    ['imported value alias', 'use crate::*; use crate::kv::helper as facts; fn f(_: facts::FactRecord) {}'],
    ['enclosing conditional shadow', 'use crate::*; fn f() { #[cfg(any())] struct facts; let _: facts::FactRecord; }'],
    ['conditional attribute shadow', 'use crate::*; #[cfg_attr(all(), cfg(any()))] use crate::kv as facts; fn f(_: facts::FactRecord) {}'],
  ]) {
    it(`deciding exact: ${label} cannot erase an owner`, () => {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'kv.rs'), '\npub fn helper() {}\n');
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\n`);
      expect(run('--root', root).code).toBe(1);
    });
  }
  for (const source of ['type decode = u8;', 'macro_rules! decode { () => { () } }']) {
    it(`deciding 7c: value attribute rejects a non-value binding ${source.split(' ')[0]}`, () => {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\n#[serde(deserialize_with = "decode")] struct T;\n`);
      const rejected = run('--root', root);
      expect(rejected.code).toBe(1);
      expect(rejected.stdout).toContain('[bare_attribute_path]');
    });
  }

  it('deciding exact: conditional macro export keeps its owner', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'facts.rs'), '\n#[cfg_attr(all(), macro_export)] macro_rules! make_fact { () => { () } }\n');
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\ncrate::make_fact!();\n');
    expect(run('--root', root).code).toBe(1);
  });

  for (const { label, setup, expected } of decidingCases) {
    it(`${label}: fails closed`, () => {
      const root = copyOfGood();
      setup(root);
      const rejected = run('--root', root);
      expect(rejected.code).toBe(1);
      expect(rejected.stdout).toContain(expected);
    });
  }

  it('deciding 7c: local bare deserializer and entity_identities float8 shape remain supported', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\nfn decode() {}\nmod float8 { pub fn deserialize() {} }\n#[serde(deserialize_with = "decode")] struct LocalSerde;\n#[serde(with = "float8")] struct FloatSerde;\n');
    expect(run('--root', root).code).toBe(0);
    const identities = readFileSync(join(REPO_ROOT, STORE_SRC, 'entity_identities.rs'), 'utf8');
    expect(identities).toContain('mod float8 {');
    expect(identities).toContain('#[serde(with = "float8")]');
  });

  it('deciding 7c: rejects an unresolved bare deserializer path', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(deserialize_with = "missing_decoder")] struct MissingSerde;\n');
    const rejected = run('--root', root);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toContain('[bare_attribute_path]');
  });

  it('deciding 7c: a real default serde attribute remains supported', () => {
    const root = copyOfGood();
    appendFileSync(join(root, STORE_SRC, 'pages.rs'), '\n#[serde(default)] struct DefaultSerde;\n');
    expect(run('--root', root).code).toBe(0);
  });

  for (const [key, source] of [
    ['should_panic', '#[should_panic(expected = "crate::facts::FactRecord")]'],
    ['rename', '#[serde(rename = "crate::facts::FactRecord")]'],
    ['alias', '#[serde(alias = "crate::facts::FactRecord")]'],
  ]) {
    it(`deciding prose: ${key} never becomes a dependency`, () => {
      const root = copyOfGood();
      appendFileSync(join(root, STORE_SRC, 'pages.rs'), `\n${source}\nfn prose_only() {}\n`);
      expect(run('--root', root).code).toBe(0);
    });
  }

  it('review 13: keeps both Rust-workflow path filters and the boundary design document', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/rust-engine.yml'), 'utf8');
    const doc = 'docs/designs/RUST_STORE_CRATE_BOUNDARIES.md';
    expect(workflow.match(new RegExp(`- '${doc.replace(/\./g, '\\.')}'`, 'g'))?.length).toBe(2);
  });

  it('review 17: bounds the Rust workflow Bun install and store-boundary regression test', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/rust-engine.yml'), 'utf8');
    const install = workflow.split('- name: Install boundary test dependencies')[1].split('- name:')[0];
    expect(install).toContain('bun scripts/ci-bun-install.ts --frozen-lockfile --ignore-scripts');
    expect(install).toContain('timeout-minutes: 8');
    const testStep = workflow.split('- name: Store boundary bypass regression tests')[1].split('- name:')[0];
    expect(testStep).toContain('timeout-minutes: 3');
    expect(workflow).toMatch(/timeout-minutes:\s*8[\s\S]{0,220}bun scripts\/ci-bun-install\.ts --frozen-lockfile --ignore-scripts/);
    expect(workflow).toMatch(/bun test --timeout=60000 test\/rust-engine-store-boundaries\.test\.ts/);
  });

  it('review 14: derives design totals from --edges and keeps exactly three section-four headings', () => {
    const doc = readFileSync(join(REPO_ROOT, 'docs/designs/RUST_STORE_CRATE_BOUNDARIES.md'), 'utf8');
    const edges = run('--edges').stdout.trim().split('\n').slice(1).map((line) => line.split('\t'));
    const pairs = edges.length;
    const sites = edges.reduce((sum, row) => sum + Number(row[4]), 0);
    expect(doc).toContain(`**${pairs} module pairs** with\n**${sites.toLocaleString('en-US')} resolved import sites**`);
    const kindRows = doc.split('Appendix A lists every pair')[0].split('\n').filter(line => /^\| (Allowed direction|Against the order)/.test(line));
    const numeric = kindRows.map(line => line.split('|').slice(2, 4).map(cell => Number(cell.trim().replaceAll(',', ''))));
    expect(numeric.reduce((sum, row) => sum + row[0], 0)).toBe(pairs);
    expect(numeric.reduce((sum, row) => sum + row[1], 0)).toBe(sites);
    const sectionFour = doc.slice(doc.indexOf('## 4. '), doc.indexOf('## 5. '));
    expect(sectionFour.match(/^#{2,3} /gm)?.length).toBe(3);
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
const SRC = STORE_SRC;
type BanDiagnostic = 'invalidAttributePath' | 'absoluteAttributePath' | 'generatedBinding' | 'emptyCfg' | 'include' | 'macroUse' | 'macroDomainPath' | 'computedMacroPath' | 'escapedPathString';
type SetupHelpers = {
  allow: (root: string, from: string, to: string) => void;
  addDomain: (root: string, module: string, domain: string) => void;
};
type BanRegression = {
  id: string;
  name: string;
  setup: (root: string, helpers: SetupHelpers) => void;
  // Actual observed frozen exit status; not a claim about the new checker.
  baselineExit?: number;
  expected?: { kind: 'pass' } | { kind: 'owner'; text: string } | { kind: 'diagnostic'; key: BanDiagnostic };
  note?: string;
};
const add = (root: string, file: string, source: string) => appendFileSync(join(root, SRC, file), `\n${source}\n`);
const pages = (root: string, source: string) => add(root, 'pages.rs', source);
function put(root: string, file: string, source: string) {
  const path = join(root, SRC, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${source}\n`);
}
const rootAlias = (root: string) => add(root, 'lib.rs', 'extern crate self as store_root;');
function one(id: string, name: string, source: string, prep?: BanRegression['setup']): BanRegression {
  return { id, name, setup(root, helpers) { prep?.(root, helpers); pages(root, source); } };
}

const banRegressionCases: BanRegression[] = [
  ...[
    ['raw identifier', 'r#facts'],
    ['whitespace', ' facts '],
    ['comment', 'facts /* module path */'],
  ].map(([shape, value], i) => one(`C1.${i + 1}`, `bare serde with ${shape}`,
    `use crate::*; #[serde(with = ${JSON.stringify(value)})] struct BareSerde;`)),
  ...[
    ['whitespace', ' ::store_root::facts::de_fact'],
    ['comment', '/* path prefix */::store_root::facts::de_fact'],
  ].map(([shape, value], i) => one(`C2.${i + 1}`, `absolute serde after ${shape}`,
    `#[serde(deserialize_with = ${JSON.stringify(value)})] struct AbsoluteSerde;`, rootAlias)),

  one('C3.1', 'generated core helper alias facts cannot hide root facts',
    'use crate::*; use crate::kv::helper as facts; fn reads(_: facts::FactRecord) {}', root => {
      add(root, 'kv.rs', 'macro_rules! make_helper { () => { pub fn helper() {} } } make_helper!();');
    }),
  one('C3.2', 'exact local fn dummy alias facts with root glob',
    'use crate::*; fn dummy(){} use self::dummy as facts; fn reads(_: facts::FactRecord) {}'),
  one('C3.3', 'generated core helper alias store_root cannot hide extern self',
    'use crate::kv::helper as store_root; fn reads(_: store_root::facts::FactRecord) {}', root => {
      rootAlias(root);
      add(root, 'kv.rs', 'macro_rules! make_helper { () => { pub fn helper() {} } } make_helper!();');
    }),
  one('C3.4', 'exact local fn dummy alias store_root with extern self',
    'fn dummy(){} use self::dummy as store_root; fn reads(_: store_root::facts::FactRecord) {}', rootAlias),

  one('C4.1', 'nested empty any under test cannot become a shadow',
    '#[cfg(test)] mod tests { use crate::*; #[cfg(all(test,any()))] use crate::kv as facts; #[test] fn reads() { let _: facts::FactRecord; } }'),
  {
    id: 'C5.1', name: 'include inc part containing literal path ext',
    setup(root) {
      // Keep both sources harmless: rejection must be the include/path ban, not a lucky edge.
      put(root, 'inc/part.inc', '#[path = "ext.rs"] mod ext;');
      put(root, 'inc/ext.rs', 'pub fn harmless() {}');
      pages(root, 'include!("inc/part.inc");');
    },
  },
  one('C6.1', 'dot token relay emits include import then inc invocation',
    'macro_rules! emit { (.$($t:tt)*) => { $($t)* }; }\nemit!(.use core::include as inc; inc!("hidden.inc"););', root => {
      put(root, 'hidden.inc', 'fn hidden(_: crate::facts::FactRecord) {}');
    }),
  one('C7.1', 'dot facts path in macro arguments cannot disappear',
    'use crate::*; macro_rules! typed { (.$t:ty) => { fn hidden(_: $t) {} }; } typed!(.facts::FactRecord);'),
  one('C7.2', 'braced macro pub in argument is not a visibility exclusion',
    'macro_rules! consume { ($($t:tt)*) => {}; } consume!{pub(in crate::facts::FactRecord)}'),
  {
    id: 'C8.1', name: 'inner macro_use exposes a cross domain macro',
    setup(root) {
      // No nested mod: avoid accidentally applying macro_use to the stock facts::tests.
      // Keep the fixture's existing facts -> pages allowance exercised.
      put(root, 'facts.rs', '#![macro_use]\nmacro_rules! make_fact { () => { () } }\nuse crate::pages::PageRecord;\npub struct FactRecord;');
      pages(root, 'fn reads() { make_fact!(); }');
    },
  },
  {
    id: 'C8.2', name: 'cfg_attr macro_use exposes a cross domain macro',
    setup(root, h) {
      put(root, 'relay.rs', 'macro_rules! make_fact { () => { () } }');
      add(root, 'lib.rs', '#[cfg_attr(all(), macro_use)] mod relay;');
      h.addDomain(root, 'relay', 'facts');
      pages(root, 'fn reads() { make_fact!(); }');
    },
  },
  {
    id: 'C8.3', name: 'core pub crate macro relay retains facts path in macro body',
    setup(root, h) {
      add(root, 'kv.rs', 'macro_rules! make_fact { () => { $crate::facts::FactRecord } } pub(crate) use make_fact;');
      h.allow(root, 'kv', 'facts');
      pages(root, 'use crate::kv::make_fact; fn reads() { let _ = make_fact!(); }');
    },
    note: 'Core relay body names $crate::facts; its normal kv -> facts edge is allowed and used.',
  },
  {
    id: 'N1.1', name: 'explicit kv One resolves enum glob reexport owner',
    setup(root, h) {
      add(root, 'facts.rs', 'pub enum FactKind { One }');
      add(root, 'kv.rs', 'pub use crate::facts::FactKind::*;');
      h.allow(root, 'kv', 'facts');
      // No direct enum glob in pages. It consumes only a core reexported name.
      pages(root, 'fn reads() { let _ = crate::kv::One; }');
    },
  },
  ...['facts', 'store_root'].map((alias, i) => one(`N2.${i + 1}`, `generated local submodule dummy alias ${alias}`,
    `${alias === 'facts' ? 'use crate::*;' : ''}\nmod m { macro_rules! make_dummy { () => { pub fn dummy() {} }; } make_dummy!(); }\nuse self::m::dummy as ${alias}; fn reads(_: ${alias}::${alias === 'facts' ? '' : 'facts::'}FactRecord) {}`,
    alias === 'store_root' ? rootAlias : undefined)),
  one('N3b.1', 'conditional k shadows non glob outer kv alias',
    'use crate::kv as k; fn reads() { #[cfg(any())] struct k; let _: &dyn k::Kv; }'),
  one('N3b.2', 'conditional root facts item cannot replace real root facts module',
    'fn reads(_: crate::facts::FactRecord) {}', (root, h) => {
      add(root, 'lib.rs', '#[cfg(any())] struct facts;');
      // Explicit pages path keeps allowance used even when the fake struct wins resolution.
      h.allow(root, 'pages', 'facts');
    }),
  ...[
    ['struct facts', 'use crate::*;', 'facts::FactRecord'],
    ['struct store_root', '', 'store_root::facts::FactRecord'],
    ['mod facts {}', 'use crate::*;', 'facts::FactRecord'],
  ].map(([tokens, prefix, path], i) => one(`N4.${i + 1}`, `stringify ${tokens} is not a binding`,
    `${prefix} const TEXT: &str = stringify!(${tokens}); fn reads(_: ${path}) {}`,
    tokens.includes('store_root') ? rootAlias : undefined)),
  one('N5.1', 'metavariable macro invocation cannot relay include',
    'macro_rules! relay { ($m:ident, $p:literal) => { $m!($p); }; } relay!(include, "hidden.inc");', root => {
      put(root, 'hidden.inc', 'fn hidden(_: crate::facts::FactRecord) {}');
    }),
];

banRegressionCases.push(
  one('N6c.1', 'skip_serializing_if escaped path string',
    String.raw`#[serde(skip_serializing_if = "crate::f\x61cts::skip")] struct SkipEscaped;`),
  one('N6c.2', 'skip_serializing_if absolute path string',
    '#[serde(skip_serializing_if = "::store_root::facts::skip")] struct SkipAbsolute;', rootAlias),
  ...['serialize', 'deserialize'].flatMap((direction, i) => [
    one(`N6c.${i * 2 + 3}`, `serde bound ${direction} escaped type text`,
      String.raw`#[serde(bound(${direction} = "T: Into<crate::f\x61cts::FactRecord>"))] struct Bound<T>(T);`),
    one(`N6c.${i * 2 + 4}`, `serde bound ${direction} absolute type text`,
      `#[serde(bound(${direction} = "T: Into<::store_root::facts::FactRecord>"))] struct Bound<T>(T);`, rootAlias),
  ]),
  one('N7.1', 'mutable reference absolute store_root path',
    'fn reads(_: &mut ::store_root::facts::FactRecord) {}', rootAlias),
  one('N7.2', 'return position absolute store_root path',
    'fn reads() -> ::store_root::facts::FactRecord { loop {} }', rootAlias),
  one('R2a.1', 'isolated value declaration cannot hide root glob type owner',
    'use crate::*; fn facts() {} fn reads(_: facts::FactRecord) {}'),
  one('R2b.1', 'isolated type declaration cannot hide root glob value path',
    'use crate::*; type facts = dyn crate::kv::Kv; fn reads() { facts::de_fact(); }'),
  one('R4c.1', 'uninvoked parenthesized macro fake body must not bind struct facts',
    'use crate::*; macro_rules! fake (()=>{struct facts;}); fn reads(_: facts::FactRecord) {}'),

  one('C3.2b', 'allowlisted ordinary local dummy alias facts remains supported',
    'use crate::*; fn dummy(){} use self::dummy as facts; fn reads(_: facts::FactRecord) {}', (root, h) => {
      h.allow(root, 'pages', 'facts');
    }),
);



/**
 * Baseline values below are observations, not new-checker results.
 * Replacements R2a/R2b/C3/N2/R4c never consume a direct enum glob.
 * Ordinary function aliases are NOT banned: do not add allowance-only rejection controls.
 * New diagnostic names are supplied by the integrating owner, never invented here.
 */
const alreadyRejected = new Set(['C3.2', 'C3.4', 'N7.2', 'R2a.1', 'R4c.1']);
const diagnosticsById: Record<string, BanDiagnostic> = {
  'C1.1': 'invalidAttributePath', 'C1.2': 'invalidAttributePath', 'C1.3': 'invalidAttributePath',
  'C2.1': 'absoluteAttributePath', 'C2.2': 'absoluteAttributePath',
  'C3.1': 'generatedBinding', 'C3.3': 'generatedBinding',
  'C4.1': 'emptyCfg', 'C5.1': 'include', 'C6.1': 'include',
  'C8.1': 'macroUse', 'C8.2': 'macroUse', 'C8.3': 'macroDomainPath',
  'N2.1': 'generatedBinding', 'N2.2': 'generatedBinding',
  'N3b.1': 'emptyCfg', 'N3b.2': 'emptyCfg',
  'N5.1': 'computedMacroPath',
  'N6c.1': 'escapedPathString', 'N6c.2': 'absoluteAttributePath',
  'N6c.3': 'escapedPathString', 'N6c.4': 'absoluteAttributePath',
  'N6c.5': 'escapedPathString', 'N6c.6': 'absoluteAttributePath',
};
for (const c of banRegressionCases) {
  c.baselineExit = alreadyRejected.has(c.id) ? 1 : 0;
  c.expected = c.id === 'C3.2b' ? { kind: 'pass' } : diagnosticsById[c.id]
    ? { kind: 'diagnostic', key: diagnosticsById[c.id] }
    : { kind: 'owner', text: 'pages (pages) -> facts (facts) crosses a domain boundary' };
  if (c.baselineExit === 1) c.note = 'Existing frozen rejection, NOT a fail-first bypass; isolated regression control.';
}


  const diagnosticNames: Record<BanDiagnostic, string> = {
    invalidAttributePath: 'invalid_attribute_path', absoluteAttributePath: 'invalid_attribute_path',
    generatedBinding: 'banned_generated_item_import', emptyCfg: 'empty_cfg_predicate',
    include: 'aliased_include', macroUse: 'banned_macro_use', macroDomainPath: 'banned_macro_domain_path',
    computedMacroPath: 'banned_macro_loader', escapedPathString: 'escaped_path_string',
  };
  for (const c of banRegressionCases) it(`ban ${c.id}: ${c.name}`, () => {
    const root = copyOfGood(); c.setup(root, { allow, addDomain });
    const result = run('--root', root), expected = c.expected!;
    expect(result.code).toBe(expected.kind === 'pass' ? 0 : 1);
    if (expected.kind === 'owner') expect(result.stdout).toContain(expected.text);
    else if (expected.kind === 'diagnostic') {
      const code = c.id === 'C5.1' ? 'banned_include'
        : c.id.startsWith('N6c.') && ['N6c.3', 'N6c.5'].includes(c.id) ? 'invalid_bound_path'
        : c.id.startsWith('N6c.') && ['N6c.2', 'N6c.4', 'N6c.6'].includes(c.id) ? 'absolute_attribute_path'
        : diagnosticNames[expected.key];
      expect(result.stdout).toContain(`[${code}]`);
    }
  });

  it('ban C9: both Rust workflow filters include install dependencies', () => {
    const yaml = readFileSync(join(REPO_ROOT, '.github/workflows/rust-engine.yml'), 'utf8');
    const sections = [yaml.slice(yaml.indexOf('  pull_request:'), yaml.indexOf('  push:')), yaml.slice(yaml.indexOf('  push:'), yaml.indexOf('  workflow_dispatch:'))];
    for (const section of sections) for (const file of ['scripts/ci-bun-install.ts', 'bun.lock', 'package.json']) expect(section).toContain(`- '${file}'`);
  });

  it('ban policy: every source include delimiter and alias rejects even without an edge', () => {
    for (const source of ['include!("safe.inc");', 'std::include!["safe.inc"];', '::core::include!{"safe.inc"};', 'use core::include as inc; inc!("safe.inc");', 'use std::include; include!("safe.inc");']) {
      const root = copyOfGood(); writeFileSync(join(root, STORE_SRC, 'safe.inc'), 'fn harmless() {}'); pages(root, source);
      expect(run('--root', root).code).toBe(1);
    }
  });
  it('ban policy: all macro attribute spellings reject without a dependency edge', () => {
    for (const source of ['#![macro_use]', '#[macro_use] mod m {}', '#[cfg_attr(unix, macro_use)] mod m {}', '#[macro_export] macro_rules! m { () => {} }', '#[cfg_attr(unix, macro_export)] macro_rules! m { () => {} }']) {
      const root = copyOfGood(); pages(root, source); const r = run('--root', root);
      expect(r.code).toBe(1); expect(r.stdout).toContain(source.includes('macro_export') ? '[banned_macro_export]' : '[banned_macro_use]');
    }
  });
  it('ban policy: macro-generated structs cannot be imported even within an allowed domain', () => {
    const root = copyOfGood(); add(root, 'kv.rs', 'macro_rules! generate { () => { pub struct Generated; }; } generate!();');
    pages(root, 'use crate::kv::Generated;'); const r = run('--root', root);
    expect(r.code).toBe(1); expect(r.stdout).toContain('[banned_generated_item_import]');
  });
  it('ban S4: an earlier macro does not turn real pub in visibility into a reference', () => {
    const root = copyOfGood(); pages(root, 'stringify!(harmless); pub(in crate::pages) struct Visible;');
    expect(run('--root', root).code).toBe(0);
  });
  it('ban S5: serde conversion keys use the type namespace', () => {
    for (const key of ['from', 'try_from', 'into', 'remote']) {
      const root = copyOfGood(); pages(root, `struct Local; #[serde(${key} = "Local")] struct Wrapper;`);
      expect(run('--root', root).code).toBe(0);
    }
  });
  it('ban NS2: same-owner type and function flags do not erase a valid callback', () => {
    for (const source of ['enum Local {} fn Local() {}', 'fn Local() {} enum Local {}']) {
      const root = copyOfGood(); pages(root, `${source} #[serde(default = "Local")] struct Wrapper;`);
      expect(run('--root', root).code).toBe(0);
    }
  });
  it('ban N4: qualified macro argument tokens also never bind names', () => {
    const root = copyOfGood(); pages(root, 'use crate::*; std::stringify!(struct facts); fn read(_: facts::FactRecord) {}');
    const r = run('--root', root); expect(r.code).toBe(1); expect(r.stdout).toContain('pages (pages) -> facts (facts)');
  });
  it('ban N6c: unresolved bound paths fail closed but core type paths resolve', () => {
    const badRoot = copyOfGood(); pages(badRoot, '#[serde(bound(serialize = "T: crate::kv::Missing"))] struct Wrapper<T>(T);');
    const r = run('--root', badRoot); expect(r.code).toBe(1); expect(r.stdout).toContain('[unresolved_bound_path]');
    const goodRoot = copyOfGood(); pages(goodRoot, '#[serde(bound(deserialize = "T: crate::kv::Kv"))] struct Wrapper<T>(T);');
    expect(run('--root', goodRoot).code).toBe(0);
  });
  it('ban N3b: conditional non-glob shadow refuses a nonempty predicate too', () => {
    const root = copyOfGood(); pages(root, 'use crate::kv as k; fn f() { #[cfg(windows)] struct k; let _: &dyn k::Kv; }');
    const r = run('--root', root); expect(r.code).toBe(1); expect(r.stdout).toContain('[conditional_binding_shadow]');
  });

  const finalCases = (() => {
    const SRC = STORE_SRC;
type FinalCase = { id: string; title: string; files: Record<string, string>; domains?: Record<string, string>; allow?: string[][]; serde?: boolean; want: number; diagnostic?: string; baseline?: number };
const file = (name: string) => `${SRC}/${name}.rs`;
const generated = 'macro_rules! make_type { ($n:ident) => { pub struct $n; } }\nmake_type!(Generated);\n';
const loader = 'macro_rules! load { () => { #[path = "../external.rs"] mod external; }; }\nload!();\n';
const derive = (attr: string, _target: string) => `#[derive(serde::Serialize)]\npub struct Record {\n    ${attr}\n    value: u32,\n}\npub fn skip(_: &u32) -> bool { false }\npub fn make() -> Record { Record { value: 1 } }\n`;

const finalFiveCases: FinalCase[] = [
  { id: 'F1-original-core', title: 'Generated identifier imported from core is forbidden', files: { [file('kv')]: generated, [file('pages')]: 'use crate::kv::Generated;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'F1-same-domain', title: 'Generated identifier imported from a same-domain sibling is forbidden', domains: { pages_helper: 'pages' }, files: { [file('pages_helper')]: generated, [file('pages')]: 'use crate::pages_helper::Generated;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'F1-cross-allowed', title: 'Generated identifier prohibition is not bypassed by a valid allowance', domains: { pages_helper: 'facts' }, allow: [['pages', 'pages_helper']], files: { [file('pages_helper')]: generated, [file('pages')]: 'use crate::pages_helper::Generated;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'F2-cross-ordinary', title: 'An unrelated uninvoked macro does not taint an allowed ordinary import', allow: [['facts', 'pages']], files: { [file('kv')]: 'macro_rules! unused { () => { struct PageRecord; }; }\n', [file('pages')]: 'pub struct PageRecord;\n', [file('facts')]: 'use crate::pages::PageRecord;\npub fn take(_: PageRecord) {}\n' }, want: 0 },
  { id: 'F2-same-ordinary', title: 'An unrelated uninvoked macro does not taint an ordinary same-domain import', domains: { pages_helper: 'pages' }, files: { [file('kv')]: 'macro_rules! unused { () => { struct PageRecord; }; }\n', [file('pages_helper')]: 'pub struct PageRecord;\n', [file('pages')]: 'use crate::pages_helper::PageRecord;\npub fn take(_: PageRecord) {}\n' }, want: 0 },
  { id: 'F2-invoked-unrelated', title: 'A generated namesake in a different module does not taint an ordinary import', allow: [['facts', 'pages']], files: { [file('kv')]: 'macro_rules! unrelated { () => { pub struct PageRecord; }; }\nunrelated!();\n', [file('pages')]: 'pub struct PageRecord;\n', [file('facts')]: 'use crate::pages::PageRecord;\npub fn take(_: PageRecord) {}\n' }, want: 0 },
  { id: 'F2-actual-generated', title: 'A literal generated definition still cannot be imported', files: { [file('kv')]: 'macro_rules! generated { () => { pub struct Made; }; }\ngenerated!();\n', [file('pages')]: 'use crate::kv::Made;\npub fn take(_: Made) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  ...['pages', 'facts', 'core'].map(domain => ({ id: `F3-${domain}`, title: `${domain === 'pages' ? 'Allow' : 'Reject'} macro trait path with helper mapped to ${domain}`, domains: { pages_helper: domain }, allow: domain === 'facts' ? [['pages', 'pages_helper']] : [], files: { [file('pages_helper')]: 'pub trait Helper {}\n', [file('pages')]: 'pub struct PageRecord;\nmacro_rules! impl_helper { () => { impl $crate::pages_helper::Helper for PageRecord {} }; }\nimpl_helper!();\n' }, want: domain === 'pages' ? 0 : 1, ...(domain === 'pages' ? {} : { diagnostic: 'banned_macro_domain_path' }) })),
  { id: 'F4-macro-parent', title: 'Reject parent-relative module loading emitted by a macro', files: { [file('pages')]: loader, 'rust/crates/gbrain-store/external.rs': 'pub fn harmless() {}\n' }, want: 1, diagnostic: 'banned_module_path' },
  { id: 'F4-macro-hidden-cross', title: 'Reject loader even when its unseen target imports another domain', files: { [file('pages')]: loader, [file('facts')]: 'pub struct FactRecord;\n', 'rust/crates/gbrain-store/external.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n' }, want: 1, diagnostic: 'banned_module_path' },
  { id: 'F4-macro-hidden-same', title: 'Loader syntax prohibition does not depend on target domain', files: { [file('pages')]: 'pub struct PageRecord;\n' + loader, 'rust/crates/gbrain-store/external.rs': 'use crate::pages::PageRecord;\npub fn take(_: PageRecord) {}\n' }, want: 1, diagnostic: 'banned_module_path' },
  { id: 'F4-direct-parent', title: 'Existing control rejects the same parent-relative loader outside a macro', files: { [file('pages')]: '#[path = "../external.rs"] mod external;\n', 'rust/crates/gbrain-store/external.rs': 'pub fn harmless() {}\n' }, want: 1, diagnostic: 'banned_module_path' },
  { id: 'F4-direct-sibling', title: 'A direct same-directory module loader remains supported', files: { [file('pages')]: '#[path = "external.rs"] mod external;\n', [file('external')]: 'pub fn harmless() {}\n' }, want: 0 },
  { id: 'F5-cross-escaped', title: 'Reject escaped serde skip_serializing_if nested in cfg_attr', serde: true, files: { [file('pages')]: derive('#[cfg_attr(unix, serde(skip_serializing_if = "crate::f\\x61cts::skip"))]', 'facts'), [file('facts')]: 'pub fn skip(_: &u32) -> bool { false }\n' }, want: 1, diagnostic: 'escaped_path_string' },
  { id: 'F5-same-escaped', title: 'Nested serde escaped-path ban also holds for same-domain targets', serde: true, files: { [file('pages')]: derive('#[cfg_attr(unix, serde(skip_serializing_if = "crate::p\\x61ges::skip"))]', 'pages') }, want: 1, diagnostic: 'escaped_path_string' },
  { id: 'F5-direct-escaped', title: 'Existing control rejects the direct escaped serde spelling', serde: true, files: { [file('pages')]: derive('#[serde(skip_serializing_if = "crate::f\\x61cts::skip")]', 'facts'), [file('facts')]: 'pub fn skip(_: &u32) -> bool { false }\n' }, want: 1, diagnostic: 'escaped_path_string' },
  { id: 'F5-same-plain', title: 'Allow ordinary nested serde same-domain paths', serde: true, files: { [file('pages')]: derive('#[cfg_attr(unix, serde(skip_serializing_if = "crate::pages::skip"))]', 'pages') }, want: 0 },
  { id: 'F5-cross-plain', title: 'Ordinary nested serde cross-domain path still creates an edge', serde: true, files: { [file('pages')]: derive('#[cfg_attr(unix, serde(skip_serializing_if = "crate::facts::skip"))]', 'facts'), [file('facts')]: 'pub fn skip(_: &u32) -> bool { false }\n' }, want: 1, diagnostic: 'crosses a domain boundary' },
  { id: 'META-use-leading-cross', title: 'Reject an import whose macro metavariable supplies the path root across domains', files: { [file('facts')]: 'pub struct FactRecord;\n', [file('pages')]: 'macro_rules! import_type { ($m:ident) => { use $m::facts::FactRecord; }; }\nimport_type!(crate);\npub fn take(_: FactRecord) {}\n' }, want: 1 },
  { id: 'META-use-leading-same', title: 'Macro computed-import syntax ban also applies within one domain', domains: { pages_helper: 'pages' }, files: { [file('pages_helper')]: 'pub struct Record;\n', [file('pages')]: 'macro_rules! import_type { ($m:ident) => { use $m::pages_helper::Record; }; }\nimport_type!(crate);\npub fn take(_: Record) {}\n' }, want: 1 },
  { id: 'META-path-leading-cross', title: 'Reject a type path whose macro metavariable supplies the path root', files: { [file('facts')]: 'pub struct FactRecord;\n', [file('pages')]: 'macro_rules! take_type { ($m:ident) => { pub fn take(_: $m::facts::FactRecord) {} }; }\ntake_type!(crate);\n' }, want: 1 },
  { id: 'META-path-leading-same', title: 'Macro computed-path syntax ban also applies within one domain', domains: { pages_helper: 'pages' }, files: { [file('pages_helper')]: 'pub struct Record;\n', [file('pages')]: 'macro_rules! take_type { ($m:ident) => { pub fn take(_: $m::pages_helper::Record) {} }; }\ntake_type!(crate);\n' }, want: 1 },
  { id: 'META-use-root-segment', title: 'Investigate existing handling of a metavariable in a macro use path', files: { [file('facts')]: 'pub struct FactRecord;\n', [file('pages')]: 'macro_rules! import_type { ($m:ident, $n:ident) => { use crate::$m::$n; }; }\nimport_type!(facts, FactRecord);\npub fn take(_: FactRecord) {}\n' }, want: 1 },
  { id: 'META-path-segment', title: 'Reject a macro-computed path made from identifier segments', files: { [file('kv')]: 'pub struct Record;\n', [file('pages')]: 'use crate::kv;\nmacro_rules! take_type { ($m:ident, $n:ident) => { pub fn take(_: $m::$n) {} }; }\ntake_type!(kv, Record);\n' }, want: 1 },
];

return finalFiveCases;
})();
  for (const c of finalCases) it(`final ${c.id}: ${c.title}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'store-final-five-')); tempDirs.push(root);
    const domains: Record<string, string> = { kv: 'core', pages: 'pages', facts: 'facts', ...c.domains };
    const files = { [`${STORE_SRC}/lib.rs`]: Object.keys(domains).map(n => `pub mod ${n};`).join('\n'), [`${STORE_SRC}/kv.rs`]: '', [`${STORE_SRC}/pages.rs`]: '', [`${STORE_SRC}/facts.rs`]: '', ...c.files };
    for (const [name, text] of Object.entries(files)) { const path = join(root, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
    const data = join(root, 'rust/scripts/store-boundaries'); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'domains.tsv'), Object.entries(domains).map(r => r.join('\t')).join('\n') + '\n');
    for (const name of ['allowlist.tsv', 'baseline.tsv']) writeFileSync(join(data, name), (c.allow ?? []).map(r => r.join('\t')).join('\n') + '\n');
    const result = run('--root', root); expect(result.code).toBe(c.want);
    if (c.diagnostic) expect(result.stdout).toContain(c.id.startsWith('F4-macro') ? 'banned_macro_path_attribute' : c.diagnostic);
    if (c.id.startsWith('META-') && c.id.includes('leading')) expect(result.stdout).toContain('banned_macro_metavariable_path');
  });

  const lastCases = (() => {
type LastCase = { id: string; files: Record<string, string>; domains?: Record<string, string>; allow?: string[][]; serde?: boolean; want: number; diagnostic?: string };
const derives = '#[derive(serde::Serialize, serde::Deserialize)]\n';
const finalFourCases: LastCase[] = [
  { id: 'F1-unicode-decomposed', files: { kv: 'pub use crate::facts::FactRecord as Café;\n', facts: 'pub struct FactRecord;\n', pages: 'use crate::kv::Cafe\u0301;\npub fn take(_: Cafe\u0301) {}\n' }, allow: [['kv', 'facts']], want: 1, diagnostic: 'crosses a domain boundary' },
  { id: 'F1-unicode-precomposed-control', files: { kv: 'pub use crate::facts::FactRecord as Café;\n', facts: 'pub struct FactRecord;\n', pages: 'use crate::kv::Café;\npub fn take(_: Café) {}\n' }, allow: [['kv', 'facts']], want: 1, diagnostic: 'crosses a domain boundary' },
  { id: 'F1-unicode-same-domain', domains: { facts: 'pages' }, files: { kv: 'pub use crate::facts::FactRecord as Café;\n', facts: 'pub struct FactRecord;\n', pages: 'use crate::kv::Cafe\u0301;\npub fn take(_: Cafe\u0301) {}\n' }, allow: [['kv', 'facts']], want: 0 },
  { id: 'F1-unicode-module-alias', files: { kv: 'pub use crate::facts as Café;\n', facts: 'pub struct FactRecord;\n', pages: 'use crate::kv::Cafe\u0301::FactRecord;\npub fn take(_: FactRecord) {}\n' }, allow: [['kv', 'facts']], want: 1, diagnostic: 'crosses a domain boundary' },
  { id: 'F2-directional-rename', serde: true, files: { pages: derives + 'pub struct Record {\n #[serde(rename(serialize = "display-name", deserialize = "display_name"))]\n value: u32,\n}\n' }, want: 0 },
  { id: 'F2-directional-rename-all', serde: true, files: { pages: derives + '#[serde(rename_all(serialize = "kebab-case", deserialize = "snake_case"))]\npub struct Record { display_name: u32 }\n' }, want: 0 },
  { id: 'F2-directional-rename-all-fields', serde: true, files: { pages: derives + '#[serde(rename_all_fields(serialize = "kebab-case", deserialize = "snake_case"))]\npub enum Record { One { display_name: u32 } }\n' }, want: 0 },
  { id: 'F2-nested-bound-control', serde: true, files: { pages: '#[derive(serde::Serialize)]\n#[serde(bound(serialize = "u32: crate::facts::Marker"))]\npub struct Record { value: u32 }\n', facts: 'pub trait Marker {}\nimpl Marker for u32 {}\n' }, want: 1, diagnostic: 'crosses a domain boundary' },
  { id: 'F3-unrelated-macro-reexport', files: { kv: 'macro_rules! PageRecord { () => {} }\n', pages: 'pub struct PageRecord;\n', lib: 'pub use crate::pages::PageRecord;\n' }, allow: [['(root)', 'pages']], want: 0 },
  { id: 'F3-ordinary-reexport-control', files: { pages: 'pub struct PageRecord;\n', lib: 'pub use crate::pages::PageRecord;\n' }, allow: [['(root)', 'pages']], want: 0 },
  { id: 'F4-generated-glob', files: { kv: 'macro_rules! make { () => { pub struct Generated; }; }\nmake!();\n', pages: 'use crate::kv::*;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'F4-generated-explicit-control', files: { kv: 'macro_rules! make { () => { pub struct Generated; }; }\nmake!();\n', pages: 'use crate::kv::Generated;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'F4-ordinary-glob-control', files: { kv: 'pub struct Generated;\n', pages: 'use crate::kv::*;\npub fn take(_: Generated) {}\n' }, want: 0 },
  { id: 'F4-generated-chained-glob', files: { kv: 'macro_rules! make { () => { pub struct Generated; }; }\nmake!();\n', lib: 'pub mod relay { pub use crate::kv::*; }\n', pages: 'use crate::relay::*;\npub fn take(_: Generated) {}\n' }, domains: { relay: 'core' }, want: 1, diagnostic: 'banned_generated_item_import' },
];
return finalFourCases;
})();
  for (const c of lastCases) it(`last ${c.id}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'store-last-four-')); tempDirs.push(root);
    const domains: Record<string, string> = { kv: 'core', pages: 'pages', facts: 'facts', ...c.domains };
    const header = 'pub mod kv;\npub mod pages;\npub mod facts;\n';
    const files = { kv: '', pages: '', facts: '', ...c.files, lib: header + (c.files.lib ?? '') };
    for (const [name, text] of Object.entries(files)) { const p = join(root, STORE_SRC, name + '.rs'); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
    const data = join(root, 'rust/scripts/store-boundaries'); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'domains.tsv'), Object.entries(domains).map(r => r.join('\t')).join('\n') + '\n');
    for (const name of ['allowlist.tsv', 'baseline.tsv']) writeFileSync(join(data, name), (c.allow ?? []).map(r => r.join('\t')).join('\n') + '\n');
    const r = run('--root', root); expect(r.code).toBe(c.want); if (c.diagnostic) expect(r.stdout).toContain(c.diagnostic);
  });

  const twoCases = (() => {
type TwoCase = { id: string; files: Record<string, string>; serde?: boolean; want: number; diagnostic?: string };
const finalTwoCases: TwoCase[] = [
  { id: 'F1-empty-all-serde', serde: true, files: { pages: '#[derive(serde::Deserialize)]\npub struct Record {\n #[cfg_attr(all(), serde(default))]\n value: u32,\n}\n' }, want: 1, diagnostic: 'empty_cfg_predicate' },
  { id: 'F1-empty-any-serde', serde: true, files: { pages: '#[derive(serde::Deserialize)]\npub struct Record {\n #[cfg_attr(any(), serde(default))]\n value: u32,\n}\n' }, want: 1, diagnostic: 'empty_cfg_predicate' },
  { id: 'F1-nonempty-unix-serde-control', serde: true, files: { pages: '#[derive(serde::Deserialize)]\npub struct Record {\n #[cfg_attr(unix, serde(default))]\n value: u32,\n}\n' }, want: 0 },
  { id: 'F1-empty-all-direct-control', files: { pages: '#[cfg_attr(all(), allow(dead_code))]\npub struct Record;\n' }, want: 1, diagnostic: 'empty_cfg_predicate' },
  { id: 'F2-uninvoked-declaration-macro', files: { kv: 'pub struct Ordinary;\nmacro_rules! made { () => { struct Unused; }; }\n', pages: 'use crate::kv::*;\npub fn take(_: Ordinary) {}\n' }, want: 0 },
  { id: 'F2-uninvoked-sibling-scope-macro', files: { kv: 'pub mod ordinary { pub struct Ordinary; }\nmod sibling { macro_rules! made { () => { struct Unused; }; } }\n', pages: 'use crate::kv::ordinary::*;\npub fn take(_: Ordinary) {}\n' }, want: 0 },
  { id: 'F2-ordinary-glob-control', files: { kv: 'pub struct Ordinary;\n', pages: 'use crate::kv::*;\npub fn take(_: Ordinary) {}\n' }, want: 0 },
  { id: 'F2-invoked-generated-glob-control', files: { kv: 'macro_rules! made { () => { pub struct Generated; }; }\nmade!();\n', pages: 'use crate::kv::*;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
];
return finalTwoCases;
})();
  for (const c of twoCases) it(`closing ${c.id}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'store-final-two-')); tempDirs.push(root);
    const files = { lib: 'pub mod kv;\npub mod pages;\npub mod facts;\n', kv: '', pages: '', facts: '', ...c.files };
    for (const [n, text] of Object.entries(files)) { const p = join(root, STORE_SRC, n + '.rs'); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
    const data = join(root, 'rust/scripts/store-boundaries'); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'domains.tsv'), 'kv\tcore\npages\tpages\nfacts\tfacts\n');
    for (const n of ['allowlist.tsv', 'baseline.tsv']) writeFileSync(join(data, n), '\n');
    const r = run('--root', root); expect(r.code).toBe(c.want); if (c.diagnostic) expect(r.stdout).toContain(c.diagnostic);
  });

  it('closing lexical macro: function-local generated items do not taint ordinary module globs', () => {
    const root = copyOfGood();
    add(root, 'kv.rs', 'pub struct Ordinary; pub fn helper() { macro_rules! made { () => { struct Local; }; } made!(); }');
    pages(root, 'use crate::kv::*; pub fn take(_: Ordinary) {}');
    expect(run('--root', root).code).toBe(0);
  });

  const sixCases = (() => {
type SixCase = { id: string; files: Record<string, string>; serde?: boolean; featureBoth?: boolean; testCfg?: boolean; header?: string; allow?: string[][]; want: number; diagnostic?: string };
const finalSixCases: SixCase[] = [
  { id: 'F1-macro-emitted-file-module', files: { 'pages.rs': 'macro_rules! load { () => { mod hidden; }; }\nload!();\n', 'pages/hidden.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1 },
  { id: 'F2-qualified-real-derive', serde: true, files: { 'facts.rs': 'pub use serde::Serialize;\n', 'pages.rs': '#[derive(crate::facts::Serialize)]\npub struct Record { value: u32 }\n' }, want: 1 },
  { id: 'F3-parent-macro-child-generated-glob', files: { 'kv.rs': 'macro_rules! make { () => { pub struct Generated; }; }\npub mod child { make!(); }\n', 'pages.rs': 'use crate::kv::child::*;\npub fn take(_: Generated) {}\n' }, want: 1 },
  { id: 'F4-cfg-feature-serde-default', serde: true, featureBoth: true, files: { 'pages.rs': '#[derive(serde::Deserialize)]\npub struct Record {\n #[cfg_attr(feature = "wire", serde(default))]\n value: u32,\n}\n' }, want: 0 },
  { id: 'F5-root-file-test-module', testCfg: true, files: { 'lib.rs': '#[cfg(test)]\nmod facade_test;\n', 'facade_test.rs': '' }, want: 0 },
  { id: 'F6-local-macro-literal-serde-path', serde: true, files: { 'pages.rs': 'macro_rules! record { () => {\n #[derive(serde::Serialize)]\n struct LocalRecord {\n  #[serde(skip_serializing_if = "crate::facts::skip")]\n  value: u32,\n }\n}; }\nrecord!();\npub fn local_use() { let _local = LocalRecord { value: 1 }; }\n', 'facts.rs': 'pub fn skip(_: &u32) -> bool { false }\n' }, want: 1 },
  { id: 'N1-macro-argument-file-module', files: { 'pages.rs': 'macro_rules! wrapped { ($($item:item)*) => { $($item)* }; }\nwrapped! { mod hidden; }\n', 'pages/hidden.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1, diagnostic: 'banned_macro_module' },
  { id: 'G1-mixed-cfg-attr-path', header: '#![allow(dead_code, unused_imports, unused_macros, unknown_lints)]\npub mod kv;\npub mod facts;\n#[cfg_attr(unix, path = "wire.rs", allow(serde))]\npub mod pages;\n', files: { 'wire.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1, diagnostic: 'banned_module_path' },
  { id: 'G3-serde-borrow-lifetime', serde: true, files: { 'pages.rs': 'use std::borrow::Cow;\n#[derive(serde::Deserialize)]\npub struct Record<\'a> {\n #[serde(borrow = "\'a")]\n value: Cow<\'a, str>,\n}\n' }, want: 0 },
  { id: 'G4-uninvoked-macro-external-glob-name', allow: [['pages', 'facts']], files: { 'facts.rs': 'pub use std::collections::*;\npub mod helper { macro_rules! make { () => { pub struct HashMap; }; } }\n', 'pages.rs': 'use crate::facts::HashMap;\npub fn take(_: HashMap<u8, u8>) {}\n' }, want: 0 },
  { id: 'G4-aliased-macro-generated-import-control', allow: [['pages', 'facts']], files: { 'facts.rs': 'macro_rules! make { () => { pub struct Generated; }; }\nuse make as other;\nother!();\n', 'pages.rs': 'use crate::facts::Generated;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'P2-metavariable-file-module', files: { 'pages.rs': 'macro_rules! declare { ($n:ident) => { pub mod $n; }; }\ndeclare!(hidden);\n', 'pages/hidden.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1, diagnostic: 'banned_macro_module' },
  { id: 'P2-metavariable-file-module-list', files: { 'pages.rs': 'macro_rules! declare { ($($n:ident),*) => { $(pub mod $n;)* }; }\ndeclare!(hidden);\n', 'pages/hidden.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1, diagnostic: 'banned_macro_module' },
  { id: 'P2-macro-generated-reexport', allow: [['kv', 'facts']], files: { 'kv.rs': 'macro_rules! reexport { () => { pub use super::facts::FactRecord; }; }\nreexport!();\n', 'pages.rs': 'use crate::kv::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1, diagnostic: 'banned_generated_item_import' },
  { id: 'P2-test-macro-rules-before-production-module', header: '#![allow(dead_code, unused_imports, unused_macros)]\npub mod kv;\npub mod pages;\npub mod facts;\n#[cfg(test)]\nmacro_rules! helper { () => {} }\nmod worker;\n', files: { 'worker.rs': 'pub fn work() {}\n' }, want: 1, diagnostic: 'has no domain' },
  { id: 'P2-test-macro-call-before-production-module', header: '#![allow(dead_code, unused_imports, unused_macros)]\nmacro_rules! nothing { () => {} }\npub mod kv;\npub mod pages;\npub mod facts;\n#[cfg(test)]\nnothing! {}\nmod worker;\n', files: { 'worker.rs': 'pub fn work() {}\n' }, want: 1, diagnostic: 'has no domain' },
  { id: 'P2-unrelated-function-mentions-unused-macro', allow: [['pages', 'facts']], files: { 'facts.rs': 'pub use std::collections::*;\npub mod helper { macro_rules! build { () => { pub struct HashMap; }; } }\npub fn build() {}\npub fn run() { build(); }\n', 'pages.rs': 'use crate::facts::HashMap;\npub fn take(_: HashMap<u8, u8>) {}\n' }, want: 0 },
  { id: 'P2-inline-module-in-macro-argument', files: { 'facts.rs': 'macro_rules! items { ($($i:item)*) => { $($i)* }; }\nitems! { pub mod inner { pub fn g() -> u8 { let _p = super::super::pages::Page; 1 } } }\n', 'pages.rs': 'pub struct Page;\n' }, want: 1, diagnostic: 'banned_macro_module' },
  { id: 'P3-tt-terminated-file-module', files: { 'pages.rs': 'macro_rules! wrap { ($($t:tt)*) => { $($t)* ; }; }\nwrap!(mod hidden);\n', 'pages/hidden.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1 },
  { id: 'P3-tt-semicolon-file-module', files: { 'pages.rs': 'macro_rules! declare { ($n:ident $s:tt) => { pub mod $n $s }; }\ndeclare!(hidden ;);\n', 'pages/hidden.rs': 'use crate::facts::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1 },
  { id: 'P3-tt-block-inline-module', files: { 'facts.rs': 'macro_rules! declare { ($n:ident $b:tt) => { pub mod $n $b }; }\ndeclare!(inner { pub fn g() -> u8 { let _p = super::super::pages::Page; 1 } });\n', 'pages.rs': 'pub struct Page;\n' }, want: 1 },
  { id: 'P3-enum-glob-beside-struct', allow: [['kv', 'facts']], files: { 'kv.rs': 'pub use crate::facts::Kind::*;\npub struct Config;\n', 'facts.rs': 'pub enum Kind { A }\n', 'pages.rs': 'use crate::kv::Config;\npub fn take(_: Config) {}\n' }, want: 0 },
  { id: 'P3-serde-crate-key', serde: true, files: { 'facts.rs': '#[derive(serde::Serialize)]\n#[serde(crate = "serde")]\npub struct Record { pub a: u8 }\n' }, want: 0 },
  { id: 'P3-macro-argument-reexport', allow: [['kv', 'facts']], files: { 'kv.rs': 'macro_rules! items { ($($t:tt)*) => { $($t)* }; }\nitems! { pub use super::facts::FactRecord; }\n', 'pages.rs': 'use crate::kv::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1 },
  { id: 'P3-repetition-invoked-include', files: { 'pages.rs': 'macro_rules! call { ($($m:tt)*) => { $($m)* ! ("pages_hidden.rs"); }; }\ncall!(include);\n', 'pages_hidden.rs': 'pub fn take(_: crate::facts::Fact) {}\n', 'facts.rs': 'pub struct Fact;\n' }, want: 1 },
  { id: 'P3-repetition-invoked-reexport', allow: [['kv', 'facts']], files: { 'kv.rs': 'macro_rules! gen { () => { pub use super::facts::FactRecord; }; }\nmacro_rules! call { ($($m:tt)*) => { $($m)* ! {} }; }\ncall!(gen);\n', 'pages.rs': 'use crate::kv::FactRecord;\npub fn take(_: FactRecord) {}\n', 'facts.rs': 'pub struct FactRecord;\n' }, want: 1 },
  { id: 'P3-enum-glob-variant-control', allow: [['kv', 'facts']], files: { 'kv.rs': 'pub use crate::facts::Kind::*;\npub struct Config;\n', 'facts.rs': 'pub enum Kind { A, #[allow(dead_code)] B(u8), C { x: u8 } }\n', 'pages.rs': 'use crate::kv::B;\npub fn take() -> crate::facts::Kind { B(1) }\n' }, want: 1 },
  { id: 'P3-unreached-source-file', files: { 'pages_orphan.rs': 'use crate::facts::Fact;\npub fn take(_: Fact) {}\n', 'facts.rs': 'pub struct Fact;\n' }, want: 1, diagnostic: 'unloaded_source' },
  { id: 'P3-inline-module-in-macro-definition', files: { 'facts.rs': 'macro_rules! declare { () => { pub mod inner { pub fn g() -> u8 { 1 } } }; }\ndeclare!();\n' }, want: 1, diagnostic: 'banned_macro_module' },
  { id: 'P3-test-path-macro-before-production-module', files: { 'pages.rs': 'macro_rules! m { () => {}; }\n#[cfg(test)]\nself::m! {}\nmod worker;\n', 'pages/worker.rs': 'pub fn work() {}\n' }, want: 0 },
  { id: 'P4-nonascii-serde-bound', serde: true, files: { 'facts.rs': 'pub mod café { pub trait Trait {} }\n#[derive(serde::Serialize)]\n#[serde(bound = "T: crate::facts::café::Trait")]\npub struct Record<T> { #[serde(skip)] pub a: Option<T> }\n' }, want: 0 },
  { id: 'P4-allow-STRING-attribute', files: { 'facts.rs': '#[allow(STRING)]\npub fn f() {}\n' }, want: 0 },
];
return finalSixCases;
})();
  for (const c of sixCases) it(`voice ${c.id}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'store-final-six-')); tempDirs.push(root);
    const files = { 'kv.rs': '', 'pages.rs': '', 'facts.rs': '', ...c.files, 'lib.rs': (c.header ?? 'pub mod kv;\npub mod pages;\npub mod facts;\n') + (c.files['lib.rs'] ?? '') };
    for (const [n, text] of Object.entries(files)) { const p = join(root, STORE_SRC, n); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
    const data = join(root, 'rust/scripts/store-boundaries'); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'domains.tsv'), 'kv\tcore\npages\tpages\nfacts\tfacts\n');
    for (const n of ['allowlist.tsv', 'baseline.tsv']) writeFileSync(join(data, n), (c.allow ?? []).map(r => r.join('\t')).join('\n') + '\n');
    const result = run('--root', root);
    expect(result.code).toBe(c.want);
    if (c.diagnostic) expect(result.stdout + result.stderr).toContain(c.diagnostic);
  });

  // Pair-review rows. Every fixture compiles with cargo check --offline (serde 1.0.229, serde_json 1.0.154).
  // Fix rows fail on the frozen pre-fix checker; `control` rows preserve existing behavior.
  // Named limits 7/10/11 deliberately pin gaps retained by the approved macro rollback.
  type PairCase = { id: string; args?: string[]; files: Record<string, string>; lib?: string; domains?: Record<string, string>; allow?: string[][]; want: number; diagnostic?: string; absent?: string; control?: boolean; once?: boolean };
  const pairCases: PairCase[] = (
/* pair-cases:begin */
[
  // N-M1: an inner #![cfg(test)] makes the whole module test-only.
  { id: 'n1-file-inner-test', allow: [['kv', 'facts']], files: { 'kv.rs': 'pub trait Kv {}\n#[cfg(test)]\npub use crate::facts::FactRecord;\n', 'facts.rs': 'pub struct FactRecord;\n', 'pages.rs': 'mod tests;\n', 'pages/tests.rs': '#![cfg(test)]\n#[allow(unused_imports)]\nuse super::*;\nuse crate::kv::FactRecord;\npub fn take(_: FactRecord) {}\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)' },
  { id: 'n1-root-inline-inner-test', allow: [['kv', 'facts']], files: { 'kv.rs': 'pub trait Kv {}\n#[cfg(test)]\npub use crate::facts::FactRecord;\n', 'facts.rs': 'pub struct FactRecord;\n', 'lib.rs': 'mod x {\n    #![cfg(test)]\n    use crate::kv::FactRecord;\n    pub fn take(_: FactRecord) {}\n}\n' }, want: 1, diagnostic: '(root) (core) -> facts (facts)', absent: 'has no domain' },
  { id: 'n1-root-file-inner-test', allow: [['kv', 'facts']], files: { 'kv.rs': 'pub trait Kv {}\n#[cfg(test)]\npub use crate::facts::FactRecord;\n', 'facts.rs': 'pub struct FactRecord;\n', 'lib.rs': 'mod tests;\n', 'tests.rs': '#![cfg(test)]\nuse crate::kv::FactRecord;\npub fn take(_: FactRecord) {}\n' }, want: 1, diagnostic: '(root) (core) -> facts (facts)', absent: 'has no domain' },
  // N-M2: cfg-split definitions of one enum keep the variants of both definitions.
  { id: 'n2-cfg-split-enum-variants', allow: [['kv', 'facts']], files: { 'facts.rs': '#[cfg(unix)]\npub enum Kind { A }\n#[cfg(not(unix))]\npub enum Kind { B }\n', 'kv.rs': 'pub trait Kv {}\npub use crate::facts::Kind::*;\n', 'pages.rs': 'use crate::kv::A;\npub fn first() { let _ = A; }\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)' },
  // N-M3 = C-M3: bound paths into external crates or type parameters are not store edges.
  { id: 'n3-bound-serialize', files: { 'pages.rs': '#[derive(serde::Serialize)]\n#[serde(bound = "T: serde::Serialize")]\npub struct R<T> { pub a: T }\n' }, want: 0 },
  { id: 'n3-bound-debug-plus', files: { 'pages.rs': '#[derive(serde::Serialize)]\n#[serde(bound(serialize = "T: std::fmt::Debug + serde::Serialize"))]\npub struct R<T> { pub a: T }\n' }, want: 0 },
  { id: 'n3-bound-deserialize-de', files: { 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(bound(deserialize = "T: serde::Deserialize<\'de>"))]\npub struct R<T> { pub a: T }\n' }, want: 0 },
  { id: 'n3-bound-deserialize-owned', files: { 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(bound(deserialize = "T: serde::de::DeserializeOwned"))]\npub struct R<T> { pub a: T }\n' }, want: 0 },
  { id: 'n3-bound-assoc-type', files: { 'pages.rs': '#[derive(serde::Serialize)]\n#[serde(bound = "T: Iterator, T::Item: serde::Serialize")]\npub struct R<T: Iterator> { pub a: Vec<T::Item> }\n' }, want: 0 },
  // N-M4 + C-M4: serde conversion types may be prelude, primitive, generic, or imported external types.
  { id: 'n4-from-string', files: { 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(from = "String")]\npub struct R(pub String);\nimpl From<String> for R { fn from(s: String) -> Self { R(s) } }\n' }, want: 0 },
  { id: 'n4-into-string', files: { 'pages.rs': '#[derive(serde::Serialize, Clone)]\n#[serde(into = "String")]\npub struct R(pub String);\nimpl From<R> for String { fn from(r: R) -> String { r.0 } }\n' }, want: 0 },
  { id: 'n4-try-from-into-string', files: { 'pages.rs': '#[derive(serde::Serialize, serde::Deserialize, Clone)]\n#[serde(try_from = "String", into = "String")]\npub struct R(pub String);\nimpl TryFrom<String> for R { type Error = String; fn try_from(s: String) -> Result<Self, String> { Ok(R(s)) } }\nimpl From<R> for String { fn from(r: R) -> String { r.0 } }\n' }, want: 0 },
  { id: 'n4-from-option-u32', files: { 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(from = "Option<u32>")]\npub struct R(pub u32);\nimpl From<Option<u32>> for R { fn from(v: Option<u32>) -> Self { R(v.unwrap_or(0)) } }\n' }, want: 0 },
  { id: 'n4-from-vec-string', files: { 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(from = "Vec<String>")]\npub struct R(pub usize);\nimpl From<Vec<String>> for R { fn from(v: Vec<String>) -> Self { R(v.len()) } }\n' }, want: 0 },
  { id: 'n4-from-u64', files: { 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(from = "u64")]\npub struct R(pub u64);\nimpl From<u64> for R { fn from(v: u64) -> Self { R(v) } }\n' }, want: 0 },
  { id: 'n4-from-imported-external', files: { 'pages.rs': 'use serde_json::Value;\n#[derive(serde::Deserialize)]\n#[serde(from = "Value")]\npub struct R(pub Value);\nimpl From<Value> for R { fn from(v: Value) -> Self { R(v) } }\n' }, want: 0 },
  { id: 'n4-remote-duration', files: { 'pages.rs': 'use std::time::Duration;\n#[derive(serde::Serialize)]\n#[serde(remote = "Duration")]\npub struct DurationDef {\n    #[serde(getter = "Duration::as_secs")]\n    secs: u64,\n}\n' }, want: 0 },
  { id: 'n4-from-local-generic', allow: [['facts', 'pages']], files: { 'facts.rs': '#[derive(serde::Deserialize)]\npub struct Fact;\nimpl From<Vec<Fact>> for crate::pages::R { fn from(v: Vec<Fact>) -> Self { crate::pages::R(v.len()) } }\n', 'pages.rs': '#[derive(serde::Deserialize)]\n#[serde(from = "Vec<crate::facts::Fact>")]\npub struct R(pub usize);\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)', absent: 'invalid_attribute_path' },
  // N-M5: only cfg can remove an item; cfg_attr lint or serde metadata cannot.
  { id: 'n5a-cfg-attr-derive', allow: [['(root)', 'pages']], files: { 'pages.rs': '#[cfg_attr(test, derive(PartialEq))]\npub struct PageRecord;\n', 'lib.rs': 'pub use pages::PageRecord;\n' }, want: 0 },
  { id: 'n5a-cfg-attr-serde', allow: [['(root)', 'pages']], files: { 'pages.rs': '#[derive(serde::Serialize)]\n#[cfg_attr(unix, serde(rename = "page_record"))]\npub struct PageRecord;\n', 'lib.rs': 'pub use pages::PageRecord;\n' }, want: 0 },
  { id: 'n5b-cfg-attr-lint-root-name', files: { 'pages.rs': '#[cfg_attr(not(test), allow(dead_code))]\nfn kv() {}\n' }, want: 0 },
  { id: 'n5b-cfg-root-name', files: { 'pages.rs': '#[cfg(unix)]\npub fn kv() {}\n' }, want: 0 },
  { id: 'n5c-static-lifetime', files: { 'pages.rs': 'pub struct Page;\n#[cfg(unix)]\npub fn keep(p: &\'static Page) -> &\'static Page { p }\n' }, want: 0 },
  { id: 'n5c-const-pointer', files: { 'pages.rs': 'pub struct Page;\n#[cfg(unix)]\npub fn keep(p: *const Page) -> *const Page { p }\n' }, want: 0 },
  { id: 'n5d-cfg-inside-cfg-attr', files: { 'pages.rs': 'pub struct Page;\n#[cfg_attr(unix, cfg(windows))]\npub struct Page;\n' }, want: 1, diagnostic: 'conditional_binding_shadow', control: true },
  // N-M6: an identifier named STRING is not a literal.
  { id: 'n6-cfg-ident-string', files: { 'pages.rs': '#[cfg(all(STRING))]\npub fn f() {}\n' }, want: 0 },
  { id: 'n6-macro-cfg-ident-string', files: { 'pages.rs': 'macro_rules! make { () => { #[cfg(all(STRING))] pub fn g() {} }; }\nmake!();\n' }, want: 0 },
  // N-TRICK 1: a crate-root macro body naming super:: is banned.
  { id: 'ntrick1-root-macro-super', lib: 'macro_rules! reach { () => { pub fn leak(_: super::facts::FactRecord) {} }; }\npub mod kv;\npub mod pages;\npub mod facts;\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'pages.rs': 'reach!();\n' }, want: 1, diagnostic: 'banned_macro_domain_path' },
  // C-M1: use items inside macro tokens resolve the paths beside them.
  { id: 'c1a-thread-local-glob', files: { 'facts.rs': 'pub const DEFAULT_LIMIT: usize = 64;\n', 'pages.rs': 'std::thread_local! { static LIMIT: std::cell::Cell<usize> = { use crate::*; std::cell::Cell::new(facts::DEFAULT_LIMIT) }; }\npub fn current_limit() -> usize { LIMIT.with(|c| c.get()) }\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)' },
  { id: 'c1b-assert-root-alias', files: { 'facts.rs': 'pub fn count() -> usize { 1 }\n', 'pages.rs': 'pub fn verify() { assert_eq!({ use crate as root; root::facts::count() }, 1); }\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)' },
  { id: 'c1c-macro-body-super-glob', files: { 'facts.rs': 'pub struct FactRecord;\npub fn load_fact() -> FactRecord { FactRecord }\n', 'pages.rs': 'macro_rules! check_page { () => {{ use super::*; let _f: facts::FactRecord = facts::load_fact(); }}; }\npub fn run() { check_page!(); }\n' }, want: 1, diagnostic: 'banned_macro_domain_path' },
  // C-M2: a block-scoped #[path] file module in lib.rs is a top-level module.
  { id: 'c2-block-path-module-mapped', domains: { extra: 'pages' }, allow: [['(root)', 'facts']], lib: 'pub mod kv;\npub mod pages;\npub mod facts;\npub fn root_edge(_: facts::FactRecord) {}\nconst _: () = {\n    #[path = "extra.rs"]\n    mod extra;\n};\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'extra.rs': 'use crate::facts::FactRecord;\npub fn cross(_: FactRecord) {}\n' }, want: 1, diagnostic: 'extra (pages) -> facts (facts)' },
  { id: 'c2-block-path-module-unmapped', allow: [['(root)', 'facts']], lib: 'pub mod kv;\npub mod pages;\npub mod facts;\npub fn root_edge(_: facts::FactRecord) {}\nconst _: () = {\n    #[path = "extra.rs"]\n    mod extra;\n};\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'extra.rs': 'use crate::facts::FactRecord;\npub fn cross(_: FactRecord) {}\n' }, want: 1, diagnostic: 'top-level module `extra` has no domain' },
  // C-M5: external re-exports, generated-item scoping, and static mut names.
  { id: 'c5-external-reexport', domains: { timeline: 'facts' }, files: { 'lib.rs': 'pub mod timeline;\n', 'facts.rs': 'pub use serde_json::Value as FactJson;\n#[cfg(test)]\nmod tests {\n    macro_rules! check_case { ($name:ident, $v:expr) => { #[test] fn $name() { assert_eq!($v, 1); } }; }\n    check_case!(smoke, 1);\n}\n', 'timeline.rs': 'use crate::facts::FactJson;\npub fn parse_empty() -> FactJson { FactJson::Null }\n' }, want: 0 },
  { id: 'c5-external-glob-scoped', domains: { timeline: 'facts' }, files: { 'lib.rs': 'pub mod timeline;\n', 'facts.rs': 'pub use std::collections::*;\n#[cfg(test)]\nmod tests {\n    macro_rules! check_case { ($name:ident, $v:expr) => { #[test] fn $name() { assert_eq!($v, 1); } }; }\n    check_case!(smoke, 1);\n}\n', 'timeline.rs': 'use crate::facts::HashMap;\npub fn empty() -> HashMap<u8, u8> { HashMap::new() }\n' }, want: 0 },
  { id: 'c5-static-mut-name', domains: { timeline: 'facts' }, files: { 'lib.rs': 'pub mod timeline;\n', 'facts.rs': 'pub static mut LIMIT: usize = 0;\nmacro_rules! make { ($n:ident) => { pub fn $n() {} }; }\nmake!(go);\n', 'timeline.rs': 'use crate::facts::LIMIT;\npub fn limit() -> usize { unsafe { LIMIT } }\n' }, want: 0 },
  // C-TRICK 1 and 2: repetition groups that supply a macro name or a path root are banned.
  { id: 'ctrick1-repetition-include', files: { 'facts.rs': 'pub struct FactRecord;\n', 'hidden.inc': 'pub fn leak(_: crate::facts::FactRecord) {}\n', 'pages.rs': 'macro_rules! call { ($($m:tt)*) => { $($m)* ! ("hidden.inc"); }; }\ncall!(include);\n' }, want: 1, diagnostic: 'banned_macro_loader' },
  { id: 'ctrick2-repetition-path-root', files: { 'facts.rs': 'pub struct FactRecord;\n', 'pages.rs': 'macro_rules! reach { ($($c:tt)*) => { pub fn leak(_: $($c)* :: facts :: FactRecord) {} }; }\nreach!(crate);\n' }, want: 1, diagnostic: 'banned_macro_metavariable_path' },
  // Limit 6: keyword-shaped raw identifiers can drop a qualified path, so they are banned.
  { id: 'limit6-raw-keyword-module', domains: { in: 'facts' }, files: { 'lib.rs': 'pub mod r#in;\n', 'in.rs': 'pub struct FactRecord;\n', 'pages.rs': '#[allow(unused_imports)]\nuse crate::*;\npub fn take(_: r#in::FactRecord) {}\n' }, want: 1, diagnostic: 'banned_raw_keyword_path' },
  // Automatic review :341 and :366: serde metadata detection and serde crate paths.
  { id: 'r341-serde-cfg-name', files: { 'pages.rs': '#[cfg(any(serde, feature = "serde-json"))]\npub fn f() {}\n' }, want: 0 },
  { id: 'r366-serde-crate-absolute', files: { 'pages.rs': '#[derive(serde::Serialize, serde::Deserialize)]\n#[serde(crate = "::serde")]\npub struct R {\n    #[serde(rename(serialize = "a b", deserialize = "c-d"))]\n    pub a: u8,\n}\n' }, want: 0 },
  { id: 'r366-serde-crate-cfg-attr', files: { 'pages.rs': '#[derive(serde::Serialize)]\n#[cfg_attr(unix, serde(crate = "::serde"))]\npub struct R { pub a: u8 }\n' }, want: 0 },
  // Automatic review :568: an exported macro compares domains, not modules.
  { id: 'r568-exported-macro-same-domain', domains: { pages_helper: 'pages' }, files: { 'lib.rs': 'pub mod pages_helper;\n', 'pages_helper.rs': '#[macro_export]\nmacro_rules! helper { () => {}; }\n', 'pages.rs': 'pub fn f() { crate::helper!(); }\n' }, want: 1, diagnostic: 'banned_macro_export', absent: 'macro_export_cross_domain' },
  // Automatic review :673: crate-root generated items stay banned for import and glob.
  { id: 'r673-root-generated-import', files: { 'lib.rs': 'macro_rules! make { () => { pub struct Generated; }; }\nmake!();\n', 'pages.rs': 'use crate::Generated;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import', control: true },
  { id: 'r673-root-generated-glob', files: { 'lib.rs': 'macro_rules! make { () => { pub struct Generated; }; }\nmake!();\n', 'pages.rs': 'use crate::*;\npub fn take(_: Generated) {}\n' }, want: 1, diagnostic: 'banned_generated_item_import', control: true },
  // Targeted read of the final head: an import inside macro arguments is still an import, reported once.
  { id: 'macro-use-generated-import', files: { 'kv.rs': 'pub trait Kv {}\nmacro_rules! make { () => { pub struct Generated; }; }\nmake!();\n', 'pages.rs': 'pub fn check() { assert_eq!({ use crate::kv::Generated; core::mem::size_of::<Generated>() }, 0); }\n' }, want: 1, diagnostic: 'banned_generated_item_import', once: true },
  // Rows named limitN refer to the numbered limitations from the original comparison.
  // Limits 7/10/11 remain named gaps: this bounded scanner does not chain macro-token imports
  // or propagate generated-item names through renamed and wrapper macros.
  { id: 'limit7-chained-macro-aliases', files: { 'facts.rs': 'pub fn count() -> usize { 1 }\n', 'pages.rs': 'pub fn verify() { assert_eq!({ use crate as c; use c as d; d::facts::count() }, 1); }\n' }, want: 0, absent: 'pages (pages) -> facts (facts)' },
  { id: 'limit8-external-through-glob', allow: [['kv', 'facts']], files: { 'facts.rs': 'pub use std::time::Duration;\n', 'kv.rs': 'pub trait Kv {}\npub use crate::facts::*;\n', 'pages.rs': 'use crate::kv::Duration;\npub fn take(_: Duration) {}\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)' },
  { id: 'limit8-external-through-bare-glob', allow: [['kv', 'facts']], files: { 'facts.rs': 'pub use std::time::Duration;\n', 'kv.rs': 'pub trait Kv {}\npub use crate::facts::*;\n', 'pages.rs': '#[allow(unused_imports)]\nuse crate::kv::*;\npub fn take(_: Duration) {}\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)', control: true },
  { id: 'limit9-test-only-glob-shadow', allow: [['kv', 'facts']], files: { 'facts.rs': 'pub struct FactRecord;\n', 'kv.rs': 'pub trait Kv {}\n#[cfg(test)]\npub use crate::facts::*;\n', 'pages.rs': 'pub struct FactRecord;\npub fn take() {\n    #[allow(unused_imports)]\n    use crate::kv::*;\n    let _ = FactRecord;\n}\n' }, want: 1, diagnostic: 'pages (pages) -> facts (facts)' },
  { id: 'limit10-renamed-macro-glob', files: { 'kv.rs': 'pub trait Kv {}\nmacro_rules! make { () => { pub struct Generated; }; }\nuse make as other;\nother!();\n', 'pages.rs': '#[allow(unused_imports)]\nuse crate::kv::*;\npub fn take(_: Generated) {}\n' }, want: 0, absent: 'banned_generated_item_import' },
  { id: 'limit11-wrapper-macro-glob', files: { 'kv.rs': 'pub trait Kv {}\nmacro_rules! make { () => { pub struct Generated; }; }\nmacro_rules! wrapper { () => { make!(); }; }\nwrapper!();\n', 'pages.rs': '#[allow(unused_imports)]\nuse crate::kv::*;\npub fn take(_: Generated) {}\n' }, want: 0, absent: 'banned_generated_item_import' },
  // Follow-up limits 15-17 (trick-only false passes): a file module in a block-local inline module,
  // a `::` repetition separator, and crate-root macro bodies.
  { id: 'limit15-block-inline-path-module', allow: [['(root)', 'facts']], lib: 'pub mod kv;\npub mod pages;\npub mod facts;\npub fn root_edge(_: facts::FactRecord) {}\nconst _: () = {\n    mod wrapper {\n        #[path = "extra.rs"]\n        pub mod extra;\n    }\n};\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'wrapper/extra.rs': 'use crate::facts::FactRecord;\npub fn cross(_: FactRecord) {}\n' }, want: 1, diagnostic: 'top-level module `extra` has no domain' },
  { id: 'limit16-repetition-separator-path', files: { 'facts.rs': 'pub struct FactRecord;\n', 'pages.rs': 'macro_rules! reach { ($($c:ident),*) => { pub fn leak(_: $($c)::*) {} }; }\nreach!(crate, facts, FactRecord);\n' }, want: 1, diagnostic: 'banned_macro_metavariable_path' },
  { id: 'limit17-root-macro-self-alias', allow: [['(root)', 'facts']], lib: 'macro_rules! reach { () => { use crate::{self as root}; pub fn leak(_: root::facts::FactRecord) {} }; }\npub mod kv;\npub mod pages;\npub mod facts;\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'pages.rs': 'reach!();\n' }, want: 1, diagnostic: 'banned_macro_domain_path' },
  { id: 'limit17-root-macro-bare-glob', allow: [['(root)', 'facts']], lib: 'macro_rules! reach { () => { pub fn leak(_: facts::FactRecord) {} }; }\npub mod kv;\npub mod pages;\npub mod facts;\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'pages.rs': '#[allow(unused_imports)]\nuse crate::*;\nreach!();\n' }, want: 1, diagnostic: 'banned_macro_domain_path' },
  // Follow-up limits 18-19 (false rejects): a leading `::` external crate and a root #[path] test module.
  { id: 'limit18-absolute-external-attribute', files: { 'pages.rs': 'use ::serde_json::Value;\n#[derive(serde::Deserialize)]\n#[serde(from = "Value")]\npub struct R(pub Value);\nimpl From<Value> for R { fn from(v: Value) -> Self { R(v) } }\n' }, want: 0 },
  { id: 'limit19-root-path-test-module', lib: 'pub mod kv;\npub mod pages;\npub mod facts;\n#[path = "root_custom_tests.rs"]\nmod root_tests;\n', files: { 'root_custom_tests.rs': '#![cfg(test)]\n#[test]\nfn smoke() {}\n' }, want: 0 },
  // Follow-up C rows: prose attribute text, a serde `with` module from an outside crate, and
  // --allowlist/--edges on a tree with a missing child module. The `with` row compiles with a path
  // dependency `serde_helpers` whose `ts_seconds` module has serialize/deserialize functions.
  { id: 'c-must-use-text', files: { 'pages.rs': '#[must_use = "call crate::facts::record first"]\npub fn f() -> u8 { 1 }\n' }, want: 0 },
  { id: 'c-deprecated-text', files: { 'pages.rs': '#[deprecated = "use crate::facts::record instead"]\npub fn f() -> u8 { 1 }\n' }, want: 0 },
  { id: 'c-deprecated-note', files: { 'pages.rs': '#[deprecated(since = "1.0.0", note = "use crate::facts::record instead")]\npub fn f() -> u8 { 1 }\n' }, want: 0, control: true },
  { id: 'c-serde-with-external-module', files: { 'pages.rs': 'use serde_helpers::ts_seconds;\n#[derive(serde::Serialize, serde::Deserialize)]\npub struct R {\n    #[serde(with = "ts_seconds")]\n    pub at: u64,\n}\n' }, want: 0 },
  { id: 'c-allowlist-missing-child', args: ['--allowlist'], files: { 'pages.rs': 'mod missing;\n' }, want: 1, diagnostic: 'missing_source' },
  { id: 'c-edges-missing-child', args: ['--edges'], files: { 'pages.rs': 'mod missing;\n' }, want: 1, diagnostic: 'missing_source' },
  { id: 'limit15-block-inline-path-module-mapped', domains: { extra: 'pages' }, allow: [['(root)', 'facts']], lib: 'pub mod kv;\npub mod pages;\npub mod facts;\npub fn root_edge(_: facts::FactRecord) {}\nconst _: () = {\n    mod wrapper {\n        #[path = "extra.rs"]\n        pub mod extra;\n    }\n};\n', files: { 'facts.rs': 'pub struct FactRecord;\n', 'wrapper/extra.rs': 'use crate::facts::FactRecord;\npub fn cross(_: FactRecord) {}\n' }, want: 1, diagnostic: 'extra (pages) -> facts (facts)' },
  // Second-model findings 1-11: minimal compiling shapes, benign controls, and bounded stress.
  {"id":"review1-external-function-does-not-hide-glob-module","files":{"facts.rs":"pub fn serialize<S: serde::Serializer>(v: &u64, s: S) -> Result<S::Ok, S::Error> { s.serialize_u64(*v) }\n","pages.rs":"use crate::*;\nuse std::mem::drop as facts;\n#[derive(serde::Serialize)]\npub struct R { #[serde(with = \"facts\")] pub count: u64 }\n"},"want":1,"diagnostic":"pages (pages) -> facts (facts)"},
  {"id":"review1-unrelated-function-alias-control","files":{"facts.rs":"pub fn serialize<S: serde::Serializer>(v: &u64, s: S) -> Result<S::Ok, S::Error> { s.serialize_u64(*v) }\n","pages.rs":"use crate::*;\nuse std::mem::drop as dropper;\n#[derive(serde::Serialize)]\npub struct R { #[serde(with = \"facts\")] pub count: u64 }\n"},"want":1,"diagnostic":"pages (pages) -> facts (facts)","control":true},
  {"id":"review2-test-field-does-not-hide-production-edge","files":{"kv.rs":"pub struct FactRecord;\n","facts.rs":"pub struct FactRecord;\n","pages.rs":"use crate::*;\n#[cfg(test)] use crate::kv as facts;\npub struct Row {\n #[cfg(test)] flag: bool,\n pub record: facts::FactRecord,\n}\n"},"want":1,"diagnostic":"pages (pages) -> facts (facts)"},
  {"id":"review2-test-field-production-allowlist-pair","files":{"kv.rs":"pub struct FactRecord;\n","facts.rs":"pub struct FactRecord;\n","pages.rs":"use crate::*;\n#[cfg(test)] use crate::kv as facts;\npub struct Row {\n #[cfg(test)] flag: bool,\n pub record: facts::FactRecord,\n}\n"},"args":["--allowlist"],"want":0,"diagnostic":"pages\tfacts"},
  {"id":"review2-reordered-field-positive-control","files":{"kv.rs":"pub struct FactRecord;\n","facts.rs":"pub struct FactRecord;\n","pages.rs":"use crate::*;\n#[cfg(test)] use crate::kv as facts;\npub struct Row {\n pub record: facts::FactRecord,\n #[cfg(test)] flag: bool,\n}\n"},"want":1,"diagnostic":"pages (pages) -> facts (facts)","control":true},
  {"id":"review3-test-view-generated-glob-import","files":{"kv.rs":"pub mod inner { macro_rules! make { () => { pub struct Item; }; } make!(); }\n","pages.rs":"mod chosen { pub struct Item; }\npub fn check() {\n #[cfg(test)] use crate::kv::inner as chosen;\n use chosen::*;\n let _ = Item;\n}\n"},"want":1,"diagnostic":"banned_generated_item_import","once":true},
  {"id":"review3-test-only-generated-glob-control","files":{"kv.rs":"pub mod inner { macro_rules! make { () => { pub struct Item; }; } make!(); }\n","pages.rs":"mod chosen { pub struct Item; }\npub fn check() {\n #[cfg(test)] use crate::kv::inner as chosen;\n #[cfg(test)] use chosen::*;\n}\n"},"want":1,"diagnostic":"banned_generated_item_import","once":true,"control":true},
  {"id":"review4-eight-benign-macro-globs","files":{"pages.rs":"mod m0 { pub struct X0; }\nmod m1 { pub struct X1; }\nmod m2 { pub struct X2; }\nmod m3 { pub struct X3; }\nmod m4 { pub struct X4; }\nmod m5 { pub struct X5; }\nmod m6 { pub struct X6; }\nmod m7 { pub struct X7; }\npub fn check() { assert_eq!({\nuse m0::*;\nuse m1::*;\nuse m2::*;\nuse m3::*;\nuse m4::*;\nuse m5::*;\nuse m6::*;\nuse m7::*;\n0 }, 0); }\n"},"want":0,"absent":"resolution_limit"},
  {"id":"review4-benign-macro-glob-stress","files":{"pages.rs":"mod m0 { pub struct X0; }\nmod m1 { pub struct X1; }\nmod m2 { pub struct X2; }\nmod m3 { pub struct X3; }\nmod m4 { pub struct X4; }\nmod m5 { pub struct X5; }\nmod m6 { pub struct X6; }\nmod m7 { pub struct X7; }\nmod m8 { pub struct X8; }\nmod m9 { pub struct X9; }\nmod m10 { pub struct X10; }\nmod m11 { pub struct X11; }\npub fn check() { assert_eq!({\nuse m0::*;\nuse m1::*;\nuse m2::*;\nuse m3::*;\nuse m4::*;\nuse m5::*;\nuse m6::*;\nuse m7::*;\nuse m8::*;\nuse m9::*;\nuse m10::*;\nuse m11::*;\n0 }, 0); }\n"},"want":0,"absent":"resolution_limit"},
  {"id":"review5-production-only-function-no-test-view","allow":[["kv","facts"]],"files":{"facts.rs":"pub struct FactRecord;\n","kv.rs":"pub struct Bucket;\n#[cfg(test)] pub use crate::facts::*;\n","pages.rs":"#[cfg(not(test))]\npub fn prod() { use crate::kv::*; let _ = Bucket; }\n"},"want":0,"absent":"pages (pages) -> facts (facts)"},
  {"id":"review5-production-only-module-no-test-view","allow":[["kv","facts"]],"files":{"facts.rs":"pub struct FactRecord;\n","kv.rs":"pub struct Bucket;\n#[cfg(test)] pub use crate::facts::*;\n","pages.rs":"#[cfg(not(test))]\nmod production { pub fn run() { use crate::kv::*; let _ = Bucket; } }\n"},"want":0,"absent":"pages (pages) -> facts (facts)"},
  {"id":"review6-unrelated-external-rename-not-a-macro-alias","files":{"facts.rs":"use std::mem::drop as warn;\n","kv.rs":"macro_rules! drop { () => { pub struct X; }; }\nmacro_rules! warn { () => { () }; }\npub const VALUE: () = warn!();\n","pages.rs":"use crate::kv::*;\npub const C: () = VALUE;\n"},"want":0,"absent":"banned_generated_item_import"},
  {"id":"review6-unrelated-macro-names-do-not-taint-wrapper","files":{"facts.rs":"macro_rules! report { () => { pub struct X; }; }\n","kv.rs":"macro_rules! report { () => {}; }\nmacro_rules! init { () => { report!(); }; }\ninit!();\npub struct Handwritten;\n","pages.rs":"use crate::kv::*;\npub type Page = Handwritten;\n"},"want":0,"absent":"banned_generated_item_import"},
  {"id":"review7-wrapper-block-local-item-is-not-module-item","files":{"kv.rs":"macro_rules! helper { () => {{ struct Local; 1 }}; }\nmacro_rules! value { () => { helper!() }; }\npub const N: u8 = value!();\n","pages.rs":"use crate::kv::*;\npub const K: u8 = N;\n"},"want":0,"absent":"banned_generated_item_import"},
  {"id":"review7-direct-block-local-macro-control","files":{"kv.rs":"pub struct Ordinary;\npub fn helper() { macro_rules! made { () => { struct Local; }; } made!(); }\n","pages.rs":"use crate::kv::*;\npub fn take(_: Ordinary) {}\n"},"want":0,"absent":"banned_generated_item_import","control":true},
  {"id":"review8-not-equal-is-not-a-macro-invocation","files":{"kv.rs":"macro_rules! limit { () => { pub struct Generated; }; }\nmacro_rules! different { () => {{ let limit = 0; limit != 1 }}; }\npub const ENABLED: bool = different!();\n","pages.rs":"use crate::kv::*;\npub const FLAG: bool = ENABLED;\n"},"want":0,"absent":"banned_generated_item_import"},
  {"id":"review9-root-macro-metavariable-not-domain-reference","allow":[["(root)","facts"]],"lib":"pub mod facts;\npub mod kv;\npub mod pages;\npub use facts::record;\nmacro_rules! pick { ($record:expr) => { $record }; }\npub const K: usize = pick!(1);\n","files":{"facts.rs":"pub fn record() {}\n"},"want":0,"absent":"banned_macro_domain_path"},
  {"id":"review10-external-serde-helper-through-local-glob","files":{"pages.rs":"mod helpers { pub use serde::Serialize as helper; }\nuse self::helpers::*;\n#[derive(serde::Serialize)]\npub struct Wrap { #[serde(with = \"helper\")] pub n: u64 }\n"},"want":0,"absent":"bare_attribute_path"},
  {"id":"review11-cfg-attr-must-use-prose","files":{"pages.rs":"#[cfg_attr(debug_assertions, must_use = \"use crate::facts::read\")]\npub fn f() -> usize { 1 }\n"},"want":0,"absent":"pages (pages) -> facts (facts)"},
  {"id":"review11-cfg-attr-deprecated-prose","files":{"pages.rs":"#[cfg_attr(debug_assertions, deprecated = \"use crate::facts::read\")]\npub fn f() -> usize { 1 }\n"},"want":0,"absent":"pages (pages) -> facts (facts)"},

]
/* pair-cases:end */
  );
  for (const c of pairCases) it(`pair ${c.id}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'store-pair-')); tempDirs.push(root);
    const files: Record<string, string> = { 'kv.rs': 'pub trait Kv {}\n', 'pages.rs': '', 'facts.rs': '', ...c.files };
    files['lib.rs'] = c.lib ?? 'pub mod kv;\npub mod pages;\npub mod facts;\n' + (c.files['lib.rs'] ?? '');
    for (const [n, text] of Object.entries(files)) { const p = join(root, STORE_SRC, n); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
    const data = join(root, 'rust/scripts/store-boundaries'); mkdirSync(data, { recursive: true });
    const domains = { kv: 'core', pages: 'pages', facts: 'facts', ...c.domains };
    writeFileSync(join(data, 'domains.tsv'), Object.entries(domains).map(r => r.join('\t')).join('\n') + '\n');
    for (const n of ['allowlist.tsv', 'baseline.tsv']) writeFileSync(join(data, n), (c.allow ?? []).map(r => r.join('\t')).join('\n') + '\n');
    const result = run(...(c.args ?? []), '--root', root);
    const out = result.stdout + result.stderr;
    expect(result.code).toBe(c.want);
    if (c.diagnostic) expect(out).toContain(c.diagnostic);
    if (c.absent) expect(out).not.toContain(c.absent);
    if (c.once) expect(out.split(`[${c.diagnostic}]`).length - 1).toBe(1);
  }, 60_000);

  // Final review: a module file is confined to a regular file under rust/ before any read,
  // including the inner #![cfg(test)] probe. A short timeout turns a hang into a failure.
  for (const shape of ['outside-fifo', 'outside-dir', 'inside-fifo'] as const) it.skipIf(process.platform === 'win32')(`refuses ${shape} module source before reading it`, () => {
    const root = copyOfGood();
    const src = join(root, STORE_SRC);
    appendFileSync(join(src, 'kv.rs'), '\nmod outside;\n');
    mkdirSync(join(src, 'kv'));
    const target = join(src, 'kv', 'outside.rs');
    if (shape === 'outside-dir') { mkdirSync(join(root, 'outside_dir')); spawnSync('ln', ['-s', join(root, 'outside_dir'), target]); }
    else if (shape === 'outside-fifo') { spawnSync('mkfifo', [join(root, 'outside.rs')]); spawnSync('ln', ['-s', join(root, 'outside.rs'), target]); }
    else spawnSync('mkfifo', [target]);
    const r = spawnSync(process.execPath, [SCRIPT, '--root', root], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000, env: { ...process.env, GBRAIN_GUARD_ROOT: '' } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(shape === 'inside-fifo' ? '[source_not_file]' : '[source_outside_rust]');
  });

});
