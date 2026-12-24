import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { operations } from '../operations.ts';
import { opError, OperationError, type AuthInfo } from '../ops/contract.ts';
import { hasScope, operationScopesAllowed } from '../scope.ts';
import { detectNonCanonicalDuplicateCheckout, localFederatedSourceIds, nonCanonicalCheckoutError, resolveRegisteredLocalPathSource, resolveSourceId } from '../source-resolver.ts';
import { dispatchToolCall } from '../../mcp/dispatch.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from './identity.ts';
import { rustOwnerServesPersistence } from '../rust-engine/owner-ipc/client.ts';
import { startPersistenceConsumer, assertPersistenceAccepting } from './service.ts';
import { isWriteErrorCode, isWriteReceipt } from './types.ts';
import { LOCAL_CLI_OWNER_OPERATIONS, PERSISTENCE_META_KEY, PERSISTENCE_ROOM_MARKED_KEY, restoreRecoveryContract, wireAction, type PersistenceIpcProvider } from './ipc.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { runPersistenceAdministration } from './administration.ts';
import { isReadOnlyPersistenceAdmin } from './admin-contract.ts';
import { boundedWriteWaitMs } from './write-wait.ts';
import { sourceNamedByCheckout } from './unsourced-put-fork.ts';
export { residentPersistenceConfig } from './local-client.ts';
import { startProjectionStatusCache } from '../page-state/projection-status.ts';
import { NoticeLedger } from '../notice-ledger.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { OperationTimeoutError } from '../timeout.ts';
import { recordDelegatedLocalCliEpisodeOutcome } from '../episodes/live-hooks.ts';

const localWritersFix: Action = { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'], consent: [], actor: 'agent',
  why: 'Shows this brain\'s local writer registrations with their grants, read-only.', requires_exclusive: false };

/**
 * localOnly operations the verified local CLI may run through the resident
 * owner: dispatched with the `stdio` locality marker so the localOnly
 * backstop admits them; remote principals never get it.
 */
const LOCAL_CLI_LOCAL_ONLY_OPS = new Set(['takes_remove', 'takes_rebuild']);

/**
 * The persistence socket a serve process offers, or none when the engine has no persistence journal. The provider
 * registers local writers and reads persistence_brain with SQL; a Rust brain has neither yet, so its callers take the
 * engine path and get a typed refusal instead of a socket that fails on its first request. The same check decides
 * whether a Rust owner publishes the socket and whether a CLI sends writes to it (owner-ipc/client.ts).
 */
export async function servePersistenceIpcProvider(engine: BrainEngine, config: GBrainConfig): Promise<PersistenceIpcProvider | undefined> {
  return rustOwnerServesPersistence(engine.capabilities) ? createPersistenceIpcProvider(engine, config) : undefined;
}

/** Resident lifecycle owns the consumer; each connection proves its own durable registration. */
export async function createPersistenceIpcProvider(engine: BrainEngine, config: GBrainConfig): Promise<PersistenceIpcProvider> {
  for (const lane of ['cli', 'stdio'] as const) {
    try { await registerLocalWriter(engine, lane); }
    catch (error) {
      // Revocation persists across restart. Other principals can still use this owner.
      if (!(error instanceof OperationError && error.code === 'permission_denied')) throw error;
    }
  }
  const [brain] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
  startPersistenceConsumer(engine, config);
  const projectionStatus = startProjectionStatusCache(engine);
  return { brainId: brain.brain_id, projectionStatus: () => projectionStatus.read(), dispatch: request => withVerifiedLocalRegistration(engine, request.registration, async verified => {
    assertPersistenceAccepting(engine);
    if (request.brain_id !== brain.brain_id) {
      throw opError('permission_denied', 'This registration belongs to a different brain.',
        'The CLI sent a writer registration for another brain to this brain\'s owner. Select the intended brain with --brain; registering this CLI on this brain is a credentials step the user approves.',
        { fix: localWritersFix });
    }
    const operation = operations.find(op => op.name === request.operation);
    const unrestricted = verified.grant.sourceIds.includes('*');
    const localSkillAdministration = !verified.remote && verified.principal.kind === 'local_cli'
      && (['get_skill_policy', 'set_skill_policy', 'get_skill_retention', 'prune_skill_revisions', 'retain_skill_revision', 'import_skill_proposal'].includes(request.operation)
        || LOCAL_CLI_OWNER_OPERATIONS.has(request.operation));
    // GST-5927: trusted unrestricted local CLI reads of brain-wide stats (gbrain stats) delegate cleanly like everyday reads;
    // restricted local_cli grants and untrusted stdio/remote callers still require explicit admin scope.
    const localCliStatsRead = !verified.remote && verified.principal.kind === 'local_cli'
      && request.operation === 'get_stats' && unrestricted && hasScope(verified.grant.scopes, 'read');
    if (!operation || (!localSkillAdministration && !localCliStatsRead && !hasScope(verified.grant.scopes, operation.scope ?? 'read'))
      || (verified.remote && !operationScopesAllowed(verified.grant.scopes, operation))
      || (verified.grant.operations !== null && !verified.grant.operations.includes(operation.name))) {
      throw opError('permission_denied', 'The local writer grant excludes this operation.',
        `This CLI's writer grant does not cover ${request.operation}. Review the grant; widening it with gbrain auth local-writer register --replace is a credentials change the user approves.`,
        { fix: localWritersFix });
    }
    const sourceId = await resolveSourceId(engine, request.routing.source, request.routing.cwd, { skipLocalSignals: true });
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
    const fromCheckout = unsourcedLocal && await sourceNamedByCheckout(engine, request.operation, request.routing.cwd, sourceId);
    if (unsourcedLocal && verified.principal.kind === 'local_cli' && params.source_id === undefined && !fromCheckout) {
      const targetOp = operations.find(o => o.name === request.operation);
      if (targetOp?.mutating === true && await resolveRegisteredLocalPathSource(engine, request.routing.cwd) === null) {
        const conflict = await detectNonCanonicalDuplicateCheckout(engine, request.routing.cwd, {
          allowedSourceIds: unrestricted ? null : new Set(verified.grant.sourceIds),
          async: true,
        });
        if (conflict) throw nonCanonicalCheckoutError(targetOp.cliHints?.name ?? targetOp.name, conflict, undefined, { sourceScopeViaEnv: Boolean(targetOp.params && 'source' in targetOp.params) });
      }
    }
    // G8: an unpinned read from the trusted local CLI spans the source's federated set, as the same read does with no serve.
    const federated = unrestricted && unsourcedLocal && verified.principal.kind === 'local_cli' ? await localFederatedSourceIds(engine, sourceId, 'local_path') : undefined;
    // G8, #12387: the trusted local CLI's call comes back as a cold CLI run prints it: a fresh notice ledger per call, as per process.
    const trustedCli = !verified.remote && verified.principal.kind === 'local_cli';
    const withMeta = request.with_meta === true && trustedCli;
    const withRoom = request.room !== undefined && trustedCli;
    // Host-level personal-default episode capture requires an unrestricted owner-ceiling local_cli grant
    // (all sources, unrestricted operations and slug prefixes, read+write scopes, non-remote).
    const isOwnerLocalCli = !verified.remote
      && verified.principal.kind === 'local_cli'
      && unrestricted
      && verified.grant.operations === null
      && verified.grant.slugPrefixes === null
      && hasScope(verified.grant.scopes, 'read')
      && hasScope(verified.grant.scopes, 'write');
    const opStartedAt = Date.now();
    const marker = !verified.remote && verified.principal.kind === 'local_cli' ? request.agent_marker : undefined;
    let result: Awaited<ReturnType<typeof dispatchToolCall>>;
    try {
      result = await (await import('../interaction.ts')).withDelegatedAgentMarker(marker, async () => dispatchToolCall(engine, request.operation, params, {
        // #6696 (A5): a verified local registration is the user's CLI or agent, as on the in-process entry points.
        admissionOrigin: 'interactive', pendingAsError: true,
        config, remote: verified.remote, transport: verified.remote || localSkillAdministration || localCliLocalOnly ? 'stdio' : undefined, sourceId, auth,
        ...(LOCAL_CLI_OWNER_OPERATIONS.has(request.operation) ? { fixesFor: 'cli' as const } : {}),
        ...(writeWaitMs !== undefined ? { writeWaitMs } : {}),
        ...(withMeta || withRoom ? { noticeLedger: new NoticeLedger() } : {}),
        ...(unrestricted ? (federated ? { localFederatedSourceIds: federated } : {}) : { localFederatedSourceIds: verified.grant.sourceIds }),
        ...(unsourcedLocal ? { localSourceImplicit: true } : {}),
        ...(fromCheckout ? { localSourceFromCheckout: true } : {}),
      }));
    } catch (err) {
      if (isOwnerLocalCli) {
        try {
          recordDelegatedLocalCliEpisodeOutcome({
            engine,
            config,
            opName: request.operation,
            params,
            startedAtMs: opStartedAt,
            ok: false,
            error: err,
            timedOut: err instanceof OperationTimeoutError,
          });
        } catch { // silent-read-ok: best-effort delegated local CLI episode hook never affects IPC errors
        }
      }
      throw err;
    }
    const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
    if (isOwnerLocalCli) {
      try {
        recordDelegatedLocalCliEpisodeOutcome({
          engine,
          config,
          opName: request.operation,
          params,
          startedAtMs: opStartedAt,
          ok: !result.isError,
          body,
        });
      } catch { // silent-read-ok: best-effort delegated local CLI episode hook never affects IPC answers
      }
    }
    // GBRA-498: the trusted local CLI's --room is marked here, where the brain is; any other lane's answer goes back
    // unmarked and the CLI marks every item unknown.
    const answer = async (): Promise<unknown> => {
      if (withMeta) return { [PERSISTENCE_META_KEY]: { result: body, meta: { degraded: result._meta?.degraded, gbrain_notices: result._meta?.gbrain_notices, retrieval: result._meta?.retrieval } } };
      if (!withRoom) return body;
      const { assessRoom, readRoomDeclaration } = await import('../access/room.ts');
      const room = await assessRoom(engine, { op: request.operation, result: body, sourceId,
        declaration: readRoomDeclaration({ requestMeta: { room: request.room } }, undefined).declaration!,
        caller: { access: currentCallerAccess(), transport: 'cli', local: true } });
      return { [PERSISTENCE_ROOM_MARKED_KEY]: { result: room.result, meta: room.meta, notices: room.stamped, call_notices: result._meta?.gbrain_notices } };
    };
    if (!result.isError) return answer();
    // GST-1387: a remember batch with a failed item keeps every item's receipt; the CLI exits 1 on its status.
    if (Array.isArray(body.items) && body.status === 'error') return answer();
    const error = new OperationError(typeof body.error === 'string' ? body.error : 'unavailable',
      typeof body.message === 'string' ? body.message : 'The local operation could not complete.',
      typeof body.suggestion === 'string' ? body.suggestion : undefined);
    restoreRecoveryContract(error, body);
    // An owner-only refusal reads as it does without a server: its fix as such, not as the last words of the suggestion.
    const fix = LOCAL_CLI_OWNER_OPERATIONS.has(request.operation) ? wireAction(body.fix) : undefined;
    if (fix) {
      error.fix = fix;
      const step = ` Next: ${(body.fix as { command?: string }).command}`;
      if (error.suggestion?.endsWith(step)) error.suggestion = error.suggestion.slice(0, -step.length);
    }
    if (isWriteReceipt(body.write_request)) error.writeRequest = body.write_request;
    if (isWriteErrorCode(body.write_error)) error.writeError = body.write_error;
    if (body.protocol_version === 1) error.protocolVersion = 1;
    throw error;
  }), administer: request => withVerifiedLocalRegistration(engine, request.registration, async verified => {
    assertPersistenceAccepting(engine);
    if (request.brain_id !== brain.brain_id || verified.remote || verified.principal.kind !== 'local_cli') {
      throw trustedCliRequired('Local administration requires this brain’s current trusted CLI registration.');
    }
    const execEngine = isReadOnlyPersistenceAdmin(request.operation, request.params)
      ? (await import('../read-only-engine.ts')).createReadOnlyEngine(engine, 'ipc:administer:' + request.operation + ':read_only')
      : engine;
    return runPersistenceAdministration(execEngine, request.operation, request.params, config);
  }) };
}
