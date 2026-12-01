/**
 * The copies a shadow replay runs on (docs/guides/shadow-replay.md). The piece seed (`runPieceSeed`) reads the primary
 * in short read-only pieces and hands each import call to `PieceFanOutTarget`, which writes the same rows to both
 * arms: the PGLite copy in its own PGLite transaction, and the Rust store inside that transaction, so a Rust refusal
 * rolls PGLite back and both arms hold the same rows after every call. No import runs inside a primary transaction.
 *
 * The SQL copy inserts each call with user triggers and foreign-key checks off (`session_replication_role =
 * replica`, transaction-local, so it ends with every transaction), splits the `page_projection_jobs` columns the
 * seed carries inside page rows back into their own table, then rebuilds the tsvector columns through only the
 * triggers that write them, and sets sequences with the graduation rule (`copySequences`: the primary's exact
 * position, raised to the copied column maximum).
 *
 * Two sidecar files make a stopped seed resumable by another process: `seeded-ids.part` (the stored ids, appended and
 * fsynced) and `replay-seed.json` (seed id, cut start, arm counts, the part file's committed length, written durably).
 * Both are saved before an import call returns, so the checkpoint that clears the call's intent never names unsaved
 * sidecars. This is process-kill safety with fsync ordering; no power-loss guarantee is claimed.
 */
import { closeSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { quoteIdent, tableColumns } from '../core/persistence/graduation-digest.ts';
import { copySequences } from '../core/persistence/graduation-copy.ts';
import type { SeedDigest, SeedEntry, SeedFollowResult, SeedImportResult, SeedIntervalDigest, SeedPlan, SeedRow } from '../core/rust-engine/store.ts';
import type { PieceTarget } from './seed-pieces.ts';
import { writeDurable } from './seed-progress.ts';
import { ReplayError } from './replay-errors.ts';

const PROJECTION_PREFIX = 'projection_job_';
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const ISO_ANYWHERE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g;

/**
 * Every UUID inside a seeded value (whole columns, and ones inside JSON text, objects and arrays), and every stored
 * time after `after` (a time the replay window can reach, as `t:<ms>`, so any spelling of it matches).
 */
function collectStored(v: unknown, into: Set<string>, after: number): void {
  const time = (ms: number) => { if (Number.isFinite(ms) && ms > after) into.add(`t:${ms}`); };
  if (typeof v === 'string') {
    for (const m of v.match(UUID_ANYWHERE) ?? []) into.add(m.toLowerCase());
    for (const m of v.match(ISO_ANYWHERE) ?? []) time(Date.parse(m));
    return;
  }
  if (v instanceof Date) { time(v.getTime()); return; }
  if (Array.isArray(v)) { for (const x of v) collectStored(x, into, after); return; }
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) for (const x of Object.values(v)) collectStored(x, into, after);
}

export interface ArmImport { rows: number; imported: number; skipped: number; dropped: number; unmapped_columns: string[]; losses: Record<string, number> }

/** Every UUID and stored future time in `rows` (see `collectStored`), added to `into`. */
export function collectSeededValues(rows: readonly SeedRow[], into: Set<string>, after: number): Set<string> {
  for (const row of rows) collectStored(row, into, after);
  return into;
}

/** Writes the seed's rows into an initialized SQL brain (the PGLite copy). */
export class SqlSeedTarget {
  private types = new Map<string, Map<string, string>>();
  readonly totals: Record<string, number> = {};

  constructor(readonly engine: BrainEngine, private readonly plan: SeedPlan) {}

  /** Column types of a relation (non-generated), read outside any copy transaction and kept. */
  async columnTypes(relation: string): Promise<Map<string, string>> {
    let t = this.types.get(relation);
    if (!t) {
      t = new Map((await tableColumns(this.engine, relation)).filter(c => !c.generated).map(c => [c.name, c.type]));
      this.types.set(relation, t);
    }
    return t;
  }

  /**
   * Empties every plan relation (and the projection jobs the pages carry) once, in one replica-role transaction: a new
   * copy's schema holds default rows (a default source, config) that the seed copies from the primary.
   */
  async clearAll(): Promise<void> {
    const tables = [...this.plan.relations.map(r => r.relation), 'page_projection_jobs'];
    const present = new Set((await this.engine.executeRaw<{ t: string }>(
      `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind = 'r'`)).map(r => r.t));
    await this.engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      for (const t of tables) if (present.has(t)) await tx.executeRaw(`DELETE FROM ${quoteIdent(t)}`);
    });
  }

  /** Inserts one import call's rows inside `tx` (replica role already set). `types` comes from `columnTypes`. Returns the unmapped columns. */
  async insertRows(tx: BrainEngine, relation: string, rows: SeedRow[], types: Map<string, string>): Promise<string[]> {
    const keys = [...new Set(rows.flatMap(r => Object.keys(r)))];
    const columns = keys.filter(c => types.has(c) && !c.startsWith(PROJECTION_PREFIX));
    const unmapped = keys.filter(c => !types.has(c) && !c.startsWith(PROJECTION_PREFIX));
    const table = quoteIdent(relation);
    if (rows.length && columns.length) {
      const list = columns.map(quoteIdent).join(', ');
      const select = columns.map(c => `(r.v->>${sqlString(c)})::${types.get(c)}`).join(', ');
      await tx.executeRaw(`INSERT INTO ${table} (${list}) SELECT ${select} FROM jsonb_array_elements($1::text::jsonb) AS r(v)`, [JSON.stringify(rows)]);
    }
    if (relation === 'pages') {
      const jobs = rows.filter(r => r.projection_job_revision != null).map(r => ({
        source_id: r.source_id, slug: r.slug, revision: r.projection_job_revision, reason: r.projection_job_reason, updated_at: r.projection_job_updated_at,
      }));
      if (jobs.length) {
        await tx.executeRaw(`INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason, updated_at)
          SELECT s.incarnation, r.v->>'slug', (r.v->>'revision')::uuid, r.v->>'reason', (r.v->>'updated_at')::timestamptz
          FROM jsonb_array_elements($1::text::jsonb) AS r(v) JOIN sources s ON s.id = r.v->>'source_id'
          ON CONFLICT (source_incarnation, slug) DO NOTHING`, [JSON.stringify(jobs)]);
      }
    }
    this.totals[relation] = (this.totals[relation] ?? 0) + rows.length;
    return unmapped.sort();
  }

  /** The copy skips its triggers while it loads, so it sets the held flag the way a mark write does. */
  async holdOwnerOnly(_seedId: string): Promise<boolean> {
    await this.engine.executeRaw('SELECT gbrain_owner_only_hold()');
    return true;
  }

  /** Rebuilds the tsvector columns of every plan relation through the triggers that write them, then sets sequences from the primary. */
  async finish(primary: BrainEngine): Promise<void> {
    const planned = new Set(this.plan.relations.map(r => r.relation));
    const tsv = await this.engine.executeRaw<{ rel: string; col: string }>(`SELECT c.relname AS rel, a.attname AS col FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
      WHERE n.nspname = current_schema() AND c.relkind = 'r' AND t.typname = 'tsvector' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated::text = ''`);
    for (const { rel, col } of tsv) {
      if (!planned.has(rel)) continue;
      const triggers = await this.engine.executeRaw<{ name: string; enabled: string; cols: string[] | null; writes: boolean }>(`SELECT tg.tgname AS name, tg.tgenabled::text AS enabled,
          (SELECT array_agg(a.attname::text) FROM pg_attribute a WHERE a.attrelid = tg.tgrelid AND a.attnum = ANY(tg.tgattr::int2[])) AS cols,
          (p.prosrc ILIKE '%' || $2 || '%') AS writes
        FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid WHERE tg.tgrelid = to_regclass(format('%I', $1::text)) AND NOT tg.tgisinternal`, [rel, col]);
      const fts = triggers.filter(t => t.writes && t.enabled !== 'D');
      if (!fts.length) continue;
      const table = quoteIdent(rel);
      const setCols = [...new Set(fts.flatMap(t => t.cols ?? []))];
      const set = (setCols.length ? setCols : [col]).map(c => `${quoteIdent(c)} = ${quoteIdent(c)}`).join(', ');
      await this.engine.transaction(async tx => {
        for (const t of triggers.filter(x => x.enabled !== 'D' && !fts.includes(x))) await tx.executeRaw(`ALTER TABLE ${table} DISABLE TRIGGER ${quoteIdent(t.name)}`);
        await tx.executeRaw(`UPDATE ${table} SET ${set}`);
        for (const t of triggers.filter(x => x.enabled !== 'D' && !fts.includes(x))) await tx.executeRaw(`ALTER TABLE ${table} ENABLE TRIGGER ${quoteIdent(t.name)}`);
      });
    }
    await copySequences({ source: primary, target: this.engine });
  }
}

function sqlString(s: string): string { return `'${s.replace(/'/g, "''")}'`; }

// ---------------------------------------------------------------------------------------------------------------------
// Sidecars

export const REPLAY_SEED_STATE_FILE = 'replay-seed.json';
export const REPLAY_SEED_IDS_FILE = 'seeded-ids.part';
const STATE_MAX_BYTES = 1024 * 1024;
const ID_LINE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|t:-?\d+(?:\.\d+)?)$/;

export interface ReplaySeedState {
  version: 1;
  seed_id: string;
  /** Wall-clock ms when this generation's seed started: calls that ended before it are already in the copies. */
  cut_before: number;
  arms: Record<string, ArmImport>;
  /** The committed length of `seeded-ids.part`; a longer file holds a torn append, cut back on resume. */
  ids_bytes: number;
}

/** Test seam: runs before the state file is written for an import call. */
export interface SidecarFaults { beforeState?(): void }

/** The durable record of a replay seed in progress, beside the piece seed's own progress file. */
export class ReplaySeedSidecar {
  private constructor(readonly dir: string, readonly state: ReplaySeedState, readonly ids: Set<string>, private readonly faults?: SidecarFaults) {}

  /** A new generation: an empty id file and a state file, both durable. */
  static start(dir: string, seedId: string, cutBefore: number, faults?: SidecarFaults): ReplaySeedSidecar {
    writeDurable(join(dir, REPLAY_SEED_IDS_FILE), '');
    const side = new ReplaySeedSidecar(dir, { version: 1, seed_id: seedId, cut_before: cutBefore, arms: {}, ids_bytes: 0 }, new Set(), faults);
    side.saveState();
    return side;
  }

  /**
   * The sidecars of `seedId`, or why they cannot be used (missing, damaged, another generation's). A torn append past
   * the committed length is cut back first.
   */
  static load(dir: string, seedId: string, faults?: SidecarFaults): ReplaySeedSidecar | string {
    const statePath = join(dir, REPLAY_SEED_STATE_FILE);
    const idsPath = join(dir, REPLAY_SEED_IDS_FILE);
    const file = (p: string) => { try { const st = lstatSync(p); return st.isFile() ? st : null; } catch { return null; } };
    const st = file(statePath);
    if (!st) return 'sidecar_missing';
    if (st.size > STATE_MAX_BYTES) return 'sidecar_damaged';
    let s: ReplaySeedState;
    try { s = JSON.parse(readFileSync(statePath, 'utf8')) as ReplaySeedState; } catch { return 'sidecar_damaged'; }
    const okArm = (a: unknown) => !!a && typeof a === 'object' && ['rows', 'imported', 'skipped', 'dropped'].every(k => Number.isInteger((a as Record<string, unknown>)[k]))
      && Array.isArray((a as ArmImport).unmapped_columns) && !!(a as ArmImport).losses && typeof (a as ArmImport).losses === 'object';
    if (!s || s.version !== 1 || typeof s.seed_id !== 'string' || !Number.isFinite(s.cut_before) || !Number.isInteger(s.ids_bytes) || s.ids_bytes < 0
      || !s.arms || typeof s.arms !== 'object' || !Object.values(s.arms).every(okArm)) return 'sidecar_damaged';
    if (s.seed_id !== seedId) return 'sidecar_other_generation';
    const ist = file(idsPath);
    if (!ist) return 'sidecar_missing';
    if (ist.size < s.ids_bytes) return 'sidecar_short';
    if (ist.size > s.ids_bytes) {
      const fd = openSync(idsPath, 'r+');
      try { ftruncateSync(fd, s.ids_bytes); fsyncSync(fd); } finally { closeSync(fd); }
    }
    const ids = new Set<string>();
    for (const line of readFileSync(idsPath, 'utf8').split('\n')) {
      if (!line) continue;
      if (!ID_LINE.test(line)) return 'sidecar_damaged';
      ids.add(line);
    }
    return new ReplaySeedSidecar(dir, s, ids, faults);
  }

  /** Appends the new ids (fsynced), applies `update` to the arm counts, then writes the state durably. */
  commit(found: Iterable<string>, update: (arms: Record<string, ArmImport>) => void): void {
    const fresh = [...found].filter(id => !this.ids.has(id));
    if (fresh.length) {
      const text = fresh.join('\n') + '\n';
      const fd = openSync(join(this.dir, REPLAY_SEED_IDS_FILE), 'a', 0o600);
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      for (const id of fresh) this.ids.add(id);
      this.state.ids_bytes += Buffer.byteLength(text);
    }
    update(this.state.arms);
    this.faults?.beforeState?.();
    this.saveState();
  }

  sortedIds(): string[] { return [...this.ids].sort(); }

  private saveState(): void { writeDurable(join(this.dir, REPLAY_SEED_STATE_FILE), JSON.stringify(this.state) + '\n'); }
}

function addArm(arms: Record<string, ArmImport>, arm: string, n: number, r: SeedImportResult): void {
  const a = arms[arm] ??= { rows: 0, imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} };
  a.rows += n; a.imported += r.imported; a.skipped += r.skipped; a.dropped += r.dropped;
  a.unmapped_columns = [...new Set([...a.unmapped_columns, ...r.unmapped_columns])].sort();
  for (const [k, v] of Object.entries(r.losses)) a.losses[k] = (a.losses[k] ?? 0) + v;
}

/** A unique violation from the copy (SQLSTATE 23505), never with its key text. */
function isUniqueViolation(e: unknown): boolean {
  const c = (e as { code?: unknown } | null)?.code;
  return c === '23505' || /duplicate key value/.test(String((e as Error | null)?.message ?? ''));
}

/**
 * The piece seed's target for a replay: each import call goes to the PGLite copy and the Rust store as one unit (see
 * the file comment). A unique violation on the copy is reported before Rust runs, as the store's own natural-key
 * collision (`constraint_violation`, "duplicate key"), so the piece path splits and defers the same rows on both arms.
 * The Rust store answers the entry and digest reads (both arms hold the same rows). An interrupted call is never
 * settled here: the replay resets the whole generation instead, so `replaceInterval` refuses.
 */
export class PieceFanOutTarget implements PieceTarget {
  constructor(private readonly rust: PieceTarget, readonly sql: SqlSeedTarget, readonly sidecar: ReplaySeedSidecar) {}

  get arms(): Record<string, ArmImport> { return this.sidecar.state.arms; }

  seedPlan(): Promise<SeedPlan> { return this.rust.seedPlan(); }

  async importRelation(seedId: string, relation: string, rows: SeedRow[], digests?: SeedDigest[]): Promise<SeedImportResult> {
    const types = await this.sql.columnTypes(relation); // outside the copy transaction (one connection)
    let result: SeedImportResult | null = null;
    let unmapped: string[] = [];
    await this.sql.engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      try {
        unmapped = await this.sql.insertRows(tx, relation, rows, types);
      } catch (e) {
        if (isUniqueViolation(e)) throw Object.assign(new Error(`duplicate key: a ${relation} row collides with one the replay copy already holds`), { code: 'constraint_violation' });
        throw e;
      }
      result = await this.rust.importRelation(seedId, relation, rows, digests);
    });
    const rust = result as unknown as SeedImportResult;
    const ids = collectSeededValues(rows, new Set(), this.sidecar.state.cut_before);
    this.sidecar.commit(ids, arms => {
      addArm(arms, 'rust', rows.length, rust);
      addArm(arms, 'pglite', rows.length, { imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: unmapped, losses: {} });
    });
    return rust;
  }

  relationEntries(seedId: string, relation: string, lo: string | null, hi: string | null, limit: number): Promise<SeedEntry[]> {
    return this.rust.relationEntries(seedId, relation, lo, hi, limit);
  }

  relationDigest(seedId: string, relation: string, lo: string | null, hi: string | null): Promise<SeedIntervalDigest> {
    return this.rust.relationDigest(seedId, relation, lo, hi);
  }

  async replaceInterval(): Promise<SeedFollowResult> {
    throw new ReplayError('shadow_replay_settle_unsupported', 'the replay seed resets an interrupted import call instead of settling it');
  }

  async holdOwnerOnly(seedId: string): Promise<boolean> {
    const wrote = await this.rust.holdOwnerOnly(seedId);
    await this.sql.holdOwnerOnly(seedId);
    return wrote;
  }
}

/**
 * The Postgres replay arm is not in this release (it needs a database-scoped lock around its scratch ownership; see
 * docs/guides/shadow-replay.md). Setting this variable is refused by name, never silently ignored.
 */
export const REPLAY_POSTGRES_ENV = 'GBRAIN_SHADOW_REPLAY_POSTGRES_URL';
export function refusePostgresArm(env: Record<string, string | undefined>): void {
  if (env[REPLAY_POSTGRES_ENV]) throw new ReplayError('shadow_replay_postgres_unavailable', `${REPLAY_POSTGRES_ENV} is set`);
}
