/**
 * Keyless tests for the ontology-sql dataset loaders (eval/runner/ontology-sql/datasets.ts). No network: every fetch
 * goes to an injected stub and a temporary lock file, so the refusals (hash mismatch, unpinned hash, changed cache,
 * missing Hugging Face access, missing DSN) and the pin step are checked without touching an upstream.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatasetError, descriptionBlock, fetchDataset, loadCiSlice, loadDataset, mysqlSchemaDump, parseDescriptionDir, pyStrip, type DatasetLock } from '../../eval/runner/ontology-sql/datasets.ts';

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), `osql-${prefix}-`));
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const BODY = '[{"question_id": 1}]';

function writeLock(sha256: string | null, extra: Partial<DatasetLock['datasets']> = {}): string {
  const path = join(tmp('lock'), 'datasets.lock.json');
  const lock: DatasetLock = { datasets: { wwi: { source: 'stub', artifacts: [{ path: 'evaluation.json', kind: 'download', url: 'http://stub.invalid/evaluation.json', sha256, bytes: null }] }, ...extra } };
  writeFileSync(path, JSON.stringify(lock, null, 2) + '\n');
  return path;
}

const stubFetch = (body: string, seen: string[] = []) => (async (url: string | URL | Request) => { seen.push(String(url)); return new Response(body); }) as unknown as typeof fetch;
const noFetch = (async () => { throw new Error('the network was touched'); }) as unknown as typeof fetch;

async function refusal(p: Promise<unknown>): Promise<DatasetError> {
  try { await p; } catch (err) { if (err instanceof DatasetError) return err; throw err; }
  throw new Error('expected a DatasetError');
}

describe('fetchDataset', () => {
  test('a hash mismatch refuses and leaves nothing in the cache', async () => {
    const cacheDir = tmp('cache');
    const err = await refusal(fetchDataset('wwi', { cacheDir, lockPath: writeLock('0'.repeat(64)), fetchImpl: stubFetch(BODY), env: {} }));
    expect(err.code).toBe('DATASET_HASH_MISMATCH');
    expect(err.what).toContain(sha(BODY));
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  test('an unpinned entry refuses, prints the observed hash and caches nothing', async () => {
    const cacheDir = tmp('cache');
    const lockPath = writeLock(null);
    const before = readFileSync(lockPath, 'utf8');
    const err = await refusal(fetchDataset('wwi', { cacheDir, lockPath, fetchImpl: stubFetch(BODY), env: {} }));
    expect(err.code).toBe('DATASET_HASH_UNPINNED');
    expect(err.what).toContain(sha(BODY));
    expect(readdirSync(cacheDir)).toEqual([]);
    expect(readFileSync(lockPath, 'utf8')).toBe(before);
  });

  test('--pin records the hash and byte size, and the next fetch reuses the pinned file', async () => {
    const cacheDir = tmp('cache');
    const lockPath = writeLock(null);
    const result = await fetchDataset('wwi', { cacheDir, lockPath, fetchImpl: stubFetch(BODY), env: {}, pin: true });
    expect(result.pinned).toEqual(['evaluation.json']);
    expect(result.hashes['wwi/evaluation.json']).toBe(sha(BODY));
    const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as DatasetLock;
    expect(lock.datasets.wwi!.artifacts[0]).toMatchObject({ sha256: sha(BODY), bytes: BODY.length });
    expect(readFileSync(join(cacheDir, 'wwi', 'evaluation.json'), 'utf8')).toBe(BODY);
    const seen: string[] = [];
    await fetchDataset('wwi', { cacheDir, lockPath, fetchImpl: stubFetch('changed upstream', seen), env: {} });
    expect(seen).toEqual([]);
    expect(readdirSync(cacheDir)).toEqual(['wwi']);
  });

  test("Google Drive's confirm page is followed once", async () => {
    const zip = 'PK\u0003\u0004 not really a zip';
    const seen: string[] = [];
    const page = '<html><form id="download-form" action="https://drive.usercontent.google.com/download" method="get"><input type="hidden" name="id" value="F"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="U"></form></html>';
    const fetchImpl = (async (url: string | URL | Request) => {
      seen.push(String(url));
      return seen.length === 1 ? new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response(zip, { headers: { 'content-type': 'application/octet-stream' } });
    }) as unknown as typeof fetch;
    const lockPath = writeLock(sha(BODY), { 'bird-minidev': { source: 'stub', artifacts: [{ path: 'minidev.zip', kind: 'download', url: 'https://drive.usercontent.google.com/download?id=F&export=download', gdrive: true, sha256: sha(zip) }] } });
    const cacheDir = tmp('cache');
    await fetchDataset('bird-minidev', { cacheDir, lockPath, fetchImpl, env: {} });
    expect(seen[1]).toContain('uuid=U');
    expect(readFileSync(join(cacheDir, 'bird-minidev', 'minidev.zip'), 'utf8')).toBe(zip);
  });

  test('beaver-dw without HF_TOKEN refuses before any download', async () => {
    const cacheDir = tmp('cache');
    const err = await refusal(fetchDataset('beaver-dw', { cacheDir, fetchImpl: noFetch, env: {} }));
    expect(err.code).toBe('DATASET_ACCESS_MISSING');
    expect(readdirSync(cacheDir)).toEqual([]);
  });
});

describe('loadDataset', () => {
  test('a cached file changed after the fetch refuses', async () => {
    const cacheDir = tmp('cache');
    const lockPath = writeLock(null);
    await fetchDataset('wwi', { cacheDir, lockPath, fetchImpl: stubFetch(BODY), env: {}, pin: true });
    writeFileSync(join(cacheDir, 'wwi', 'evaluation.json'), BODY.replace('1', '2'));
    const err = await refusal(loadDataset('wwi', { workDir: tmp('work'), cacheDir, lockPath, dsn: 'postgresql://ro@localhost/wwi' }));
    expect(err.code).toBe('DATASET_HASH_MISMATCH');
  });

  test('beaver-dw without HF_TOKEN refuses as left out', async () => {
    const err = await refusal(loadDataset('beaver-dw', { workDir: tmp('work'), cacheDir: tmp('cache'), dsn: 'mysql://ro@localhost/dw', env: {} }));
    expect(err.code).toBe('DATASET_ACCESS_MISSING');
  });

  test('wwi without a DSN refuses', async () => {
    const err = await refusal(loadDataset('wwi', { workDir: tmp('work'), cacheDir: tmp('cache') }));
    expect(err.code).toBe('DATASET_DSN_MISSING');
  });

  test('the CI slice has 6 tasks and the no-evidence condition blanks every evidence', async () => {
    const workDir = tmp('work');
    const slice = loadCiSlice(workDir);
    expect(slice.tasks).toHaveLength(6);
    expect(slice.tasks.some(t => t.evidence !== null)).toBe(true);
    expect(existsSync(slice.databases[0].dsn)).toBe(true);
    const blank = await loadDataset('ci-slice', { workDir, evidence: 'no-evidence' });
    expect(blank.tasks).toHaveLength(6);
    expect(blank.tasks.every(t => t.evidence === null)).toBe(true);
    expect(blank.tasks.map(t => t.question)).toEqual(slice.tasks.map(t => t.question));
  });
});

describe("AOE's text rules", () => {
  test('description CSVs render byte-identically to column_description_block', () => {
    const dir = tmp('desc');
    const bytes = (s: string) => Buffer.from(s, 'latin1');
    writeFileSync(join(dir, 't1.csv'), Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      bytes('original_column_name,column_name,column_description,data_format,value_description\r\nid,ID,id,integer,\r\nname,Name,"The name,\r\nquoted",text,"one ""two"""\r\n  ,x,ignored,,\r\nzip,Zip,,text,'),
      Buffer.from([0xef, 0xbf, 0xbd]), bytes(' Standard '), Buffer.from([0xff]), bytes(' codes\r\nempty,Empty,,,\r\n'),
    ]));
    writeFileSync(join(dir, 'T0.csv'), 'original_column_name,column_description,value_description\nA,a,\n');
    // Expected text produced by AOE's ddl.column_description_block (871bb92) on these two files.
    expect(descriptionBlock(parseDescriptionDir(dir))).toBe('Column descriptions:\nTable t1:\n  name: The name,\r\nquoted; one "two"\n  zip: \ufffd Standard  codes');
  });

  test('a mysqldump yields the CREATE TABLE statements mysql_schema_dump yields', async () => {
    const dir = tmp('mysql');
    const text = 'CREATE DATABASE dw;\r\nUSE dw;\r\n  create table `a` (\r\n  id int\r\n) ENGINE=InnoDB;  \r\nINSERT INTO a VALUES (1);\nCREATE TABLE b (x text);\rCREATE TABLE c (\n\n y int\n);\nCREATE TABLE d (unterminated\n';
    writeFileSync(join(dir, 'dw.sql'), Buffer.concat([Buffer.from(text.slice(0, 40)), Buffer.from([0xff, 0xfe]), Buffer.from(text.slice(40))]));
    // Expected text produced by AOE's ddl.mysql_schema_dump (871bb92) on this file.
    expect(await mysqlSchemaDump(join(dir, 'dw.sql'))).toBe('BEGIN TRANSACTION;\n  create table `a` (\n  id int\n) ENGINE=InnoDB;  \n\nCREATE TABLE b (x text);\n\nCREATE TABLE c (\n\n y int\n);\nCOMMIT;');
  });

  test("pyStrip strips Python's whitespace, not JavaScript's", () => {
    expect(pyStrip('\u001f a \u0085')).toBe('a');
    expect(pyStrip('\ufeffa')).toBe('\ufeffa');
  });
});
