/**
 * The Rust store adapters for `sources add` on a brain without managed storage (sources-ops.ts addSource: the id
 * check, the overlap check, Path B's insert, the #3903 attach and the printed row) and for the client-usage read its
 * default-search choice makes (mcp-usage.ts readClientOpUsage). engine-sql/source-add.ts holds the SQL the other
 * engines send. The native store and N-API members were already here; these adapters expose them.
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves: index.ts
 * spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine, SourceDetailRow } from '../../engine.ts';
import type { SourceRecordRow } from '../../engine.ts';
import { isValidSourceId } from '../../source-id.ts';
import { withDates } from '../store-codec.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { refusing } from './constraint-errors.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The source record, archived or not (gbrain-store sources.rs `get_source`); null for an unknown source. */
function sourceDetail(brain: StoreBrain, member: string, sourceId: string): Promise<SourceDetailRow | null> {
  return storeCall({ member, sourceId }, () => brain.getSource(sourceId)) as Promise<SourceDetailRow | null>;
}

/**
 * Postgres text refuses a NUL byte in a bound value before the statement runs (PGLite too), so the insert and the
 * attach store nothing and throw 22021. The store would keep the byte, so the adapter refuses first, the same way.
 */
function refuseNul(...values: Array<string | null | undefined>): void {
  if (values.some(v => typeof v === 'string' && v.includes('\0'))) {
    throw Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' });
  }
}

/** The id and path of the source, archived or not, from the store's source record; null for an unknown source. */
export const readSourceIdAndPath: Member<'readSourceIdAndPath'> = async (brain, sourceId) => {
  const row = await sourceDetail(brain, 'readSourceIdAndPath', sourceId);
  return row ? { id: row.id, local_path: row.local_path ?? null } : null;
};

/** Every other source that has a local path, archived ones too, as the SELECT keeps them (store order: by id). */
export const listOtherSourcePaths: Member<'listOtherSourcePaths'> = async (brain, sourceId) => {
  const rows = (await storeCall({ member: 'listOtherSourcePaths' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.filter(r => r.local_path !== null && r.local_path !== undefined && r.id !== sourceId).map(r => ({ id: r.id, local_path: r.local_path! }));
};

/**
 * Path B's insert through the store's source insert (cli_reads/sources.rs `insert_source`): a taken id or name refuses
 * as the unique keys do, and an owner-only config holds as the sources trigger does. An id outside the source grammar
 * refuses before the store is asked.
 */
export const insertPathSource: Member<'insertPathSource'> = async (brain, row) => {
  refuseNul(row.id, row.name, row.local_path);
  if (!isValidSourceId(row.id)) refuseMember('insertPathSource', 'a source ID outside the native source-record grammar');
  await refusing('insertPathSource', () => storeCall({ member: 'insertPathSource', sourceId: row.id },
    () => brain.insertSource(row.id, row.name, row.local_path, row.config)));
};

/**
 * #3903's attach. The UPDATE is one statement; the store has no one write for it, so this reads the source, then sets
 * the path and the given name (sources.rs `upsert_source`: the guest-source path guard and the unique name hold), then
 * merges `{ federated }` into the config (`update_source_config`). The three steps run in one engine transaction (the
 * caller's, or one opened here), so a failure at any step leaves the source as it was, as a failed UPDATE does. The
 * config merge runs with an empty patch when no federated flag is given, because the UPDATE always names `config` and
 * the owner-only trigger fires on it. An unknown source changes nothing, as the UPDATE matches no row; the read keeps
 * the upsert from creating one.
 */
export const attachSourceLocalPath = async function attachSourceLocalPath(this: RustEngine, brain: StoreBrain, sourceId: string, localPath: string, name: string | null, federated: boolean | null): Promise<void> {
  refuseNul(sourceId, localPath, name);
  // Inside a caller's transaction the steps run on it; a nested transaction here would wait for this call to settle
  // (clone-calls.ts) and never open.
  if (this._txScope) return attachIn(brain, sourceId, localPath, name, federated);
  return this.transaction(async (tx) =>
    attachIn((await (tx as unknown as RustEngine).storeFor('attachSourceLocalPath')).brain, sourceId, localPath, name, federated));
};

async function attachIn(brain: StoreBrain, sourceId: string, localPath: string, name: string | null, federated: boolean | null): Promise<void> {
  if (!(await sourceDetail(brain, 'attachSourceLocalPath', sourceId))) return;
  await refusing('attachSourceLocalPath', () => storeCall({ member: 'attachSourceLocalPath', sourceId },
    () => brain.upsertSource({ id: sourceId, local_path: localPath, ...(name !== null ? { name } : {}) })));
  await storeCall({ member: 'attachSourceLocalPath', sourceId },
    () => brain.updateSourceConfig(sourceId, federated === null ? {} : { federated }));
}

/** The printed row from the store's source record; `last_sync_at` and `created_at` come back as Dates. */
export const readAddedSourceRow: Member<'readAddedSourceRow'> = async (brain, sourceId) => {
  const row = await sourceDetail(brain, 'readAddedSourceRow', sourceId);
  if (!row) return null;
  const dated = withDates(row, ['last_sync_at', 'created_at']);
  return { id: dated.id, name: dated.name, local_path: dated.local_path ?? null, last_commit: dated.last_commit ?? null,
    last_sync_at: dated.last_sync_at ?? null, config: dated.config, created_at: dated.created_at };
};

/**
 * The store's client-usage read (telemetry.rs `read_client_op_usage`): the same window (created after now minus the
 * day count), the same three successful statuses and no-client rows left out, with `last_seen` as ISO text. Rows come
 * in (client, operation) order; the SQL gives no set order and the caller keys them.
 */
export const readClientOpUsageRows: Member<'readClientOpUsageRows'> = (brain, days) =>
  storeCall({ member: 'readClientOpUsageRows' }, () => brain.readClientOpUsage(days));
