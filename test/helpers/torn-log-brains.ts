/**
 * The brains a power cut leaves, for the two files of pglite-repair-keeps-rows-14037: put together from copies of an open
 * data folder. Each file calls `createBase` before its tests and `removeBrains` after them.
 */
import { expect } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';

export const TIMEOUT = 180_000;
export const root = mkdtempSync(join(tmpdir(), 'repair-14037-'));
export const base = join(root, 'base.pglite');
let count = 0;
export const newDir = () => join(root, `brain-${++count}.pglite`);
const NOT_COPIED = ['.gbrain-lock', 'postmaster.pid', 'postmaster.opts'];
/** The files as they are now: what a kill or a power cut at this moment leaves. */
export const copyOpenDir = (from: string, to: string) => cpSync(from, to, { recursive: true, filter: path => !NOT_COPIED.includes(basename(path)) });
export const open = async (dir: string) => { const engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: dir }); return engine; };
export async function newBrain(): Promise<{ dir: string; engine: PGLiteEngine }> {
  const dir = newDir();
  cpSync(base, dir, { recursive: true });
  return { dir, engine: await open(dir) };
}
export const filePath = async (engine: PGLiteEngine, relation: string) =>
  (await engine.db.query<{ path: string }>('SELECT pg_relation_filepath($1::regclass) AS path', [relation])).rows[0]!.path;
export function tearLog(dir: string): void {
  const segments = readdirSync(join(dir, 'pg_wal')).filter(name => /^[0-9A-F]{24}$/.test(name));
  expect(segments.length).toBeGreaterThan(0);
  for (const name of segments) writeFileSync(join(dir, 'pg_wal', name), Buffer.alloc(statSync(join(dir, 'pg_wal', name)).size, 0xff));
}
export const filesOf = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort();
/** The files of `dir` that are not in `copy`, or differ there. */
export const differing = (dir: string, copy: string) => filesOf(dir).filter(name => !existsSync(join(copy, name)) || !readFileSync(join(copy, name)).equals(readFileSync(join(dir, name))));
/** What the last openRepaired printed. */
export let said = '';
export async function openRepaired(dir: string): Promise<PGLiteEngine> {
  const warn = console.warn, lines: string[] = [];
  console.warn = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { return await open(dir); }
  finally { console.warn = warn; said = lines.join('\n'); }
}
export const values = async (engine: PGLiteEngine) => Object.fromEntries((await engine.db.query<{ v: string; n: number }>(
  'SELECT v, count(*)::int AS n FROM (SELECT v FROM ledger OFFSET 0) t GROUP BY v')).rows.map(row => [row.v, row.n]));
export const LEDGER = `CREATE TABLE ledger (id int PRIMARY KEY, v text NOT NULL); INSERT INTO ledger SELECT g, 'saved' FROM generate_series(1, 2000) g`;

export async function createBase(): Promise<void> {
  const engine = await open(base);
  await engine.initSchema();
  await engine.disconnect();
}
export const removeBrains = () => rmSync(root, { recursive: true, force: true });
