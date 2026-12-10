/**
 * The whole operations the owner of a Rust brain runs for its clients (whole-op.ts). Each entry runs the same entry
 * point the client called, on the owner's engine, so its transaction opens inside the owner.
 *
 * `runOperation` runs a registry operation (whole-op.ts OWNER_FORWARDED_OPERATIONS) with the operation's own handler
 * as a trusted local caller: the owner's engine, its full config as the CLI loads it (effectiveConfig; the config is
 * never sent over the socket), the client's plain context fields. It runs as the client's own CLI writer registration,
 * verified against this brain, so the client's grant decides what it may write and the journal names the client; the
 * owner's own registration is never used. Notices and log lines go back with the result, so the client shows them as
 * the in-process call would.
 *
 * Before the handler runs, the owner checks the client writer's grant (the target source, the operation, the write
 * scope and, for a slug the call names, the slug prefixes) and refuses `permission_denied` when it does not cover the
 * write, as admission would; nothing runs. It then computes its own values of the settings that write reads
 * (forward-settings.ts: the target source's schema pack, the content checks, the effective chunk and fence caps and
 * the content classifier) and compares them with the hashes the caller sent. Any difference refuses the write (`engine_capability_missing`, reason `owner_settings`, naming each
 * setting); nothing is written and no provider is called. The handler then runs with the owner's config.
 */
import { resolve } from 'node:path';
import type { BrainEngine } from '../../engine.ts';
import type { GBrainConfig } from '../../config.ts';
import type { Notice } from '../../agent-output.ts';
import { OperationError, opError, type AuthInfo, type OperationContext } from '../../ops/contract.ts';
import { importFromContent, importFromFile, importImageFile } from '../../import-file.ts';
import { importManagedFiles } from '../../persistence/import-mutations.ts';
import { withVerifiedLocalRegistration, type LocalRegistration, type VerifiedLocalWriter } from '../../persistence/identity.ts';
import { ownerHandoff, ownerIpcRefusal } from './routes.ts';
import { slugUnderBoundPrefixes } from '../../ops/context.ts';
import { normalizeSlug } from '../../utils.ts';
import { EXISTING_PAGE_OPERATIONS } from '../../persistence/legacy-slug-put.ts';
import { withStoredSlug } from '../../utils.ts';
import { hasScope } from '../../scope.ts';
import { forwardedSettings, settingsMismatch } from './forward-settings.ts';
import { isRemoteCaller } from '../../remote-caller.ts';
import { remoteOperationContext, remoteWholeOperationForm } from '../served/remote-whole-ops.ts';
import { withCallerAccess } from '../../search/private-visibility.ts';
import { verifyRemoteClaim } from '../served/remote-claim.ts';
import { PERSISTENCE_CLOSING_MESSAGE } from '../../persistence/service.ts';
import { snapshotStatus, snapshotStore, type SnapshotStoreOptions } from '../store-snapshot.ts';
import { engineSwapFence, type SwapFenceOp } from '../swap-fence-op.ts';
import { engineSwapProbeToken, type SwapProbeTokenOp } from '../swap-probe-token-op.ts';
import type { OwnerWholeOperation } from './server.ts';
import { IMPORT_CLIENT_FILE, importClientFile } from '../served/client-files.ts';
import { brainWithCallDeadline } from '../optimistic-transaction.ts';
import type { StoreBrain } from '../store.ts';
import { SERVED_BRAIN_CALL, SERVED_STORE_CALL, SERVED_STORE_KEYS, STORE_RETURNING_MEMBERS, servedBrainMethod } from '../served/store-returning.ts';
import {
  forwardsWhole, OWNER_RUN_OPERATION, type ForwardedOperationContext, type ForwardedOperationResult,
  type WholeOperationName,
} from './whole-op.ts';

type Args<F> = F extends (engine: BrainEngine, ...rest: infer A) => unknown ? A : never;

const CONTEXT_KEYS: ReadonlySet<string> = new Set(['sourceId', 'admissionOrigin', 'writeWaitMs', 'localSourceImplicit',
  'localSourceFromCheckout', 'localFederatedSourceIds', 'agentLabel', 'deferEmbeds', 'sessionId'] satisfies Array<keyof ForwardedOperationContext>);

/** The client's CLI writer registration as sent; anything else is refused before the operation runs. */
function clientRegistration(name: string, value: unknown): LocalRegistration {
  const r = value as Partial<LocalRegistration> | null | undefined;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.credential !== 'string' || r.lane !== 'cli') {
    throw ownerIpcRefusal(name, 'it does not carry the caller\'s CLI writer registration, and the owner never writes under its own');
  }
  return { id: r.id, credential: r.credential, lane: 'cli' };
}

/**
 * Refuses the write unless the client writer's grant covers it: the source it writes (its `source_id`, else the
 * caller's source), the operation, the write scope and, when the call names a slug, the slug prefixes. Admission checks
 * the same again inside the handler; this check runs first, so nothing of the handler runs for a writer it refuses.
 */
function requireGrant(writer: VerifiedLocalWriter, name: string, params: Record<string, unknown>, carried: Record<string, unknown>): void {
  const { grant } = writer;
  const sourceId = typeof params.source_id === 'string' && params.source_id ? params.source_id
    : typeof carried.sourceId === 'string' && carried.sourceId ? carried.sourceId : 'default';
  const deny = (message: string): never => {
    throw new OperationError('permission_denied', message, 'Inspect the current writer registration and source/operation grants.');
  };
  if (!grant.sourceIds.includes('*') && !grant.sourceIds.includes(sourceId)) deny('The local grant excludes this source.');
  const operations = grant.operations as unknown;
  const operationAllowed = operations == null || (Array.isArray(operations) && operations.includes(name));
  const slug = typeof params.slug === 'string' ? params.slug : undefined;
  const prefixAllowed = grant.slugPrefixes == null || slug === undefined || slugUnderBoundPrefixes(grant.slugPrefixes, slug);
  if (!hasScope(grant.scopes, 'write') || !operationAllowed || !prefixAllowed) deny('The operation exceeds its original accepted grant.');
}

/** Refuses the write unless every setting the caller sent equals the owner's own; nothing has run yet. */
async function requireSameSettings(engine: BrainEngine, name: string, params: Record<string, unknown>,
  carried: Record<string, unknown>, sent: unknown): Promise<void> {
  const own = await forwardedSettings(engine, { name, params,
    sourceId: typeof carried.sourceId === 'string' ? carried.sourceId : undefined });
  const differ = settingsMismatch(sent, own);
  if (differ.length === 0) return;
  throw opError('engine_capability_missing',
    `${name} cannot run from a second process on this brain: the process that owns the brain has other settings than this one (${differ.join(', ')}), so nothing ran.`,
    'Give both processes the same config file, gbrain config values and provider environment variables, or stop the owner process and run the command again here.',
    { reason: 'owner_settings', detail: `member=${name} via=owner_ipc setting=${differ.join(',')} outcome=none written=nothing`,
      why: 'The owner runs a forwarded write with its own settings. With another schema pack, other content checks, other chunk or fence caps, or another content classifier it would write or send text in a way this process did not configure.' });
}

/**
 * The config a registry operation sees, built as the CLI builds it (cli/main.ts makeContext): the owner's config file
 * (storage, provider keys and the rest; the engine's connect config holds none of them) merged with the brain's DB plane.
 * A config file that names another store than the one this owner opened is not used; the connect config stands.
 */
async function effectiveConfig(engine: BrainEngine, connectConfig: GBrainConfig | undefined,
  logs: ForwardedOperationResult['logs']): Promise<GBrainConfig> {
  const { loadConfig, loadConfigWithEngine } = await import('../../config.ts');
  const file = loadConfig();
  const sameStore = !!file?.database_path && !!connectConfig?.database_path
    && resolve(file.database_path) === resolve(connectConfig.database_path);
  const fileConfig = (sameStore ? file : connectConfig) ?? ({ engine: engine.kind } as GBrainConfig);
  try {
    return (await loadConfigWithEngine(engine, fileConfig)) ?? fileConfig;
  } catch (err) {
    logs.push(['warn', `[config] DB-plane merge failed; using file/env config only. Values set via \`gbrain config set\` will not apply to this command: ${(err as Error).message}`]);
    return fileConfig;
  }
}

async function runOperation(engine: BrainEngine, config: GBrainConfig | undefined, name: unknown, params: unknown,
  context: unknown, claim?: unknown): Promise<ForwardedOperationResult> {
  const multiuser = (engine as { openStoreIfOpen?: (m: string) => { multiuser?: boolean } | null }).openStoreIfOpen?.('runOperation')?.multiuser === true;
  const remoteCall = isRemoteCaller();
  // A remote caller's whole operation of the closed list (served wire only; K let it through) runs too.
  if (typeof name !== 'string' || !(forwardsWhole(name, multiuser)
    || (multiuser && remoteCall && remoteWholeOperationForm(name, params, (claim as { auth?: unknown } | null | undefined)?.auth)))) {
    throw ownerIpcRefusal(String(name), 'the brain owner runs only journaled writes and imports whole');
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw ownerIpcRefusal(name, 'its parameters are not an object');
  // The trusted local CLI's call carries its own writer registration (the fourth request argument), which the owner runs it
  // as and never replaces with its own. A remote caller's call (served wire) carries a narrowing claim there instead.
  const writer = remoteCall ? null : clientRegistration(name, claim);
  const { operationsByName } = await import('../../operations.ts');
  const notices: Notice[] = [];
  const logs: ForwardedOperationResult['logs'] = [];
  const carried: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context && typeof context === 'object' ? context : {})) {
    if (CONTEXT_KEYS.has(key) && value !== undefined) carried[key] = value;
  }
  // A remote caller's whole operation (served wire only, closed list; served/remote-whole-ops.ts) runs as the in-process
  // remote call does: ctx.remote true, under the caller's grant as a narrowing claim, its scope checked again here.
  const remote = remoteCall ? remoteOperationContext(name, operationsByName[name]!, context, claim) : null;
  // A claimed member credential (a principal on the grant) runs only as the store has it: its grant, binding, client id
  // and access record are read back before anything runs (served/remote-claim.ts).
  const resolved = remote?.auth ? await verifyRemoteClaim(engine, name, operationsByName[name]!, remote.auth as AuthInfo, remote.transport) : undefined;
  if (resolved) {
    remote!.auth = resolved.auth;
  }
  const args = params as Record<string, unknown>;
  // A local caller's operation runs with the owner's config as the CLI loads it; a remote caller's with the server's connect config.
  const ownConfig = remote !== null ? (config ?? ({ engine: engine.kind } as GBrainConfig)) : await effectiveConfig(engine, config, logs);
  const ctx = {
    ...carried,
    ...(remote ?? {}),
    engine,
    config: ownConfig,
    remote: remote !== null,
    dryRun: remote !== null && ((context as { dryRun?: unknown } | null)?.dryRun === true || args.dry_run === true),
    logger: { info: (m: string) => { logs.push(['info', m]); }, warn: (m: string) => { logs.push(['warn', m]); }, error: (m: string) => { logs.push(['error', m]); } },
    emitNotice: (notice: Notice) => { notices.push(notice); },
  } as unknown as OperationContext;
  // A whole operation the owner replays for a client runs under the caller's stored-slug scope when
  // it names an existing page by a slug that is not in normal form (EMBER-mu-r9-item1-A): the
  // multi-user wire drops the scope, so the publication would otherwise write the normal form
  // beside the page the caller addressed.
  const runHandler = () => operationsByName[name]!.handler(ctx, args);
  const scoped = typeof args.slug === 'string' && args.slug !== normalizeSlug(args.slug)
    ? () => withStoredSlug(args.slug as string, runHandler)
    : runHandler;
  const result = writer === null ? await (resolved ? withCallerAccess(resolved.access, scoped)
    : scoped()) : await withVerifiedLocalRegistration(engine, writer, async verified => {
    // The grant first: a writer it refuses learns nothing of the owner's settings, and nothing of the handler runs.
    requireGrant(verified, name, args, carried);
    await requireSameSettings(engine, name, args, carried, (context as { settings?: unknown } | null)?.settings);
    return scoped();
  });
  return { result, notices, logs };
}

/**
 * Multi-user mode: an owner whose persistence service is closing refuses a forwarded write as "nothing accepted"
 * (persistence/service.ts). Over the owner socket that is a handoff: the client sends it, with its request id, to the
 * next owner (client side: whole-op.ts forwardOwnerOperation). Off, every error passes unchanged.
 */
export function handedOverIfClosing(engine: BrainEngine, name: unknown, error: unknown): unknown {
  const store = (engine as { openStoreIfOpen?: (m: string) => { multiuser?: boolean } | null }).openStoreIfOpen?.('runOperation');
  const closing = error instanceof OperationError && error.code === 'unavailable' && error.message.startsWith(PERSISTENCE_CLOSING_MESSAGE);
  return closing && store?.multiuser === true ? ownerHandoff(String(name), process.pid) : error;
}

/** `config` is the owner's own (the engine's connect config); a local caller's registry operation runs with effectiveConfig's result. */
export function ownerWholeOperations(opts: { config?: GBrainConfig } = {}): Readonly<Record<string, OwnerWholeOperation>> {
  return {
    importFromContent: (engine, ...args) => importFromContent(engine, ...(args as Args<typeof importFromContent>)),
    importFromFile: (engine, ...args) => importFromFile(engine, ...(args as Args<typeof importFromFile>)),
    importImageFile: (engine, ...args) => importImageFile(engine, ...(args as Args<typeof importImageFile>)),
    importManagedFiles: (engine, ...args) => importManagedFiles(engine, ...(args as Args<typeof importManagedFiles>)),
    [OWNER_RUN_OPERATION]: (engine, name, params, context, claim) => runOperation(engine, opts.config, name, params, context, claim)
      .catch((error: unknown) => { throw handedOverIfClosing(engine, name, error); }),
    snapshotStore: (engine, target, options) => snapshotStore(engine, String(target), options as SnapshotStoreOptions),
    snapshotStatus: (_engine, opId) => Promise.resolve(snapshotStatus(String(opId))),
    engineSwapFence: (engine, op, runId) => engineSwapFence(engine, op as SwapFenceOp, String(runId)),
    engineSwapProbeToken: (engine, op, runId, expiresAt) =>
      engineSwapProbeToken(engine, op as SwapProbeTokenOp, String(runId), expiresAt === undefined ? undefined : Number(expiresAt)),
    // Protocol v3 only: a network client's file import, sent as bytes (served/client-files.ts). The owner dispatcher
    // refuses it on v2 as any operation it does not run (owner-ipc/server.ts V3_ONLY_OPERATIONS).
    [IMPORT_CLIENT_FILE]: (engine: BrainEngine, ...args: unknown[]) => importClientFile(engine, args[0], args[1], args[2], args[3], args[4]),
    // Protocol v3 only: one store method of the shared-skill publication path (served/store-returning.ts).
    [SERVED_BRAIN_CALL]: async (engine: BrainEngine, method: unknown, args: unknown) => {
      if (!servedBrainMethod(method)) throw ownerIpcRefusal(String(method), 'it is not a store method a client may call');
      const rust = engine as unknown as { multiuser?: boolean; _admit?(m: string): Promise<void>; storeFor?(m: string): Promise<{ brain: Record<string, unknown> }> };
      if (typeof rust.storeFor !== 'function') throw ownerIpcRefusal(method, 'the brain server has no store');
      await rust._admit?.(method);
      const base = (await rust.storeFor(method)).brain;
      // In multi-user mode the store write runs under the frame's deadline_at, so a write waiting for a held key ends
      // at the caller's deadline instead of committing after the client was told it timed out.
      const brain = rust.multiuser === true ? brainWithCallDeadline(base as unknown as StoreBrain) as unknown as Record<string, unknown> : base;
      return (brain[method] as (...a: unknown[]) => Promise<unknown>).apply(brain, Array.isArray(args) ? args : []);
    },
    // Protocol v3 only: the method names of a store a member returns (served/engine.ts servedStore).
    [SERVED_STORE_KEYS]: async (engine: BrainEngine, member: unknown) => {
      if (typeof member !== 'string' || !STORE_RETURNING_MEMBERS.has(member)) throw ownerIpcRefusal(String(member), 'it does not return a store');
      const store = await (engine as unknown as Record<string, () => Promise<Record<string, unknown>>>)[member]();
      return Object.keys(store).filter(key => typeof store[key] === 'function');
    },
    // Protocol v3 only: one method of a store a member returns (served/engine.ts STORE_RETURNING_MEMBERS).
    [SERVED_STORE_CALL]: async (engine: BrainEngine, member: unknown, method: unknown, args: unknown) => {
      if (typeof member !== 'string' || !STORE_RETURNING_MEMBERS.has(member)) throw ownerIpcRefusal(String(member), 'it does not return a store');
      const store = await (engine as unknown as Record<string, () => Promise<Record<string, unknown>>>)[member]();
      const fn = typeof method === 'string' && Object.hasOwn(store, method) ? store[method] : undefined;
      if (typeof fn !== 'function') throw ownerIpcRefusal(`${member}.${String(method)}`, 'its store has no such method');
      return (fn as (...a: unknown[]) => Promise<unknown>).apply(store, Array.isArray(args) ? args : []);
    },
  };
}
