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
const READ_ONLY_REWRAP = Symbol.for('gbrain.readOnlyEngine.rewrap');
const READ_ONLY_META = Symbol.for('gbrain.readOnlyEngine.meta');
const READ_ONLY_ALLOW_PREVIEW_APPROVAL = Symbol.for('gbrain.readOnlyEngine.allowPreviewApprovalWrite');
const READ_ONLY_ALLOW_AUDIT_LOG = Symbol.for('gbrain.readOnlyEngine.allowAuditLog');
const READ_ONLY_SUPPRESSED = Symbol.for('gbrain.readOnlyEngine.previewApprovalSuppressed');
const READ_ONLY_SET_SUPPRESSED = Symbol.for('gbrain.readOnlyEngine.setPreviewApprovalSuppressed');
const READ_ONLY_AUX_GET = Symbol.for('gbrain.readOnlyEngine.auxGet');
const READ_ONLY_AUX_SET = Symbol.for('gbrain.readOnlyEngine.auxSet');
const RAW_ENGINE_SYMBOL = Symbol.for('gbrain.engine.raw');

type ReadOnlyMeta = { reason: string; opts?: ReadOnlyEngineOptions };

function getReadOnlyMeta(engine: unknown): ReadOnlyMeta | undefined {
  if (!engine || typeof engine !== 'object') return undefined;
  return (engine as Record<symbol, unknown>)[READ_ONLY_META] as ReadOnlyMeta | undefined;
}

/** Re-wrap a replacement inner engine (e.g. deadlineBoundEngine(base)) with the same read-only metadata. */
export function rewrapReadOnlyEngine(source: BrainEngine, inner: BrainEngine): BrainEngine {
  const meta = getReadOnlyMeta(source);
  return createReadOnlyEngine(inner, meta?.reason ?? 'read_only', meta?.opts);
}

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
  /**
   * Narrow ENG-O1 boundary for bare `gbrain repair` previews (without --dry-run/--preview):
   * keeps the engine fully read-only for all callers while allowing `saveApprovedSet` alone
   * to persist its `repair-approval` checkpoint so `--apply --expect <hash>` succeeds.
   */
  allowPreviewApprovalWrite?: boolean;
  /** Keep `disconnect()` as a no-op when borrowing a shared handle (e.g. BrainRegistry). */
  noDisconnect?: boolean;
  /** Allow security access_read_log auditing via the unwrapped engine on live `serve --access read-only`. */
  allowAuditLog?: boolean;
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
  'connected',
  'disconnecting',
  'ownerRole',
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
  '_pageTransaction',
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
  'holdsDatastoreLock',
  'batchRetry',
  'beginSnapshotRead',
  'setLocalStatementTimeout',
  'setPurgeProbeTimeout',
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
  'issueOauthTokens',
  'readSharedSkillCatalogIdentity',
  'readNoopEmbeddingCandidates',
  'searchRead',
  'readTransaction',
  'readSourceArchivedForShare',
  'readWorktreeAdmission',
  'listFenceFactRows',
  'listHeldRows',
  'listGuardedTakeRows',
  'listPageGitEffectsForStrip',
  'listHostConsumerRows',
]);

const isTruthyLockOpt = (val: unknown): boolean => {
  if (val === undefined || val === null || val === false || val === 'none') return false;
  if (typeof val === 'object') {
    const lock = (val as { lock?: unknown }).lock;
    return Boolean(lock) && lock !== 'none';
  }
  return Boolean(val);
};

/**
 * Per-method predicates returning true when a parameterized read facade call
 * would acquire a row lock or mutate transaction/planner state.
 */
const CONDITIONAL_LOCK_READ_CHECKS: Readonly<Record<string, (args: readonly unknown[]) => boolean>> = {
  readAccessTokenMemberGrant: (args) => (args[1] as { lock?: boolean } | undefined)?.lock !== false,
  readOAuthClientReceiptGrant: (args) => isTruthyLockOpt(args[1]),
  readAccessTokenReceiptGrant: (args) => isTruthyLockOpt(args[1]),
  readOAuthClientWriteGrant: (args) => isTruthyLockOpt(args[1]),
  readAccessTokenWriteGrant: (args) => isTruthyLockOpt(args[1]),
  readLocalWriterRow: (args) => isTruthyLockOpt(args[1]),
  readSourceMembership: (args) => isTruthyLockOpt(args[1]),
  readSourceState: (args) => isTruthyLockOpt(args[1]),
  readScopeSourceConfigs: (args) => isTruthyLockOpt(args[1]),
  getDecideProposal: (args) => Boolean(args[1]),
  getDecideReviewProposal: (args) => Boolean(args[1]),
  getTrustProposal: (args) => Boolean(args[1]),
  readLiveStoredBody: (args) => Boolean(args[2]),
  readFactWithdrawalClaim: (args) => isTruthyLockOpt(args[0]),
  readReplacementTarget: (args) => isTruthyLockOpt(args[0]),
  readWriterAdminState: (args) => isTruthyLockOpt(args[0]),
  readLedgerSource: (args) => Boolean((args[1] as { batch?: unknown } | undefined)?.batch),
};

const ALLOWED_READ_SQL_LEADS: ReadonlySet<string> = new Set([
  'SELECT',
  'WITH',
  'VALUES',
  'TABLE',
  'SHOW',
  'EXPLAIN',
  'SET',
  'DECLARE',
  'FETCH',
  'CLOSE',
]);

const ALLOWED_CURSOR_QUERY_LEADS: ReadonlySet<string> = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE']);

const ALLOWED_SET_LOCAL_GUCS: ReadonlySet<string> = new Set([
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'transaction_timeout',
  'jit',
  'enable_seqscan',
  'enable_indexscan',
  'enable_bitmapscan',
  'enable_nestloop',
  'enable_sort',
  'enable_material',
  'hnsw.iterative_scan',
  'hnsw.ef_search',
  'hnsw.max_scan_tuples',
  'ivfflat.probes',
  'plan_cache_mode',
  'timezone',
  'cursor_tuple_fraction',
  'work_mem',
  'app.scopes',
  'datestyle',
  'extra_float_digits',
  'bytea_output',
  'intervalstyle',
]);

const BLOCKED_SQL_FUNC_EXACT: ReadonlySet<string> = new Set([
  'nextval',
  'setval',
  'currval',
  'lastval',
  'pg_notify',
  'txid_current',
  'pg_current_xact_id',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'pg_switch_wal',
  'pg_export_snapshot',
  'pg_import_system_collations',
  'dblink',
]);

const BLOCKED_SQL_FUNC_PREFIXES: readonly string[] = [
  'pg_advisory_',
  'pg_try_advisory_',
  'lo_',
  'pg_create_',
  'pg_drop_',
  'pg_logical_',
  'pg_replication_',
  'pg_stat_reset',
  'dblink_',
];

function parseCallArgs(toks: readonly SqlToken[], openParenIdx: number): SqlToken[][] | null {
  if (toks[openParenIdx]?.text !== '(') return null;
  const args: SqlToken[][] = [];
  let cur: SqlToken[] = [];
  let depth = 1;
  for (let i = openParenIdx + 1; i < toks.length; i++) {
    const t = toks[i]!;
    if (!t.quoted && t.text === '(') { depth++; cur.push(t); continue; }
    if (!t.quoted && t.text === ')') {
      depth--;
      if (depth === 0) {
        if (cur.length > 0 || args.length > 0) args.push(cur);
        return args;
      }
      cur.push(t);
      continue;
    }
    if (depth === 1 && !t.quoted && t.text === ',') {
      args.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  return null;
}

function assertNoMutatingSqlFunctions(toks: readonly SqlToken[], member: string, reason: string, params?: readonly unknown[]): void {
  for (let i = 0; i < toks.length - 1; i++) {
    const t = toks[i]!;
    if (toks[i + 1]?.text !== '(' || toks[i + 1]?.quoted) continue;
    const fn = t.text.toLowerCase();
    if (BLOCKED_SQL_FUNC_EXACT.has(fn) || BLOCKED_SQL_FUNC_PREFIXES.some(p => fn.startsWith(p))) {
      throw new ReadOnlyEngineViolationError(member, reason, 'mutating/locking SQL function disallowed in read-only mode: ' + fn);
    }
    if (fn === 'set_config') {
      const callArgs = parseCallArgs(toks, i + 1);
      if (!callArgs || callArgs.length !== 3) {
        throw new ReadOnlyEngineViolationError(member, reason, 'set_config call disallowed in read-only mode');
      }
      const isLocal = callArgs[2]!;
      if (isLocal.length !== 1 || isLocal[0]!.quoted || isLocal[0]!.text.toUpperCase() !== 'TRUE') {
        throw new ReadOnlyEngineViolationError(member, reason, 'session-scoped set_config is disallowed in read-only mode');
      }
      const gucArg = callArgs[0]!;
      const literalGuc = gucArg.length === 1 ? gucArg[0]!.literal : undefined;
      if (typeof literalGuc === 'string') {
        if (!ALLOWED_SET_LOCAL_GUCS.has(literalGuc.toLowerCase())) {
          throw new ReadOnlyEngineViolationError(member, reason, 'disallowed set_config GUC in read-only mode: ' + literalGuc);
        }
        continue;
      }
      const isExactVectorSettingsUnnest = matchExactKeywords(toks, [
        'SELECT', 'SET_CONFIG', '(', 'NAME', ',', 'VALUE', ',', 'TRUE', ')',
        'FROM', 'UNNEST', '(', '$', '1', ':', ':', 'TEXT', '[', ']', ',', '$', '2', ':', ':', 'TEXT', '[', ']', ')',
        'AS', 'SETTINGS', '(', 'NAME', ',', 'VALUE', ')',
      ]);
      const isUnnestName = isExactVectorSettingsUnnest
        && Array.isArray(params?.[0]) && (params![0] as unknown[]).length > 0
        && (params![0] as unknown[]).every(v => typeof v === 'string' && ALLOWED_SET_LOCAL_GUCS.has(v.toLowerCase()));
      if (!isUnnestName) {
        throw new ReadOnlyEngineViolationError(member, reason, 'dynamic set_config GUC is disallowed in read-only mode');
      }
    }
  }
}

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

function isSqlIdentToken(t: SqlToken | undefined): boolean {
  return Boolean(t && (t.quoted || /^[A-Za-z_][A-Za-z0-9_$]*$/.test(t.text)));
}

function isAllowedReadOnlyDeclare(toks: readonly SqlToken[]): boolean {
  if (tokKw(toks[0]) !== 'DECLARE' || !isSqlIdentToken(toks[1])) return false;
  let i = 2;
  if (tokKw(toks[i]) === 'BINARY') i++;
  if (tokKw(toks[i]) === 'ASENSITIVE' || tokKw(toks[i]) === 'INSENSITIVE') i++;
  if (tokKw(toks[i]) === 'NO' && tokKw(toks[i + 1]) === 'SCROLL') i += 2;
  else if (tokKw(toks[i]) === 'SCROLL') i++;
  if (tokKw(toks[i]) !== 'CURSOR') return false;
  i++;
  if (tokKw(toks[i]) === 'WITHOUT' && tokKw(toks[i + 1]) === 'HOLD') i += 2;
  if (tokKw(toks[i]) !== 'FOR') return false;
  const qFirst = toks[i + 1];
  return Boolean(qFirst && (qFirst.text === '(' || ALLOWED_CURSOR_QUERY_LEADS.has(tokKw(qFirst))));
}

function consumeDigits(toks: readonly SqlToken[], start: number): number {
  let i = start;
  while (toks[i] && !toks[i]!.quoted && /^[0-9]+$/.test(toks[i]!.text)) i++;
  return i;
}

function isAllowedReadOnlyFetch(toks: readonly SqlToken[]): boolean {
  if (tokKw(toks[0]) !== 'FETCH') return false;
  let i = 1;
  const d1 = tokKw(toks[i]);
  if (d1 === 'NEXT' || d1 === 'PRIOR' || d1 === 'FIRST' || d1 === 'LAST' || d1 === 'ALL') {
    i++;
  } else if (d1 === 'FORWARD' || d1 === 'BACKWARD') {
    i++;
    if (tokKw(toks[i]) === 'ALL') i++;
    else i = consumeDigits(toks, i);
  } else if (d1 === 'ABSOLUTE' || d1 === 'RELATIVE') {
    i++;
    if ((toks[i]?.text === '-' || toks[i]?.text === '+') && !toks[i]!.quoted) i++;
    const next = consumeDigits(toks, i);
    if (next === i) return false;
    i = next;
  } else {
    const sign = (toks[i]?.text === '-' || toks[i]?.text === '+') && !toks[i]!.quoted;
    const next = consumeDigits(toks, sign ? i + 1 : i);
    if (sign && next === i + 1) return false;
    if (next > i) i = next;
  }
  if (tokKw(toks[i]) === 'FROM' || tokKw(toks[i]) === 'IN') i++;
  return i === toks.length - 1 && isSqlIdentToken(toks[i]);
}

function isAllowedReadOnlyClose(toks: readonly SqlToken[]): boolean {
  return tokKw(toks[0]) === 'CLOSE' && toks.length === 2 && isSqlIdentToken(toks[1]);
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
export function assertReadOnlySql(sql: string, member: string, reason: string, params?: readonly unknown[]): void {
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
    if (lead === 'EXPLAIN' && toks.some(t => { const kw = tokKw(t); return kw === 'ANALYZE' || kw === 'ANALYSE'; })) {
      throw new ReadOnlyEngineViolationError(member, reason, 'EXPLAIN ANALYZE is disallowed in read-only mode');
    }
    if (lead === 'SET' && !isAllowedReadOnlySet(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed SET statement in read-only mode');
    }
    if (lead === 'DECLARE' && !isAllowedReadOnlyDeclare(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed DECLARE cursor statement in read-only mode');
    }
    if (lead === 'FETCH' && !isAllowedReadOnlyFetch(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed FETCH statement in read-only mode');
    }
    if (lead === 'CLOSE' && !isAllowedReadOnlyClose(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'disallowed CLOSE statement in read-only mode');
    }
    if (hasRowLockClause(toks)) {
      throw new ReadOnlyEngineViolationError(member, reason, 'row-locking SELECT clause disallowed in read-only mode');
    }
    assertNoMutatingSqlFunctions(toks, member, reason, params);
  }
}

/** Classify any BrainEngine member name for read-only enforcement (fail-closed). */
export function classifyReadOnlyEngineMember(name: string): ReadOnlyMemberClass {
  if (TRANSACTION_MEMBERS.has(name)) return 'transaction';
  if (name === 'withReservedConnection') return 'reserved';
  if (name === 'keywordBoundedRead') return 'keyword_read';
  if (SAFE_LIFECYCLE_MEMBERS.has(name)) return 'lifecycle';
  if (BLOCKED_READ_EXCEPTIONS.has(name) || /For(?:Update|Share)$/.test(name)) return 'blocked';

  const kind = memberKind(name);
  if (kind === 'raw') return 'raw';
  if (kind === 'read_name') return 'read';
  return 'blocked';
}

function hasGetterDescriptor(target: object, prop: string): boolean {
  let obj: object | null = target;
  while (obj && obj !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    if (desc) return typeof desc.get === 'function';
    obj = Object.getPrototypeOf(obj);
  }
  return false;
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

export function allowsPreviewApprovalWrite(engine: unknown): boolean {
  return typeof engine === 'object' && engine !== null && (engine as Record<symbol, unknown>)[READ_ONLY_ALLOW_PREVIEW_APPROVAL] === true;
}

export function allowsAuditLog(engine: unknown): boolean {
  return typeof engine === 'object' && engine !== null && (engine as Record<symbol, unknown>)[READ_ONLY_ALLOW_AUDIT_LOG] === true;
}

export function notePreviewApprovalSuppressed(engine: unknown): void {
  if (typeof engine !== 'object' || engine === null) return;
  const fn = (engine as Record<symbol, unknown>)[READ_ONLY_SET_SUPPRESSED];
  if (typeof fn === 'function') fn(true);
}

export function wasPreviewApprovalSuppressed(engine: unknown): boolean {
  return typeof engine === 'object' && engine !== null && (engine as Record<symbol, unknown>)[READ_ONLY_SUPPRESSED] === true;
}

export function resetPreviewApprovalSuppressed(engine: unknown): void {
  if (typeof engine !== 'object' || engine === null) return;
  const fn = (engine as Record<symbol, unknown>)[READ_ONLY_SET_SUPPRESSED];
  if (typeof fn === 'function') fn(false);
}

export function getReadOnlyAux<T>(engine: unknown, key: symbol): T | undefined {
  if (typeof engine !== 'object' || engine === null) return undefined;
  const fn = (engine as Record<symbol, unknown>)[READ_ONLY_AUX_GET];
  return typeof fn === 'function' ? (fn(key) as T | undefined) : undefined;
}

export function setReadOnlyAux<T>(engine: unknown, key: symbol, value: T): void {
  if (typeof engine !== 'object' || engine === null) return;
  const fn = (engine as Record<symbol, unknown>)[READ_ONLY_AUX_SET];
  if (typeof fn === 'function') fn(key, value);
}

const FORWARDED_READ_ONLY_SYMBOLS: readonly symbol[] = [
  READ_ONLY_UNWRAP,
  READ_ONLY_REWRAP,
  READ_ONLY_META,
  READ_ONLY_ALLOW_PREVIEW_APPROVAL,
  READ_ONLY_ALLOW_AUDIT_LOG,
  READ_ONLY_SUPPRESSED,
  READ_ONLY_SET_SUPPRESSED,
  READ_ONLY_AUX_GET,
  READ_ONLY_AUX_SET,
];

/** Delegates all read-only metadata/hook symbols on a wrapper (e.g. createDegradedEngine) to its live engine. */
export function forwardReadOnlySymbols(target: object, getLive: () => BrainEngine | null): void {
  Object.defineProperty(target, READ_ONLY_MARKER, {
    get: () => { const live = getLive(); return live ? isReadOnlyEngine(live) : false; },
  });
  for (const sym of FORWARDED_READ_ONLY_SYMBOLS) {
    Object.defineProperty(target, sym, {
      get: () => { const live = getLive(); return live ? (live as unknown as Record<symbol, unknown>)[sym] : undefined; },
    });
  }
}

export function unwrapReadOnlyEngine(engine: BrainEngine): BrainEngine {
  let cur = engine;
  for (let i = 0; i < 8; i++) {
    const next = (cur as unknown as Record<symbol, BrainEngine | undefined>)[READ_ONLY_UNWRAP];
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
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
        return (sql: string, params?: unknown[], execOpts?: Parameters<ReservedConnection['executeRaw']>[2]) => {
          try {
            assertReadOnlySql(sql, 'withReservedConnection.executeRaw', reason, params);
          } catch (err) {
            if (err instanceof ReadOnlyEngineViolationError) opts?.onViolation?.(err);
            throw err;
          }
          return Reflect.apply(execFn, target, [sql, params, execOpts]);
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
            assertReadOnlySql(sql, 'keywordBoundedRead.executeRaw', reason, params);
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
  const existingMeta = isReadOnlyEngine(engine) ? getReadOnlyMeta(engine) : undefined;
  const allowApproval = opts?.allowPreviewApprovalWrite === true && (!isReadOnlyEngine(engine) || allowsPreviewApprovalWrite(engine));
  const allowAudit = opts?.allowAuditLog === true && (!isReadOnlyEngine(engine) || allowsAuditLog(engine));
  const noDisconnect = opts?.noDisconnect === true || existingMeta?.opts?.noDisconnect === true;
  if (
    isReadOnlyEngine(engine) &&
    !opts?.onViolation &&
    allowsPreviewApprovalWrite(engine) === allowApproval &&
    allowsAuditLog(engine) === allowAudit &&
    (existingMeta?.opts?.noDisconnect === true) === noDisconnect
  ) return engine;
  const base = unwrapReadOnlyEngine(engine);
  const outerOnViolation = existingMeta?.opts?.onViolation;
  const innerOnViolation = opts?.onViolation;
  const onViolation = outerOnViolation && innerOnViolation && outerOnViolation !== innerOnViolation
    ? (err: ReadOnlyEngineViolationError) => { outerOnViolation(err); innerOnViolation(err); }
    : innerOnViolation ?? outerOnViolation;
  const normalizedOpts: ReadOnlyEngineOptions | undefined = (onViolation || allowApproval || allowAudit || noDisconnect)
    ? {
        ...(onViolation ? { onViolation } : {}),
        ...(allowApproval ? { allowPreviewApprovalWrite: true } : {}),
        ...(allowAudit ? { allowAuditLog: true } : {}),
        ...(noDisconnect ? { noDisconnect: true } : {}),
      }
    : undefined;
  const meta: ReadOnlyMeta = { reason, opts: normalizedOpts };
  let previewApprovalSuppressed = false;
  const aux = new Map<symbol, unknown>();

  const proxy = new Proxy(engine, {
    get(target, prop) {
      if (prop === READ_ONLY_MARKER) return true;
      if (prop === READ_ONLY_UNWRAP) return unwrapReadOnlyEngine(base);
      if (prop === READ_ONLY_REWRAP) return (inner: BrainEngine) => createReadOnlyEngine(inner, meta.reason, meta.opts);
      if (prop === READ_ONLY_META) return meta;
      if (prop === READ_ONLY_ALLOW_PREVIEW_APPROVAL) return allowApproval;
      if (prop === READ_ONLY_ALLOW_AUDIT_LOG) return allowAudit;
      if (prop === READ_ONLY_SUPPRESSED) return previewApprovalSuppressed;
      if (prop === READ_ONLY_SET_SUPPRESSED) return (v: boolean) => { previewApprovalSuppressed = v; };
      if (prop === READ_ONLY_AUX_GET) return (k: symbol) => aux.get(k);
      if (prop === READ_ONLY_AUX_SET) return (k: symbol, v: unknown) => { aux.set(k, v); };
      if (prop === RAW_ENGINE_SYMBOL) return proxy;
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);
      if (prop === 'disconnect' && noDisconnect) return async () => {};
      if (prop === 'reconnect' && noDisconnect) return () => fail('reconnect', reason, normalizedOpts, 'reconnect is disallowed on a borrowed read-only engine');

      if (prop === 'connectionManager') {
        const cm = Reflect.get(target, prop, target);
        return cm && typeof cm === 'object' ? wrapReadOnlyConnectionManager(cm, reason, normalizedOpts) : cm;
      }

      if (prop === 'ownerOnlyMarkTriggers') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (triggerOpts?: { ensure?: boolean; installing?: boolean }) => {
          if (triggerOpts?.ensure || triggerOpts?.installing) {
            fail(prop, reason, normalizedOpts, 'trigger installation is disallowed in read-only mode');
          }
          return Reflect.apply(fn, target, [triggerOpts]);
        };
      }

      if (prop === 'purgeDeletedPages') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (olderThanHours: number, purgeOpts?: { dryRun?: boolean; excludeIds?: number[]; onlyIds?: number[] }) => {
          if (purgeOpts?.dryRun !== true) {
            fail(prop, reason, normalizedOpts, 'purgeDeletedPages requires dryRun: true in read-only mode');
          }
          return Reflect.apply(fn, target, [olderThanHours, purgeOpts]);
        };
      }

      if (prop === 'beginSnapshotRead') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (snapOpts?: { readOnly?: boolean }) => Reflect.apply(fn, target, [{ ...snapOpts, readOnly: true }]);
      }

      if (SAFE_DATA_PROPERTIES.has(prop)) {
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }

      if (hasGetterDescriptor(target, prop)) {
        fail(prop, reason, normalizedOpts, 'raw engine handle access is disallowed in read-only mode');
      }

      const cls = classifyReadOnlyEngineMember(prop);

      if (cls === 'read' || cls === 'lifecycle') {
        const val = Reflect.get(target, prop, target);
        if (typeof val !== 'function') return val;
        const lockCheck = CONDITIONAL_LOCK_READ_CHECKS[prop];
        if (lockCheck) {
          return (...args: unknown[]) => {
            if (lockCheck(args)) {
              fail(prop, reason, normalizedOpts, 'row-locking read option is disallowed in read-only mode');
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
            assertReadOnlySql(sql, prop, reason, params);
          } catch (err) {
            if (err instanceof ReadOnlyEngineViolationError) normalizedOpts?.onViolation?.(err);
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
            fail(prop, reason, normalizedOpts, 'ddl transaction is disallowed in read-only mode');
          }
          const safeOpts: TransactionOptions = { ...txOpts, readOnly: true };
          return fn.call(
            target,
            (tx: BrainEngine) => cb(createReadOnlyEngine(tx, reason, normalizedOpts)),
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
            (conn: ReservedConnection) => cb(wrapReadOnlyReservedConnection(conn, reason, normalizedOpts)),
            connOpts,
          );
      }

      if (cls === 'keyword_read') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        return (cb: (db: Pick<BrainEngine, 'executeRaw'>) => Promise<unknown>) =>
          fn.call(target, (db: Pick<BrainEngine, 'executeRaw'>) => cb(wrapReadOnlyKeywordDb(db, reason, normalizedOpts)));
      }

      const ownDesc = Object.getOwnPropertyDescriptor(target, prop);
      if (ownDesc && !ownDesc.configurable && !ownDesc.writable && !ownDesc.get) {
        fail(prop, reason, normalizedOpts);
      }
      return (..._args: unknown[]) => {
        fail(prop, reason, normalizedOpts);
      };
    },
  });

  return registerEngineView(proxy, viewedEngine(base));
}
