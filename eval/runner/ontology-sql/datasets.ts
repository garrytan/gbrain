/**
 * Dataset loaders for the ontology-sql category (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md, "Build
 * and data").
 *
 * Each loader returns the category's shared shapes (types.ts): OsqlTask[] for the questions and OsqlDatabase[] for the
 * databases they run on. The agent arms (C2, GB, GB+) read only these, and NVIDIA's harness (C1, AO) reads the same
 * upstream files, so every arm answers the same questions over the same data.
 *
 * Two steps, kept apart so a run never touches the network:
 *
 *   - `fetchDataset` downloads an upstream artifact into a cache directory and checks it against
 *     `datasets.lock.json`. A hash that differs refuses with DATASET_HASH_MISMATCH and leaves nothing in the cache; a
 *     lock entry whose hash is still null refuses with DATASET_HASH_UNPINNED and prints the observed hash, which is
 *     recorded with `--pin` once, before the first counted cell.
 *   - `loadDataset` reads only the cache (and, for Postgres and MySQL, the caller's read-only DSN), checks every
 *     artifact's hash again and builds the tasks and databases. A missing or changed artifact refuses; nothing is
 *     downloaded.
 *
 * The CI slice (`ci-slice`) is the one exception: its synthetic fixture is committed under fixtures/ci-slice/ and its
 * SQLite database is built from build.sql into the caller's work directory, so the hermetic CI run needs no cache.
 *
 * No dataset content is committed except that fixture; BIRD is CC BY-SA 4.0, so nothing derived from it is either.
 *
 * The schema text every arm's prompt is built from copies NVIDIA's own dump (auto-ontology-eval
 * `ontology_sql_eval/gym/ddl.py` at 871bb92, "AOE" below): `sqliteSchemaDump` is its `sqlite_schema_dump`,
 * `postgresSchemaDump` its `postgres_schema_dump`, `mysqlSchemaDump` its `mysql_schema_dump`, and
 * `descriptionBlock`(`parseDescriptionDir`(dir)) is byte-identical to its `column_description_block`(dir), so C2 sees the
 * text C1 sees.
 *
 * The lock file (datasets.lock.json) is `{ _doc, datasets: { <id>: { source, artifacts: LockArtifact[] } } }`. Each
 * artifact has a `path` (relative to `<cache>/<id>/`, or to the caller's database root for `local`), a `kind`
 * and a `sha256` (null until pinned):
 *
 *   - `download`: fetched from `url` (GitHub raw at the AOE commit, Hugging Face `resolve/<revision>`, or Google
 *     Drive with `gdrive: true`, whose large-file confirm page is followed), or from Hugging Face's datasets-server rows
 *     API when it carries `hfRows` (BEAVER's questions ship only as parquet, which no stdlib reads; the rows are written
 *     one JSON object per line in row order, and the fetch refuses unless the repository's head is the pinned revision).
 *     `auth: 'hf'` sends HF_TOKEN, read by name. `archive: true` marks a zip whose members are listed as `extracted`
 *     entries; the zip is checked at fetch and not hashed again at load, its members are.
 *   - `extracted`: `member` of the archive `from`, written to `path` (with python3's zipfile, stdlib only).
 *   - `local`: a file the caller seeds with AOE's own script (FDABench's SQLite databases, which come from multi-GB
 *     archives this repository does not download). `tree: true` hashes a directory: sha256 over
 *     "<file name>\t<sha256>\n" for every top-level *.csv in name order, the files `column_description_block` reads.
 *
 * A fetch stages everything in `<cache>/.<id>.staging-<pid>`, refuses (deleting the stage) on any mismatch or unpinned
 * hash, and only then replaces `<cache>/<id>`. A download already in the cache that matches its pin is reused. `--pin`
 * fills null hashes (and byte sizes) only; it never overwrites a pinned hash.
 *
 * Task ids are `<dataset>-<question_id as AOE renders it>`: Python's str() of the dataset's question_id, or `q` and the
 * first 12 hex digits of sha1(question) when it is null, exactly as AOE's gym/tasks.py `build_records` builds its
 * `task_id`. AOE prefixes the same id with its own dataset name, so a C1 or AO row joins ours by swapping the prefix:
 *
 *   wwi-<id>            <-> wideworldimporters-<id>   (evaluation.json question_id, 1..41)
 *   bird-minidev-<id>   <-> bird-<id>                 (mini_dev_sqlite.json question_id, e.g. 1471)
 *   fdabench-lite-<id>  <-> fdabench-<id>             (FDABench-Lite task_id, e.g. FDA0002)
 *   beaver-dw-<id>      <-> beaverbench-<id>          (beaver-query row id)
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatasetId, Dialect, EvidenceCondition, OsqlDatabase, OsqlTask, SavedAnalysis, TableDescription } from './types.ts';

export const DATASET_IDS: readonly DatasetId[] = ['ci-slice', 'wwi', 'bird-minidev', 'fdabench-lite', 'beaver-dw'];

export const CI_SLICE_DIR = resolve(import.meta.dir, 'fixtures/ci-slice');
export const LOCK_PATH = resolve(import.meta.dir, 'datasets.lock.json');

/** WWI questions whose gold query is a near copy of a saved analysis in custom_analyses.json (preregistration). */
export const WWI_LEAKED_IDS: readonly number[] = [18, 25, 29, 30, 31, 32, 33, 34, 35, 39, 40];
export const WWI_LEAKED_TASK_IDS: ReadonlySet<string> = new Set(WWI_LEAKED_IDS.map(id => `wwi-${id}`));

export type DatasetErrorCode =
  | 'DATASET_HASH_MISMATCH'
  | 'DATASET_HASH_UNPINNED'
  | 'DATASET_NOT_FETCHED'
  | 'DATASET_DOWNLOAD_FAILED'
  | 'DATASET_ACCESS_MISSING'
  | 'DATASET_DSN_MISSING'
  | 'DATASET_INVALID'
  | 'DATASET_UNKNOWN';

/** A refusal with a stable code and the one step that clears it. Thrown before anything is written or cached. */
export class DatasetError extends Error {
  constructor(readonly code: DatasetErrorCode, readonly what: string, readonly fix: string) {
    super(`${code}: ${what}`);
    this.name = 'DatasetError';
  }
  render(): string {
    return `[ontology-sql] STOP ${this.code}: ${this.what}\n  fix: ${this.fix}`;
  }
}

export interface LoadOptions {
  /** Where derived files go (the CI slice's SQLite database). Created when missing. */
  workDir: string;
  /** Where `fetchDataset` put the downloaded artifacts. Not read for the CI slice. */
  cacheDir?: string;
  /** WWI: the read-only Postgres URL. BEAVER: the read-only MySQL URL. */
  dsn?: string;
  /** Defaults to with-evidence. */
  evidence?: EvidenceCondition;
  /** Read for HF_TOKEN by name only. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** The lock file; tests pass their own. */
  lockPath?: string;
  /**
   * FDABench-Lite only: the directory AOE's scripts/seed/seed_fdabench.py seeded (its `--dest`, by default AOE's
   * datasets/fdabench/), holding `<db_id>/<db_id>.sqlite` and, for BIRD-sourced databases, `<db_id>/database_description/`.
   * Every file read from it is pinned in the lock as a `local` artifact.
   */
  fdabenchDbRoot?: string;
}

export interface LoadedDataset {
  dataset: DatasetId;
  tasks: OsqlTask[];
  databases: OsqlDatabase[];
  /** Artifact name -> sha256 of every input the tasks and databases came from, for the receipt. */
  hashes: Record<string, string>;
}

export interface LockArtifact {
  path: string;
  kind: 'download' | 'extracted' | 'local';
  sha256: string | null;
  bytes?: number | null;
  url?: string;
  gdrive?: boolean;
  auth?: 'hf';
  hf?: { repo: string; file: string; revision: string };
  hfRows?: { dataset: string; split: string; revision: string };
  archive?: boolean;
  from?: string;
  member?: string;
  tree?: boolean;
}

export interface DatasetLockEntry {
  source: string;
  artifacts: LockArtifact[];
}

export interface DatasetLock {
  _doc?: string;
  datasets: Partial<Record<DatasetId, DatasetLockEntry>>;
}

export interface FetchOptions {
  cacheDir: string;
  /** Read for HF_TOKEN by name only. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Defaults to the global fetch; tests inject a stub. */
  fetchImpl?: typeof fetch;
  lockPath?: string;
  /** Record observed hashes for null lock entries instead of refusing. */
  pin?: boolean;
  /** FDABench-Lite: hash (or pin) the seeded databases under this root too. */
  fdabenchDbRoot?: string;
}

export interface FetchResult {
  dataset: DatasetId;
  dir: string;
  hashes: Record<string, string>;
  /** Lock paths whose hash this fetch recorded (--pin). */
  pinned: string[];
}

export function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** The `tree: true` hash: every top-level *.csv in name order, as "<name>\t<sha256>\n" lines, hashed. */
export function sha256CsvTree(dir: string): string {
  const lines = csvFiles(dir).map(name => `${name}\t${sha256File(join(dir, name))}\n`).join('');
  return createHash('sha256').update(lines).digest('hex');
}

const FETCH_HINT = 'run `bun eval/runner/ontology-sql/datasets.ts fetch --dataset <id> --cache <dir>` first';

function checkHash(actual: string, expected: string | null, label: string): string {
  if (expected === null) throw new DatasetError('DATASET_HASH_UNPINNED', `${label} has no pinned sha256 in datasets.lock.json; the file hashes to ${actual}`, 'check the artifact, then record the hash with `bun eval/runner/ontology-sql/datasets.ts fetch --dataset <id> --cache <dir> --pin` in a commit before the first counted cell');
  if (actual !== expected) throw new DatasetError('DATASET_HASH_MISMATCH', `${label} hashes to ${actual}, but datasets.lock.json pins ${expected}`, 'delete the cached file and fetch it again; if the upstream changed on purpose, the new hash goes in by a dated amendment to the preregistration');
  return actual;
}

/** Refuses unless `path` hashes to `expected`; a null `expected` is an unpinned lock entry. Returns the hash. */
export function verifySha256(path: string, expected: string | null, label: string): string {
  if (!existsSync(path)) throw new DatasetError('DATASET_NOT_FETCHED', `${label} is not at ${path}`, FETCH_HINT);
  return checkHash(sha256File(path), expected, label);
}

/** NVIDIA's `sqlite_schema_dump`: every non-internal CREATE TABLE in sqlite_master order, wrapped in BEGIN/COMMIT. */
export function sqliteSchemaDump(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL").all() as Array<{ sql: string }>;
    const body = rows.map(r => `${r.sql.trim().replace(/;+$/, '')};`).join('\n');
    return `BEGIN TRANSACTION;\n${body}\nCOMMIT;`;
  } finally {
    db.close();
  }
}

/**
 * The description block NVIDIA's `column_description_block` writes from BIRD's CSVs, built from parsed descriptions
 * in their insertion order (loaders insert tables in the order NVIDIA reads the CSV files). Empty when nothing is
 * described.
 */
export function descriptionBlock(descriptions: Record<string, TableDescription>): string {
  const sections = Object.entries(descriptions).flatMap(([table, d]) => {
    const lines = Object.entries(d.columns).filter(([, text]) => text).map(([column, text]) => `  ${column}: ${text}`);
    return lines.length ? [`Table ${table}:\n${lines.join('\n')}`] : [];
  });
  return sections.length ? `Column descriptions:\n${sections.join('\n')}` : '';
}

/** The BIRD no-evidence secondary run: every task's evidence removed; with-evidence returns the tasks unchanged. */
export function applyEvidenceCondition(tasks: readonly OsqlTask[], condition: EvidenceCondition): OsqlTask[] {
  return condition === 'with-evidence' ? [...tasks] : tasks.map(t => ({ ...t, evidence: null }));
}

/** The committed synthetic slice: builds `ci_wholesale.sqlite` from build.sql in `workDir` (rebuilt every call). */
export function loadCiSlice(workDir: string, fixtureDir = CI_SLICE_DIR): LoadedDataset {
  mkdirSync(workDir, { recursive: true });
  const files = { 'build.sql': join(fixtureDir, 'build.sql'), 'tasks.jsonl': join(fixtureDir, 'tasks.jsonl'), 'metadata.json': join(fixtureDir, 'metadata.json') };
  const dbPath = resolve(workDir, 'ci_wholesale.sqlite');
  rmSync(dbPath, { force: true });
  const db = new Database(dbPath, { create: true });
  try { db.exec(readFileSync(files['build.sql'], 'utf8')); } finally { db.close(); }
  const tasks = readFileSync(files['tasks.jsonl'], 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as OsqlTask);
  const metadata = JSON.parse(readFileSync(files['metadata.json'], 'utf8')) as { descriptions: Record<string, TableDescription>; analyses: SavedAnalysis[] };
  const dbIds = new Set(tasks.map(t => t.db_id));
  if (dbIds.size !== 1 || !dbIds.has('ci_wholesale')) throw new DatasetError('DATASET_INVALID', `the CI slice's tasks name databases ${[...dbIds].join(', ')}`, 'every CI-slice task runs on ci_wholesale');
  return {
    dataset: 'ci-slice',
    tasks,
    databases: [{ db_id: 'ci_wholesale', dialect: 'sqlite', dsn: dbPath, schema_ddl: sqliteSchemaDump(dbPath), descriptions: metadata.descriptions, analyses: metadata.analyses }],
    hashes: Object.fromEntries(Object.entries(files).map(([name, path]) => [`ci-slice/${name}`, sha256File(path)])),
  };
}

/** Load a dataset from the cache (or the committed CI slice), with its evidence condition applied. Never downloads. */
export async function loadDataset(id: DatasetId, options: LoadOptions): Promise<LoadedDataset> {
  const loaded = await loadRaw(id, options);
  return { ...loaded, tasks: applyEvidenceCondition(loaded.tasks, options.evidence ?? 'with-evidence') };
}

async function loadRaw(id: DatasetId, options: LoadOptions): Promise<LoadedDataset> {
  switch (id) {
    case 'ci-slice': return loadCiSlice(options.workDir);
    case 'wwi': return loadWwi(options);
    case 'bird-minidev': return loadBirdMiniDev(options);
    case 'fdabench-lite': return loadFdabenchLite(options);
    case 'beaver-dw': return loadBeaverDw(options);
    default: throw new DatasetError('DATASET_UNKNOWN', `no loader for ${id}`, `pass --dataset one of ${DATASET_IDS.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Python-compatible text helpers. AOE reads these files with Python, so whitespace, newlines and decoding follow its rules.

const PY_WS = '[\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const PY_LSTRIP = new RegExp(`^${PY_WS}+`);
const PY_RSTRIP = new RegExp(`${PY_WS}+$`);
/** Python's str.strip() with no argument (JS trim() differs: it strips U+FEFF and keeps U+001C..U+001F and U+0085). */
export const pyStrip = (s: string): string => s.replace(PY_LSTRIP, '').replace(PY_RSTRIP, '');

/** Python truthiness of a parsed JSON value: null, '', 0, false, [] and {} are falsy. */
const pyTruthy = (v: unknown): boolean => {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
};
const pyOr = (...values: unknown[]): unknown => values.find(pyTruthy) ?? values[values.length - 1];

/** Python's str() of a JSON scalar question id; anything whose str() JS cannot reproduce exactly refuses. */
function pyStr(v: unknown, label: string): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  throw new DatasetError('DATASET_INVALID', `${label} is ${JSON.stringify(v)}, whose Python str() this loader does not reproduce`, 'check the upstream file; the ids AOE joins on must be strings or integers');
}

/** AOE's task id suffix: str(question_id), or q + sha1(question)[:12] when the id is null (gym/tasks.py build_records). */
export function aoeQuestionId(raw: unknown, question: string, label: string): string {
  if (raw === null || raw === undefined) return `q${createHash('sha1').update(question, 'utf8').digest('hex').slice(0, 12)}`;
  return pyStr(raw, label);
}

/**
 * Python's errors="ignore" for UTF-8: drop every ill-formed byte sequence (Unicode table 3-7) and keep the rest, a real
 * U+FFFD included. Without `final`, a valid but incomplete sequence at the end is returned as `rest` for the next chunk.
 */
export function dropInvalidUtf8(bytes: Uint8Array, final = true): { clean: Uint8Array; rest: Uint8Array } {
  const out = new Uint8Array(bytes.length);
  let n = 0;
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) { out[n++] = b; i++; continue; }
    const len = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
    if (!len) { i++; continue; }
    const lo = b === 0xe0 ? 0xa0 : b === 0xf0 ? 0x90 : 0x80;
    const hi = b === 0xed ? 0x9f : b === 0xf4 ? 0x8f : 0xbf;
    let j = 1;
    while (j < len && i + j < bytes.length) {
      const c = bytes[i + j];
      if (c < (j === 1 ? lo : 0x80) || c > (j === 1 ? hi : 0xbf)) break;
      j++;
    }
    if (j === len) { out.set(bytes.subarray(i, i + len), n); n += len; i += len; continue; }
    if (i + j === bytes.length && !final) return { clean: out.subarray(0, n), rest: bytes.slice(i) };
    i += j;
  }
  return { clean: out.subarray(0, n), rest: new Uint8Array(0) };
}

/**
 * Python's text read: utf-8 (utf-8-sig with `bomStrip`), universal newlines unless `translate` is false (newline="").
 * `lossy` drops undecodable bytes (errors="ignore"); otherwise they refuse.
 */
function readPyText(path: string, { lossy = false, bomStrip = false, translate = true } = {}): string {
  const raw = readFileSync(path);
  const bytes = lossy ? dropInvalidUtf8(raw).clean : raw;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: !bomStrip }).decode(bytes);
  } catch {
    throw new DatasetError('DATASET_INVALID', `${path} is not valid UTF-8`, 'fetch the file again; AOE reads it as strict UTF-8');
  }
  return translate ? text.replace(/\r\n?/g, '\n') : text;
}

/** CPython's csv.reader (excel dialect, strict=False) over already-decoded text, rows as string arrays; empty lines skipped. */
export function parsePyCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let state: 'record' | 'field' | 'in' | 'quoted' | 'quote' = 'record';
  const save = () => { row.push(field); field = ''; };
  const end = () => { rows.push(row); row = []; state = 'record'; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const nl = c === '\n' || c === '\r';
    if (nl && c === '\r' && text[i + 1] === '\n' && state !== 'quoted') i++;
    switch (state) {
      case 'record':
        if (nl) break;
        state = 'field';
      // falls through
      case 'field':
        if (nl) { save(); end(); } else if (c === '"') state = 'quoted'; else if (c === ',') save(); else { field += c; state = 'in'; }
        break;
      case 'in':
        if (nl) { save(); end(); } else if (c === ',') { save(); state = 'field'; } else field += c;
        break;
      case 'quoted':
        if (c === '"') state = 'quote'; else field += c;
        break;
      case 'quote':
        if (c === '"') { field += '"'; state = 'quoted'; } else if (c === ',') { save(); state = 'field'; } else if (nl) { save(); end(); } else { field += c; state = 'in'; }
        break;
    }
  }
  if (state !== 'record') { save(); rows.push(row); }
  return rows;
}

const csvFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.csv')).map(e => e.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * BIRD's database_description/*.csv parsed exactly as AOE's `column_description_block` reads them (utf-8-sig, errors
 * ignored, csv.DictReader, a description equal to the column name dropped, rows with neither description nor value
 * skipped), tables inserted in Python's sorted(glob("*.csv")) order and keyed by file stem. Refuses on a duplicate
 * column or an integer-like name, which a Record would collapse or reorder.
 */
export function parseDescriptionDir(dir: string): Record<string, TableDescription> {
  const out: Record<string, TableDescription> = {};
  if (!existsSync(dir)) return out;
  for (const name of csvFiles(dir)) {
    const [header, ...rows] = parsePyCsv(readPyText(join(dir, name), { lossy: true, bomStrip: true, translate: false }));
    if (!header) continue;
    const col = (row: string[], key: string) => { const i = header.lastIndexOf(key); return i >= 0 ? row[i] ?? '' : ''; };
    const columns: Record<string, string> = {};
    for (const row of rows) {
      const column = pyStrip(col(row, 'original_column_name'));
      let desc = pyStrip(col(row, 'column_description'));
      const value = pyStrip(col(row, 'value_description'));
      if (!column) continue;
      if (desc.toLowerCase() === column.toLowerCase()) desc = '';
      if (!desc && !value) continue;
      if (column in columns || /^(0|[1-9]\d*)$/.test(column)) throw new DatasetError('DATASET_INVALID', `${join(dir, name)} describes column ${column} in a way a keyed record cannot keep in order`, 'report it; the description block would no longer match AOE byte for byte');
      columns[column] = [desc, value].filter(Boolean).join('; ');
    }
    const table = name.slice(0, -'.csv'.length);
    if (/^(0|[1-9]\d*)$/.test(table)) throw new DatasetError('DATASET_INVALID', `${join(dir, name)} is an integer-like table name`, 'report it; a keyed record would reorder it');
    if (Object.keys(columns).length) out[table] = { columns };
  }
  return out;
}

/** AOE's `postgres_schema_dump`: sorted *.sql files, "-- <name>\n<stripped text>", joined by blank lines. */
export function postgresSchemaDump(files: Array<{ name: string; path: string }>): string {
  return [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(f => `-- ${f.name}\n${pyStrip(readPyText(f.path))}`).join('\n\n');
}

/** AOE's `mysql_schema_dump`: the CREATE TABLE statements of a mysqldump file, streamed line by line. */
export async function mysqlSchemaDump(dumpPath: string): Promise<string> {
  if (!existsSync(dumpPath)) throw new DatasetError('DATASET_NOT_FETCHED', `no MySQL dump at ${dumpPath}`, FETCH_HINT);
  const statements: string[] = [];
  let current: string[] = [];
  const onLine = (line: string) => {
    if (!current.length && line.replace(PY_LSTRIP, '').toUpperCase().startsWith('CREATE TABLE')) current = [line];
    else if (current.length) current.push(line);
    else return;
    if (current[current.length - 1].replace(PY_RSTRIP, '').endsWith(';')) { statements.push(current.join('\n')); current = []; }
  };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let carry: Uint8Array = new Uint8Array(0);
  const decode = (chunk: Uint8Array, final: boolean) => {
    const { clean, rest } = dropInvalidUtf8(carry.length ? Buffer.concat([carry, chunk]) : chunk, final);
    carry = rest;
    return decoder.decode(clean, { stream: !final });
  };
  let pending = '';
  const feed = (text: string, final: boolean) => {
    pending += text;
    const cut = !final && pending.endsWith('\r') ? pending.length - 1 : pending.length;
    const lines = pending.slice(0, cut).replace(/\r\n?/g, '\n').split('\n');
    const last = lines.pop()!;
    for (const line of lines) onLine(line);
    pending = last + pending.slice(cut);
    if (final && pending) onLine(pending);
  };
  for await (const chunk of Bun.file(dumpPath).stream()) feed(decode(chunk, false), false);
  feed(decode(new Uint8Array(0), true), true);
  if (!statements.length) throw new DatasetError('DATASET_INVALID', `no CREATE TABLE statements found in ${dumpPath}`, 'fetch the dump again');
  return `BEGIN TRANSACTION;\n${statements.join('\n\n')}\nCOMMIT;`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The lock file and the fetch step.

export function readLock(lockPath = LOCK_PATH): DatasetLock {
  if (!existsSync(lockPath)) throw new DatasetError('DATASET_UNKNOWN', `no lock file at ${lockPath}`, 'restore eval/runner/ontology-sql/datasets.lock.json from git');
  return JSON.parse(readFileSync(lockPath, 'utf8')) as DatasetLock;
}

function lockEntry(lock: DatasetLock, id: DatasetId): DatasetLockEntry {
  const entry = lock.datasets[id];
  if (!entry) throw new DatasetError('DATASET_UNKNOWN', `datasets.lock.json has no entry for ${id}`, `pass --dataset one of ${Object.keys(lock.datasets).join(', ')}`);
  return entry;
}

const needsHf = (entry: DatasetLockEntry) => entry.artifacts.some(a => a.auth === 'hf');

function requireHfToken(id: DatasetId, entry: DatasetLockEntry, env: Record<string, string | undefined>): string | undefined {
  if (!needsHf(entry)) return undefined;
  const token = env.HF_TOKEN;
  if (!token) throw new DatasetError('DATASET_ACCESS_MISSING', `${id} needs HF_TOKEN for a Hugging Face account that accepted the dataset authors' access condition, and none is set`, 'set HF_TOKEN for an account with access, or report the dataset as left out');
  return token;
}

const hashKey = (id: DatasetId, a: LockArtifact) => (a.kind === 'local' ? `${id}/db/${a.path}` : `${id}/${a.path}`);

async function streamToFile(res: Response, target: string): Promise<void> {
  mkdirSync(dirname(target), { recursive: true });
  const fd = openSync(target, 'w');
  try {
    if (res.body) for await (const chunk of res.body) writeSync(fd, chunk);
  } finally {
    closeSync(fd);
  }
}

async function httpGet(fetchImpl: typeof fetch, url: string, label: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetchImpl(url, { headers, redirect: 'follow' });
  } catch (err) {
    throw new DatasetError('DATASET_DOWNLOAD_FAILED', `${label}: ${url} failed (${(err as Error).message})`, 'check the network and run the fetch again');
  }
  if ((res.status === 401 || res.status === 403) && token !== undefined) throw new DatasetError('DATASET_ACCESS_MISSING', `${label}: ${url} answered ${res.status}`, 'accept the dataset authors\' condition on Hugging Face with the HF_TOKEN account, or report the dataset as left out');
  if (!res.ok) throw new DatasetError('DATASET_DOWNLOAD_FAILED', `${label}: ${url} answered HTTP ${res.status}`, 'check the URL in datasets.lock.json and run the fetch again');
  return res;
}

/** Google Drive answers a large file with an HTML confirm page; follow its form once, and refuse a quota page. */
async function gdriveGet(fetchImpl: typeof fetch, url: string, label: string): Promise<Response> {
  const res = await httpGet(fetchImpl, url, label);
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) return res;
  const html = await res.text();
  const action = /<form[^>]*action="([^"]+)"/i.exec(html)?.[1];
  if (!action) throw new DatasetError('DATASET_DOWNLOAD_FAILED', `${label}: Google Drive returned an HTML page without a download form (often 'Quota exceeded')`, 'retry later');
  const next = new URL(action.replaceAll('&amp;', '&'), url);
  for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)) next.searchParams.set(m[1], m[2]);
  const second = await httpGet(fetchImpl, next.toString(), label);
  if ((second.headers.get('content-type') ?? '').includes('text/html')) throw new DatasetError('DATASET_DOWNLOAD_FAILED', `${label}: Google Drive returned HTML after the confirm step (often 'Quota exceeded')`, 'retry later');
  return second;
}

/** BEAVER's questions through Hugging Face's datasets-server rows API, after checking the repository is at the pin. */
async function fetchHfRows(fetchImpl: typeof fetch, a: LockArtifact, target: string, token: string | undefined): Promise<void> {
  const spec = a.hfRows!;
  const label = a.path;
  const info = await (await httpGet(fetchImpl, `https://huggingface.co/api/datasets/${spec.dataset}`, label, token)).json() as { sha?: string };
  if (info.sha !== spec.revision) throw new DatasetError('DATASET_HASH_MISMATCH', `${spec.dataset} is at revision ${info.sha}, but datasets.lock.json pins ${spec.revision}; the rows API serves only the newest revision`, 'a new revision goes in by a dated amendment to the preregistration, with its rows hash');
  const ds = encodeURIComponent(spec.dataset);
  const splits = await (await httpGet(fetchImpl, `https://datasets-server.huggingface.co/splits?dataset=${ds}`, label, token)).json() as { splits?: Array<{ config: string; split: string }> };
  const config = splits.splits?.find(s => s.split === spec.split)?.config;
  if (!config) throw new DatasetError('DATASET_INVALID', `${spec.dataset} has no split ${spec.split}`, 'check the hfRows split in datasets.lock.json');
  const lines: string[] = [];
  for (let offset = 0, total = Infinity; offset < total; offset += 100) {
    const page = await (await httpGet(fetchImpl, `https://datasets-server.huggingface.co/rows?dataset=${ds}&config=${encodeURIComponent(config)}&split=${encodeURIComponent(spec.split)}&offset=${offset}&length=100`, label, token)).json() as { num_rows_total: number; rows: Array<{ row_idx: number; row: unknown; truncated_cells?: string[] }> };
    total = page.num_rows_total;
    for (const [i, r] of page.rows.entries()) {
      if (r.row_idx !== offset + i) throw new DatasetError('DATASET_INVALID', `${spec.dataset} rows came back out of order at ${offset + i}`, 'run the fetch again');
      if (r.truncated_cells?.length) throw new DatasetError('DATASET_INVALID', `${spec.dataset} row ${r.row_idx} has truncated cells ${r.truncated_cells.join(', ')}`, 'report it; truncated rows cannot be scored');
      lines.push(JSON.stringify(r.row));
    }
    if (!page.rows.length) break;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, lines.map(l => l + '\n').join(''));
}

/** Extract archive members with python3's stdlib zipfile (no new dependency). */
function extractMembers(zipPath: string, members: Array<[string, string]>, label: string): void {
  const script = 'import json,os,shutil,sys,zipfile\nspec=json.load(sys.stdin)\nwith zipfile.ZipFile(spec["zip"]) as z:\n  for m,t in spec["members"]:\n    os.makedirs(os.path.dirname(t),exist_ok=True)\n    with z.open(m) as s, open(t,"wb") as d: shutil.copyfileobj(s,d,1<<20)\n';
  const proc = Bun.spawnSync(['python3', '-c', script], { stdin: Buffer.from(JSON.stringify({ zip: zipPath, members })), stderr: 'pipe', stdout: 'pipe' });
  if (proc.exitCode !== 0) throw new DatasetError('DATASET_INVALID', `extracting ${label} failed: ${proc.stderr.toString().trim().split('\n').pop()}`, 'check the member names in datasets.lock.json against the archive');
}

function artifactHash(a: LockArtifact, abs: string): string {
  if (a.tree) {
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new DatasetError('DATASET_NOT_FETCHED', `${a.path} is not a directory at ${abs}`, 'seed it with AOE\'s seed script');
    return sha256CsvTree(abs);
  }
  if (!existsSync(abs)) throw new DatasetError('DATASET_NOT_FETCHED', `${a.path} is not at ${abs}`, a.kind === 'local' ? 'seed it with AOE\'s seed script and pass its directory' : FETCH_HINT);
  return sha256File(abs);
}

/**
 * Download (or reuse), check and stage one dataset's artifacts, then move them into `<cacheDir>/<id>`. Every refusal
 * deletes the stage, so a mismatch or an unpinned hash leaves the cache as it was.
 */
export async function fetchDataset(id: DatasetId, options: FetchOptions): Promise<FetchResult> {
  if (id === 'ci-slice') throw new DatasetError('DATASET_UNKNOWN', 'the CI slice is committed; there is nothing to fetch', 'load it with loadCiSlice');
  const lockPath = options.lockPath ?? LOCK_PATH;
  const lock = readLock(lockPath);
  const entry = lockEntry(lock, id);
  const env = options.env ?? process.env;
  const token = requireHfToken(id, entry, env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const cacheDir = resolve(options.cacheDir);
  const finalDir = join(cacheDir, id);
  const stage = join(cacheDir, `.${id}.staging-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  const observed = new Map<LockArtifact, { sha: string; bytes: number | null }>();
  const settle = (artifacts: LockArtifact[]) => {
    const wrong = artifacts.filter(a => a.sha256 !== null && observed.get(a)!.sha !== a.sha256);
    if (wrong.length) throw new DatasetError('DATASET_HASH_MISMATCH', wrong.map(a => `${a.path} hashes to ${observed.get(a)!.sha}, but datasets.lock.json pins ${a.sha256}`).join('; '), 'nothing was cached; if the upstream changed on purpose, the new hash goes in by a dated amendment to the preregistration');
    const unpinned = artifacts.filter(a => a.sha256 === null);
    if (unpinned.length && !options.pin) throw new DatasetError('DATASET_HASH_UNPINNED', unpinned.map(a => `${a.path} has no pinned sha256; observed ${observed.get(a)!.sha}`).join('; '), `check the artifacts, then rerun with --pin to record them (bun eval/runner/ontology-sql/datasets.ts fetch --dataset ${id} --cache <dir> --pin)`);
  };

  try {
    const downloads = entry.artifacts.filter(a => a.kind === 'download');
    for (const a of downloads) {
      const target = join(stage, a.path);
      const cached = join(finalDir, a.path);
      mkdirSync(dirname(target), { recursive: true });
      if (a.sha256 !== null && existsSync(cached) && sha256File(cached) === a.sha256) {
        linkSync(cached, target);
      } else if (a.hfRows) {
        await fetchHfRows(fetchImpl, a, target, token);
      } else {
        if (!a.url) throw new DatasetError('DATASET_INVALID', `${a.path} has neither url nor hfRows in datasets.lock.json`, 'fix the lock entry');
        const res = a.gdrive ? await gdriveGet(fetchImpl, a.url, a.path) : await httpGet(fetchImpl, a.url, a.path, a.auth === 'hf' ? token : undefined);
        await streamToFile(res, target);
      }
      observed.set(a, { sha: sha256File(target), bytes: statSync(target).size });
    }
    settle(downloads);

    const extracted = entry.artifacts.filter(a => a.kind === 'extracted');
    for (const from of new Set(extracted.map(a => a.from!))) {
      const group = extracted.filter(a => a.from === from);
      extractMembers(join(stage, from), group.map(a => [a.member!, join(stage, a.path)]), from);
      for (const a of group) observed.set(a, { sha: sha256File(join(stage, a.path)), bytes: statSync(join(stage, a.path)).size });
    }
    settle(extracted);

    const locals = options.fdabenchDbRoot ? entry.artifacts.filter(a => a.kind === 'local') : [];
    for (const a of locals) {
      const abs = join(resolve(options.fdabenchDbRoot!), a.path);
      observed.set(a, { sha: artifactHash(a, abs), bytes: a.tree ? null : statSync(abs).size });
    }
    settle(locals);

    const pinned: string[] = [];
    for (const [a, o] of observed) {
      if (a.sha256 !== null) continue;
      a.sha256 = o.sha;
      if (o.bytes !== null) a.bytes = o.bytes;
      pinned.push(a.path);
    }
    if (pinned.length) writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');

    rmSync(finalDir, { recursive: true, force: true });
    renameSync(stage, finalDir);
    return { dataset: id, dir: finalDir, hashes: Object.fromEntries([...observed].map(([a, o]) => [hashKey(id, a), o.sha])), pinned };
  } catch (err) {
    rmSync(stage, { recursive: true, force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Loaders. Each verifies every artifact it reads against the lock before reading it.

interface Verified { entry: DatasetLockEntry; dir: string; hashes: Record<string, string>; path: (p: string) => string }

function verifyCached(id: DatasetId, options: LoadOptions): Verified {
  const entry = lockEntry(readLock(options.lockPath), id);
  if (!options.cacheDir) throw new DatasetError('DATASET_NOT_FETCHED', `no cacheDir given for ${id}`, FETCH_HINT);
  const dir = join(resolve(options.cacheDir), id);
  const hashes: Record<string, string> = {};
  for (const a of entry.artifacts) {
    if (a.kind === 'local') continue;
    if (a.archive) {
      if (a.sha256 === null) throw new DatasetError('DATASET_HASH_UNPINNED', `${a.path} has no pinned sha256 in datasets.lock.json`, 'fetch with --pin first');
      hashes[hashKey(id, a)] = a.sha256;
      continue;
    }
    hashes[hashKey(id, a)] = checkHash(artifactHash(a, join(dir, a.path)), a.sha256, `${id}/${a.path}`);
  }
  return { entry, dir, hashes, path: p => join(dir, p) };
}

function readJson<T>(path: string): T {
  return JSON.parse(readPyText(path)) as T;
}

interface AoeQuestion { question_id?: unknown; db_id: string; question: string; evidence?: string | null; SQL: string; difficulty?: string | null }

function toTask(dataset: DatasetId, q: AoeQuestion, dialect: Dialect): OsqlTask {
  const evidence = pyStrip(q.evidence ?? '');
  const task: OsqlTask = {
    id: `${dataset}-${aoeQuestionId(q.question_id, q.question, `${dataset} question_id`)}`,
    dataset,
    db_id: q.db_id,
    question: q.question,
    evidence: evidence || null,
    gold_sql: q.SQL,
    dialect,
  };
  if (q.difficulty) task.difficulty = q.difficulty;
  return task;
}

function uniqueIds(dataset: DatasetId, tasks: OsqlTask[]): void {
  const seen = new Set<string>();
  for (const t of tasks) {
    if (seen.has(t.id)) throw new DatasetError('DATASET_INVALID', `${dataset} has two questions with id ${t.id}`, 'check the upstream question file');
    seen.add(t.id);
  }
}

function requireDsn(id: DatasetId, options: LoadOptions, what: string): string {
  if (!options.dsn) throw new DatasetError('DATASET_DSN_MISSING', `${id} runs on ${what} and no dsn was given`, `seed the database with AOE's seed script and pass the read-only ${what} URL as dsn`);
  return options.dsn;
}

/** WWI: AOE's 41 questions on Postgres, its saved analyses, and the 11 leaked questions flagged. */
function loadWwi(options: LoadOptions): LoadedDataset {
  const dsn = requireDsn('wwi', options, 'Postgres');
  const v = verifyCached('wwi', options);
  const questions = readJson<AoeQuestion[]>(v.path('evaluation.json'));
  if (questions.length !== 41) throw new DatasetError('DATASET_INVALID', `wwi evaluation.json has ${questions.length} questions, not 41`, 'check the lock pins AOE\'s evaluation.json at 871bb92');
  const leaked = new Set(WWI_LEAKED_IDS.map(String));
  const ids = new Set(questions.map(q => String(q.question_id)));
  if (leaked.size !== 11 || ![...leaked].every(id => ids.has(id))) throw new DatasetError('DATASET_INVALID', `wwi leak list ${WWI_LEAKED_IDS.join(', ')} does not name 11 questions in evaluation.json`, 'the leak list is the preregistration\'s; check the question ids');
  const tasks = questions.map(q => ({ ...toTask('wwi', q, 'postgres'), leaked: leaked.has(String(q.question_id)) }));
  uniqueIds('wwi', tasks);
  const flagged = tasks.filter(t => t.leaked).map(t => t.id);
  if (flagged.length !== WWI_LEAKED_TASK_IDS.size || !flagged.every(id => WWI_LEAKED_TASK_IDS.has(id))) throw new DatasetError('DATASET_INVALID', `wwi leaked task ids ${flagged.join(', ')} differ from the ids stats.ts leaves out`, 'the analysis set drops WWI_LEAKED_TASK_IDS; keep the two in step');
  const dbIds = [...new Set(tasks.map(t => t.db_id))];
  if (dbIds.length !== 1) throw new DatasetError('DATASET_INVALID', `wwi questions name databases ${dbIds.join(', ')}`, 'every WWI question runs on one database');
  const analyses = readJson<SavedAnalysis[]>(v.path('custom_analyses.json')).map(a => ({ name: a.name, description: a.description, sql: a.sql }));
  const ddl = v.entry.artifacts.filter(a => a.path.startsWith('ddl/') && a.path.endsWith('.sql')).map(a => ({ name: a.path.slice('ddl/'.length), path: v.path(a.path) }));
  return {
    dataset: 'wwi',
    tasks,
    databases: [{ db_id: dbIds[0], dialect: 'postgres', dsn, schema_ddl: postgresSchemaDump(ddl), descriptions: {}, analyses }],
    hashes: v.hashes,
  };
}

/** BIRD Mini-Dev (2025-07-04 package): mini_dev_sqlite.json and the 11 SQLite databases with their descriptions. */
function loadBirdMiniDev(options: LoadOptions): LoadedDataset {
  const v = verifyCached('bird-minidev', options);
  const questions = readJson<AoeQuestion[]>(v.path('evaluation.json'));
  if (questions.length !== 500) throw new DatasetError('DATASET_INVALID', `bird-minidev has ${questions.length} questions, not 500`, 'check the lock pins the 2025-07-04 package');
  const tasks = questions.map(q => toTask('bird-minidev', q, 'sqlite'));
  uniqueIds('bird-minidev', tasks);
  const dbIds = v.entry.artifacts.filter(a => a.kind === 'extracted' && a.path.endsWith('.sqlite')).map(a => a.path.split('/')[1]).sort();
  const missing = [...new Set(tasks.map(t => t.db_id))].filter(id => !dbIds.includes(id));
  if (missing.length) throw new DatasetError('DATASET_INVALID', `bird-minidev questions name databases with no SQLite file: ${missing.join(', ')}`, 'check the lock lists every database');
  const databases = dbIds.map(dbId => {
    const dbPath = v.path(`dev/${dbId}/${dbId}.sqlite`);
    return { db_id: dbId, dialect: 'sqlite' as const, dsn: resolve(dbPath), schema_ddl: sqliteSchemaDump(dbPath), descriptions: parseDescriptionDir(v.path(`dev/${dbId}/database_description`)), analyses: [] };
  });
  return { dataset: 'bird-minidev', tasks, databases, hashes: v.hashes };
}

const FDA_SPLITS = ['report', 'single', 'multiple'] as const;
const SQL_START = /^\s*(with|select)\b/i;

/** AOE seed_fdabench.py's _extract_sql_from_task: the first gold subtask with a real SQL query and a question. */
function fdaSqlOf(task: Record<string, unknown>): { question: string; sql: string } | null {
  for (let raw of (pyOr(task.gold_subtasks, []) as unknown[])) {
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { continue; } }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const sub = raw as Record<string, unknown>;
    const sql = sub.expected_SQL;
    if (!pyTruthy(sql) || typeof sql !== 'string' || !SQL_START.test(sql)) continue;
    let inp = pyOr(sub.input, {}) as unknown;
    if (!inp || typeof inp !== 'object' || Array.isArray(inp)) inp = {};
    const question = pyOr((inp as Record<string, unknown>).natural_language_query, task.query, '');
    if (typeof question !== 'string' || !pyStrip(question)) continue;
    return { question: pyStrip(question), sql: pyStrip(sql) };
  }
  return null;
}

/** AOE seed_fdabench.py's task list and conversion: three JSONLs, first task_id wins, skip rules, evaluation rows. */
export function fdabenchRows(jsonl: Record<(typeof FDA_SPLITS)[number], string>): Array<AoeQuestion & { database_type: string }> {
  const tasks: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const split of FDA_SPLITS) {
    for (const [i, rawLine] of jsonl[split].split('\n').entries()) {
      const line = pyStrip(rawLine);
      if (!line) continue;
      let task: unknown;
      try { task = JSON.parse(line); } catch (err) { throw new DatasetError('DATASET_INVALID', `fdabench ${split} line ${i + 1} is not JSON (${(err as Error).message})`, 'fetch again'); }
      if (!task || typeof task !== 'object' || Array.isArray(task)) throw new DatasetError('DATASET_INVALID', `fdabench ${split} line ${i + 1} is not an object`, 'fetch again');
      const t = task as Record<string, unknown>;
      const id = pyTruthy(t.task_id) ? pyStr(t.task_id, 'fdabench task_id') : '';
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      tasks.push(t);
    }
  }
  const rows: Array<AoeQuestion & { database_type: string }> = [];
  for (const t of tasks) {
    const dbType = pyStrip(String(pyOr(t.database_type, ''))).toLowerCase();
    if (dbType === 'dabstep') continue;
    if (dbType === 'spider2-lite' && !String(pyOr(t.instance_id, '')).startsWith('local')) continue;
    const got = fdaSqlOf(t);
    if (!got) continue;
    const dbId = t.db === undefined ? '' : pyStr(t.db, 'fdabench db');
    if (!dbId) continue;
    rows.push({ question_id: t.task_id === undefined ? '' : t.task_id, db_id: dbId, question: got.question, evidence: '', SQL: got.sql, difficulty: (pyOr(t.level, '') as string) || '', database_type: dbType });
  }
  return rows;
}

/** FDABench-Lite: AOE's 169 SQL tasks from the pinned JSONLs, on databases the caller seeded with AOE's script. */
function loadFdabenchLite(options: LoadOptions): LoadedDataset {
  const v = verifyCached('fdabench-lite', options);
  const rows = fdabenchRows(Object.fromEntries(FDA_SPLITS.map(s => [s, readPyText(v.path(`${s}.jsonl`))])) as Record<(typeof FDA_SPLITS)[number], string>);
  if (rows.length !== 169) throw new DatasetError('DATASET_INVALID', `fdabench-lite derives ${rows.length} SQL tasks, not 169`, 'check the lock pins the JSONLs at the registered revision');
  const tasks = rows.map(r => toTask('fdabench-lite', r, 'sqlite'));
  uniqueIds('fdabench-lite', tasks);
  if (!options.fdabenchDbRoot) throw new DatasetError('DATASET_NOT_FETCHED', 'fdabench-lite needs the databases AOE\'s seed_fdabench.py installs, and no fdabenchDbRoot was given', 'seed them with AOE\'s scripts/seed/seed_fdabench.py and pass its --dest directory as fdabenchDbRoot');
  const root = resolve(options.fdabenchDbRoot);
  const types = new Map(rows.map(r => [r.db_id, r.database_type]));
  const locals = v.entry.artifacts.filter(a => a.kind === 'local');
  const hashes = { ...v.hashes };
  const databases = [...types.keys()].sort().map(dbId => {
    const pinned = (p: string) => {
      const a = locals.find(x => x.path === p);
      if (!a) throw new DatasetError('DATASET_INVALID', `datasets.lock.json has no local entry for ${p}`, 'add it to the fdabench-lite lock entry');
      hashes[hashKey('fdabench-lite', a)] = checkHash(artifactHash(a, join(root, p)), a.sha256, `fdabench-lite/db/${p}`);
      return join(root, p);
    };
    const dbPath = pinned(`${dbId}/${dbId}.sqlite`);
    const descriptions = types.get(dbId) === 'bird' ? parseDescriptionDir(pinned(`${dbId}/database_description`)) : {};
    return { db_id: dbId, dialect: 'sqlite' as const, dsn: dbPath, schema_ddl: sqliteSchemaDump(dbPath), descriptions, analyses: [] };
  });
  return { dataset: 'fdabench-lite', tasks, databases, hashes };
}

/** AOE's sample: random.Random(seed).sample(rows, k) picks by index only, so python3 draws the indices from the count. */
export function pythonSampleIndices(n: number, k: number, seed: number): number[] {
  if (k <= 0 || k >= n) return [...Array(n).keys()];
  const proc = Bun.spawnSync(['python3', '-c', 'import json,random,sys\nn,k,s=map(int,sys.argv[1:4])\nprint(json.dumps(random.Random(s).sample(range(n),k)))', String(n), String(k), String(seed)], { stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) throw new DatasetError('DATASET_INVALID', `python3 could not draw the sample: ${proc.stderr.toString().trim()}`, 'install python3 (stdlib only)');
  return JSON.parse(proc.stdout.toString()) as number[];
}

/** AOE seed_beaverbench.py's evidence: domain_knowledge (a list or its JSON text), items stripped and joined by newlines. */
function beaverEvidence(raw: unknown): string {
  let items = raw;
  if (typeof raw === 'string') { try { items = JSON.parse(raw); } catch { items = []; } }
  if (raw === null || raw === undefined) items = [];
  if (!Array.isArray(items)) return '';
  return items.map(item => pyStrip(pyStr(item, 'beaver domain_knowledge item'))).filter(Boolean).join('\n');
}

/** BEAVER dw: AOE's 100-question seed-77 sample of beaver-query split dw, on the dw MySQL database. Needs HF_TOKEN. */
async function loadBeaverDw(options: LoadOptions): Promise<LoadedDataset> {
  const entry = lockEntry(readLock(options.lockPath), 'beaver-dw');
  requireHfToken('beaver-dw', entry, options.env ?? process.env);
  const dsn = requireDsn('beaver-dw', options, 'MySQL');
  const v = verifyCached('beaver-dw', options);
  const rowsFile = entry.artifacts.find(a => a.hfRows)!;
  const entries = readPyText(v.path(rowsFile.path)).split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
  const rows: AoeQuestion[] = entries.map(e => ({
    question_id: e.id,
    db_id: pyStrip(String(pyOr(e.db, 'dw'))) || 'dw',
    question: (pyOr(e.question, '') as string),
    evidence: beaverEvidence(e.domain_knowledge),
    SQL: (pyOr(e.sql, '') as string),
    difficulty: (pyOr(e.detailed_category, e.category, '') as string),
  }));
  const sample = pythonSampleIndices(rows.length, 100, 77).map(i => rows[i]);
  const tasks = sample.map(q => toTask('beaver-dw', q, 'mysql'));
  uniqueIds('beaver-dw', tasks);
  const dbIds = [...new Set(tasks.map(t => t.db_id))];
  if (dbIds.length !== 1 || dbIds[0] !== 'dw') throw new DatasetError('DATASET_INVALID', `beaver-dw sample names databases ${dbIds.join(', ')}`, 'the dw split runs on the dw database only');
  const dump = entry.artifacts.find(a => a.kind === 'extracted' && a.path.endsWith('dw.sql'))!;
  return {
    dataset: 'beaver-dw',
    tasks,
    databases: [{ db_id: 'dw', dialect: 'mysql', dsn, schema_ddl: await mysqlSchemaDump(v.path(dump.path)), descriptions: {}, analyses: [] }],
    hashes: v.hashes,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// CLI: bun eval/runner/ontology-sql/datasets.ts fetch --dataset <id> --cache <dir> [--pin] [--fdabench-db-root <dir>]

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const id = flag('--dataset') as DatasetId | undefined;
  const cache = flag('--cache');
  if (!['fetch', 'tasks'].includes(argv[0] ?? '') || !id || !cache || !DATASET_IDS.includes(id) || (argv[0] === 'tasks' && !flag('--out'))) {
    console.error(`usage: bun eval/runner/ontology-sql/datasets.ts fetch --dataset <${DATASET_IDS.join('|')}> --cache <dir> [--pin] [--fdabench-db-root <dir>]`);
    console.error(`       bun eval/runner/ontology-sql/datasets.ts tasks --dataset <id> --cache <dir> --out <tasks.jsonl> [--dsn <url>] [--fdabench-db-root <dir>]   (the ids stats.ts manifest reads)`);
    process.exit(2);
  }
  try {
    if (argv[0] === 'tasks') {
      const loaded = await loadDataset(id, { workDir: cache, cacheDir: cache, dsn: flag('--dsn'), fdabenchDbRoot: flag('--fdabench-db-root') });
      writeFileSync(flag('--out')!, loaded.tasks.map(t => JSON.stringify({ id: t.id, dataset: t.dataset })).join('\n') + '\n');
      console.log(`[ontology-sql] wrote ${loaded.tasks.length} ${id} task ids to ${flag('--out')}`);
      process.exit(0);
    }
    const result = await fetchDataset(id, { cacheDir: cache, pin: argv.includes('--pin'), fdabenchDbRoot: flag('--fdabench-db-root') });
    for (const [name, sha] of Object.entries(result.hashes)) console.log(`${sha}  ${name}`);
    console.log(`[ontology-sql] fetched ${id} into ${result.dir}${result.pinned.length ? `; pinned ${result.pinned.length} new hash(es) in datasets.lock.json` : ''}`);
  } catch (err) {
    if (!(err instanceof DatasetError)) throw err;
    console.error(err.render());
    process.exit(1);
  }
}
