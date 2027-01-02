/** Engine-free CLI routing to the process that already owns a PGLite brain. */
import { assertPreviewNamed } from './purge-params.ts';
import { randomUUID } from 'node:crypto';
import { hookSessionCwd } from '../session-cwd.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, type GBrainConfig } from '../config.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { loadMounts, mountToEngineConfig, type MountEntry } from '../brain-registry.ts';
import { inspectLockHolder, type LockHolderInfo } from '../pglite-lock.ts';
import { inspectPgliteDatabasePath } from '../pglite-path-inspect.ts';
import { resolveSourceIdEngineFree } from '../source-resolver.ts';
import { opError, opOwnsSource, OperationError } from '../ops/contract.ts';
import { readFix, trustedCliRequired } from '../ops/op-fix.ts';
import { parseWriteRequestId } from './preconditions.ts';
import { isWriteRequestId } from './types.ts';
import {
  isPersistenceIpcMutation, isPersistenceIpcOperation, isPersistenceIpcRegistration,
  persistenceSocketPathForConfig, requestPersistenceCapabilities, requestPersistenceOperation,
  PERSISTENCE_IPC_TIMEOUT_MS, PersistenceIpcTransportError, type PersistenceIpcCapabilities, type PersistenceIpcRegistration, type PersistenceIpcRequest,
  listenerCapacity, requestPersistenceAdministration, ownerAdministers, readUsesProvider, LOCAL_CLI_OWNER_OPERATIONS, PERSISTENCE_IPC_READ_EXTENSIONS, PERSISTENCE_META_KEY, PERSISTENCE_ROOM_MARKED_KEY, PERSISTENCE_ROOM_MAX_CHARS,
} from './ipc.ts';
import type { PersistenceAdminOperation } from './admin-contract.ts';
import type { BehaviorEnvDifference } from '../cli-socket/identity.ts';
import { currentCliWriteWait, refusedAttempt, replayWhilePending, writeExchangeBudget } from './write-wait.ts';
import { persistenceResidentOwner } from './resident-owner.ts';
import { noteResolvedBrain } from '../fix-routing.ts';

function noDiscoveryPath(message: string, holder: LockHolderInfo, brainId?: string): OperationError {
  const who = holder.pid ? `process ${holder.pid}${holder.subcommand ? ` (gbrain ${holder.subcommand})` : ''}` : 'another process';
  return opError('owner_unavailable', message,
    `${who} holds ${brainId ? `brain ${brainId}'s` : 'this brain\'s'} PGLite lock but publishes no persistence socket, usually an older gbrain serve. Ask the user to stop or upgrade that process, then run the command again; nothing was sent to it.`,
    { fix: readFix('Shows the brain\'s lock holder and persistence state, read-only.', { argv: ['gbrain', 'doctor', ...(brainId ? ['--brain', brainId] : []), '--json'] }) });
}

/**
 * #12508: the serve must not answer this read, and the engine path cannot either (the serve holds the lock), so the refusal
 * names the variables that differ and how to run the read without stopping the user's agent. Never a value.
 */
function readEnvRefusal(operation: string, holder: LockHolderInfo, differences: readonly BehaviorEnvDifference[]): OperationError {
  const list = (names: string[]) => names.join(', ');
  const shellOnly = differences.filter(d => d.inCli && !d.inServe).map(d => d.name);
  const serveOnly = differences.filter(d => d.inServe && !d.inCli).map(d => d.name);
  const changed = differences.filter(d => d.inServe && d.inCli).map(d => d.name);
  const how = [
    ...(shellOnly.length ? [`${list(shellOnly)} ${shellOnly.length > 1 ? 'are' : 'is'} set in this shell only: run the command without ${shellOnly.length > 1 ? 'them' : 'it'} (env ${shellOnly.map(name => `-u ${name}`).join(' ')} gbrain ...)`] : []),
    ...(serveOnly.length ? [`${list(serveOnly)} ${serveOnly.length > 1 ? 'are' : 'is'} set for the serve only: set ${serveOnly.length > 1 ? 'them' : 'it'} in this shell too`] : []),
    ...(changed.length ? [`${list(changed)} ${changed.length > 1 ? 'have' : 'has'} a different value in each: use the serve's value here`] : []),
  ].join('. ');
  return opError('pglite_busy', `The running gbrain serve${holder.pid ? ` (PID ${holder.pid})` : ''} holds this brain, and ${operation} could answer differently there: ${list(differences.map(d => d.name))} differ${differences.length > 1 ? '' : 's'} between this shell and that server.`,
    `${how}. Or call the ${operation} tool on the connected gbrain MCP server, which answers with the server's own settings. There is no need to stop the server.${operation === 'search' ? ' A search with match set to keyword uses no provider, so provider keys may differ.' : ''}`,
    { reason: 'live_serve', detail: `read_env_differs=${differences.map(d => d.name).join(',')}`, retryable: false, docs: 'docs/ENGINES.md#pglite-live-serve' });
}

/** Whether the running serve's own published policy says enforcement is off. Read without opening the brain, for a serve too old to check a call itself; a missing, stale or unreadable copy says nothing, and neither does the host brain's copy about a mounted brain. */
async function servedPolicyNotEnforced(): Promise<boolean> {
  const served = (await import('../policy/served.ts')).readServedFile();
  return served.state === 'ok' && !served.snapshot.enforcement.unverified && served.snapshot.enforcement.mode !== 'enforced';
}

const mountFor = (brainId: string, mounts: readonly MountEntry[]) => mounts.find(m => m.id === brainId) ?? mounts.find(m => m.alias === brainId);
/** The mount id `brainId` selects, the name gbrain prints for that brain. */
export const mountIdOf = (brainId: string, mounts: readonly MountEntry[]): string => mountFor(brainId, mounts)?.id ?? brainId;

/** The brain axis must be resolved before inspecting any host lock/socket. */
export function persistenceConfigForBrain(
  hostConfig: GBrainConfig | null,
  brainId: string,
  mounts: readonly MountEntry[],
): GBrainConfig | null {
  if (brainId === 'host') return hostConfig;
  const mount = mountFor(brainId, mounts);
  if (!mount || mount.enabled === false) {
    throw opError('invalid_params', `Brain '${brainId}' is not an enabled mount.`,
      'Pass --brain host or the id or alias of an enabled mount (`gbrain mounts list --json` shows them); re-enabling a disabled mount is the user\'s call.',
      { fix: readFix('Lists mounted brains with their ids, aliases and enabled state.', { argv: ['gbrain', 'mounts', 'list', '--json'] }) });
  }
  const eng = mountToEngineConfig(mount);
  return { engine: eng.engine, database_path: eng.database_path, database_url: eng.database_url, mounted: true } as GBrainConfig;
}

/**
 * The persistence config of the brain a resident serve's engine opened, resolved
 * exactly as the CLI resolves it (--brain, GBRAIN_BRAIN_ID, .gbrain-mount, mount
 * path), so a mounted serve binds the owner socket the CLI probes (#5237).
 * Host-level settings stay; only the datastore identity follows the mount.
 */
export function residentPersistenceConfig(hostConfig: GBrainConfig | null, cwd = hookSessionCwd()): GBrainConfig | null {
  const brainId = resolveBrainId(getCliOptions().brain, cwd);
  if (brainId === 'host') return hostConfig;
  const brain = persistenceConfigForBrain(hostConfig, brainId, loadMounts())!;
  return { ...hostConfig, engine: brain.engine, database_path: brain.database_path, database_url: brain.database_url, mounted: true } as GBrainConfig;
}

/** Reads an existing registration only. Revocation/missing credentials never create a new principal. */
export function readPersistenceCliRegistration(brainId: string): PersistenceIpcRegistration {
  // Capability validation has already constrained this filename component to a UUID.
  const id = isWriteRequestId(brainId) ? brainId.toLowerCase() : undefined;
  if (!id) {
    throw opError('permission_denied', 'Missing durable brain identity.',
      'The resident owner reported no durable brain identity, so this CLI cannot select its writer registration. Check the brain\'s persistence state; if an older owner is running, the user restarts it after upgrading.',
      { fix: readFix('Shows the brain\'s persistence identity and lock holder, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) });
  }
  let value: unknown;
  try { value = JSON.parse(readFileSync(join(configDir(), 'persistence', `${id}.cli.json`), 'utf8')); }
  catch { throw new OperationError('permission_denied', 'This CLI has no readable durable writer registration for the selected brain.',
    'Register or explicitly regrant the CLI writer on this brain, then retry the same request ID.'); }
  if (!isPersistenceIpcRegistration(value) || value.lane !== 'cli') {
    throw trustedCliRequired('The local CLI writer registration is invalid.');
  }
  return value;
}

/**
 * `room`: the owner's marks for the room the request named (GBRA-498); absent when the owner predates room marks.
 * `room.call_notices`: the call's own rendered notices beside those marks (#12387).
 * `meta`: a call's degraded stamp and rendered notices (G8; writes since #12387); absent when the owner predates them.
 */
export type LocalDelegationResult = { handled: false }
  | { handled: true; result: unknown; room?: { meta: unknown; notices: unknown[]; call_notices?: unknown }; meta?: Record<string, unknown> };

function delegatedResult(result: unknown, roomSent: boolean, metaSent = false): LocalDelegationResult {
  const withMeta = metaSent && result !== null && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>)[PERSISTENCE_META_KEY] as { result?: unknown; meta?: unknown } | undefined : undefined;
  if (withMeta && typeof withMeta === 'object') {
    const meta = withMeta.meta && typeof withMeta.meta === 'object' && !Array.isArray(withMeta.meta) ? withMeta.meta as Record<string, unknown> : {};
    return { handled: true, result: withMeta.result, meta };
  }
  const marked = roomSent && result !== null && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>)[PERSISTENCE_ROOM_MARKED_KEY] as { result?: unknown; meta?: unknown; notices?: unknown; call_notices?: unknown } | undefined : undefined;
  if (!marked || typeof marked !== 'object') return { handled: true, result };
  return { handled: true, result: marked.result, room: { meta: marked.meta, notices: Array.isArray(marked.notices) ? marked.notices : [], call_notices: marked.call_notices } };
}

/** How long a caller waits for a serve that already holds the datastore to bind its owner socket. */
export const OWNER_STARTUP_WAIT_MS = 3_000;
/** How long a caller waits for a busy serve's first answer, unless its own deadline is shorter. PGLite runs a statement on the serve's only thread, so during a long one it answers nobody; a serve that is gone closes the connection at once. */
export const OWNER_BUSY_WAIT_MS = 60_000;

/**
 * The resident owner's capabilities. A `gbrain serve` takes the datastore lock before it binds its persistence
 * socket (the MCP handshake sits in between), so a call that lands in that window finds a serve holder and no
 * socket. That is an owner starting, not an owner gone: the probe is repeated for a bounded wait while the same
 * serve still holds the lock; a holder that is not a serve, a released lock or any answer other than "no socket"
 * ends the wait at once. A serve in the middle of a long statement is given `OWNER_BUSY_WAIT_MS` to answer (#12324).
 * Never falls through to the engine path.
 */
async function residentOwnerCapabilities(socketPath: string, reinspect: () => LockHolderInfo | Promise<LockHolderInfo>, holder: LockHolderInfo,
  startupWaitMs = OWNER_STARTUP_WAIT_MS, timeoutMs = OWNER_BUSY_WAIT_MS): Promise<PersistenceIpcCapabilities> {
  const deadline = Date.now() + startupWaitMs;
  for (;;) {
    try { return await requestPersistenceCapabilities(socketPath, holder.serve === true ? Math.min(timeoutMs, OWNER_BUSY_WAIT_MS) : undefined); }
    catch (error) {
      const starting = error instanceof PersistenceIpcTransportError && !error.timedOut && holder.serve === true && Date.now() < deadline;
      if (!starting) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
      const again = await reinspect();
      if (!again.held || again.serve !== true || again.pid !== holder.pid) throw error;
    }
  }
}

/** Marks a read whose own deadline passed unanswered. A write keeps "outcome unknown": it may still commit. */
function atReadDeadline(error: unknown, operation: string, timeoutMs = PERSISTENCE_IPC_TIMEOUT_MS): unknown {
  if (error instanceof PersistenceIpcTransportError && (error.timedOut || error.deadlinePassed) && !isPersistenceIpcMutation(operation)) error.readDeadlineMs = timeoutMs;
  return error;
}

/** `atReadDeadline` for a wait on a busy serve: a caller's deadline past `OWNER_BUSY_WAIT_MS` has not passed when that wait ends. */
export function atCallerDeadline(error: unknown, operation: string, timeoutMs: number | undefined): unknown {
  return timeoutMs !== undefined && timeoutMs <= OWNER_BUSY_WAIT_MS ? atReadDeadline(error, operation, timeoutMs) : error;
}

/** Administration uses a separate CLI-only envelope and never manufactures a new credential. */
export async function maybeDelegateLocalAdministration(
  operation: PersistenceAdminOperation, params: Record<string, unknown>, config: GBrainConfig,
  options: { timeoutMs?: number; startupWaitMs?: number } = {},
): Promise<LocalDelegationResult> {
  return namingRequest(params.request_id, false, () => delegateAdministration(operation, params, config, options));
}

async function delegateAdministration(operation: PersistenceAdminOperation, params: Record<string, unknown>, config: GBrainConfig,
  options: { timeoutMs?: number; startupWaitMs?: number }): Promise<LocalDelegationResult> {
  // The PGLite brain's lock holder; no holder leaves the command to the engine path.
  const owner = await persistenceResidentOwner(config);
  if (!owner) return { handled: false };
  const { holder, socketPath } = owner;
  if (!socketPath) throw noDiscoveryPath('The PGLite owner has no persistence discovery path.', holder);
  const capability = await residentOwnerCapabilities(socketPath, owner.inspect, holder, options.startupWaitMs, options.timeoutMs);
  if (!ownerAdministers(capability, operation)) throw new OperationError('owner_unavailable',
    'The running owner does not support this local administration command.', 'Upgrade and restart the owner before administering this brain.');
  const registration = readPersistenceCliRegistration(capability.brain_id);
  const result = await requestPersistenceAdministration(socketPath, {
    version: 1, kind: 'administration', brain_id: capability.brain_id, operation, params, registration,
  }, options.timeoutMs);
  return { handled: true, result };
}

/**
 * Mutates params only to retain a generated request ID across local/IPC paths.
 * False means no resident process owns this selected brain; the normal engine path
 * may connect. Once a resident owner is observed (a serve holder, or a socket
 * that answered), every failure is final here: never fall through after an
 * unavailable owner socket or a lost acknowledgment.
 */
async function operationOwnsSource(operation: string): Promise<boolean> {
  const { operationsByName } = await import('../operations.ts');
  const op = operationsByName[operation];
  return op !== undefined && opOwnsSource(op);
}

/** True when a live process holds the selected PGLite brain's lock (a serve, or another command). */
export function residentOwnerHolds(hostConfig: GBrainConfig | null, brain?: string | null, cwd = process.cwd()): boolean {
  const brainId = resolveBrainId(brain, cwd);
  const databasePath = pgliteDatabasePath(persistenceConfigForBrain(hostConfig, brainId, brainId === 'host' ? [] : loadMounts()));
  return databasePath !== null && inspectLockHolder(databasePath).held;
}

/** The selected brain's PGLite datastore, or null for any other engine or a URL-addressed database. */
function pgliteDatabasePath(config: GBrainConfig | null): string | null {
  return config?.engine === 'pglite' && typeof config.database_path === 'string' && !config.database_url && inspectPgliteDatabasePath(config.database_path) === null ? config.database_path.trim() : null;
}

interface LocalOperationOptions { brain?: string | null; source?: string | null; cwd?: string; timeoutMs?: number; writeWaitMs?: number; startupWaitMs?: number; room?: string;
    /** Throw the named refusal when a serve's settings differ from this shell's, instead of falling through to an engine open that must fail. */
    refuseEnvMismatch?: boolean;
    /** The caller accepts the serve's provider settings, as a client connected to that serve does. Settings that change which pages a read sees must still agree. */
    serveProviders?: boolean;
    /** The caller has just made up `params.request_id`: nothing was sent under it yet, so a refusal proves the write was never admitted. */
    newRequestId?: boolean }

export async function maybeDelegateLocalOperation(
  operation: string,
  params: Record<string, unknown>,
  hostConfig: GBrainConfig | null,
  options: LocalOperationOptions = {},
): Promise<LocalDelegationResult> {
  if (!isPersistenceIpcOperation(operation)) return { handled: false };
  const run = () => delegateOperation(operation, params, hostConfig, options);
  if (!isPersistenceIpcMutation(operation)) return LOCAL_CLI_OWNER_OPERATIONS.has(operation) ? namingRequest(params.request_id, false, run) : run();
  const neverSent = params.request_id === undefined || options.newRequestId === true;
  const requestId = params.request_id = parseWriteRequestId(params.request_id) ?? randomUUID();
  return namingRequest(requestId, neverSent, run);
}

/** #12507: a full listener's refusal says what it means for the request ID the caller sent, also when it came before the request was built. */
async function namingRequest<T>(requestId: unknown, neverSent: boolean, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw refusedAttempt(error) && typeof requestId === 'string' ? listenerCapacity(requestId, neverSent) : error; }
}

async function delegateOperation(operation: PersistenceIpcRequest['operation'], params: Record<string, unknown>, hostConfig: GBrainConfig | null, options: LocalOperationOptions): Promise<LocalDelegationResult> {
  const cwd = options.cwd ?? process.cwd();
  const brainId = resolveBrainId(options.brain, cwd);
  let config: GBrainConfig | null;
  try {
    const mounts = brainId === 'host' ? [] : loadMounts();
    noteResolvedBrain(mountIdOf(brainId, mounts));
    config = persistenceConfigForBrain(hostConfig, brainId, mounts);
  }
  catch (error) {
    // known_names never falls back to opening the brain beside a serve: the config error is the answer.
    if (PERSISTENCE_IPC_READ_EXTENSIONS.includes(operation) && operation !== 'known_names') return { handled: false };
    throw error;
  }
  const pglitePath = config ? pgliteDatabasePath(config) : null;
  if (!config || pglitePath === null) return { handled: false };
  const holder = inspectLockHolder(pglitePath);
  if (!holder.held) return { handled: false };
  const socketPath = persistenceSocketPathForConfig({ ...config, database_path: pglitePath });
  if (!socketPath) throw noDiscoveryPath('The selected PGLite owner has no persistence discovery path.', holder, brainId);

  // An op that owns `source` (claim or timeline provenance) gets it on the wire, never as routing scope.
  const sourceInParams = options.source === undefined && !(await operationOwnsSource(operation));
  // GBRA-585: a write's source_id is its target, so the owner builds the write's grant on that source, as the direct path does.
  const writeTarget = (isPersistenceIpcMutation(operation) || operation === 'episode_query') && typeof params.source_id === 'string' ? params.source_id : null;
  const explicit = options.source ?? (sourceInParams && typeof params.source === 'string' ? params.source : writeTarget);
  const source = resolveSourceIdEngineFree(explicit, cwd);
  if (params.dry_run === true) {
    if (operation === 'prune_skill_revisions') {
      throw (await import('../shared-skills/fixes.ts')).prunePreviewError(typeof params.source_id === 'string' ? params.source_id : source);
    }
    const { OP_DRY_RUN_POLICY, dryRunRefusalError } = await import('../ops/dry-run.ts');
    if (Object.hasOwn(OP_DRY_RUN_POLICY, operation) && OP_DRY_RUN_POLICY[operation] === 'refuse') throw dryRunRefusalError(operation);
  }
  const wireParams = { ...params };
  // These belong to the CLI context/renderer, not the operation schema.
  if (sourceInParams) delete wireParams.source;
  delete wireParams.json;
  // An owner from before purges needed a revision would still take `force` for one (ops/pages.ts).
  if (operation === 'delete_page' && wireParams.purge === true) delete wireParams.force;
  const started = Date.now();
  /** What is left of the caller's deadline once the owner has answered. */
  const remainingMs = () => options.timeoutMs === undefined ? undefined : Math.max(1, options.timeoutMs - (Date.now() - started));
  let capability: PersistenceIpcCapabilities;
  try { capability = await residentOwnerCapabilities(socketPath, () => inspectLockHolder(pglitePath), holder, options.startupWaitMs, options.timeoutMs); }
  catch (error) {
    // A holder that is not a serve and answers no owner socket is another
    // command (concurrent CLI call) or an unverifiable pre-kernel legacy lock:
    // the engine path waits for or diagnoses its lock (C-3 legacy_owner_unverified).
    if (error instanceof PersistenceIpcTransportError && !error.timedOut && holder.serve !== true) return { handled: false };
    throw atCallerDeadline(error, operation, options.timeoutMs);
  }
  if (!capability.operations.includes(operation) && !capability.read_extensions?.includes(operation)) {
    throw new OperationError('owner_unavailable', `The running persistence owner does not support '${operation}'.`,
      'Upgrade and restart the owner, then retry with the same request ID.');
  }
  // G8: a read whose answer depends on settings the serve does not share never runs there, as the warm CLI socket refuses it.
  if (capability.read_env && PERSISTENCE_IPC_READ_EXTENSIONS.includes(operation)) {
    const { behaviorEnv, behaviorEnvDifferences } = await import('../cli-socket/identity.ts');
    const env = behaviorEnv(process.env);
    const refuseMismatch = options.refuseEnvMismatch === true && holder.serve === true;
    // known_names reads no model or embedding setting; only which pages are people (the schema pack) must agree.
    if (operation === 'known_names') {
      if (capability.read_env.values.GBRAIN_SCHEMA_PACK !== env.values.GBRAIN_SCHEMA_PACK) {
        throw new OperationError('known_names_schema_mismatch', "This shell's GBRAIN_SCHEMA_PACK differs from the running serve's, so the serve would answer with another definition of a person.",
          'Run the command with the same GBRAIN_SCHEMA_PACK as the serve (or none), or restart the serve with the setting you want.');
      }
    } else if (operation === 'get_stats' || operation === 'find_conflicts' || operation === 'entity_timeline' || operation === 'episode_query') {
      // GST-5927: zero-LLM/zero-embedding reads on this PGLite-only owner route ignore provider keys,
      // search excludes, and Postgres-only statement timeouts; only get_stats with collapse_aliases
      // consults GBRAIN_SCHEMA_PACK.
      if (
        operation === 'get_stats' &&
        wireParams.collapse_aliases === true &&
        capability.read_env.values.GBRAIN_SCHEMA_PACK !== env.values.GBRAIN_SCHEMA_PACK
      ) {
        if (!refuseMismatch) return { handled: false };
        throw readEnvRefusal(operation, holder, behaviorEnvDifferences(capability.read_env, env).filter(d => d.name === 'GBRAIN_SCHEMA_PACK'));
      }
    } else {
      const differences = behaviorEnvDifferences(capability.read_env, env, { providers: options.serveProviders !== true && readUsesProvider(operation, wireParams) });
      if (differences.length > 0) {
        if (!refuseMismatch) return { handled: false };
        throw readEnvRefusal(operation, holder, differences);
      }
    }
  }
  // An owner from before a fact purge needed the revision of its preview would delete on the token alone.
  if (operation === 'purge_fact' && !capability.purge_revision && params.dry_run !== true && params.status !== true && params.match === undefined) {
    assertPreviewNamed(params, String(params.id), typeof params.source_id === 'string' ? ['--source', params.source_id] : []);
  }
  const registration = readPersistenceCliRegistration(capability.brain_id);
  const roomSent = options.room !== undefined && options.room.length <= PERSISTENCE_ROOM_MAX_CHARS && capability.room === true;
  // GST-4183: the owner checks the agent policy for this caller; an owner that cannot hear the agent marker gets no call that derives a policy effect.
  const marker = (await import('../interaction.ts')).ownerWriteAgentMarker();
  if (marker && !capability.agent_marker && (await import('../policy/effects.ts')).POLICY_EFFECTS[operation]?.effectOf(wireParams, false)) {
    throw new OperationError('owner_unavailable', `The running persistence owner predates agent policy enforcement, so it cannot check this agent's ${operation} against the owner's policy; nothing ran.`,
      'Restart gbrain serve on this gbrain release, then retry the same call.');
  }
  const metaSent = !roomSent && capability.meta === true;
  if (!capability.saved_rules && (operation === 'forget' || operation === 'purge_fact') && !(brainId === 'host' && await servedPolicyNotEnforced())) {
    throw new OperationError('owner_unavailable', `The running persistence owner predates the owner check for saved rules, so it runs ${operation} only while its published policy says enforcement is off; nothing ran.`,
      'Restart gbrain serve on this gbrain release, then retry the same call.');
  }
  const request = { version: 1 as const, kind: 'operation' as const, brain_id: capability.brain_id,
    operation, params: wireParams, registration, routing: { source, cwd }, ...(roomSent ? { room: options.room } : {}),
    ...(marker && capability.agent_marker ? { agent_marker: marker } : {}), ...(metaSent ? { with_meta: true as const } : {}) };
  if (!isPersistenceIpcMutation(operation)) {
    return delegatedResult(await requestPersistenceOperation(socketPath, request, remainingMs())
      .catch((error: unknown) => { throw atReadDeadline(error, operation, options.timeoutMs); }), roomSent, metaSent);
  }
  // #5232: the owner waits the caller's wait within one transport deadline; an
  // owner without `write_wait` waits its own bound and the replay keeps the rest.
  const waitMs = options.writeWaitMs ?? currentCliWriteWait().waitMs;
  const deadline = Date.now() + waitMs;
  const result = await replayWhilePending(() => {
    const budget = writeExchangeBudget(Math.max(0, deadline - Date.now()), remainingMs());
    return requestPersistenceOperation(socketPath,
      capability.write_wait ? { ...request, write_wait_ms: budget.waitMs } : request, budget.timeoutMs);
  }, waitMs);
  return delegatedResult(result, roomSent, metaSent);
}
