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
import { sqlWrites } from '../shadow/sql-writes.ts';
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
  'connectionManager',
  'connectedDatabaseUrl',
  'rlsScopeBindingEnabled',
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
  'withScopedReadTransaction',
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

const DISALLOWED_SQL_LEAD_RE = /^\s*(?:LOCK|ANALYZE|NOTIFY|LISTEN|UNLISTEN|DISCARD|PREPARE|DEALLOCATE|RESET|REASSIGN)\b/i;
const SESSION_SET_RE = /^\s*SET\b/i;
const ALLOWED_SET_LOCAL_RE = /^\s*SET\s+(?:LOCAL\s+(?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout|jit|hnsw\.iterative_scan|ivfflat\.probes|plan_cache_mode|timezone|cursor_tuple_fraction)\b|TRANSACTION\s+(?:READ\s+ONLY\b|ISOLATION\s+LEVEL\s+REPEATABLE\s+READ(?:\s+READ\s+ONLY)?\s*$))/i;
const ROW_LOCK_CLAUSE_RE = /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\bFOR\s+(?:KEY\s+)?SHARE\b/i;

/** Strip SQL comments and string literals before lightweight secondary keyword checks. */
function stripSqlCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl < 0 ? sql.length : nl + 1;
      out += ' ';
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (depth > 0 && i < sql.length) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      out += ' ';
    } else if (c === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
    } else if (c === '$' && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i, i + 130))) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 130))![0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end < 0 ? sql.length : end + tag.length;
      out += " '' ";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Verify that raw SQL executed through executeRaw / executeRawDirect /
 * ReservedConnection is strictly read-only. Throws ReadOnlyEngineViolationError
 * on any DML, DDL, migration, session mutation, lock, or unparsable SQL.
 */
export function assertReadOnlySql(sql: string, member: string, reason: string): void {
  const writes = sqlWrites(sql);
  if (writes.length > 0) {
    const summary = writes
      .map(w => (w.kind === 'relation' ? 'writes ' + w.relation : w.reason))
      .join(', ');
    throw new ReadOnlyEngineViolationError(member, reason, summary);
  }
  const stripped = stripSqlCommentsAndLiterals(sql);
  for (const stmt of stripped.split(';')) {
    const trimmed = stmt.trim();
    if (!trimmed) continue;
    if (DISALLOWED_SQL_LEAD_RE.test(trimmed)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed statement: ' + trimmed.split(/\s+/)[0]);
    }
    if (SESSION_SET_RE.test(trimmed) && !ALLOWED_SET_LOCAL_RE.test(trimmed)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed SET statement in read-only mode');
    }
    if (ROW_LOCK_CLAUSE_RE.test(trimmed)) {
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
  if (BLOCKED_READ_EXCEPTIONS.has(name)) return 'blocked';

  const kind = memberKind(name);
  if (kind === 'raw') return 'raw';
  if (kind === 'read_name') return 'read';
  return 'blocked';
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

      if (SAFE_DATA_PROPERTIES.has(prop)) {
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }

      const cls = classifyReadOnlyEngineMember(prop);

      if (cls === 'read' || cls === 'lifecycle') {
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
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
