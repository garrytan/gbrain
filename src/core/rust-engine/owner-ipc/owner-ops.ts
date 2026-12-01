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
import type { OperationContext } from '../../ops/contract.ts';
import { importFromContent, importFromFile, importImageFile } from '../../import-file.ts';
import { importManagedFiles } from '../../persistence/import-mutations.ts';
import { withVerifiedLocalRegistration, type LocalRegistration, type VerifiedLocalWriter } from '../../persistence/identity.ts';
import { ownerIpcRefusal } from './routes.ts';
import { OperationError, opError } from '../../ops/contract.ts';
import { slugUnderBoundPrefixes } from '../../ops/context.ts';
import { hasScope } from '../../scope.ts';
import { forwardedSettings, settingsMismatch } from './forward-settings.ts';
import { snapshotStatus, snapshotStore, type SnapshotStoreOptions } from '../store-snapshot.ts';
import { engineSwapFence, type SwapFenceOp } from '../swap-fence-op.ts';
import type { OwnerWholeOperation } from './server.ts';
import {
  OWNER_FORWARDED_OPERATIONS, OWNER_RUN_OPERATION, type ForwardedOperationContext, type ForwardedOperationResult,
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
  context: unknown, registration: unknown): Promise<ForwardedOperationResult> {
  if (typeof name !== 'string' || !OWNER_FORWARDED_OPERATIONS.has(name)) {
    throw ownerIpcRefusal(String(name), 'the brain owner runs only journaled writes and imports whole');
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw ownerIpcRefusal(name, 'its parameters are not an object');
  const writer = clientRegistration(name, registration);
  const { operationsByName } = await import('../../operations.ts');
  const notices: Notice[] = [];
  const logs: ForwardedOperationResult['logs'] = [];
  const carried: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context && typeof context === 'object' ? context : {})) {
    if (CONTEXT_KEYS.has(key) && value !== undefined) carried[key] = value;
  }
  const args = params as Record<string, unknown>;
  const ownConfig = await effectiveConfig(engine, config, logs);
  const ctx = {
    ...carried,
    engine,
    config: ownConfig,
    remote: false,
    dryRun: false,
    logger: { info: (m: string) => { logs.push(['info', m]); }, warn: (m: string) => { logs.push(['warn', m]); }, error: (m: string) => { logs.push(['error', m]); } },
    emitNotice: (notice: Notice) => { notices.push(notice); },
  } as unknown as OperationContext;
  const result = await withVerifiedLocalRegistration(engine, writer, async verified => {
    // The grant first: a writer it refuses learns nothing of the owner's settings, and nothing of the handler runs.
    requireGrant(verified, name, args, carried);
    await requireSameSettings(engine, name, args, carried, (context as { settings?: unknown } | null)?.settings);
    return operationsByName[name]!.handler(ctx, args);
  });
  return { result, notices, logs };
}

/** `config` is the owner's own (the engine's connect config); a registry operation runs with effectiveConfig's result. */
export function ownerWholeOperations(opts: { config?: GBrainConfig } = {}): Readonly<Record<WholeOperationName | typeof OWNER_RUN_OPERATION, OwnerWholeOperation>> {
  return {
    importFromContent: (engine, ...args) => importFromContent(engine, ...(args as Args<typeof importFromContent>)),
    importFromFile: (engine, ...args) => importFromFile(engine, ...(args as Args<typeof importFromFile>)),
    importImageFile: (engine, ...args) => importImageFile(engine, ...(args as Args<typeof importImageFile>)),
    importManagedFiles: (engine, ...args) => importManagedFiles(engine, ...(args as Args<typeof importManagedFiles>)),
    [OWNER_RUN_OPERATION]: (engine, name, params, context, registration) => runOperation(engine, opts.config, name, params, context, registration),
    snapshotStore: (engine, target, options) => snapshotStore(engine, String(target), options as SnapshotStoreOptions),
    snapshotStatus: (_engine, opId) => Promise.resolve(snapshotStatus(String(opId))),
    engineSwapFence: (engine, op, runId) => engineSwapFence(engine, op as SwapFenceOp, String(runId)),
  };
}
