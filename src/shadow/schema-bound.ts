/**
 * The PostgreSQL schema a shadow run reads, and how a run is held to the one its plan approved.
 *
 * A brain's tables resolve through `search_path`, and the effective path depends on state that changes without the connection
 * changing: a role or database setting, and USAGE on each schema (a schema the login may not use is skipped). So a check made
 * once, when the brain opens, does not bind the statements that run later, possibly on other pooled connections. A run that has
 * an approved identity reads through these helpers instead: each transaction that reads or writes the primary pins
 * `search_path` to the approved resolved list (`SET LOCAL`, so it holds behind a transaction-mode pooler and ends with the
 * transaction) and confirms that the pinned path resolves to the approved schemas. A schema granted or revoked after the plan
 * can no longer change which tables a statement of the run reads: it refuses with `brain_changed`. A pin keeps the path text, not
 * the schemas usable, so a transaction that runs a caller's statements confirms again before it commits, and one whose statements
 * failed is checked again outside it: a schema revoked while it ran rolls it back with `brain_changed`. A revoke undone by a grant
 * before that last check is not seen.
 * A brain that is not on PostgreSQL has no identity (null) and none of this runs.
 */
import type { BrainEngine } from '../core/engine.ts';
import { quoteIdent } from '../core/persistence/graduation-digest.ts';
import { primaryTakesWriterHooks } from './writer-hooks.ts';
import type { MarksQuery } from './marks-probe.ts';
import type { SchemaIdentity } from './reseed-state.ts';

/** The message a run that reads another schema than the one it was planned for stops with. */
export const SCHEMA_CHANGED_MESSAGE = 'the PostgreSQL schema the brain resolves to changed after the reseed began; this run reads only the schema its plan was made for';

export const schemaChanged = (message = SCHEMA_CHANGED_MESSAGE): Error => Object.assign(new Error(message), { code: 'brain_changed' });

/** Whether a brain of this engine kind has a PostgreSQL schema to bind: only a server database does (the seam the writer hooks use). */
export const hasSchemaIdentity = (engineKind: string | undefined): boolean => primaryTakesWriterHooks(engineKind);

// One statement, so the three facts come from one moment. `current_schemas(false)` is the usable part of the path, in order
// (a schema that does not exist or that the login has no USAGE on is left out), without the implicit pg_catalog and pg_temp.
const IDENTITY_SQL = `SELECT pg_catalog.current_schema()::text AS schema, pg_catalog.current_setting('search_path') AS search_path,
  pg_catalog.to_json(pg_catalog.current_schemas(false))::text AS schemas`;

const asList = (value: unknown): string[] => {
  const list = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  return Array.isArray(list) ? list.map(String) : [];
};

/** The schema the connection `run` resolves to now, with the effective `search_path` setting and the usable schemas in it (read-only). */
export async function readSchemaIdentity(run: MarksQuery): Promise<SchemaIdentity> {
  const [row] = await run(IDENTITY_SQL);
  if (!row) throw Object.assign(new Error('the brain did not report its PostgreSQL schema'), { code: 'schema_unreadable' });
  return { schema: row.schema == null ? '' : String(row.schema), search_path: row.search_path == null ? '' : String(row.search_path), schemas: asList(row.schemas) };
}

export const sameSchemaList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((s, i) => s === b[i]);

/** Pins `search_path` for the rest of the open transaction to the approved list (an empty list pins an empty path). */
export async function pinSearchPath(run: MarksQuery, approved: SchemaIdentity): Promise<void> {
  await run(`SET LOCAL search_path TO ${approved.schemas.length ? approved.schemas.map(quoteIdent).join(', ') : "''"}`);
}

/**
 * Refuses (`brain_changed`) unless the path the transaction pinned resolves to the approved schema and the approved list: a
 * schema of the list that has become unusable, or has gone, shows here. Its one statement is a query.
 */
export async function confirmSchema(run: MarksQuery, approved: SchemaIdentity): Promise<void> {
  const now = await readSchemaIdentity(run);
  if (now.schema !== approved.schema || !sameSchemaList(now.schemas, approved.schemas)) throw schemaChanged();
}

/** Pins and confirms in one go, for a transaction whose first statement may be a query. */
export async function approveSchema(run: MarksQuery, approved: SchemaIdentity): Promise<void> {
  await pinSearchPath(run, approved);
  await confirmSchema(run, approved);
}

const queryOf = (tx: BrainEngine): MarksQuery => (sql, params) => tx.executeRaw<Record<string, unknown>>(sql, params ?? []);

/**
 * Runs `fn` in one read-only transaction held to the approved schema, or on `engine` itself when there is none (a brain that
 * is not on PostgreSQL). `fn` gets the transaction's engine: every statement of it reads only the approved schemas.
 */
export async function inApprovedSchema<T>(engine: BrainEngine, approved: SchemaIdentity | null | undefined, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  if (!approved) return fn(engine);
  return engine.transaction(async tx => { await approveSchema(queryOf(tx), approved); return fn(tx); }, { readOnly: true });
}

/**
 * `engine` with every statement and transaction held to the approved schema, for code that opens its own transactions on the
 * primary (the writer hooks, the seed's pieces): each `executeRaw` runs as one transaction of its own, checked before and after its
 * statement. A `transaction` is checked in a short read-only transaction of its own, then pins the path as its only statement
 * before `fn` (a `SET LOCAL` takes no snapshot, so `fn`'s first statement, such as a piece's table locks, still fixes the
 * snapshot of a repeatable read transaction), and is checked again before it commits. Everything else passes through. With no
 * identity the engine is returned as it is.
 */
export function bindEngineToSchema(engine: BrainEngine, approved: SchemaIdentity | null): BrainEngine {
  if (!approved) return engine;
  // A statement the server refused (a SQLSTATE that is not a cancel or a lost connection) may have been refused because a schema
  // of the list stopped being usable: that is reported instead. The check's own failure leaves the first error as it is.
  const recheck = async (e: unknown, target: BrainEngine): Promise<never> => {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && !/^(57|08)/.test(code)) {
      try { await inApprovedSchema(target, approved, async () => undefined); } catch (r) { if ((r as { code?: unknown } | null)?.code === 'brain_changed') throw r; }
    }
    throw e;
  };
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'executeRaw') return (sql: string, params?: unknown[]) => target.transaction(async tx => {
        await approveSchema(queryOf(tx), approved);
        const rows = await queryOf(tx)(sql, params ?? []);
        await confirmSchema(queryOf(tx), approved);
        return rows;
      }).catch(e => recheck(e, target));
      if (prop === 'transaction') return async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: Parameters<BrainEngine['transaction']>[1]) => {
        await inApprovedSchema(target, approved, async () => undefined);
        return target.transaction(async tx => {
          await pinSearchPath(queryOf(tx), approved);
          const value = await fn(tx);
          await confirmSchema(queryOf(tx), approved);
          return value;
        }, opts).catch(e => recheck(e, target));
      };
      const value = Reflect.get(target, prop, target) as unknown;
      // A fixed own property (neither configurable nor writable) must be returned as it is: a proxy may not report another value for it.
      const own = Reflect.getOwnPropertyDescriptor(target, prop);
      if (own && !own.configurable && !own.writable) return value;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
