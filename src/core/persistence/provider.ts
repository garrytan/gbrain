import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { operations } from '../operations.ts';
import { opError, OperationError, type AuthInfo } from '../ops/contract.ts';
import { CODES } from '../error-registry.ts';
import { hasScope, operationScopesAllowed } from '../scope.ts';
import { localFederatedSourceIds, resolveSourceId } from '../source-resolver.ts';
import { dispatchToolCall } from '../../mcp/dispatch.ts';
import { pendingLocalWriterLanes, readBrainIdentity, registerLocalWriter, setLocalWriterRegistrationPending, withVerifiedLocalRegistration } from './identity.ts';
import { rustOwnerServesPersistence } from '../rust-engine/owner-ipc/client.ts';
import { startPersistenceConsumer, assertPersistenceAccepting } from './service.ts';
import { isWriteErrorCode, isWriteReceipt } from './types.ts';
import { LOCAL_CLI_OWNER_OPERATIONS, PERSISTENCE_META_KEY, PERSISTENCE_ROOM_MARKED_KEY, restoreRecoveryContract, type PersistenceIpcProvider } from './ipc.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { runPersistenceAdministration } from './administration.ts';
import { boundedWriteWaitMs } from './write-wait.ts';
import { sourceNamedByCheckout } from './unsourced-put-fork.ts';
export { residentPersistenceConfig } from './local-client.ts';
import { startProjectionStatusCache } from '../page-state/projection-status.ts';
import { NoticeLedger } from '../notice-ledger.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';

const localWritersFix: Action = { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'], consent: [], actor: 'agent',
  why: 'Shows this brain\'s local writer registrations with their grants, read-only.', requires_exclusive: false };

/**
 * localOnly operations the verified local CLI may run through the resident
 * owner: dispatched with the `stdio` locality marker so the localOnly
 * backstop admits them; remote principals never get it.
 */
const LOCAL_CLI_LOCAL_ONLY_OPS = new Set(['takes_remove', 'takes_rebuild']);

/**
 * The persistence socket a serve process offers, or none when the engine has no persistence journal. A Rust brain's
 * journal is not reported yet (rust-engine/store-capabilities.ts), so its callers take the engine path and get a typed
 * refusal instead of a socket that fails on its first request. The same check decides whether a Rust owner publishes
 * the socket and whether a CLI sends writes to it (owner-ipc/client.ts). Either way the serve registers this
 * installation's local writers first: a remote caller's write and receipt reads run under the stdio registration.
 */
export async function servePersistenceIpcProvider(engine: BrainEngine, config: GBrainConfig): Promise<PersistenceIpcProvider | undefined> {
  if (rustOwnerServesPersistence(engine.capabilities)) return createPersistenceIpcProvider(engine, config);
  await registerServeLocalWriters(engine);
  return undefined;
}

/**
 * Registers the cli and stdio local writers a serve process answers for, through the typed registration members
 * (readPersistenceBrainId, readLocalWriterRow, insertLocalWriterRow) every engine serves. A revoked registration stays
 * revoked across restarts and is skipped; other principals can still use this serve.
 */
export async function registerServeLocalWriters(engine: BrainEngine, retryMs = SWAP_FENCE_RETRY_MS): Promise<void> {
  const fenced: Array<'cli' | 'stdio'> = [];
  for (const lane of ['cli', 'stdio'] as const) {
    try { await registerLocalWriter(engine, lane); }
    catch (error) {
      if (isSwapFenced(error)) { fenced.push(lane); continue; }
      if (!(error instanceof OperationError && error.code === 'permission_denied')) throw error;
    }
  }
  if (fenced.length === 0) return;
  // An engine swap fences this Rust store until its route probe passes, and this serve is the server the probe checks:
  // it starts without the missing registrations and makes them once the swap run accepts the fence. Until then a caller
  // of a missing lane is refused writer_registration_pending (persistence/identity.ts), which says to retry.
  const brain = await readBrainIdentity(engine);
  for (const lane of fenced) setLocalWriterRegistrationPending(brain, lane, true);
  process.stderr.write(`[gbrain serve] an engine swap fences this brain's Rust store; the ${fenced.join(' and ')} local writer registration waits until the swap accepts the fence, and local callers are told to retry until then\n`);
  void registerAfterSwapFence(engine, brain, fenced, retryMs);
}

const SWAP_FENCE_RETRY_MS = 1_000;
const isSwapFenced = (error: unknown): boolean => error instanceof OperationError && error.code === 'engine_swap_write_fenced';
/** A registered error code the catalogue marks retryable (a busy registration lock, an owner briefly unavailable). */
const isRetryableCode = (error: unknown): boolean => {
  if (!(error instanceof OperationError)) return false;
  const entry = (CODES as Record<string, { class: string; retryable?: boolean }>)[error.code];
  return !!entry && (entry.retryable ?? entry.class === 'retryable');
};

/**
 * Retries `lanes` every `retryMs` until each is registered or ends another way (revoked, a non-retryable error). A
 * retryable error keeps the lane waiting. It logs once per change of state: one line when the registrations have landed,
 * one per lane on its first retryable error, one per lane that fails otherwise. It stops, silently, when the engine
 * disconnects (serve shutdown), after the attempt in flight settles.
 */
async function registerAfterSwapFence(engine: BrainEngine, brain: string, lanes: Array<'cli' | 'stdio'>, retryMs: number): Promise<void> {
  let pending = lanes;
  let stopped = false;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt: Promise<void> = Promise.resolve();
  const made: Array<'cli' | 'stdio'> = [];
  const noted = new Set<'cli' | 'stdio'>();
  const lifecycle = engine as BrainEngine & { registerBeforeDisconnect?: (run: () => Promise<void>) => unknown };
  const unregister = lifecycle.registerBeforeDisconnect?.(async () => { stopped = true; clearTimeout(timer); wake?.(); await attempt; });
  const end = (lane: 'cli' | 'stdio') => setLocalWriterRegistrationPending(brain, lane, false);
  try {
    while (pending.length > 0 && !stopped) {
      await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, retryMs); (timer as { unref?: () => void }).unref?.(); });
      if (stopped) break;
      const still: Array<'cli' | 'stdio'> = [];
      attempt = (async () => {
        for (const lane of pending) {
          try { await registerLocalWriter(engine, lane); made.push(lane); end(lane); }
          catch (error) {
            if (isSwapFenced(error)) { still.push(lane); continue; }
            if (stopped) { end(lane); continue; }
            if (isRetryableCode(error)) {
              still.push(lane);
              if (!noted.has(lane)) {
                noted.add(lane);
                process.stderr.write(`[gbrain serve] the ${lane} local writer registration hit a retryable error after the engine swap fence and keeps retrying: ${error instanceof Error ? error.message : String(error)}\n`);
              }
              continue;
            }
            end(lane);
            if (!(error instanceof OperationError && error.code === 'permission_denied')) {
              process.stderr.write(`[gbrain serve] the ${lane} local writer registration failed after the engine swap fence: ${error instanceof Error ? error.message : String(error)}\n`);
            }
          }
        }
      })();
      await attempt;
      pending = still;
    }
    if (pending.length === 0 && made.length > 0 && !stopped) process.stderr.write(`[gbrain serve] the engine swap fence lifted; the ${made.sort().join(' and ')} local writer registration is made\n`);
  } finally {
    for (const lane of pending) end(lane);
    if (typeof unregister === 'function') unregister();
  }
}

/** Resident lifecycle owns the consumer; each connection proves its own durable registration. */
export async function createPersistenceIpcProvider(engine: BrainEngine, config: GBrainConfig): Promise<PersistenceIpcProvider> {
  await registerServeLocalWriters(engine);
  // A typed read, so an engine with no raw SQL (Rust) can serve the persistence socket.
  const brain = { brain_id: await readBrainIdentity(engine) };
  startPersistenceConsumer(engine, config);
  const projectionStatus = startProjectionStatusCache(engine);
  return { brainId: brain.brain_id, projectionStatus: () => projectionStatus.read(), pendingLocalWriters: () => pendingLocalWriterLanes(brain.brain_id), dispatch: request => withVerifiedLocalRegistration(engine, request.registration, async verified => {
    assertPersistenceAccepting(engine);
    if (request.brain_id !== brain.brain_id) {
      throw opError('permission_denied', 'This registration belongs to a different brain.',
        'The CLI sent a writer registration for another brain to this brain\'s owner. Select the intended brain with --brain; registering this CLI on this brain is a credentials step the user approves.',
        { fix: localWritersFix });
    }
    const operation = operations.find(op => op.name === request.operation);
    const localSkillAdministration = !verified.remote && verified.principal.kind === 'local_cli'
      && (['get_skill_policy', 'set_skill_policy', 'get_skill_retention', 'prune_skill_revisions', 'retain_skill_revision', 'import_skill_proposal'].includes(request.operation)
        || LOCAL_CLI_OWNER_OPERATIONS.has(request.operation));
    if (!operation || (!localSkillAdministration && !hasScope(verified.grant.scopes, operation.scope ?? 'read'))
      || (verified.remote && !operationScopesAllowed(verified.grant.scopes, operation))
      || (verified.grant.operations !== null && !verified.grant.operations.includes(operation.name))) {
      throw opError('permission_denied', 'The local writer grant excludes this operation.',
        `This CLI's writer grant does not cover ${request.operation}. Review the grant; widening it with gbrain auth local-writer register --replace is a credentials change the user approves.`,
        { fix: localWritersFix });
    }
    const sourceId = await resolveSourceId(engine, request.routing.source, request.routing.cwd, { skipLocalSignals: true });
    const unrestricted = verified.grant.sourceIds.includes('*');
    const sourceAllowed = (source: unknown) => typeof source === 'string' && (unrestricted || verified.grant.sourceIds.includes(source));
    if (!sourceAllowed(sourceId) || (request.params.source_id !== undefined && !sourceAllowed(request.params.source_id))) {
      throw opError('permission_denied', 'The local writer grant excludes this source.',
        `This CLI's writer grant does not cover source ${String(request.params.source_id ?? sourceId)}. Use a source the grant lists; widening it is a credentials change the user approves.`,
        { fix: localWritersFix });
    }
    // AuthInfo carries server-constructed read/fence ceilings; durable identity
    // remains in the verifier's async context, never a fabricated OAuth identity.
    const auth: AuthInfo = { token: '', clientId: verified.principal.id, scopes: [...verified.grant.scopes],
      sourceId, allowedOperations: verified.grant.operations, boundSlugPrefixes: verified.grant.slugPrefixes ?? undefined,
      allowedSources: unrestricted ? undefined : verified.grant.sourceIds };
    const params = !unrestricted && request.operation === 'get_page' && request.params.source_id === undefined
      ? { ...request.params, source_id: sourceId } : request.params;
    // `gbrain transcripts recent` through the live owner: the verified local CLI reads the host's transcript
    // files directly, as it does without a serve (localOnly ops never dispatch off the stdio pipe).
    if (request.operation === 'get_recent_transcripts') {
      if (verified.remote || verified.principal.kind !== 'local_cli') throw trustedCliRequired('Raw transcripts are read only by this host\'s trusted CLI.');
      const p = request.params;
      return (await import('../transcripts.ts')).listRecentTranscripts(engine, { days: typeof p.days === 'number' ? p.days : undefined,
        summary: typeof p.summary === 'boolean' ? p.summary : undefined, limit: typeof p.limit === 'number' ? p.limit : undefined });
    }
    const localCliLocalOnly = !verified.remote && verified.principal.kind === 'local_cli' && LOCAL_CLI_LOCAL_ONLY_OPS.has(request.operation);
    const writeWaitMs = boundedWriteWaitMs(request.write_wait_ms);
    const unsourcedLocal = request.routing.source === null && !verified.remote;
    // G8: an unpinned read from the trusted local CLI spans the source's federated set, as the same read does with no serve.
    const federated = unrestricted && unsourcedLocal && verified.principal.kind === 'local_cli' ? await localFederatedSourceIds(engine, sourceId, 'local_path') : undefined;
    // G8: the trusted local CLI's read comes back as a cold CLI run prints it: a fresh notice ledger per call, as per process.
    const withMeta = request.with_meta === true && !verified.remote && verified.principal.kind === 'local_cli';
    const marker = !verified.remote && verified.principal.kind === 'local_cli' ? request.agent_marker : undefined;
    const result = await (await import('../interaction.ts')).withDelegatedAgentMarker(marker, async () => dispatchToolCall(engine, request.operation, params, {
      // #6696 (A5): a verified local registration is the user's CLI or agent, as on the in-process entry points.
      admissionOrigin: 'interactive', pendingAsError: true,
      config, remote: verified.remote, transport: verified.remote || localSkillAdministration || localCliLocalOnly ? 'stdio' : undefined, sourceId, auth,
      ...(writeWaitMs !== undefined ? { writeWaitMs } : {}),
      ...(withMeta ? { noticeLedger: new NoticeLedger() } : {}),
      ...(unrestricted ? (federated ? { localFederatedSourceIds: federated } : {}) : { localFederatedSourceIds: verified.grant.sourceIds }),
      ...(unsourcedLocal ? { localSourceImplicit: true } : {}),
      ...(unsourcedLocal && await sourceNamedByCheckout(engine, request.operation, request.routing.cwd, sourceId) ? { localSourceFromCheckout: true } : {}),
    }));
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    // GBRA-498: the trusted local CLI's --room is marked here, where the brain is; any other lane's answer goes back
    // unmarked and the CLI marks every item unknown.
    const answer = async (): Promise<unknown> => {
      if (withMeta) return { [PERSISTENCE_META_KEY]: { result: body, meta: { degraded: result._meta?.degraded, gbrain_notices: result._meta?.gbrain_notices, retrieval: result._meta?.retrieval } } };
      if (request.room === undefined || verified.remote || verified.principal.kind !== 'local_cli') return body;
      const { assessRoom, readRoomDeclaration } = await import('../access/room.ts');
      const room = await assessRoom(engine, { op: request.operation, result: body, sourceId,
        declaration: readRoomDeclaration({ requestMeta: { room: request.room } }, undefined).declaration!,
        caller: { access: currentCallerAccess(), transport: 'cli', local: true } });
      return { [PERSISTENCE_ROOM_MARKED_KEY]: { result: room.result, meta: room.meta, notices: room.stamped } };
    };
    if (!result.isError) return answer();
    // GST-1387: a remember batch with a failed item keeps every item's receipt; the CLI exits 1 on its status.
    if (Array.isArray(body.items) && body.status === 'error') return answer();
    const error = new OperationError(typeof body.error === 'string' ? body.error : 'unavailable',
      typeof body.message === 'string' ? body.message : 'The local operation could not complete.',
      typeof body.suggestion === 'string' ? body.suggestion : undefined);
    restoreRecoveryContract(error, body);
    if (isWriteReceipt(body.write_request)) error.writeRequest = body.write_request;
    if (isWriteErrorCode(body.write_error)) error.writeError = body.write_error;
    if (body.protocol_version === 1) error.protocolVersion = 1;
    throw error;
  }), administer: request => withVerifiedLocalRegistration(engine, request.registration, async verified => {
    assertPersistenceAccepting(engine);
    if (request.brain_id !== brain.brain_id || verified.remote || verified.principal.kind !== 'local_cli') {
      throw trustedCliRequired('Local administration requires this brain’s current trusted CLI registration.');
    }
    return runPersistenceAdministration(engine, request.operation, request.params, config);
  }) };
}
