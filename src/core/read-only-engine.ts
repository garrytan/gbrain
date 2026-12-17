/**
 * Shared fail-closed read-only / no-write guard for BrainEngine instances.
 *
 * Wraps any BrainEngine (PGLite, Postgres, Rust, or test double) in a Proxy
 * that refuses every write, delete, lock, schema/migration, raw SQL mutation,
 * raw handle escape, and unclassified method call with ReadOnlyEngineViolationError.
 *
 * Member classification derives from the CI-enforced engine member catalog
 * (src/shadow/write-map.ts) and raw SQL inspection uses the shared SQL lexer
 * (src/shadow/sql-writes.ts), so newly added write methods fail closed by
 * default rather than silently mutating state.
 */
import type { BrainEngine, ReservedConnection, TransactionOptions } from './engine.ts';
import { memberKind } from '../shadow/write-map.ts';
import { sqlWrites, tokenizeSql, type SqlToken } from '../shadow/sql-writes.ts';
import { registerEngineView, viewedEngine } from './persistence/switches.ts';

const READ_ONLY_MARKER = Symbol.for('gbrain.readOnlyEngine');
const READ_ONLY_UNWRAP = Symbol.for('gbrain.readOnlyEngine.unwrap');

export type ReadOnlyMemberClass =
  | 'read'
  | 'lifecycle'
  | 'raw'
  | 'transaction'
  | 'reserved'
  | 'keyword_read'
  | 'blocked';

export interface ReadOnlyEngineOptions {
  /** Optional observer invoked immediately before throwing ReadOnlyEngineViolationError. */
  onViolation?: (err: ReadOnlyEngineViolationError) => void;
}

export class ReadOnlyEngineViolationError extends Error {
  readonly code = 'read_only_violation' as const;
  readonly member: string;
  readonly reason: string;
  readonly detail?: string;

  constructor(member: string, reason: string, detail?: string) {
    super('Read-only engine refused mutation via ' + member + ' (' + reason + ')' + (detail ? ': ' + detail : ''));
    this.name = 'ReadOnlyEngineViolationError';
    this.member = member;
    this.reason = reason;
    this.detail = detail;
  }
}

/** Safe non-function properties and getters exposed on engine instances. */
const SAFE_DATA_PROPERTIES: ReadonlySet<string> = new Set([
  'kind',
  'capabilities',
  'isConnected',
  'walRepairReceipt',
  'vectorIterativeScan',
  'vectorScope',
  'keywordStatementTimeout',
  'keywordTimeouts',
  'brainChunkEstimate',
  'checkoutGauge',
  'poisonedDiscards',
  'onPoisoned',
  'poolIncidents',
  'poolHealth',
  'connectedDatabaseUrl',
  'rlsScopeBindingEnabled',
]);

/** Read-only metadata methods allowed on a proxied connectionManager (never raw pools or lifecycle mutators). */
const SAFE_CONNECTION_MANAGER_METHODS: ReadonlySet<string> = new Set([
  'isDualPoolActive',
  'hasDirectDdlRoute',
  'isSupabase',
  'isKillSwitchActive',
  'describeMode',
]);

/** Safe connection-lifecycle and non-mutating utility methods. */
const SAFE_LIFECYCLE_MEMBERS: ReadonlySet<string> = new Set([
  'connect',
  'disconnect',
  'reconnect',
  'registerBeforeDisconnect',
  'onCheckout',
  'closeRetainingLock',
  'holdsDatastoreLock',
  'batchRetry',
  'beginSnapshotRead',
  'setLocalStatementTimeout',
  'keywordStatementTimeoutSetting',
  'vectorIterativeScanSupported',
  'explainVectorSearch',
  'getPoolDiagnostics',
  'getBulkRetryOpts',
  'matchTakeRows',
]);

/** Transaction wrappers that must enforce read-only execution and recursively wrap tx. */
const TRANSACTION_MEMBERS: ReadonlySet<string> = new Set([
  'transaction',
  'transactionDirect',
]);

/**
 * Members whose name matches a read prefix or READ_ONLY_MEMBERS in write-map.ts
 * (because they do not replicate rows to the shadow follower), yet acquire write
 * locks or mutate transaction write context and must therefore be blocked in
 * read-only mode.
 */
const BLOCKED_READ_EXCEPTIONS: ReadonlySet<string> = new Set([
  'setWriteContext',
  'selectClaimableEffect',
  'selectClaimableLaneHead',
  'selectClaimableWrite',
  'lockNoopEmbeddingWindow',
  'lockLivePagesByKey',
  'lockActiveAccessTokens',
  'lockDreamMapConfigRow',
  'lockLegacyAccessTokens',
  'lockPurgeSource',
  'readCredentialBindingForUpdate',
]);

/** Parameterized read facade methods that acquire row locks when passed a truthy lock arg/option. */
const LOCK_OPTION_READ_MEMBERS: ReadonlySet<string> = new Set([
  'readSourceMembership',
  'readScopeSourceConfigs',
  'getDecideProposal',
  'getDecideReviewProposal',
  'readAccessTokenReceiptGrant',
  'readOAuthClientReceiptGrant',
  'readAccessTokenMemberGrant',
  'readLocalWriterRow',
  'readOAuthClientWriteGrant',
  'readAccessTokenWriteGrant',
]);

const ALLOWED_READ_SQL_LEADS: ReadonlySet<string> = new Set([
  'SELECT',
  'WITH',
  'VALUES',
  'TABLE',
  'SHOW',
  'EXPLAIN',
  'SET',
]);

const ALLOWED_SET_LOCAL_GUCS: ReadonlySet<string> = new Set([
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'jit',
  'enable_seqscan',
  'enable_indexscan',
  'enable_bitmapscan',
  'enable_nestloop',
  'hnsw.iterative_scan',
  'hnsw.ef_search',
  'ivfflat.probes',
  'plan_cache_mode',
  'timezone',
  'cursor_tuple_fraction',
  'work_mem',
]);

const tokKw = (t: SqlToken | undefined): string => (t && !t.quoted ? t.text.toUpperCase() : '');

function matchExactKeywords(toks: readonly SqlToken[], expected: readonly string[]): boolean {
  if (toks.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const t = toks[i]!;
    if (t.quoted) return false;
    if (t.text.toUpperCase() !== expected[i]) return false;
  }
  return true;
}

function isAllowedReadOnlySet(toks: readonly SqlToken[]): boolean {
  if (
    matchExactKeywords(toks, ['SET', 'TRANSACTION', 'READ', 'ONLY']) ||
    matchExactKeywords(toks, ['SET', 'TRANSACTION', 'ISOLATION', 'LEVEL', 'REPEATABLE', 'READ']) ||
    matchExactKeywords(toks, ['SET', 'TRANSACTION', 'ISOLATION', 'LEVEL', 'REPEATABLE', 'READ', 'READ', 'ONLY']) ||
    matchExactKeywords(toks, ['SET', 'TRANSACTION', 'ISOLATION', 'LEVEL', 'REPEATABLE', 'READ', ',', 'READ', 'ONLY'])
  ) {
    return true;
  }
  // SET LOCAL <guc> (=|TO) <single scalar value>
  if (tokKw(toks[0]) !== 'SET' || tokKw(toks[1]) !== 'LOCAL') return false;
  let idx = 2;
  const gucFirst = toks[idx];
  if (!gucFirst || gucFirst.quoted) return false;
  let guc = gucFirst.text.toLowerCase();
  idx++;
  if (toks[idx]?.text === '.' && !toks[idx]!.quoted && toks[idx + 1] && !toks[idx + 1]!.quoted) {
    guc += '.' + toks[idx + 1]!.text.toLowerCase();
    idx += 2;
  }
  if (!ALLOWED_SET_LOCAL_GUCS.has(guc)) return false;
  const op = tokKw(toks[idx]);
  if (op !== '=' && op !== 'TO') return false;
  idx++;
  const remaining = toks.slice(idx);
  if (remaining.length === 0) return false;
  // Accept a single literal, single keyword/ident (off/on/default), or numeric token sequence (e.g. 5000, -1, 0.5)
  if (remaining.length === 1) {
    const t = remaining[0]!;
    return !t.quoted && t.text !== ',' && t.text !== '(' && t.text !== ')';
  }
  return remaining.every(t => !t.quoted && /^[0-9.+-]+$/.test(t.text));
}

function hasRowLockClause(toks: readonly SqlToken[]): boolean {
  for (let i = 0; i < toks.length; i++) {
    if (tokKw(toks[i]) !== 'FOR') continue;
    const next = tokKw(toks[i + 1]);
    if (next === 'UPDATE' || next === 'SHARE') return true;
    if (next === 'KEY' && tokKw(toks[i + 2]) === 'SHARE') return true;
    if (next === 'NO' && tokKw(toks[i + 2]) === 'KEY' && tokKw(toks[i + 3]) === 'UPDATE') return true;
  }
  return false;
}

/**
 * Verify that raw SQL executed through executeRaw / executeRawDirect /
 * ReservedConnection is strictly read-only. Throws ReadOnlyEngineViolationError
 * on any DML, DDL, migration, session mutation, transaction breakout, lock, or unparsable SQL.
 */
export function assertReadOnlySql(sql: string, member: string, reason: string): void {
  const writes = sqlWrites(sql);
  if (writes.length > 0) {
    const summary = writes
      .map(w => (w.kind === 'relation' ? 'writes ' + w.relation : w.reason))
      .join(', ');
    throw new ReadOnlyEngineViolationError(member, reason, summary);
  }
  let stmts: SqlToken[][];
  try {
    stmts = tokenizeSql(sql);
  } catch {
    throw new ReadOnlyEngineViolationError(member, reason, 'unparsable SQL');
  }
  for (const toks of stmts) {
    const first = toks[0];
    if (!first) continue;
    const lead = tokKw(first);
    if (first.text !== '(' && !ALLOWED_READ_SQL_LEADS.has(lead)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed statement: ' + (lead || first.text));
    }
    if (lead === 'EXPLAIN' && toks.some(t => tokKw(t) === 'ANALYZE')) {
      throw new ReadOnlyEngineViolationError(member, reason, 'EXPLAIN ANALYZE is disallowed in read-only mode');
    }
    if (lead === 'SET' && !isAllowedReadOnlySet(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed SET statement in read-only mode');
    }
    if (hasRowLockClause(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'row-locking SELECT clause disallowed in read-only mode');
    }
  }
}

/** Classify any BrainEngine member name for read-only enforcement (fail-closed). */
export function classifyReadOnlyEngineMember(name: string): ReadOnlyMemberClass {
  if (TRANSACTION_MEMBERS.has(name)) return 'transaction';
  if (name === 'withReservedConnection') return 'reserved';
  if (name === 'keywordBoundedRead') return 'keyword_read';
  if (SAFE_LIFECYCLE_MEMBERS.has(name)) return 'lifecycle';
  if (BLOCKED_READ_EXCEPTIONS.has(name) || /ForUpdate$/.test(name)) return 'blocked';

  const kind = memberKind(name);
  if (kind === 'raw') return 'raw';
  if (kind === 'read_name') return 'read';
  return 'blocked';
}

function hasTruthyLockArg(args: readonly unknown[]): boolean {
  const second = args[1];
  if (second === undefined || second === null || second === false || second === 'none') return false;
  if (typeof second === 'object') {
    const lock = (second as { lock?: unknown }).lock;
    return Boolean(lock) && lock !== 'none';
  }
  return Boolean(second);
}

function wrapReadOnlyConnectionManager(
  cm: object,
  reason: string,
  opts?: ReadOnlyEngineOptions,
): object {
  return new Proxy(cm, {
    get(target, prop) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);
      if (SAFE_CONNECTION_MANAGER_METHODS.has(prop)) {
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }
      return (..._args: unknown[]) => {
        fail('connectionManager.' + prop, reason, opts, 'raw connection pool access is disallowed in read-only mode');
      };
    },
  });
}

export function isReadOnlyEngine(engine: unknown): boolean {
  return typeof engine === 'object' && engine !== null && (engine as Record<symbol, unknown>)[READ_ONLY_MARKER] === true;
}

export function unwrapReadOnlyEngine(engine: BrainEngine): BrainEngine {
  return ((engine as unknown as Record<symbol, BrainEngine | undefined>)[READ_ONLY_UNWRAP]) ?? engine;
}

function fail(
  member: string,
  reason: string,
  opts: ReadOnlyEngineOptions | undefined,
  detail?: string,
): never {
  const err = new ReadOnlyEngineViolationError(member, reason, detail);
  opts?.onViolation?.(err);
  throw err;
}

function wrapReadOnlyReservedConnection(
  conn: ReservedConnection,
  reason: string,
  opts?: ReadOnlyEngineOptions,
): ReservedConnection {
  return new Proxy(conn, {
    get(target, prop, receiver) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);
      if (prop === 'executeRaw') {
        const execFn = Reflect.get(target, prop, receiver);
        if (typeof execFn !== 'function') return execFn;
        return (sql: string, params?: unknown[]) => {
          try {
            assertReadOnlySql(sql, 'withReservedConnection.executeRaw', reason);
          } catch (err) {
            if (err instanceof ReadOnlyEngineViolationError) opts?.onViolation?.(err);
            throw err;
          }
          return Reflect.apply(execFn, target, [sql, params]);
        };
      }
      fail('withReservedConnection.' + prop, reason, opts);
    },
  });
}

function wrapReadOnlyKeywordDb(
  db: Pick<BrainEngine, 'executeRaw'>,
  reason: string,
  opts?: ReadOnlyEngineOptions,
): Pick<BrainEngine, 'executeRaw'> {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);
      if (prop === 'executeRaw') {
        const execFn = Reflect.get(target, prop, receiver);
        if (typeof execFn !== 'function') return execFn;
        return (sql: string, params?: unknown[], execOpts?: Parameters<BrainEngine['executeRaw']>[2]) => {
          try {
            assertReadOnlySql(sql, 'keywordBoundedRead.executeRaw', reason);
          } catch (err) {
            if (err instanceof ReadOnlyEngineViolationError) opts?.onViolation?.(err);
            throw err;
          }
          return Reflect.apply(execFn, target, [sql, params, execOpts]);
        };
      }
      fail('keywordBoundedRead.' + prop, reason, opts);
    },
  });
}

/**
 * Wrap any BrainEngine in a fail-closed read-only proxy.
 *
 * - Blocks all write, delete, migration/schema, lock, raw-handle, and unknown members.
 * - Inspects executeRaw / executeRawDirect SQL via assertReadOnlySql().
 * - Forces { readOnly: true } on transaction / transactionDirect and wraps nested tx.
 * - Wraps withReservedConnection and keywordBoundedRead callbacks.
 * - Registers the proxy via registerEngineView() so read-only WeakMap views resolve cleanly.
 */
export function createReadOnlyEngine(
  engine: BrainEngine,
  reason: string,
  opts?: ReadOnlyEngineOptions,
): BrainEngine {
  if (isReadOnlyEngine(engine) && !opts?.onViolation) return engine;
  const base = unwrapReadOnlyEngine(engine);

  const proxy = new Proxy(engine, {
    get(target, prop) {
      if (prop === READ_ONLY_MARKER) return true;
      if (prop === READ_ONLY_UNWRAP) return base;
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);

      if (prop === 'connectionManager') {
        const cm = Reflect.get(target, prop, target);
        return cm && typeof cm === 'object' ? wrapReadOnlyConnectionManager(cm, reason, opts) : cm;
      }

      if (prop === 'ownerOnlyMarkTriggers') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (triggerOpts?: { ensure?: boolean; installing?: boolean }) => {
          if (triggerOpts?.ensure || triggerOpts?.installing) {
            fail(prop, reason, opts, 'trigger installation is disallowed in read-only mode');
          }
          return Reflect.apply(fn, target, [triggerOpts]);
        };
      }

      if (SAFE_DATA_PROPERTIES.has(prop)) {
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }

      const cls = classifyReadOnlyEngineMember(prop);

      if (cls === 'read' || cls === 'lifecycle') {
        const val = Reflect.get(target, prop, target);
        if (typeof val !== 'function') return val;
        if (LOCK_OPTION_READ_MEMBERS.has(prop)) {
          return (...args: unknown[]) => {
            if (hasTruthyLockArg(args)) {
              fail(prop, reason, opts, 'row-locking read option is disallowed in read-only mode');
            }
            return Reflect.apply(val, target, args);
          };
        }
        return val.bind(target);
      }

      if (cls === 'raw') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (sql: string, params?: unknown[], execOpts?: unknown) => {
          try {
            assertReadOnlySql(sql, prop, reason);
          } catch (err) {
            if (err instanceof ReadOnlyEngineViolationError) opts?.onViolation?.(err);
            throw err;
          }
          return fn.call(target, sql, params, execOpts);
        };
      }

      if (cls === 'transaction') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (cb: (tx: BrainEngine) => Promise<unknown>, txOpts?: TransactionOptions) => {
          if (txOpts?.ddl) {
            fail(prop, reason, opts, 'ddl transaction is disallowed in read-only mode');
          }
          const safeOpts: TransactionOptions = { ...txOpts, readOnly: true };
          return fn.call(
            target,
            (tx: BrainEngine) => cb(createReadOnlyEngine(tx, reason, opts)),
            safeOpts,
          );
        };
      }

      if (cls === 'reserved') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (cb: (conn: ReservedConnection) => Promise<unknown>, connOpts?: unknown) =>
          fn.call(
            target,
            (conn: ReservedConnection) => cb(wrapReadOnlyReservedConnection(conn, reason, opts)),
            connOpts,
          );
      }

      if (cls === 'keyword_read') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (cb: (db: Pick<BrainEngine, 'executeRaw'>) => Promise<unknown>) =>
          fn.call(target, (db: Pick<BrainEngine, 'executeRaw'>) => cb(wrapReadOnlyKeywordDb(db, reason, opts)));
      }

      const descriptor = Object.getOwnPropertyDescriptor(target, prop)
        ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target) ?? {}, prop);
      if (descriptor?.get) {
        fail(prop, reason, opts, 'raw engine handle access is disallowed in read-only mode');
      }
      return (..._args: unknown[]) => {
        fail(prop, reason, opts);
      };
    },
  });

  return registerEngineView(proxy, viewedEngine(base));
}
