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

const datasetKey = (sha: string) => evalExpr(byId('lmecache').with!.key!, { 'env.LME_S_SHA256': sha });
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
    expect(byId('lmecache').with!['restore-keys']).toBeUndefined();
    expect(restores(datasetKey(SHA_A), datasetKey(SHA_B), [])).toBe(false);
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
    { restore: 'lmecache', save: 'lmesave', path: '~/datasets/longmemeval/longmemeval_s_cleaned.json', after: 'lmedownload' },
    // The embedding cache saves only after the pre-gate ran on it to its report, so a cache that fails to open is never saved again.
    { restore: 'embedcache', save: 'embedsave', path: '~/.cache/gbrain-engine-pregate', after: 'pregate' },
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
      expect(byId(p.save).if).toBe(`always() && steps.${p.restore}.outputs.cache-hit != 'true' && steps.${p.after}.outcome == 'success'`);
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

describe('engine pre-gate dataset download', () => {
  /** Run the download step's script with a stand-in curl that writes `served` to its -o file. */
  function runDownload(cached: string | null, served: string) {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-lme-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(dir, 'served'), served);
      writeFileSync(join(bin, 'curl'), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && { cp "${join(dir, 'served')}" "$2"; exit 0; }; shift; done\nexit 1\n`);
      chmodSync(join(bin, 'curl'), 0o755);
      const f = join(dir, 'datasets', 'longmemeval', 'longmemeval_s_cleaned.json');
      if (cached !== null) { mkdirSync(join(dir, 'datasets', 'longmemeval'), { recursive: true }); writeFileSync(f, cached); }
      const r = Bun.spawnSync(['bash', '-c', byId('lmedownload').run!], {
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, LME_S_URL: 'https://example.invalid/lme.json', LME_S_SHA256: createHash('sha256').update('good data').digest('hex') },
      });
      return { code: r.exitCode, file: readFileSync(f, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('a restored copy that fails its sha256 check is downloaded again, and the step passes', () => {
    expect(runDownload('corrupt cache entry', 'good data')).toEqual({ code: 0, file: 'good data' });
  });

  test('a good restored copy is kept, and a bad download still fails the step', () => {
    expect(runDownload('good data', 'never fetched')).toEqual({ code: 0, file: 'good data' });
    expect(runDownload(null, 'bad download').code).not.toBe(0);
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
