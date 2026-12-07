/**
 * The Rust brain store handle (rust/README.md, "The brain store"): one `Pool` and one `Brain` of the loaded addon,
 * opened on the brain's directory. `RustEngine.connect` opens it and `disconnect` closes it; every typed member
 * reaches the store through it (rust-engine/store-members/).
 */
import { LATEST_SCHEMA_VERSION } from '../schema-migrations/latest.generated.ts';
import { embeddedSchemaEmbedding } from '../embedded-engine.ts';
import { DEFAULT_EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_MODEL } from '../ai/defaults.ts';
import { WRITE_GATE_DETECTOR_VERSION } from '../write-gate-schema.ts';
import { mapStoreError, storeErrorCode } from './store-errors.ts';
import { rustMultiuserFromEnv, rustMultiuserSetting, rustMultiuserSubSwitch } from './multiuser-switch.ts';
import type { RestoreCensus, RestoreQuarantinePlan, RestoreQuarantineReport } from './restore-types.ts';

/** Worker threads the store's pool runs its calls on. One write runs at a time; reads overlap. */
const STORE_POOL_THREADS = 4;
/**
 * Extra threads that take only calls made through `RustStore.readBrain` (the pool's read lane, rust/README.md). A write
 * waiting for the writer holds its thread, so without them a read waited behind every queued write.
 */
const STORE_READ_THREADS = 2;
/** How long closing the store waits for calls that are still running (milliseconds). */
const STORE_SHUTDOWN_WAIT_MS = 5_000;

/** What `Brain#open` takes. The embedding rows and `chunkStrategy` are written only when the open creates the brain. */
export interface StoreOpenOptions {
  schemaVersion?: number;
  createdBy?: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
  chunkStrategy?: string;
  /** A fresh brain records the write gate's scan baseline under this detector version. */
  writeGateDetectorVersion?: number;
  /** Multi-user mode from the environment (I-0, multiuser-switch.ts); sent only when true, so an open with the switch off is unchanged. */
  multiuser?: boolean;
  /** Test seam (groundwork G1): the store reports no `serialized_transactions`, so every lock skip refuses. */
  withholdSerializedTransactions?: boolean;
  /** Multi-user sub-switches (`GBRAIN_RUST_COMMIT_LOG=1`, `GBRAIN_RUST_WRITE_ORIGIN=1`), sent only when set; the store applies them only in multi-user mode. */
  commitLog?: boolean;
  writeOrigin?: boolean;
  /** This machine's host id, the write origin the sub-switches stamp; sent only with one of them. */
  hostId?: string;
  /** False: the directory must already hold a brain (the open rejects `store_missing`). */
  createMissing?: boolean;
  /** Leave a store that holds a seed record at the format number it has (`OpenRustStoreOptions.keepSeedFormat`). */
  keepSeedFormat?: boolean;
}

/**
 * Whether the open store promises `serialized_transactions` (explicit transactions hold its writer): its open result says
 * `serialized_transactions: true`. Anything else (false, absent, not a boolean, no result) withholds the capability.
 */
export function storePromisesSerializedTransactions(opened: unknown): boolean {
  return typeof opened === 'object' && opened !== null && (opened as { serialized_transactions?: unknown }).serialized_transactions === true;
}

/** The start of the store's refusal of a multi-user open whose write origin names no machine (`gbrain_store::HOST_ID_REQUIRED`). */
const HOST_ID_REQUIRED_TEXT = "multi-user write origin needs this machine's host id";

/** The answer a sub-switch is read under before the open resolves the brain's mode: the store decides (I-0.v2). */
const MODE_MAY_BE_ON = { multiuser: true } as const;

/** The strategy the SQL engines' schema seeds as config `chunk_strategy` (src/schema.sql). */
const SEED_CHUNK_STRATEGY = 'semantic';

/**
 * The embedding identity a fresh brain records, resolved the way the SQL engines' `initSchema` resolves it:
 * `settings.embedding` of an embedded engine, else the configured gateway, else the shipped defaults.
 */
export async function seedEmbeddingIdentity(engine: object): Promise<{ model: string; dimensions: number }> {
  const embedded = embeddedSchemaEmbedding(engine);
  if (embedded) return { model: embedded.model, dimensions: embedded.dimensions };
  try {
    // Lazy like the SQL engines: the gateway closure is large, and both accessors throw when it is unconfigured.
    const gw = await import('../ai/gateway.ts'); // engine-dynamic-import-ok
    return { model: gw.getEmbeddingModel(), dimensions: gw.getEmbeddingDimensions() };
  } catch {
    return { model: DEFAULT_EMBEDDING_MODEL, dimensions: DEFAULT_EMBEDDING_DIMENSIONS };
  }
}

/**
 * Marks a brain handle as a shadow's seeded copy, which holds none of the primary's folder rules (`foldersUnseeded`; read by
 * store-members/private-provenance.ts `storeFoldersUnseeded`). Every handle a shadow store reads through carries it.
 */
export function markFoldersUnseeded(brain: StoreBrain): void {
  (brain as { foldersUnseeded?: boolean }).foldersUnseeded = true;
}

/**
 * `derived` (a handle made from `from`: a deadline handle, an optimistic transaction's handle) with `from`'s
 * `foldersUnseeded` mark. A native handle made from a marked one is a new object, so the mark is copied, never lost: a
 * shadow store read through it must still refuse the callers it cannot judge.
 */
export function carryFoldersUnseeded<T extends StoreBrain>(from: StoreBrain, derived: T): T {
  if ((from as { foldersUnseeded?: unknown }).foldersUnseeded === true && derived !== from) markFoldersUnseeded(derived);
  return derived;
}

/** The napi `Brain`: every method returns a promise and rejects with an `Error` carrying a `code`. */
export interface StoreBrain {
  readonly isOpen: boolean;
  /** The store's `serialized_transactions` capability: true while explicit transactions hold the writer; null while closed. */
  readonly serializedTransactions: boolean | null;
  open(path: string, options?: StoreOpenOptions): Promise<unknown>;
  close(): Promise<void>;
  // The store's methods are documented in rust/README.md; each member module types what it sends and reads.
  [method: string]: any;
}

interface StorePool { shutdown(waitMs: number): Promise<unknown> }
interface StoreAddon { Pool: new (threads: number, readThreads?: number) => StorePool; Brain: new (pool: StorePool) => StoreBrain }

/** An open store: the brain and the pool it runs on. */
export interface RustStore {
  readonly brain: StoreBrain;
  /**
   * The same open brain, for calls that only read: they wait in the pool's read lane, not behind queued writes.
   * `brain` itself on an addon without the read lane. Which handle a call uses changes only where it waits.
   */
  readonly readBrain?: StoreBrain;
  /** True when the store runs in multi-user mode (I-0): the environment switch or the brain's own config row. */
  readonly multiuser: boolean;
  /** The store's open-time promise of `serialized_transactions` (storePromisesSerializedTransactions). */
  readonly serializedTransactions: boolean;
  /** True when the store keeps a commit log (multi-user mode): the engine then reports `commit_log`. */
  readonly commitLog: boolean;
  /**
   * Copies one batch of a primary relation into this store for the shadow seed (rust/docs/store/seed.md).
   * Every value is the column's text form (`::text`, UTC) or null. Not a BrainEngine member.
   */
  importRelation(seedId: string, relation: string, rows: SeedRow[], digests?: SeedDigest[]): Promise<SeedImportResult>;
  /**
   * Records that the primary's owner-only held flag (a catalog comment no row shows) was set when the seed read it, so
   * this store holds too (rust/docs/store/seed.md). Resolves true when the record was written. Rejects `invalid_state`
   * for another seed's store. Not a BrainEngine member.
   */
  holdOwnerOnly(seedId: string): Promise<boolean>;
  /**
   * Applies one batch of the primary's changes to a relation: the rows `keys` name are stored (with the digests in
   * `digests`, by sort key) or, when `rows` has none for a key, deleted. One write transaction; an entry written at a
   * later `generation` than this call's is left as it is (`skipped_older`). Rejects `invalid_state` for another
   * seed's store and `unsupported` for a relation whose rows cannot be removed (rust/docs/store/seed.md, "Follow
   * and reconcile").
   */
  replaceRelationRows(
    seedId: string, relation: string, generation: number, keys: SeedFollowKey[], rows: SeedRow[], digests: SeedDigest[],
  ): Promise<SeedFollowResult>;
  /**
   * Makes the rows with a sort key in `[lo, hi)` (hex; null is unbounded) exactly `rows`: other entries in the
   * interval are deleted. Atomic.
   */
  replaceInterval(
    seedId: string, relation: string, generation: number, lo: string | null, hi: string | null,
    rows: SeedRow[], digests: SeedDigest[],
  ): Promise<SeedFollowResult>;
  /**
   * The id of the seed that owns this store (the seed record every follow call checks), or null for a store no seed has
   * written to. Read only (rust/docs/store/seed.md). An addon built before this read lacks it: the call rejects, never
   * guesses. Not a BrainEngine member.
   */
  storedSeedId(): Promise<string | null>;
  /** The entry count and digest of the digest entries with a sort key in `[lo, hi)` (hex; null is unbounded). */
  relationDigest(seedId: string, relation: string, lo: string | null, hi: string | null): Promise<SeedIntervalDigest>;
  /**
   * The digest entries with a sort key in `[lo, hi)` (hex; null is unbounded), in sort order, at most `limit`
   * (1 to 5000; anything else is `invalid_argument`).
   */
  relationEntries(
    seedId: string, relation: string, lo: string | null, hi: string | null, limit: number,
  ): Promise<SeedEntry[]>;
  /**
   * For every relation whose import raises an id counter: the store's next id against `primaryMax[relation]`, the
   * primary's highest integer id as text (null or absent when its table is empty). A relation with no counter is
   * not reported; an unknown relation in `primaryMax` is `invalid_argument`.
   */
  allocatorCheck(seedId: string, primaryMax: Record<string, string | null>): Promise<SeedAllocatorCheck[]>;
  /** Raises every id counter so its next id is above the floor (the primary's highest id per relation); never lowers one. Resolves the allocatorCheck report taken after the write. */
  allocatorAdvance(seedId: string, primaryFloor: Record<string, string | null>): Promise<SeedAllocatorCheck[]>;
  /** The store's fact fingerprints of `texts`: the normalized one and the earlier raw-text one. */
  factFingerprints(texts: string[]): Promise<FactFingerprints[]>;
  /**
   * The seed plan: the relations `importRelation` takes in import order (with the key columns to read each
   * by), the tables carried inside them, and the tables the seed leaves behind on purpose. Any other primary
   * table is a gap (rust/docs/store/seed.md).
   */
  seedPlan(): Promise<SeedPlan>;
  /**
   * Copies the open brain at one committed generation into the new directory `target` (rust/docs/store/snapshot.md).
   * Writers are never blocked and none of their later commits is in the copy. Resolves the manifest, or rejects, only
   * after the Rust call has returned: the read of the brain is released and a cancelled or failed copy has removed
   * what it wrote. Rejects `snapshot_cancelled` after `snapshotCancel(opId)`, `invalid_argument` for a target that
   * exists, sits under a symbolic link or overlaps the brain, `invalid_state` for an `opId` already running.
   */
  snapshotTo(target: string, options: StoreSnapshotOptions): Promise<StoreSnapshotManifest>;
  /** Asks the snapshot `opId` to stop; true when one was running. It returns at once and does not wait for the copy. */
  snapshotCancel(opId: string): boolean;
  /**
   * `gbrain backup restore` only (not a BrainEngine member): one read of what could still run in a restored store, the
   * authority it holds and the settings a restore changes, with the named `blockers` that refuse a publish. An addon built
   * before the restore step lacks it (`restoreAddonSupportsSafety`).
   */
  restoreCensus(purgeRequestIds: string[]): Promise<RestoreCensus>;
  /**
   * `gbrain backup restore` only: detaches sources, rebases managed paths and origins, turns off automation settings,
   * cancels unfinished jobs, in one write transaction. It revokes nothing: a live OAuth client or local writer is the
   * blocker `archived_authority`. Rejects `restore_refused` while a blocker stands, `invalid_argument` when the plan
   * does not match the store and `invalid_state` for a restore id already applied; each leaves the store as it was.
   */
  restoreQuarantine(plan: RestoreQuarantinePlan): Promise<RestoreQuarantineReport>;
  /**
   * `gbrain engine swap --to rust` only (rust/docs/store/swap-fence.md): `install` fences every store write for the
   * run until `accept` records that its route probe passed; `read` returns the marker, or null when no run ever
   * fenced the store. Rejects `invalid_state` for another run's fence. Refused writes reject `engine_swap_write_fenced`.
   */
  swapFence(op: 'install' | 'accept' | 'read', runId?: string): Promise<SwapFenceMarker | null>;
  close(): Promise<void>;
}

/**
 * The handle for a call that only reads and writes nothing (routes.ts ownerMemberOnlyReads): the read-lane view, or
 * `brain` on an addon without one. Never for a transaction's calls: those keep the transaction's own handle.
 */
export function readView(store: RustStore): StoreBrain {
  return store.readBrain ?? store.brain;
}

/** The engine swap's fence record in a Rust store. */
export interface SwapFenceMarker { run_id: string; state: 'fenced' | 'accepted' }

/** What `snapshotTo` takes. The two test seams only slow a copy down so a test can reach its middle. */
export interface StoreSnapshotOptions {
  /** 1 to 128 letters, digits, `.`, `_` or `-`; names the call for `snapshotCancel`. */
  opId: string;
  /** Test seam: pause this many milliseconds (at most 1000) after every batch. */
  batchDelayMs?: number;
  /** Test seam: end a batch at this many bytes (at least 4096) instead of 64 MiB. */
  batchBytes?: number;
}

/** Count and digest of the keys under one tag byte (two lowercase hex digits). */
export interface StoreTagDigest { keys: number; sha256: string }

/** What `SNAPSHOT.json` holds and `snapshotTo` resolves; every field but `created_at_us` is compared by `verifyStoreDir`. */
export interface StoreSnapshotManifest {
  version: number;
  brain_id: string;
  /** The commit sequence the copy was taken at. */
  generation: number;
  engine_format_version: number;
  schema_version: number;
  keys: number;
  bytes: number;
  tags: Record<string, StoreTagDigest>;
  /** Only for a store that holds a seed: the digest of each seeded relation. */
  relations?: Record<string, { rows: number; sha256: string }>;
  created_at_us: number;
}

/** What `verifyStoreDir` found. `mismatches` holds codes (`generation`, `tag_digest:50`, ...), never a key or a value. */
export interface StoreVerifyReport {
  /** `integrity`: redb's own checks refused the file; the other fields are then what was read before that. */
  verdict: 'ok' | 'mismatch' | 'integrity';
  integrity: string | null;
  brain_id: string | null;
  generation: number | null;
  engine_format_version: number | null;
  format_file_version: number | null;
  schema_version: number | null;
  keys: number;
  bytes: number;
  tags: Record<string, StoreTagDigest>;
  relations: Record<string, { rows: number; sha256: string }> | null;
  keyword_index: { state: 'complete' | 'incomplete' | 'absent'; cursor: number | null; pages_checked: number; ok: boolean } | null;
  mismatches: string[];
}

/** One primary row: column name to its `::text` value, or null. */
export type SeedRow = Record<string, string | null>;

/** One relation of the seed plan: the primary table and its primary key columns. */
export interface SeedRelationPlan {
  relation: string;
  key: string[];
  /** Whether `replaceRelationRows` can delete this relation's rows. `false`: it rejects `unsupported`. */
  removable: boolean;
}

/** A row's sort key and digest, both lowercase hex (src/shadow/follow-digest.ts). */
export interface SeedDigest {
  sort: string;
  digest: string;
}

/** A primary key `replaceRelationRows` applies: its sort key (hex) and its columns' `::text` values. */
export interface SeedFollowKey {
  sort: string;
  key: Record<string, string>;
}

/** What `replaceRelationRows` and `replaceInterval` did. */
export interface SeedFollowResult {
  upserted: number;
  deleted: number;
  /** Entries left as they were: written at a later generation than the call's. */
  skipped_older: number;
  /**
   * Stored rows removed because a row of the call took a unique natural key they held (two chunks trading
   * `chunk_index`). Their digest entries are gone too, so the relation differs from the primary until a reconcile
   * restores them: mark it dirty when this is above zero.
   */
  displaced: number;
  dropped: number;
  unmapped_columns: string[];
  losses: Record<string, number>;
}

export interface SeedIntervalDigest {
  rows: number;
  /** Lowercase hex sha256. */
  digest: string;
}

export interface SeedEntry {
  /** Lowercase hex of the sort key. */
  sort: string;
  /** Lowercase hex of the 32-byte row digest. */
  digest: string;
  /** The generation of the call that last wrote the entry (0: the import). */
  generation: number;
}

export interface SeedAllocatorCheck {
  relation: string;
  /** The id the store hands out next, as text. */
  counter: string;
  /** The primary's highest id, as text; null when its table is empty. */
  primary_max: string | null;
  /** The counter is above the primary's highest id (true when the table is empty). */
  ok: boolean;
}

export interface FactFingerprints {
  fingerprint: string;
  fingerprint_v1: string;
}

/** A primary table the seed leaves behind on purpose, and the read that differs on the seeded store. */
export interface SeedNotCopied {
  table: string;
  kind: 'jobs' | 'telemetry' | 'cache' | 'machine_local' | 'segmented_body' | 'lock_anchor';
  read: string;
  /** Rows of the table that are brain state: counted as the gap `gap`, not lost. */
  gap_rows: { gap: string; column: string; equals: string } | null;
}

export interface SeedPlan {
  relations: SeedRelationPlan[];
  /** `[table, relation]`: a table whose rows ride in the rows of `relation`. */
  carried: [string, string][];
  not_copied: SeedNotCopied[];
  /** Columns of copied relations the store cannot keep yet: a non-null value is the gap `gap`. */
  gap_columns: SeedGapColumn[];
}

export interface SeedGapColumn {
  table: string;
  column: string;
  gap: string;
}

/** What one `importRelation` batch did. `losses` counts values the store could not keep, by kind. */
export interface SeedImportResult {
  imported: number;
  skipped: number;
  dropped: number;
  unmapped_columns: string[];
  losses: Record<string, number>;
}

const NO_HELD_RECORD = 'this addon has no seedOwnerOnlyHeld: install the addon built with this gbrain';

const NO_STORED_SEED_ID = 'this addon has no storedSeedId: install the addon built with this gbrain';

/** How a caller opens the store beyond its path. */
export interface OpenRustStoreOptions {
  /**
   * Leave a store that holds a seed record at the format number it has. The shadow seed passes it when it opens a
   * store it may resume: it checks the build and the schema before it writes a row, and its first write moves the
   * store to the seeded-store number (rust/docs/store/format.md, format 26).
   */
  keepSeedFormat?: boolean;
  /** A created brain records this as its embedding identity; an existing brain keeps its own. */
  embedding?: { model: string; dimensions: number };
  /** False: the directory must already hold a brain; nothing is created and the open rejects `store_missing`. */
  createMissing?: boolean;
  /** This machine's write origin: its host id, or a way to mint one when the store resolves multi-user mode on and none was sent. */
  origin?: { hostId?: string; mint?: () => string };
  /** Test seam (groundwork G1): the store reports no `serialized_transactions`, so every lock skip refuses. */
  withholdSerializedTransactions?: boolean;
  /** The brain's folders are unseeded (served-brain gating): the opened brain and its read lane are marked (`markFoldersUnseeded`). */
  foldersUnseeded?: boolean;
}

/**
 * Opens (or creates) the brain store at `databasePath`. A second open of the same directory rejects `rust_store_locked`.
 * A created brain records `options.embedding` as its embedding identity; an existing brain keeps its own.
 */
export async function openRustStore(addon: object, databasePath: string, options: OpenRustStoreOptions = {}): Promise<RustStore> {
  const { Pool, Brain } = addon as StoreAddon;
  const pool = new Pool(STORE_POOL_THREADS, STORE_READ_THREADS);
  const brain = new Brain(pool);
  let multiuser = false;
  let opened: unknown;
  let commitLog = false;
  try {
    // The commit log and write origin sub-switches, sent only when set: an open without them sends what it always
    // sent. The brain's mode is resolved by this very open (the switch or its config row), so they go as requests the
    // store applies only when it resolves the mode on (I-0.v2). The host id comes from the caller (`origin`), which
    // reads it only when the switch itself is on or a sub-switch is set.
    const commitLogOn = rustMultiuserSubSwitch('GBRAIN_RUST_COMMIT_LOG', MODE_MAY_BE_ON);
    const writeOriginOn = rustMultiuserSubSwitch('GBRAIN_RUST_WRITE_ORIGIN', MODE_MAY_BE_ON);
    const replicaAckTimeout = rustMultiuserSetting('GBRAIN_RUST_REPLICA_ACK_TIMEOUT_MS', MODE_MAY_BE_ON);
    const replicaAckMaxWaiters = rustMultiuserSetting('GBRAIN_RUST_REPLICA_ACK_MAX_WAITERS', MODE_MAY_BE_ON);
    const writes = (hostId: string | undefined) => ({
      ...(commitLogOn ? { commitLog: true } : {}),
      ...(writeOriginOn ? { writeOrigin: true } : {}),
      ...((commitLogOn || writeOriginOn) && hostId ? { hostId } : {}),
      // Replica-ack settings (rust/docs/store/commit-log.md, "Replica acks"), as this process's environment holds them;
      // the store checks them, and only with the commit log on.
      ...(commitLogOn && replicaAckTimeout !== undefined ? { replicaAckTimeoutMs: replicaAckTimeout } : {}),
      ...(commitLogOn && replicaAckMaxWaiters !== undefined ? { replicaAckMaxWaiters } : {}),
    });
    const base = {
      schemaVersion: LATEST_SCHEMA_VERSION, createdBy: 'gbrain', chunkStrategy: SEED_CHUNK_STRATEGY,
      writeGateDetectorVersion: WRITE_GATE_DETECTOR_VERSION,
      ...(options.embedding ? { embeddingModel: options.embedding.model, embeddingDimensions: options.embedding.dimensions } : {}),
      // The environment half only: the store adds its own config row and reports the resolved answer (`multiuser`).
      ...(rustMultiuserFromEnv() ? { multiuser: true } : {}),
      // Sent only when the store must already be there, so every other open sends what it always sent.
      ...(options.createMissing === false ? { createMissing: false } : {}),
      ...(options.keepSeedFormat ? { keepSeedFormat: true } : {}),
      ...(options.withholdSerializedTransactions ? { withholdSerializedTransactions: true } : {}),
    };
    let info: { multiuser?: unknown; commit_log?: unknown } | null;
    try {
      info = await brain.open(databasePath, { ...base, ...writes(options.origin?.hostId) }) as typeof info;
    } catch (error) {
      // The store resolved multi-user mode on (its config row) and write origin needs this machine's id, which was not
      // sent because the mode was not known before the open: name the machine now and open again. Nothing was written.
      const needsHost = (writeOriginOn || commitLogOn) && !options.origin?.hostId && options.origin?.mint
        && String((error as { message?: unknown } | null)?.message ?? '').includes(HOST_ID_REQUIRED_TEXT);
      if (!needsHost) throw error;
      info = await brain.open(databasePath, { ...base, ...writes(options.origin!.mint!()) }) as typeof info;
    }
    multiuser = info?.multiuser === true;
    commitLog = info?.commit_log === true;
    opened = info;
  } catch (error) {
    await pool.shutdown(0).catch(() => undefined);
    throw mapStoreError(error, { member: 'connect' });
  }
  /** Runs one addon call, mapping its failure to the store error `member` names. */
  const call = async <T>(member: string, run: () => Promise<unknown>): Promise<T> => {
    try {
      return await run() as T;
    } catch (error) {
      throw mapStoreError(error, { member });
    }
  };
  const readBrain = typeof brain.withReadLane === 'function' ? brain.withReadLane() as StoreBrain : brain;
  if (options.foldersUnseeded === true) { markFoldersUnseeded(brain); markFoldersUnseeded(readBrain); }
  return {
    brain,
    readBrain,
    multiuser,
    serializedTransactions: storePromisesSerializedTransactions(opened),
    commitLog,
    // An addon built before the held record cannot keep it or the global marks: it refuses by name, whether or not this
    // primary is held, rather than seed a store that a later hold or global mark would leave reading open.
    importRelation: (seedId, relation, rows, digests) => call('importRelation', () => {
      if (typeof brain.seedOwnerOnlyHeld !== 'function') throw new Error(NO_HELD_RECORD);
      return brain.importRelation(seedId, relation, rows, digests ?? null);
    }),
    holdOwnerOnly: seedId => call('seedOwnerOnlyHeld', () => {
      if (typeof brain.seedOwnerOnlyHeld !== 'function') throw new Error(NO_HELD_RECORD);
      return brain.seedOwnerOnlyHeld(seedId);
    }),
    storedSeedId: () => call('storedSeedId', () => {
      if (typeof brain.storedSeedId !== 'function') throw new Error(NO_STORED_SEED_ID);
      return brain.storedSeedId();
    }),
    replaceRelationRows: (seedId, relation, generation, keys, rows, digests) =>
      call('replaceRelationRows', () => brain.replaceRelationRows(seedId, relation, generation, keys, rows, digests)),
    replaceInterval: (seedId, relation, generation, lo, hi, rows, digests) =>
      call('replaceInterval', () => brain.replaceInterval(seedId, relation, generation, lo, hi, rows, digests)),
    relationDigest: (seedId, relation, lo, hi) => call('relationDigest', () => brain.relationDigest(seedId, relation, lo, hi)),
    relationEntries: (seedId, relation, lo, hi, limit) => call('relationEntries', () => brain.relationEntries(seedId, relation, lo, hi, limit)),
    allocatorCheck: (seedId, primaryMax) => call('allocatorCheck', () => brain.allocatorCheck(seedId, primaryMax)),
    allocatorAdvance: (seedId, primaryFloor) => call('allocatorAdvance', () => brain.allocatorAdvance(seedId, primaryFloor)),
    factFingerprints: (texts) => call('factFingerprints', () => brain.factFingerprints(texts)),
    seedPlan: () => call('seedPlan', () => brain.seedPlan()),
    snapshotTo: (target, options) => call('snapshotTo', () => brain.snapshotTo(target, { v: 1, ...options })),
    snapshotCancel: opId => {
      if (typeof brain.snapshotCancel !== 'function') throw mapStoreError(new Error('this addon has no snapshotCancel'), { member: 'snapshotCancel' });
      return brain.snapshotCancel(opId) as boolean;
    },
    restoreCensus: (purgeRequestIds) => call('restoreCensus', () => brain.restoreCensus(purgeRequestIds)),
    restoreQuarantine: (plan) => call('restoreQuarantine', () => brain.restoreQuarantine(plan)),
    swapFence: (op, runId) => call('swapFence', () => brain.swapFence(op, runId ?? null)),
    async close() {
      try { await brain.close(); } finally { await pool.shutdown(STORE_SHUTDOWN_WAIT_MS).catch(() => undefined); }
    },
  };
}

/**
 * Reads the brain directory `dir` (a snapshot target, or the copy of a stopped store) without opening it the normal
 * way, so no format upgrade, repair or keyword index build can change it before it is compared. `expected` is the
 * manifest `snapshotTo` returned; without it the report states what the directory holds (rust/docs/store/snapshot.md,
 * "Verifying a copy"). A damaged file is the `integrity` verdict, not a rejection; a file that is missing or was not
 * closed cleanly rejects `rust_store_unreadable`.
 */
/**
 * Which seed owns the brain directory `dir`, read through a read-only open that writes no record (`Pool.storedSeedIdAt`; a record
 * file a crash left open gets redb's own recovery first, which rewrites pages but no record). `read` is false, with no seed id,
 * when that open cannot give an answer, so the caller asks through its own open instead. Then `transient` says the ask ran
 * and failed for a reason that may pass (`store_locked`, another handle holds the store; `store_io`, a short I/O error); it is
 * false for an addon built before `storedSeedIdAt` and for an answer about the store itself (a damaged store, an unknown
 * format), which stays the caller's refusal. `locked` says the failure was another handle holding the store. Never throws.
 */
export type StoredSeedProbe = { read: true; seedId: string | null } | { read: false; locked: boolean; transient: boolean };
export async function storedSeedIdAt(addon: object, dir: string): Promise<StoredSeedProbe> {
  const { Pool } = addon as { Pool?: new (threads: number) => StorePool & { storedSeedIdAt?: (dir: string) => Promise<unknown> } };
  if (typeof Pool !== 'function') return { read: false, locked: false, transient: false };
  let pool: (StorePool & { storedSeedIdAt?: (dir: string) => Promise<unknown> }) | null = null;
  try {
    pool = new Pool(1);
    if (typeof pool.storedSeedIdAt !== 'function') return { read: false, locked: false, transient: false };
    const held = await pool.storedSeedIdAt(dir);
    if (held === null || typeof held === 'string') return { read: true, seedId: held };
    return { read: false, locked: false, transient: false };
  } catch (error) { // silent-read-ok: a read-only open that cannot run hands the question to the caller's own open, which reports its error
    const code = storeErrorCode(error);
    return { read: false, locked: code === 'store_locked', transient: code === 'store_locked' || code === 'store_io' };
  } finally {
    await pool?.shutdown(STORE_SHUTDOWN_WAIT_MS).then(() => undefined, () => undefined);
  }
}

export async function verifyStoreDir(addon: object, dir: string, expected?: StoreSnapshotManifest): Promise<StoreVerifyReport> {
  const { Pool } = addon as { Pool: new (threads: number) => StorePool & { verifyStoreDir?: (dir: string, options: object) => Promise<unknown> } };
  const pool = new Pool(1);
  try {
    if (typeof pool.verifyStoreDir !== 'function') throw new Error('this addon has no verifyStoreDir');
    return await pool.verifyStoreDir(dir, { v: 1, ...(expected ? { expected } : {}) }) as StoreVerifyReport;
  } catch (error) {
    throw mapStoreError(error, { member: 'verifyStoreDir' });
  } finally {
    await pool.shutdown(STORE_SHUTDOWN_WAIT_MS).then(() => undefined, () => undefined);
  }
}

/**
 * The seed plan of this addon build, read without opening a store (`Pool#seedPlan`): no store, lock or writer, so it
 * answers while the shadow child holds the store. Advisory: the swap's fence step reads the store's own plan
 * (`seedPlan` RPC) and refuses when the two differ.
 */
export async function readSeedPlanWithoutStore(addon: object): Promise<SeedPlan> {
  const { Pool } = addon as { Pool: new (threads: number) => StorePool & { seedPlan?: () => unknown } };
  const pool = new Pool(1);
  try {
    if (typeof pool.seedPlan !== 'function') throw new Error('this addon has no Pool#seedPlan');
    return pool.seedPlan() as SeedPlan;
  } finally {
    await pool.shutdown(STORE_SHUTDOWN_WAIT_MS).then(() => undefined, () => undefined);
  }
}
