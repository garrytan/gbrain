/**
 * The import destination on disk: one SQLite file that holds the copied rows as they are now, not a log of what happened
 * to them. A change and the stream position it moves to commit together, so a killed import resumes at an exact point.
 * `deleted` keeps a hash of each deleted key, so a comparison can tell a row that came back from one that was never copied.
 *
 * A sealed bundle holds no text of a row that was deleted or changed. `secure_delete` overwrites most of it at once, but
 * SQLite can leave a copy in the unused part of a page when it moves rows between pages, and the progress of the copy names
 * keys. So `complete` drops that progress, and `seal` rewrites the file from its live rows. That takes up to the bundle's size again
 * in the temporary directory, and once more beside the bundle; `seal` checks for both before it starts.
 */
import { Database } from 'bun:sqlite';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, statfsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  decodeKey, describeKey, encodeKey, hashKey, ImportError,
  type CopiedRange, type CopyProgress, type ImportDestination, type ImportEnd, type ImportOp, type ImportPlan, type ImportRelation, type ImportState, type RowValues,
} from './import-destination.ts';

export const BUNDLE_VERSION = 2;
const PAGE_ROWS = 500;

export interface BundleRow { key: string[]; keyBytes: Buffer; values: (string | null)[] }

const freeBytesIn = (dir: string): number => { const { bavail, bsize } = statfsSync(dir); return bavail * bsize; };
/** Where SQLite puts temporary files: the first of these that is a directory it can write to. */
const sqliteTemporaryDirectory = (): string => [process.env.SQLITE_TMPDIR, process.env.TMPDIR, '/var/tmp', '/usr/tmp', '/tmp'].find(dir => {
  try { accessSync(dir!, constants.W_OK | constants.X_OK); return statSync(dir!).isDirectory(); } catch { return false; /* silent-read-ok: SQLite passes over it too */ }
}) ?? '.';

export class ImportBundle implements ImportDestination {
  private readonly ids = new Map<string, number>();
  private readonly relations = new Map<string, ImportRelation>();

  private constructor(private readonly db: Database, private readonly path: string) { this.loadRelations(); }

  /** Opens the bundle file, creating an empty one. One process at a time: the file stays locked until `close`. */
  static open(path: string): ImportBundle {
    if (existsSync(path) && !lstatSync(path).isFile()) throw new ImportError('bundle_invalid', `${path} is not a regular file`);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new Database(path, { create: true });
    try {
      chmodSync(path, 0o600);
      db.run('PRAGMA locking_mode = EXCLUSIVE');
      // The rollback journal holds what a transaction overwrites, deleted rows included, and under an exclusive lock SQLite
      // keeps the file. TRUNCATE empties it at every commit, and FULL syncs that: the source forgets a change only after
      // this commit, so the commit must survive a power loss.
      db.run('PRAGMA journal_mode = TRUNCATE');
      db.run('PRAGMA synchronous = FULL');
      db.run('PRAGMA secure_delete = ON');
      db.transaction(() => {
        const { user_version: version } = db.query('PRAGMA user_version').get() as { user_version: number };
        if (version === BUNDLE_VERSION) return;
        if (version !== 0 || db.query('SELECT 1 FROM sqlite_master').get()) throw new ImportError('bundle_invalid', `${path} is not a version ${BUNDLE_VERSION} import bundle`);
        db.run('CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.run('CREATE TABLE relations (id INTEGER PRIMARY KEY, relation TEXT NOT NULL UNIQUE, columns TEXT NOT NULL, key TEXT NOT NULL)');
        db.run('CREATE TABLE ranges (relation INTEGER NOT NULL, n INTEGER NOT NULL, through TEXT, snapshot TEXT NOT NULL, PRIMARY KEY (relation, n)) WITHOUT ROWID');
        db.run('CREATE TABLE rereads (relation INTEGER NOT NULL, key TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (relation, key)) WITHOUT ROWID');
        db.run('CREATE TABLE rows (relation INTEGER NOT NULL, key BLOB NOT NULL, row TEXT NOT NULL, PRIMARY KEY (relation, key))');
        db.run('CREATE TABLE deleted (relation INTEGER NOT NULL, key_sha256 BLOB NOT NULL, PRIMARY KEY (relation, key_sha256)) WITHOUT ROWID');
        db.run(`PRAGMA user_version = ${BUNDLE_VERSION}`);
      }).immediate();
      return new ImportBundle(db, path);
    } catch (error) {
      db.close();
      const code = (error as { code?: string }).code ?? '';
      if (code.startsWith('SQLITE_BUSY')) throw new ImportError('bundle_in_use', `another process has ${path} open`);
      if (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT')) throw new ImportError('bundle_invalid', `${path} is not a readable import bundle`);
      throw error;
    }
  }

  close(): void { this.db.close(); }

  async state(): Promise<ImportState | null> {
    const phase = this.meta('phase') as ImportState['phase'] | null;
    if (!phase) return null;
    const progress = new Map<string, { ranges: CopiedRange[]; rereads: { key: string[]; snapshot: string }[] }>();
    for (const r of this.db.query('SELECT r.relation, g.through, g.snapshot FROM ranges g JOIN relations r ON r.id = g.relation ORDER BY g.relation, g.n').all() as { relation: string; through: string | null; snapshot: string }[]) {
      const entry = progress.get(r.relation) ?? { ranges: [], rereads: [] };
      entry.ranges.push({ through: r.through === null ? null : JSON.parse(r.through) as string[], snapshot: r.snapshot });
      progress.set(r.relation, entry);
    }
    for (const r of this.db.query('SELECT r.relation, w.key, w.snapshot FROM rereads w JOIN relations r ON r.id = w.relation').all() as { relation: string; key: string; snapshot: string }[]) {
      progress.get(r.relation)!.rereads.push({ key: JSON.parse(r.key) as string[], snapshot: r.snapshot });
    }
    return {
      phase, sealed: this.sealed, cursor: this.meta('cursor') ?? '0/0', progress: progress satisfies Map<string, CopyProgress>,
      plan: { ...JSON.parse(this.meta('plan')!) as Omit<ImportPlan, 'relations'>, relations: [...this.relations.values()] },
    };
  }

  async begin(plan: ImportPlan): Promise<void> {
    this.db.transaction(() => {
      if (this.meta('phase')) throw new ImportError('bundle_invalid', 'the bundle already holds an import');
      const { relations, ...rest } = plan;
      this.setMeta('plan', JSON.stringify(rest));
      this.setMeta('phase', 'starting');
      const insert = this.db.query('INSERT INTO relations (relation, columns, key) VALUES (?, ?, ?)');
      for (const r of relations) insert.run(r.relation, JSON.stringify(r.columns), JSON.stringify(r.key));
    })();
    this.loadRelations();
  }

  async opened(cursor: string): Promise<void> {
    this.db.transaction(() => { this.setMeta('cursor', cursor); this.setMeta('phase', 'open'); })();
  }

  async writeBase(relation: string, rows: readonly { key: readonly string[]; values: RowValues }[], range: CopiedRange): Promise<void> {
    const id = this.id(relation);
    this.db.transaction(() => {
      for (const row of rows) this.insert(id, relation, row.key, row.values);
      const last = this.db.query('SELECT n, snapshot FROM ranges WHERE relation = ? ORDER BY n DESC LIMIT 1').get(id) as { n: number; snapshot: string } | null;
      const n = !last ? 0 : last.snapshot === range.snapshot ? last.n : last.n + 1;
      this.db.query('INSERT INTO ranges VALUES (?, ?, ?, ?) ON CONFLICT (relation, n) DO UPDATE SET through = excluded.through')
        .run(id, n, range.through === null ? null : JSON.stringify(range.through), range.snapshot);
    })();
  }

  async apply(ops: readonly ImportOp[], cursor: string): Promise<void> {
    this.db.transaction(() => {
      for (const op of ops) this.applyOp(op);
      this.setMeta('cursor', cursor);
    })();
  }

  async complete(end: ImportEnd): Promise<void> {
    this.db.transaction(() => {
      this.setMeta('end', JSON.stringify(end));
      this.setMeta('phase', 'complete');
      this.db.run('DELETE FROM ranges');
      this.db.run('DELETE FROM rereads');
    })();
  }

  async seal(freeBytes: (dir: string) => number = freeBytesIn): Promise<void> {
    if (this.meta('phase') !== 'complete') throw new ImportError('bundle_invalid', 'the bundle holds no complete import');
    if (this.sealed) return;
    this.checkSpace(freeBytes);
    this.db.run('VACUUM');
    this.setMeta('sealed', '1');
  }

  /** The rewrite puts the new file in SQLite's temporary directory, and every old page in use in the journal beside the bundle. */
  private checkSpace(freeBytes: (dir: string) => number): void {
    const { pages, free, size } = this.db.query('SELECT page_count AS pages, freelist_count AS free, page_size AS size FROM pragma_page_count, pragma_freelist_count, pragma_page_size').get() as { pages: number; free: number; size: number };
    const [temporary, beside] = [sqliteTemporaryDirectory(), dirname(this.path)];
    const [rewritten, journal] = [(pages - free) * size, (pages - free + Math.ceil(free / (size / 4 - 2))) * (size + 8)];
    const needs = statSync(temporary).dev === statSync(beside).dev ? [{ dir: beside, bytes: rewritten + journal }] : [{ dir: temporary, bytes: rewritten }, { dir: beside, bytes: journal }];
    const short = needs.map(({ dir, bytes }) => ({ dir, bytes, missing: bytes - freeBytes(dir) })).filter(n => n.missing > 0);
    if (!short.length) return;
    throw new ImportError('disk_full', `every row is copied, but the last step rewrites the bundle and ${short.map(n => `needs ${n.bytes} bytes free in ${n.dir}, ${n.missing} more than there are`).join(', and ')}; free the space and finish again`);
  }

  get sealed(): boolean { return this.meta('sealed') !== null; }

  /** What the reader recorded last: sequence positions and counters the target must start above. */
  end(): ImportEnd | null { const text = this.meta('end'); return text ? JSON.parse(text) as ImportEnd : null; }

  /** The rows of a relation in key order. */
  *rows(relation: string): Generator<BundleRow> {
    const id = this.id(relation);
    // The first page includes its bound: a key that is one empty text has no bytes.
    for (let after = Buffer.alloc(0), from = '>='; ; from = '>') {
      const found = this.db.query(`SELECT key, row FROM rows WHERE relation = ? AND key ${from} ? ORDER BY key LIMIT ?`).all(id, after, PAGE_ROWS) as { key: Uint8Array; row: string }[];
      for (const r of found) yield { key: decodeKey(r.key), keyBytes: Buffer.from(r.key), values: JSON.parse(r.row) as (string | null)[] };
      if (found.length < PAGE_ROWS) return;
      after = Buffer.from(found[found.length - 1]!.key);
    }
  }

  /** Whether the source deleted this row while it was being copied, and never inserted it again. */
  wasDeleted(relation: string, key: readonly string[]): boolean {
    return this.db.query('SELECT 1 FROM deleted WHERE relation = ? AND key_sha256 = ?').get(this.id(relation), hashKey(encodeKey(key))) !== null;
  }

  private applyOp(op: ImportOp): void {
    const id = this.id(op.relation);
    if (op.kind === 'insert') return this.insert(id, op.relation, op.key, op.values);
    if (op.kind === 'delete') return this.remove(id, op.relation, op.key);
    if (op.kind === 'truncate') {
      const forget = this.db.query('INSERT OR IGNORE INTO deleted VALUES (?, ?)');
      const drop = this.db.query('DELETE FROM rows WHERE relation = ? AND key = ?');
      for (const { key } of this.db.query('SELECT key FROM rows WHERE relation = ?').all(id) as { key: Uint8Array }[]) {
        if (!op.affects(decodeKey(key))) continue;
        forget.run(id, hashKey(key));
        drop.run(id, key);
      }
      return;
    }
    if (op.kind === 'reread') {
      const bytes = encodeKey(op.key);
      const [from, to] = [Buffer.concat([bytes, Buffer.of(0)]), Buffer.concat([bytes, Buffer.of(1)])];
      const under = 'relation = ? AND (key = ? OR (key >= ? AND key < ?))';
      const forget = this.db.query('INSERT OR IGNORE INTO deleted VALUES (?, ?)');
      for (const { key } of this.db.query(`SELECT key FROM rows WHERE ${under}`).all(id, bytes, from, to) as { key: Uint8Array }[]) forget.run(id, hashKey(key));
      this.db.query(`DELETE FROM rows WHERE ${under}`).run(id, bytes, from, to);
      for (const row of op.rows) this.insert(id, op.relation, row.key, row.values);
      this.db.query('INSERT INTO rereads VALUES (?, ?, ?) ON CONFLICT (relation, key) DO UPDATE SET snapshot = excluded.snapshot').run(id, JSON.stringify(op.key), op.snapshot);
      return;
    }
    const oldKey = encodeKey(op.oldKey);
    const stored = this.db.query('SELECT row FROM rows WHERE relation = ? AND key = ?').get(id, oldKey) as { row: string } | null;
    if (!stored) throw this.outOfSequence('updates', op.relation, op.oldKey);
    let values = op.values;
    if (op.unchanged.length) {
      const before = JSON.parse(stored.row) as (string | null)[];
      const keep = new Set(op.unchanged);
      values = op.values.map((v, i) => keep.has(this.relations.get(op.relation)!.columns[i]!.name) ? before[i]! : v);
    }
    if (oldKey.equals(encodeKey(op.key))) {
      this.db.query('UPDATE rows SET row = ? WHERE relation = ? AND key = ?').run(JSON.stringify(values), id, oldKey);
    } else {
      this.remove(id, op.relation, op.oldKey);
      this.insert(id, op.relation, op.key, values);
    }
  }

  private insert(id: number, relation: string, key: readonly string[], values: RowValues): void {
    const bytes = encodeKey(key);
    const { changes } = this.db.query('INSERT INTO rows (relation, key, row) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(id, bytes, JSON.stringify(values));
    if (changes !== 1) throw this.outOfSequence('inserts', relation, key);
    this.db.query('DELETE FROM deleted WHERE relation = ? AND key_sha256 = ?').run(id, hashKey(bytes));
  }

  private remove(id: number, relation: string, key: readonly string[]): void {
    const bytes = encodeKey(key);
    if (this.db.query('DELETE FROM rows WHERE relation = ? AND key = ?').run(id, bytes).changes !== 1) throw this.outOfSequence('deletes', relation, key);
    this.db.query('INSERT OR IGNORE INTO deleted VALUES (?, ?)').run(id, hashKey(bytes));
  }

  private outOfSequence(verb: string, relation: string, key: readonly string[]): ImportError {
    return new ImportError('change_out_of_sequence', `a change ${verb} ${relation} key ${describeKey(this.relations.get(relation)!, key)}, which the bundle ${verb === 'inserts' ? 'already holds' : 'does not hold'}`);
  }

  private id(relation: string): number {
    const id = this.ids.get(relation);
    if (id === undefined) throw new ImportError('bundle_invalid', `the bundle has no relation ${relation}`);
    return id;
  }

  private loadRelations(): void {
    for (const r of this.db.query('SELECT id, relation, columns, key FROM relations ORDER BY id').all() as { id: number; relation: string; columns: string; key: string }[]) {
      this.ids.set(r.relation, r.id);
      this.relations.set(r.relation, { relation: r.relation, columns: JSON.parse(r.columns), key: JSON.parse(r.key) });
    }
  }

  private meta(name: string): string | null {
    return (this.db.query('SELECT value FROM meta WHERE name = ?').get(name) as { value: string } | null)?.value ?? null;
  }
  private setMeta(name: string, value: string): void {
    this.db.query('INSERT INTO meta VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value').run(name, value);
  }
}
