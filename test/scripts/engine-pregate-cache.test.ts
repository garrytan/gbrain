/**
 * The engine pre-gate's caches (.github/workflows/engine-pregate-nightly.yml, issue #11167).
 *
 * The job's last step fails while the Rust engine is not checked, and `actions/cache` saves only when the job
 * succeeds, so the embedding cache and the LongMemEval-S dataset were never saved: every run embedded all 48
 * questions from cold and ran past the 900 s PGLite budget. These tests read the workflow as YAML and pin the fix:
 * a restore step and a separate save step for each cache, saved even when the job fails, after the steps that fail,
 * and keyed so a changed dataset or embedding model never restores old data.
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';

type Step = { name?: string; id?: string; uses?: string; if?: string; run?: string; with?: Record<string, string> };

const CACHE_SHA = '5a3ec84eff668545956fd18022155c47e93e2684';
const SHA_A = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const SHA_B = 'e'.repeat(64);
const DIGEST_A = '1b226e2802dbe7c5d9d1fbd1e2a7c4b6a1f0a3c2d4e5f60718293a4b5c6d7e8f';
const DIGEST_B = '9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddccbbaa99887766554433221100';

const workflow = () => load(readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8')) as {
  env: Record<string, string>;
  jobs: { pregate: { steps: Step[] } };
};
const steps = () => workflow().jobs.pregate.steps;
const byId = (id: string) => {
  const s = steps().find(x => x.id === id);
  if (!s) throw new Error(`no step with id ${id}`);
  return s;
};
const indexOf = (pred: (s: Step) => boolean) => steps().findIndex(pred);

/** Evaluate the small subset of GitHub expressions the cache keys use. */
function evalExpr(text: string, ctx: Record<string, string>): string {
  const value = (e: string): string => {
    e = e.trim();
    const quoted = /^'(.*)'$/s.exec(e);
    if (quoted) return quoted[1]!.replace(/''/g, "'");
    const fmt = /^format\((.*)\)$/s.exec(e);
    if (fmt) {
      const args: string[] = [];
      let cur = '', inQ = false;
      for (const ch of fmt[1]!) {
        if (ch === "'") inQ = !inQ;
        if (ch === ',' && !inQ) { args.push(cur); cur = ''; } else cur += ch;
      }
      args.push(cur);
      const [f, ...rest] = args.map(value);
      return f!.replace(/\{(\d+)\}/g, (_, i) => rest[Number(i)] ?? '');
    }
    if (!(e in ctx)) throw new Error(`unknown expression ${e}`);
    return ctx[e]!;
  };
  return text.replace(/\$\{\{(.*?)\}\}/gs, (_, e) => value(e));
}

/** The embed output the "Pull the local embedding model" step writes for a given Ollama digest. */
function embedPrefix(digest: string): string {
  const line = (byId('model').run ?? '').split('\n').find(l => l.includes('embed=') && l.includes('GITHUB_OUTPUT'));
  if (!line) throw new Error('the model step writes no embed output');
  const m = /embed=([^"]*)"/.exec(line);
  return m![1]!.replace('${digest:0:12}', digest.slice(0, 12));
}

const datasetCtx = (sha: string, runId = '100') => ({ 'env.LME_S_SHA256': sha, 'github.run_id': runId });
const datasetKey = (sha: string, runId?: string) => evalExpr(byId('lmecache').with!.key!, datasetCtx(sha, runId));
const datasetRestoreKeys = (sha: string) =>
  evalExpr(byId('lmecache').with!['restore-keys'] ?? '', datasetCtx(sha)).split('\n').map(s => s.trim()).filter(Boolean);
const embedCtx = (digest: string, runId = '100') => ({ 'steps.model.outputs.embed': embedPrefix(digest), 'github.run_id': runId });
const embedKey = (digest: string, runId?: string) => evalExpr(byId('embedcache').with!.key!, embedCtx(digest, runId));
const embedRestoreKeys = (digest: string) =>
  evalExpr(byId('embedcache').with!['restore-keys'] ?? '', embedCtx(digest)).split('\n').map(s => s.trim()).filter(Boolean);
/** actions/cache restores the exact key, else the newest cache whose key starts with a restore key. */
const restores = (saved: string, key: string, restoreKeys: string[]) => saved === key || restoreKeys.some(p => saved.startsWith(p));

describe('engine pre-gate cache keys', () => {
  test('the dataset key holds the dataset sha256, so a changed dataset is a cache miss', () => {
    expect(datasetKey(SHA_A)).toContain(SHA_A);
    expect(datasetKey(SHA_B)).not.toBe(datasetKey(SHA_A));
    // A copy saved for one dataset is never restored for another, not even through the prefix match.
    expect(restores(datasetKey(SHA_A, '1'), datasetKey(SHA_B, '2'), datasetRestoreKeys(SHA_B))).toBe(false);
    // The same dataset on a later run restores the earlier run's copy through the prefix.
    expect(restores(datasetKey(SHA_A, '1'), datasetKey(SHA_A, '2'), datasetRestoreKeys(SHA_A))).toBe(true);
  });

  test('the embedding key holds the model name, dimensions and digest, so a changed model is a cache miss', () => {
    expect(embedKey(DIGEST_A)).toContain('all-minilm-384-');
    expect(embedKey(DIGEST_A)).toContain(DIGEST_A.slice(0, 12));
    // The cache a night saved with model A is never restored for model B, not even through the prefix match.
    expect(restores(embedKey(DIGEST_A, '1'), embedKey(DIGEST_B, '2'), embedRestoreKeys(DIGEST_B))).toBe(false);
    // The same model on a later run restores the earlier run's cache through the prefix.
    expect(restores(embedKey(DIGEST_A, '1'), embedKey(DIGEST_A, '2'), embedRestoreKeys(DIGEST_A))).toBe(true);
  });
});

describe('engine pre-gate cache saves', () => {
  const pairs = [
    // The dataset saves only a copy this run downloaded and checked, so a good restored copy is not saved again.
    { restore: 'lmecache', save: 'lmesave', path: '~/datasets/longmemeval/longmemeval_s_cleaned.json', after: 'lmedownload', extra: " && steps.lmedownload.outputs.downloaded == 'true'" },
    // The embedding cache saves only after the pre-gate ran on it to its report, so a cache that fails to open is never saved again.
    { restore: 'embedcache', save: 'embedsave', path: '~/.cache/gbrain-engine-pregate', after: 'pregate', extra: '' },
  ];

  for (const p of pairs) {
    test(`${p.restore}: restore only, then a separate save of the same path and key, pinned to the same commit`, () => {
      const r = byId(p.restore);
      const s = byId(p.save);
      expect(r.uses).toBe(`actions/cache/restore@${CACHE_SHA}`);
      expect(s.uses).toBe(`actions/cache/save@${CACHE_SHA}`);
      expect(s.with!.path).toBe(r.with!.path);
      expect(r.with!.path).toBe(p.path);
      expect(s.with!.key).toBe(`\${{ steps.${p.restore}.outputs.cache-primary-key }}`);
    });

    test(`${p.save}: runs when the job fails, never over an exact hit, and only after its inputs are good`, () => {
      // The whole condition, so an added success() or a dropped guard fails here.
      expect(byId(p.save).if).toBe(`always() && steps.${p.restore}.outputs.cache-hit != 'true' && steps.${p.after}.outcome == 'success'${p.extra}`);
    });

    test(`${p.save}: comes after every step that can fail the job`, () => {
      const save = indexOf(s => s.id === p.save);
      const failing = [
        indexOf(s => s.name === 'Run the engine pre-gate'),
        indexOf(s => (s.name ?? '').startsWith('Fail when the Rust addon is missing')),
      ];
      for (const f of failing) {
        expect(f).toBeGreaterThanOrEqual(0);
        expect(save).toBeGreaterThan(f);
      }
      expect(save).toBeGreaterThan(indexOf(s => s.id === p.restore));
    });
  }

  test('no other step caches these paths with a post-job save that a failed job skips', () => {
    const plain = steps().filter(s => s.uses?.startsWith('actions/cache@'));
    for (const s of plain) {
      expect(String(s.with?.path)).not.toContain('longmemeval');
      expect(String(s.with?.path)).not.toContain('gbrain-engine-pregate');
    }
  });
});

/**
 * A stand-in for `sha256sum -c [--status] -`, hashed in Bun. The workflow runs on Ubuntu, which has sha256sum; a
 * stock macOS does not, so the tests use this there and still run every case.
 */
function writeSha256sum(bin: string) {
  const js = [
    "const { createHash } = require('node:crypto'); const { readFileSync } = require('node:fs');",
    "const args = process.argv.slice(2); if (!args.includes('-c')) process.exit(2);",
    "let ok = true;",
    "for (const line of readFileSync(0, 'utf8').split('\\n').filter(Boolean)) {",
    "  const m = /^([0-9a-f]{64})  (.+)$/.exec(line); let good = false;",
    "  try { good = !!m && createHash('sha256').update(readFileSync(m[2])).digest('hex') === m[1]; } catch {}",
    "  if (!args.includes('--status')) console.log((m ? m[2] : line) + ': ' + (good ? 'OK' : 'FAILED'));",
    "  ok = ok && good;",
    "}",
    "process.exit(ok ? 0 : 1);",
  ].join('\n');
  writeFileSync(join(bin, 'sha256sum.js'), js);
  writeFileSync(join(bin, 'sha256sum'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'sha256sum.js')}" "$@"\n`);
  chmodSync(join(bin, 'sha256sum'), 0o755);
}

const GOOD = 'good data';
const GOOD_SHA = createHash('sha256').update(GOOD).digest('hex');

/** Run the download step's script with a stand-in curl that writes `served` to its -o file. */
function runDownload(cached: string | null, served: string, opts: { bunHash?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pregate-lme-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(dir, 'served'), served);
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && { cp "${join(dir, 'served')}" "$2"; exit 0; }; shift; done\nexit 1\n`);
    chmodSync(join(bin, 'curl'), 0o755);
    if (opts.bunHash || !Bun.which('sha256sum')) writeSha256sum(bin);
    const f = join(dir, 'datasets', 'longmemeval', 'longmemeval_s_cleaned.json');
    if (cached !== null) { mkdirSync(join(dir, 'datasets', 'longmemeval'), { recursive: true }); writeFileSync(f, cached); }
    const out = join(dir, 'github-output');
    writeFileSync(out, '');
    const r = Bun.spawnSync(['bash', '-c', byId('lmedownload').run!], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, GITHUB_OUTPUT: out, LME_S_URL: 'https://example.invalid/lme.json', LME_S_SHA256: GOOD_SHA },
    });
    const outputs = Object.fromEntries(readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => l.split('=', 2) as [string, string]));
    return { code: r.exitCode, file: readFileSync(f, 'utf8'), outputs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Evaluate a step's `if:`, the `always() && a != 'x' && b == 'y'` form the save steps use. */
function evalIf(cond: string, ctx: Record<string, string>): boolean {
  return cond.split('&&').every(term => {
    term = term.trim();
    if (term === 'always()') return true;
    const m = /^([\w.-]+)\s*(==|!=)\s*'([^']*)'$/.exec(term);
    if (!m) throw new Error(`unknown condition ${term}`);
    const v = ctx[m[1]!] ?? '';
    return m[2] === '==' ? v === m[3] : v !== m[3];
  });
}

/** One nightly run against a cache store: restore, download and check, then the save step. */
function nightly(store: Array<{ key: string; content: string }>, runId: string, served: string) {
  const key = datasetKey(GOOD_SHA, runId);
  const prefixes = datasetRestoreKeys(GOOD_SHA);
  // actions/cache: the exact key, else the newest entry whose key starts with a restore key.
  const hit = store.find(e => e.key === key) ?? [...store].reverse().find(e => prefixes.some(p => e.key.startsWith(p)));
  const r = runDownload(hit?.content ?? null, served);
  const ctx: Record<string, string> = {
    'steps.lmecache.outputs.cache-hit': String(hit?.key === key),
    'steps.lmedownload.outcome': r.code === 0 ? 'success' : 'failure',
    ...Object.fromEntries(Object.entries(r.outputs).map(([k, v]) => [`steps.lmedownload.outputs.${k}`, v])),
  };
  const save = byId('lmesave');
  let saved = false;
  if (evalIf(save.if!, ctx)) {
    const saveKey = evalExpr(save.with!.key!, { 'steps.lmecache.outputs.cache-primary-key': key });
    // A cache entry can never be overwritten.
    if (!store.some(e => e.key === saveKey)) { store.push({ key: saveKey, content: r.file }); saved = true; }
  }
  return { restored: hit?.content ?? null, file: r.file, saved };
}

describe('engine pre-gate dataset download', () => {
  test('a restored copy that fails its sha256 check is downloaded again, and the step passes', () => {
    expect(runDownload('corrupt cache entry', GOOD)).toMatchObject({ code: 0, file: GOOD, outputs: { downloaded: 'true' } });
  });

  test('a good restored copy is kept, and a bad download still fails the step', () => {
    expect(runDownload(GOOD, 'never fetched')).toMatchObject({ code: 0, file: GOOD, outputs: { downloaded: 'false' } });
    const bad = runDownload(null, 'bad download');
    expect(bad.code).not.toBe(0);
    expect(bad.outputs.downloaded).toBeUndefined();
  });

  test('the Bun hash the tests use where sha256sum is missing (stock macOS) gives the same results', () => {
    expect(runDownload('corrupt cache entry', GOOD, { bunHash: true })).toMatchObject({ code: 0, file: GOOD, outputs: { downloaded: 'true' } });
    expect(runDownload(GOOD, 'never fetched', { bunHash: true })).toMatchObject({ code: 0, file: GOOD, outputs: { downloaded: 'false' } });
    expect(runDownload(null, 'bad download', { bunHash: true }).code).not.toBe(0);
  });

  test('a damaged stored copy is replaced on the next run, and later runs restore the good copy', () => {
    // An earlier run saved a copy that is damaged in the store.
    const store = [{ key: datasetKey(GOOD_SHA, '1'), content: 'damaged in the store' }];
    const second = nightly(store, '2', GOOD);
    expect(second).toEqual({ restored: 'damaged in the store', file: GOOD, saved: true });
    const third = nightly(store, '3', 'never fetched');
    expect(third).toEqual({ restored: GOOD, file: GOOD, saved: false });
  });

  test('a failed download or checksum saves nothing', () => {
    const store: Array<{ key: string; content: string }> = [];
    expect(nightly(store, '1', 'bad download').saved).toBe(false);
    expect(store).toEqual([]);
  });
});

describe('engine pre-gate embedding cache check', () => {
  /** Run the check step's script against a cache directory holding `file` (null: no cache restored). */
  function runCheck(file: ((path: string) => void) | null) {
    const home = mkdtempSync(join(tmpdir(), 'pregate-embed-'));
    try {
      const dir = join(home, '.cache', 'gbrain-engine-pregate');
      const f = join(dir, 'embed-all-minilm-384.sqlite');
      if (file) { mkdirSync(dir, { recursive: true }); file(f); }
      const r = Bun.spawnSync(['bash', '-c', byId('embedcheck').run!], { env: { PATH: process.env.PATH!, HOME: home } });
      let kept = false;
      try { kept = readFileSync(f).length > 0; } catch { kept = false; }
      return { code: r.exitCode, kept };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test('a damaged cache file is removed and the step passes, so the run starts from an empty cache', () => {
    expect(runCheck(f => writeFileSync(f, 'not a database, just damaged bytes '.repeat(200)))).toEqual({ code: 0, kept: false });
  });

  test('a good cache file is kept, and no restored cache is fine', () => {
    const good = (f: string) => { const d = new Database(f); d.exec('CREATE TABLE t (x)'); d.exec('INSERT INTO t VALUES (1)'); d.close(); };
    expect(runCheck(good)).toEqual({ code: 0, kept: true });
    expect(runCheck(null).code).toBe(0);
  });

  test('the check runs after the restore and before the pre-gate opens the cache', () => {
    expect(indexOf(s => s.id === 'embedcheck')).toBeGreaterThan(indexOf(s => s.id === 'embedcache'));
    expect(indexOf(s => s.id === 'pregate')).toBeGreaterThan(indexOf(s => s.id === 'embedcheck'));
  });
});
