import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addArchive, archiveEntry, archiveProblems, externalArchives, fetchArchive, fetchReceiptArchive, main, parseReleaseAssetUrl, ReceiptArchiveMismatch, releaseAssetUrl, type ExternalArchive } from './receipt-artifacts.ts';

// Value: protects=recounts from receipt archives kept outside git; fails_when=a download whose bytes differ from the manifest's sha256 or size is returned, kept in the cache, or a malformed manifest row passes; seam=fetchArchive with an injected fetch and a temporary cache, keyless, no network; no_claim=that GitHub serves a given release asset

const bytes = new TextEncoder().encode('{"cell":"a","correct":true}\n'.repeat(200));
const sha = createHash('sha256').update(bytes).digest('hex');
const archive: ExternalArchive = {
  archive_id: 'test-cells',
  report: 'docs/benchmarks/2099-01-01-test.md',
  url: releaseAssetUrl('receipts-2099-01-01-test', 'cells.jsonl.gz'),
  sha256: sha,
  bytes: bytes.length,
  note: 'Per-cell rows for the test report.',
};

function serve(body: Uint8Array, status = 200) {
  const calls: string[] = [];
  const fetch = async (url: string) => { calls.push(url); return new Response(new Uint8Array(body), { status }); };
  return { calls, fetch };
}

/** Runs a publish with a stub secret scanner and a stub gh that records its calls and then runs `ghTail` (by default it fails), so no test reaches GitHub. */
async function stubbedPublish(dir: string, scanner: string, run: () => unknown, ghTail = 'exit 1'): Promise<string[]> {
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/gh'), `#!/usr/bin/env bash\necho "$*" >> '${join(dir, 'gh-calls')}'\n${ghTail}\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'stub-scanner'), `#!/usr/bin/env bash\n${scanner}\n`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, GITLEAKS: process.env.GITLEAKS };
  process.env.PATH = `${join(dir, 'bin')}:${saved.PATH}`;
  process.env.GITLEAKS = join(dir, 'stub-scanner');
  try {
    await run();
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.GITLEAKS === undefined) delete process.env.GITLEAKS; else process.env.GITLEAKS = saved.GITLEAKS;
  }
  return existsSync(join(dir, 'gh-calls')) ? readFileSync(join(dir, 'gh-calls'), 'utf8').split('\n').filter(Boolean) : [];
}

function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-artifacts-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('receipt archive downloads', () => {
  test('a download whose sha256 and size match the manifest is kept and returned, and the cache answers the next call', () => withDir(async dir => {
    const net = serve(bytes);
    const path = await fetchArchive(archive, { cacheDir: dir, fetch: net.fetch });
    expect(path).toBe(join(dir, sha, 'cells.jsonl.gz'));
    expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
    expect(await fetchArchive(archive, { cacheDir: dir, fetch: net.fetch })).toBe(path);
    expect(net.calls).toEqual([archive.url]);
  }));

  test('a download with different bytes of the same size is refused, and nothing is left in the cache', () => withDir(async dir => {
    const tampered = bytes.slice();
    tampered[10] = tampered[10]! ^ 1;
    const err = await fetchArchive(archive, { cacheDir: dir, fetch: serve(tampered).fetch }).catch(e => e);
    expect(err).toBeInstanceOf(ReceiptArchiveMismatch);
    expect(String(err.message)).toContain('RECEIPT_ARCHIVE_MISMATCH: test-cells');
    expect(String(err.message)).toContain(sha);
    expect(readdirSync(join(dir, sha)).sort()).toEqual([]);
  }));

  test('a short download and a download that runs past the pinned size are both refused', () => withDir(async dir => {
    for (const body of [bytes.slice(0, -1), new Uint8Array([...bytes, 0x0a])]) {
      const err = await fetchArchive(archive, { cacheDir: dir, fetch: serve(body).fetch }).catch(e => e);
      expect(err).toBeInstanceOf(ReceiptArchiveMismatch);
      expect(readdirSync(join(dir, sha)).sort()).toEqual([]);
    }
  }));

  test('an HTTP error is refused before anything is written', () => withDir(async dir => {
    const err = await fetchArchive(archive, { cacheDir: dir, fetch: serve(new Uint8Array(), 404).fetch }).catch(e => e);
    expect(String(err.message)).toContain('RECEIPT_ARCHIVE_DOWNLOAD');
    expect(String(err.message)).toContain('HTTP 404');
    expect(existsSync(join(dir, sha, 'cells.jsonl.gz'))).toBe(false);
  }));

  test('a cached copy that no longer matches is deleted and downloaded again', () => withDir(async dir => {
    const net = serve(bytes);
    const path = await fetchArchive(archive, { cacheDir: dir, fetch: net.fetch });
    writeFileSync(path, 'edited');
    expect(await fetchArchive(archive, { cacheDir: dir, fetch: net.fetch })).toBe(path);
    expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
    expect(net.calls).toHaveLength(2);
  }));

  test('fetchReceiptArchive finds the archive by id in a manifest file and refuses an id it does not list', () => withDir(async dir => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ schema_version: 1, entries: [], external_archives: [archive] }));
    const path = await fetchReceiptArchive('test-cells', { manifestPath, cacheDir: join(dir, 'cache'), fetch: serve(bytes).fetch });
    expect(path.endsWith('cells.jsonl.gz')).toBe(true);
    await expect(fetchReceiptArchive('other', { manifestPath, cacheDir: join(dir, 'cache'), fetch: serve(bytes).fetch })).rejects.toThrow(/is not listed/);
  }));
});

describe('receipt archive manifest rows', () => {
  test('only receipts releases of this repository are accepted as URLs', () => {
    expect(parseReleaseAssetUrl(archive.url)).toEqual({ tag: 'receipts-2099-01-01-test', asset: 'cells.jsonl.gz' });
    for (const url of [
      'http://github.com/garrytan/gbrain-evals/releases/download/receipts-x1y/a.gz',
      'https://github.com/someone/gbrain-evals/releases/download/receipts-x1y/a.gz',
      'https://github.com/garrytan/gbrain-evals/releases/download/v0.10.281/a.gz',
      'https://github.com/garrytan/gbrain-evals/releases/download/receipts-x1y/../a.gz',
      'https://example.com/garrytan/gbrain-evals/releases/download/receipts-x1y/a.gz',
    ]) expect(parseReleaseAssetUrl(url)).toBeNull();
    expect(() => releaseAssetUrl('v1', 'a.gz')).toThrow(/release tag/);
    expect(() => releaseAssetUrl('receipts-abc', '../a.gz')).toThrow(/asset name/);
  });

  test('a valid list passes, a missing list counts as empty, and every malformed field is named', () => {
    expect(archiveProblems({ external_archives: [archive] })).toEqual([]);
    expect(archiveProblems({ entries: [] })).toEqual([]);
    expect(archiveProblems({ external_archives: {} })).toEqual(['external_archives must be an array']);
    const bad = { ...archive, archive_id: 'A', report: '../x.md', url: 'https://example.com/x', sha256: 'abc', bytes: 0, note: '', extra: 1 };
    const problems = archiveProblems({ external_archives: [bad] });
    for (const field of ['unknown field(s) extra', '.archive_id', '.report', '.url', '.sha256', '.bytes', '.note']) {
      expect(problems.some(p => p.includes(field))).toBe(true);
    }
    expect(archiveProblems({ external_archives: [archive, archive] })).toEqual(['external_archives[1].archive_id test-cells is listed twice', 'external_archives[1].url is listed twice']);
    expect(() => externalArchives({ external_archives: [bad] })).toThrow(/external_archives/);
  });

  test('add hashes a local file into a row and appends it, keeping the manifest layout, and refuses a repeated id', () => withDir(async dir => {
    const file = join(dir, 'cells.jsonl.gz');
    writeFileSync(file, bytes);
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify({ schema_version: 1, entries: [] }, null, 2)}\n`);
    const args = ['--id', 'test-cells', '--file', file, '--tag', 'receipts-2099-01-01-test', '--report', archive.report, '--note', archive.note, '--manifest', manifestPath];
    expect(await main(['add', ...args])).toBe(0);
    const text = readFileSync(manifestPath, 'utf8');
    expect(JSON.parse(text)).toEqual({ schema_version: 1, entries: [], external_archives: [archive] });
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    await expect(main(['add', ...args])).rejects.toThrow(/already listed/);
    expect(() => addArchive({ ...archive, archive_id: 'test-cells-2' }, manifestPath)).toThrow(/already listed/);
    expect(await archiveEntry({ id: 'test-cells', file, tag: 'receipts-2099-01-01-test', report: archive.report, note: archive.note })).toEqual(archive);
  }));

  test('publish refuses a file the receipt secret scan flags before anything is uploaded, and a held lock refuses add', () => withDir(async dir => {
    const file = join(dir, 'cells.jsonl');
    writeFileSync(file, `{"key":"${['AKIA', 'Z7Q4X2W9K3M5N8P1'].join('')}"}\n`);
    const manifestPath = join(dir, 'manifest.json');
    const before = `${JSON.stringify({ schema_version: 1, entries: [] }, null, 2)}\n`;
    writeFileSync(manifestPath, before);
    const args = ['--id', 'test-cells', '--file', file, '--tag', 'receipts-2099-01-01-test', '--report', archive.report, '--note', archive.note, '--manifest', manifestPath];
    const gh = await stubbedPublish(dir, 'grep -rqE "AKIA[A-Z0-9]{16}" "$2" && exit 1; exit 0', () => expect(main(['publish', ...args])).rejects.toThrow(/secret scan .* refused .* nothing was uploaded/));
    expect(gh).toEqual([]);
    writeFileSync(`${manifestPath}.lock`, '');
    await expect(main(['add', ...args])).rejects.toThrow(/lock exists/);
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
  }));

  test('publish scans a private copy and refuses a file the scan cannot read, before any upload', () => withDir(async dir => {
    const manifestPath = join(dir, 'manifest.json');
    const before = `${JSON.stringify({ schema_version: 1, entries: [] }, null, 2)}\n`;
    writeFileSync(manifestPath, before);
    const file = join(dir, 'cells.sqlite');
    writeFileSync(file, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.from([0, 1, 2, 255, 254])]));
    const args = ['--id', 'test-cells', '--file', file, '--tag', 'receipts-2099-01-01-test', '--report', archive.report, '--note', archive.note, '--manifest', manifestPath];
    const seen = join(dir, 'seen');
    const gh = await stubbedPublish(dir, `echo "$2" >> '${seen}'; exit 0`, () => expect(main(['publish', ...args])).rejects.toThrow(/secret scan .* refused .*cells\.sqlite, so nothing was uploaded/));
    expect(gh).toEqual([]);
    expect(readFileSync(seen, 'utf8').split('\n').filter(Boolean).every(d => !d.startsWith(dir))).toBe(true);
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
  }));

  test('publish uploads the private copy it scanned, never the source path', () => withDir(async dir => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify({ schema_version: 1, entries: [] }, null, 2)}\n`);
    const file = join(dir, 'cells.jsonl');
    writeFileSync(file, '{"cell":1}\n');
    const args = ['--id', 'test-cells', '--file', file, '--tag', 'receipts-2099-01-01-test', '--report', archive.report, '--note', archive.note, '--manifest', manifestPath];
    const gh = await stubbedPublish(dir, 'exit 0', () => expect(main(['publish', ...args])).rejects.toThrow(), '[ "$2" = view ] && { echo \'{"tagName":"t","assets":[]}\'; exit 0; }; exit 1');
    const upload = gh.filter(c => c.startsWith('release upload ')).map(c => c.split(' ')[3]!);
    expect(upload).toHaveLength(1);
    expect(upload[0]!.startsWith(join(tmpdir(), 'receipt-publish-'))).toBe(true);
    expect(upload[0]).not.toBe(file);
  }));

  test('two cold downloads of one archive in the same millisecond each stage their own file', () => withDir(async dir => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let started = 0;
    const fetch = async () => { if (++started === 2) release(); await gate; return new Response(new Uint8Array(bytes)); };
    const now = Date.now;
    Date.now = () => 1;
    try {
      const [a, b] = await Promise.all([fetchArchive(archive, { cacheDir: dir, fetch }), fetchArchive(archive, { cacheDir: dir, fetch })]);
      expect([a, b]).toEqual([join(dir, sha, 'cells.jsonl.gz'), join(dir, sha, 'cells.jsonl.gz')]);
    } finally {
      Date.now = now;
    }
    expect(readdirSync(join(dir, sha)).sort()).toEqual(['cells.jsonl.gz']);
  }));

  test('the committed manifest has a valid external_archives list', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../../docs/receipts-manifest.json'), 'utf8'));
    expect(Array.isArray(manifest.external_archives)).toBe(true);
    expect(archiveProblems(manifest)).toEqual([]);
  });
});
