/**
 * What `gbrain migrate --force` deletes from its target, and the copy it
 * keeps first (#14075).
 *
 * The copy is a schema of its own in the target database, made in one
 * transaction: when the schema exists, the copy is complete. The tables in it
 * have the rows and columns of the originals, without indexes, triggers or
 * constraints. gbrain never reads or deletes it.
 */
import type { BrainEngine } from '../engine.ts';
import type { Inventory, KeptCopy } from './engine-graduation.types.ts';
import { withGraduationRun } from './graduation-schema.ts';
import { resetChunkFtsStateForGraduation } from '../postgres-engine/chunk-fts-builder.ts';
import { expectedRelations, listRelations } from './graduation-inventory.ts';

type TableRows = { relation: string; rows: number };

export function keptCopySchema(runId: string): string { return `gbrain_kept_${runId.replaceAll('-', '').slice(0, 12)}`; }

export async function tableCounts(engine: BrainEngine, relations: readonly string[]): Promise<TableRows[]> {
  const out: TableRows[] = [];
  for (const relation of relations) {
    const [q] = await engine.executeRaw<{ q: string | null }>('SELECT CASE WHEN to_regclass(quote_ident($1)) IS NULL THEN NULL ELSE quote_ident($1) END AS q', [relation]);
    if (!q?.q) continue;
    const [n] = await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${q.q}`);
    out.push({ relation, rows: Number(n?.n ?? 0) });
  }
  return out;
}

/** What a forced run empties on a target that holds data, with the rows there now: first what a person recognises, then the largest. */
export async function forcedWipes(main: BrainEngine, nonEmptyTables: readonly string[], configKeys: number): Promise<TableRows[]> {
  const known = ['links', 'timeline_entries', 'takes', 'facts', 'pages'];
  return [...await tableCounts(main, nonEmptyTables), ...(configKeys ? [{ relation: 'config', rows: configKeys }] : [])]
    .sort((a, b) => known.indexOf(b.relation) - known.indexOf(a.relation) || b.rows - a.rows);
}

/** Tables and views in the target that no gbrain schema has: another program's, or a newer gbrain's. */
export async function unknownRelations(main: BrainEngine, inventory: Inventory): Promise<string[]> {
  const known = new Set(expectedRelations('postgres', inventory));
  return (await listRelations(main)).map(r => r.relation).filter(name => !known.has(name));
}

/** The table of the copy that says where the number counters stood. */
const KEPT_SEQUENCES = '_sequences';

/** The copy, with the tables that hold rows. */
async function existingCopy(engine: BrainEngine, schema: string): Promise<KeptCopy | null> {
  const [present] = await engine.executeRaw<{ q: string }>('SELECT quote_ident(nspname) AS q FROM pg_namespace WHERE nspname = $1', [schema]);
  if (!present) return null;
  const tables = await engine.executeRaw<{ name: string; q: string }>(`SELECT c.relname AS name, quote_ident(c.relname) AS q FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname <> $2 ORDER BY c.relname COLLATE "C"`, [schema, KEPT_SEQUENCES]);
  const out: TableRows[] = [];
  for (const table of tables) {
    const [n] = await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${present.q}.${table.q}`);
    if (Number(n!.n)) out.push({ relation: table.name, rows: Number(n!.n) });
  }
  return { schema, tables: out };
}

/** The brain's tables, where the connection finds them, and the schema they are in. */
interface BrainTables { schema: string; tables: string[] }

/** Keeps other sessions from changing the brain's tables until the caller's transaction ends. */
export async function lockBrainTables(tx: BrainEngine, inventory: Inventory): Promise<BrainTables> {
  await tx.executeRaw('SET LOCAL statement_timeout = 0');
  const found = await tx.executeRaw<{ schema: string; q: string }>(`SELECT quote_ident(n.nspname) AS schema, quote_ident(c.relname) AS q FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.oid = (SELECT relnamespace FROM pg_class WHERE oid = to_regclass('pages')) AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND c.relname = ANY($1::text[]) AND c.relname <> 'persistence_graduation' ORDER BY c.relname COLLATE "C"`, [expectedRelations('postgres', inventory)]);
  if (!found.length) throw new Error('gbrain found no pages table in this database, so it deleted nothing there.');
  const { schema } = found[0]!;
  await tx.executeRaw(`LOCK TABLE ${found.map(t => `${schema}.${t.q}`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
  return { schema, tables: found.map(t => t.q) };
}

/**
 * Copies the brain's tables, but the record of this move, and where its number
 * counters stand into `schema`, inside the transaction that locked them. A row
 * this role can't see is an error, not a shorter copy. No other role can read it.
 */
export async function keepCopyOfTarget(tx: BrainEngine, schema: string, locked: BrainTables): Promise<KeptCopy> {
  await tx.executeRaw('SET LOCAL row_security = off');
  await tx.executeRaw(`CREATE SCHEMA ${schema}`);
  await tx.executeRaw(`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC`);
  await tx.executeRaw(`CREATE TABLE ${schema}.${KEPT_SEQUENCES} (name text, last_value bigint, is_called boolean)`);
  for (const q of locked.tables) await tx.executeRaw(`CREATE TABLE ${schema}.${q} AS TABLE ${locked.schema}.${q}`);
  const sequences = await tx.executeRaw<{ name: string; q: string }>(`SELECT c.relname AS name, quote_ident(c.relname) AS q FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE quote_ident(n.nspname) = $1 AND c.relkind = 'S' AND pg_has_role(c.relowner, 'USAGE') ORDER BY c.relname COLLATE "C"`, [locked.schema]);
  for (const { name, q } of sequences) await tx.executeRaw(`INSERT INTO ${schema}.${KEPT_SEQUENCES} SELECT $1, last_value, is_called FROM ${locked.schema}.${q}`, [name]);
  for (const q of [KEPT_SEQUENCES, ...locked.tables]) await tx.executeRaw(`ALTER TABLE ${schema}.${q} ENABLE ROW LEVEL SECURITY`);
  await tx.executeRaw(`COMMENT ON SCHEMA ${schema} IS 'What this database held before gbrain migrate --force replaced it, ${new Date().toISOString()}. gbrain does not use it.'`);
  return (await existingCopy(tx, schema))!;
}

/**
 * `--force`: keep the copy, then clear the tables the move does not replace
 * (rebuild and discard classes); the copy step replaces the carried ones.
 * Another run of the same graduation finds the copy it already made.
 */
export async function keepThenWipe(main: BrainEngine, runId: string, inventory: Inventory, holdsData: () => Promise<boolean>): Promise<KeptCopy | undefined> {
  const schema = keptCopySchema(runId);
  let kept = await existingCopy(main, schema);
  if (!kept && await holdsData()) {
    kept = await main.transaction(async tx => keepCopyOfTarget(tx, schema, await lockBrainTables(tx, inventory)));
  }
  const relations = inventory.entries.filter(e => (e.class === 'rebuild' || e.class === 'discard') && e.engines.postgres && e.kind === 'table').map(e => e.relation);
  await withGraduationRun(main, runId, async tx => {
    const present = await tx.executeRaw<{ q: string }>(`SELECT quote_ident(c.relname) AS q FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname = ANY($1::text[])`, [relations]);
    if (present.length) await tx.executeRaw(`TRUNCATE ${present.map(r => r.q).join(', ')}`);
    await resetChunkFtsStateForGraduation(tx);
  });
  return kept ?? undefined;
}
