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
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { recordCacheRows } from '../../scripts/engine-pregate.ts';

type Step = { name?: string; id?: string; uses?: string; if?: string; run?: string; with?: Record<string, string>; env?: Record<string, string>; 'continue-on-error'?: boolean; 'timeout-minutes'?: number };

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
    // The embedding cache saves only when the check before the save (embedready) found it sound and grown.
    { restore: 'embedcache', save: 'embedsave', path: '~/.cache/gbrain-engine-pregate', after: null, extra: " && steps.embedready.outputs.save == 'true'" },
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
      // The whole condition, so an added success() or always(), or a dropped guard, fails here.
      const after = p.after ? ` && steps.${p.after}.outcome == 'success'` : '';
      expect(byId(p.save).if).toBe(`\${{ !cancelled() && steps.${p.restore}.outputs.cache-hit != 'true'${after}${p.extra} }}`);
    });

    test(`${p.save}: comes after the pre-gate and its report upload, and before the final Rust check`, () => {
      const save = indexOf(s => s.id === p.save);
      expect(save).toBeGreaterThan(indexOf(s => s.id === 'pregate'));
      expect(save).toBeGreaterThan(indexOf(s => s.name === 'Upload the report'));
      expect(save).toBeGreaterThan(indexOf(s => s.id === p.restore));
      expect(save).toBeLessThan(indexOf(s => s.id === 'rustcheck'));
    });
  }

  test('the final Rust check stays the last step, so its failure still means every step before it passed', () => {
    // scripts/engine-pregate-issue.ts reads a failed rustcheck as "only the known Rust gap"; a step after it would hide its own failure there.
    expect(steps().at(-1)!.id).toBe('rustcheck');
  });

  test('a save, or the check before it, never fails the job, never hangs it, and skips a cancelled run', () => {
    for (const id of ['lmesave', 'embedready', 'embedsave']) {
      const s = byId(id);
      expect(s['continue-on-error']).toBe(true);
      expect(s['timeout-minutes']).toBe(5);
      expect(s.if!.startsWith('${{ !cancelled() && ')).toBe(true);
      expect(s.if).not.toContain('always()');
    }
    const ready = byId('embedready');
    // The pre-gate step fails on an unlisted refusal after it wrote cache_rows; that cache is still checked and saved.
    expect(ready.if).toBe("${{ !cancelled() && steps.embedcache.outputs.cache-hit != 'true' && steps.embedcheck.outcome == 'success' && steps.pregate.outputs.cache_rows != '' }}");
    expect(ready.env).toEqual({ RESTORED: '${{ steps.embedcheck.outputs.rows }}', WRITTEN: '${{ steps.pregate.outputs.cache_rows }}' });
    expect(ready.run).toContain('scripts/engine-pregate-cache-check.ts save "$HOME/.cache/gbrain-engine-pregate" --dims 384 --restored "$RESTORED" --written "$WRITTEN"');
    expect(indexOf(s => s.id === 'embedready')).toBeLessThan(indexOf(s => s.id === 'embedsave'));
  });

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

/** Evaluate a step's `if:`, the `${{ !cancelled() && a != 'x' && b == 'y' }}` form the save steps use (never cancelled here). */
function evalIf(cond: string, ctx: Record<string, string>): boolean {
  return cond.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').split('&&').every(term => {
    term = term.trim();
    if (term === '!cancelled()') return true;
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
  const ROOT = fileURLToPath(new URL('../..', import.meta.url));
  const DIMS = 384;
  /** A cache in gbrain-evals' EmbeddingCache shape (eval/runner/longmemeval-cache.ts): WAL mode, float32 blobs. */
  function openCache(f: string): Database {
    const db = new Database(f);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS embeddings (model TEXT NOT NULL, text_hash TEXT NOT NULL, vector BLOB NOT NULL, dims INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (model, text_hash))');
    return db;
  }
  const vec = (fill: (i: number) => number, n = DIMS) => {
    const v = new DataView(new ArrayBuffer(n * 4));
    for (let i = 0; i < n; i++) v.setFloat32(i * 4, fill(i), true);
    return new Uint8Array(v.buffer);
  };
  const put = (db: Database, key: string, blob: Uint8Array, dims = DIMS) =>
    db.query('INSERT OR REPLACE INTO embeddings VALUES (?, ?, ?, ?, 0)').run('m', key, blob, dims);
  /** A closed cache file with `rows` good vectors. */
  const goodCache = (rows: number) => (f: string) => { const db = openCache(f); for (let i = 0; i < rows; i++) put(db, `t${i}`, vec(j => i + j / 1000)); db.close(); };
  /**
   * A cache whose last rows are still in its WAL, as the pre-gate leaves it (it never closes the cache): the files are
   * copied while the writer is open. `damage` then edits the copied WAL.
   */
  const walCache = (damage?: (wal: Buffer) => void) => (f: string) => {
    const src = mkdtempSync(join(tmpdir(), 'pregate-wal-'));
    try {
      const db = openCache(join(src, 'c.sqlite'));
      db.exec('PRAGMA wal_autocheckpoint = 0');
      put(db, 'a', vec(j => j));
      put(db, 'b', vec(j => -j));
      writeFileSync(f, readFileSync(join(src, 'c.sqlite')));
      const wal = readFileSync(join(src, 'c.sqlite-wal'));
      damage?.(wal);
      writeFileSync(`${f}-wal`, wal);
      db.close();
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  };
  /** Run a step's script against a cache directory holding `file` (null: no cache restored). */
  function runStep(id: string, file: ((path: string) => void) | null, env: Record<string, string> = {}) {
    const home = mkdtempSync(join(tmpdir(), 'pregate-embed-'));
    try {
      const dir = join(home, '.cache', 'gbrain-engine-pregate');
      const f = join(dir, 'embed-all-minilm-384.sqlite');
      if (file) { mkdirSync(dir, { recursive: true }); file(f); }
      const out = join(home, 'github-output');
      writeFileSync(out, '');
      const r = Bun.spawnSync(['bash', '-c', byId(id).run!], { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: home, GITHUB_OUTPUT: out, ...env } });
      let rows = -1;
      try { const db = new Database(f, { readonly: true }); rows = (db.query('SELECT count(*) AS n FROM embeddings').get() as { n: number }).n; db.close(); } catch { rows = -1; }
      const outputs = Object.fromEntries(readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => l.split('=') as [string, string]));
      let wal = false;
      try { wal = readFileSync(`${f}-wal`).length > 0; } catch { wal = false; }
      return { code: r.exitCode, kept: rows >= 0, rows, wal, outputs, stdout: r.stdout.toString() };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const check = (file: ((path: string) => void) | null) => runStep('embedcheck', file);
  /**
   * 40 rows, one commit each, and a flipped salt on the middle WAL frame: SQLite reads only the frames before it, so
   * quick_check passes with about half the rows lost.
   */
  const saltFlipped = (f: string) => {
    const src = mkdtempSync(join(tmpdir(), 'pregate-wal-'));
    try {
      const db = openCache(join(src, 'c.sqlite'));
      db.exec('PRAGMA wal_autocheckpoint = 0');
      for (let i = 0; i < 40; i++) put(db, `t${i}`, vec(j => i + j / 1000));
      writeFileSync(f, readFileSync(join(src, 'c.sqlite')));
      const wal = readFileSync(join(src, 'c.sqlite-wal'));
      const size = 24 + wal.readUInt32BE(8);
      wal[32 + Math.floor((wal.length - 32) / size / 2) * size + 8] ^= 0x01;
      writeFileSync(`${f}-wal`, wal);
      db.close();
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  };

  test('a damaged cache file is removed and the step passes, so the run starts from an empty cache', () => {
    expect(check(f => writeFileSync(f, 'not a database, just damaged bytes '.repeat(200)))).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
  });

  test('a vector cut short, one that holds NaN or one of another width is damage too, though quick_check passes it', () => {
    const cases: Array<(db: Database) => void> = [
      db => put(db, 'short', new Uint8Array(4)),
      db => put(db, 'nan', vec(j => (j === 7 ? NaN : j))),
      db => put(db, 'inf', vec(j => (j === 0 ? Infinity : j))),
      db => put(db, 'wide', vec(j => j, 768), 768),
    ];
    for (const bad of cases) {
      const r = check(f => { goodCache(3)(f); const db = new Database(f); bad(db); db.close(); });
      expect(r).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
      expect(r.stdout).toContain('::warning::The restored embedding cache is damaged');
    }
  });

  test('a damaged WAL is damage, though SQLite would quietly drop it and quick_check passes', () => {
    const damages: Array<(wal: Buffer) => void> = [
      wal => { wal[32 + 24 + 100] ^= 0xff; },
      wal => { wal[0] = 0; },
      wal => { wal[12] ^= 0x01; },
    ];
    for (const d of damages) expect(check(walCache(d))).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
    // A WAL cut inside a frame.
    expect(check(f => { walCache()(f); const w = readFileSync(`${f}-wal`); writeFileSync(`${f}-wal`, w.subarray(0, w.length - 10)); })).toMatchObject({ code: 0, kept: false });
  });

  test('a restored WAL frame with salts other than the header is damage, though a live WAL keeps such frames and still saves', () => {
    expect(check(saltFlipped)).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
    // A writer that ran past a checkpoint restarts its WAL with new salts and leaves the old frames behind.
    const liveWal = (f: string) => {
      const src = mkdtempSync(join(tmpdir(), 'pregate-wal-'));
      try {
        const db = openCache(join(src, 'c.sqlite'));
        db.exec('PRAGMA wal_autocheckpoint = 20');
        for (let i = 0; i < 200; i++) put(db, `t${i}`, vec(j => i + j / 1000));
        writeFileSync(f, readFileSync(join(src, 'c.sqlite')));
        const wal = readFileSync(join(src, 'c.sqlite-wal'));
        const size = 24 + wal.readUInt32BE(8);
        let other = 0;
        for (let at = 32; at < wal.length; at += size) if (wal.readUInt32BE(at + 8) !== wal.readUInt32BE(16)) other++;
        expect(other).toBeGreaterThan(0);
        writeFileSync(`${f}-wal`, wal);
        db.close();
      } finally {
        rmSync(src, { recursive: true, force: true });
      }
    };
    expect(runStep('embedready', liveWal, { RESTORED: '0', WRITTEN: '200' })).toMatchObject({ code: 0, wal: false, rows: 200, outputs: { save: 'true', rows: '200' } });
  });

  test('a good cache is kept with its row count, and no restored cache is fine', () => {
    expect(check(goodCache(5))).toMatchObject({ code: 0, kept: true, rows: 5, outputs: { rows: '5' } });
    expect(check(null)).toMatchObject({ code: 0, outputs: { rows: '0' } });
  });

  test('any WAL left in a restored cache is damage, even a whole one cut at a frame boundary that lost committed rows', () => {
    // The save folds the WAL into the file, so a restored cache has none. A WAL cut just after a commit frame passes
    // every checksum and salt check, and SQLite reads it as the earlier, smaller cache.
    const cutAtCommit = (f: string) => {
      const src = mkdtempSync(join(tmpdir(), 'pregate-wal-'));
      try {
        const db = openCache(join(src, 'c.sqlite'));
        db.exec('PRAGMA wal_autocheckpoint = 0');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        for (let i = 0; i < 5; i++) put(db, `a${i}`, vec(j => i + j / 1000));
        const firstCommits = readFileSync(join(src, 'c.sqlite-wal')).length;
        for (let i = 0; i < 5; i++) put(db, `b${i}`, vec(j => -i - j / 1000));
        writeFileSync(f, readFileSync(join(src, 'c.sqlite')));
        writeFileSync(`${f}-wal`, readFileSync(join(src, 'c.sqlite-wal')).subarray(0, firstCommits));
        db.close();
      } finally {
        rmSync(src, { recursive: true, force: true });
      }
    };
    for (const file of [cutAtCommit, walCache()]) {
      const r = check(file);
      expect(r).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
      expect(r.stdout).toContain('::warning::The restored embedding cache is damaged');
    }
  });

  test('a primary-key index that points a lookup at the wrong row is damage, though quick_check passes it', () => {
    // Change one key in the (model, text_hash) index only: the table is untouched, so quick_check and the vector scan
    // pass, and a lookup for the changed key returns another text's vector.
    const badIndex = (f: string) => {
      const db = openCache(f);
      put(db, 'hashAAAAAAAA', vec(j => j));
      put(db, 'hashBBBBBBBB', vec(j => -j));
      const page = (db.query('PRAGMA page_size').get() as { page_size: number }).page_size;
      const root = (db.query("SELECT rootpage FROM sqlite_master WHERE name = 'sqlite_autoindex_embeddings_1'").get() as { rootpage: number }).rootpage;
      db.close();
      const buf = readFileSync(f);
      const at = buf.indexOf(Buffer.from('hashAAAAAAAA'), (root - 1) * page);
      expect(at).toBeGreaterThanOrEqual((root - 1) * page);
      expect(at).toBeLessThan(root * page);
      Buffer.from('hashZZZZZZZZ').copy(buf, at);
      writeFileSync(f, buf);
      const ro = new Database(f, { readonly: true });
      expect(ro.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
      expect(ro.query("SELECT count(*) AS n FROM embeddings WHERE model = 'm' AND text_hash = 'hashZZZZZZZZ'").get()).toEqual({ n: 1 });
      ro.close();
    };
    const r = check(badIndex);
    expect(r).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
    expect(r.stdout).toContain('integrity_check');
  });

  test('a WAL path the check cannot read is damage, not a crash of the step', () => {
    const r = check(f => { goodCache(3)(f); mkdirSync(`${f}-wal`); });
    expect(r).toMatchObject({ code: 0, kept: false, outputs: { rows: '0' } });
    expect(r.stdout).toContain('::warning::The restored embedding cache is damaged');
  });

  test('the check runs after the restore and before the pre-gate opens the cache', () => {
    expect(indexOf(s => s.id === 'embedcheck')).toBeGreaterThan(indexOf(s => s.id === 'embedcache'));
    expect(indexOf(s => s.id === 'pregate')).toBeGreaterThan(indexOf(s => s.id === 'embedcheck'));
  });

  describe('before the save', () => {
    const ready = (file: ((path: string) => void) | null, restored: string, written = '0') => runStep('embedready', file, { RESTORED: restored, WRITTEN: written });

    test('a sound cache that gained rows is saved, with its WAL folded in', () => {
      expect(ready(goodCache(5), '3', '5')).toMatchObject({ code: 0, wal: false, outputs: { save: 'true', rows: '5' } });
      expect(ready(walCache(), '0', '2')).toMatchObject({ code: 0, wal: false, outputs: { save: 'true', rows: '2' } });
    });

    test('a cache with nothing new, one that shrank, a damaged one or a missing count is not saved', () => {
      expect(ready(goodCache(5), '5').outputs.save).toBe('false');
      expect(ready(goodCache(5), '9').outputs.save).toBe('false');
      expect(ready(f => { goodCache(5)(f); const db = new Database(f); put(db, 'nan', vec(() => NaN)); db.close(); }, '0').outputs.save).toBe('false');
      expect(ready(walCache(w => { w[32 + 24 + 100] ^= 0xff; }), '0').outputs.save).toBe('false');
      expect(ready(goodCache(5), '').outputs.save).toBe('false');
      expect(ready(goodCache(5), '3', '').outputs.save).toBe('false');
      expect(ready(null, '0').outputs.save).toBe('false');
      for (const r of [ready(goodCache(5), '5'), ready(null, '0')]) expect(r.code).toBe(0);
    });

    test('a cache that reads fewer rows than the pre-gate wrote is not saved, though its WAL hides the loss', () => {
      // The live WAL keeps frames with other salts, so the save check cannot tell a flipped salt from an old frame;
      // the pre-gate's own count of the rows it holds can.
      const r = ready(saltFlipped, '0', '40');
      expect(r).toMatchObject({ code: 0, outputs: { save: 'false', rows: '19' } });
      expect(r.stdout).toContain('fewer than the 40 the pre-gate wrote');
    });

    test('the pre-gate counts the rows of its open cache, WAL included, and hands the count to the save step', () => {
      const dir = mkdtempSync(join(tmpdir(), 'pregate-rows-'));
      try {
        const f = join(dir, 'c.sqlite');
        const db = openCache(f);
        db.exec('PRAGMA wal_autocheckpoint = 0');
        for (let i = 0; i < 3; i++) put(db, `t${i}`, vec(j => i + j));
        const out = join(dir, 'github-output');
        writeFileSync(out, 'other=1\n');
        expect(recordCacheRows(f, out)).toBe(3);
        expect(readFileSync(out, 'utf8')).toBe('other=1\ncache_rows=3\n');
        db.close();
        expect(recordCacheRows(join(dir, 'missing.sqlite'), out)).toBeNull();
        expect(readFileSync(out, 'utf8')).toBe('other=1\ncache_rows=3\n');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
