/**
 * Local-only observable experience lookup operations (GST-5807).
 *
 * Both `experience_find` and `experience_inspect` declare `localOnly: true` so they
 * are hidden on remote HTTP MCP and callable ONLY from trusted local CLI (remote === false)
 * or local stdio MCP (transport === 'stdio' with no OAuth/token/subagent binding).
 * Source scope and stdioMember ACLs are enforced fail-closed before reading local shards.
 */
import { configDir } from '../config.ts';
import { findExperienceMeta, inspectExperienceVault } from '../experience/meta-index.ts';
import { EXPERIENCE_HARNESSES, type ExperienceHarness } from '../experience/schema.ts';
import { experienceVaultRoot } from '../experience/vault.ts';
import { ALL_SOURCES, assertValidSourceId as validateSourceId, isValidSourceId } from '../source-id.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { assertSourceInCallerScope, sourceScopeOpts } from './context.ts';
import { opError, type Operation, type OperationContext } from './contract.ts';
import { callerIsInstallOwner } from './onboarding.ts';

const HARNESS_SET: ReadonlySet<string> = new Set(EXPERIENCE_HARNESSES);

/**
 * Local-access gate: allow trusted local CLI (`ctx.remote === false`) OR verified
 * owner-only local stdio MCP (`ctx.transport === 'stdio'` without remote auth,
 * subagent, guest attribution, audience/actor/labelled narrowing, or non-owner stdioMember).
 * Never gate on `ctx.remote === false` alone (shipped stdio MCP sets `remote: true`).
 */
export function hasGuestRequestChannel(guestChannels: OperationContext['guestChannels']): boolean {
  if (!guestChannels) return false;
  if (typeof guestChannels.header === 'string' && guestChannels.header.trim() !== '') return true;
  const meta = guestChannels.requestMeta;
  if (meta === undefined) return false;
  // Malformed non-object _meta fails closed; object _meta refuses only when carrying an explicit `guest` key
  // (legitimate stdio MCP calls routinely carry _meta.progressToken, _meta.session_id, _meta.hot_memory, etc.).
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return true;
  return Object.hasOwn(meta, 'guest');
}

const roomDeclaredContexts = new WeakSet<OperationContext>();

export function markRoomDeclaredContext<T extends OperationContext>(ctx: T): T {
  roomDeclaredContexts.add(ctx);
  return ctx;
}

export function isRoomDeclaredContext(ctx: OperationContext): boolean {
  return roomDeclaredContexts.has(ctx);
}

export async function assertExperienceLocalAccess(ctx: OperationContext, opName: string): Promise<void> {
  if (ctx.viaSubagent === true) {
    throw opError(
      'experience_local_only',
      opName + ' is not callable from delegated subagents; run on the local host via CLI or local stdio MCP.',
      'Call gbrain experience ' + (opName === 'experience_find' ? 'find' : 'inspect') + ' --json on the brain host.',
      { reason: 'remote_caller' },
    );
  }
  if (ctx.auth?.clientId || ctx.auth?.token || ctx.auth?.principal) {
    throw opError(
      'experience_local_only',
      opName + ' is local-only and refuses OAuth/token-authenticated network callers.',
      'Call gbrain experience ' + (opName === 'experience_find' ? 'find' : 'inspect') + ' --json on the brain host.',
      { reason: 'auth_bound' },
    );
  }
  if (hasGuestRequestChannel(ctx.guestChannels)) {
    throw opError(
      'experience_local_only',
      opName + ' is local owner-only and refuses guest-attributed callers.',
      'Call gbrain experience ' + (opName === 'experience_find' ? 'find' : 'inspect') + ' --json on the brain host.',
      { reason: 'remote_caller' },
    );
  }
  if (isRoomDeclaredContext(ctx)) {
    throw opError(
      'experience_local_only',
      opName + ' is local owner-only and refuses requests targeting a declared shared room.',
      'Call gbrain experience ' + (opName === 'experience_find' ? 'find' : 'inspect') + ' --json outside shared rooms on the brain host.',
      { reason: 'remote_caller' },
    );
  }
  if (ctx.remote === false) return;
  if (ctx.transport === 'stdio') {
    const acc = currentCallerAccess();
    const narrowed = Boolean(acc.audience?.length || acc.actor || acc.labelledOnly);
    if (!narrowed && (await callerIsInstallOwner(ctx))) return;
    throw opError(
      'experience_local_only',
      opName + ' is restricted to the install owner on local stdio MCP; member-bound or narrowed connections cannot read local experience shards.',
      'Ask the brain owner to run gbrain experience ' + (opName === 'experience_find' ? 'find' : 'inspect') + ' --json on the brain host.',
      { reason: 'remote_caller' },
    );
  }
  throw opError(
    'experience_local_only',
    opName + ' is local-only (CLI or local stdio MCP) and cannot run over remote HTTP MCP.',
    'Inspect local experience on the brain host with gbrain experience ' + (opName === 'experience_find' ? 'find' : 'inspect') + ' --json.',
    { reason: ctx.transport === 'http' ? 'remote_http' : 'remote_caller' },
  );
}

export async function canAccessLocalExperience(ctx: OperationContext): Promise<boolean> {
  try {
    await assertExperienceLocalAccess(ctx, 'experience_find');
    return true;
  } catch {
    return false;
  }
}

export function resolveExperienceScope(ctx: OperationContext, requestedSource?: string): { sourceId?: string; allowedSources?: string[] } {
  if (requestedSource !== undefined) {
    validateSourceId(requestedSource);
  }
  const federated = Array.isArray(ctx.localFederatedSourceIds) && ctx.localFederatedSourceIds.length > 0
    ? [...new Set([
        ...(typeof ctx.sourceId === 'string' && ctx.sourceId !== ALL_SOURCES && isValidSourceId(ctx.sourceId) ? [ctx.sourceId] : []),
        ...ctx.localFederatedSourceIds.filter((s) => isValidSourceId(s)),
      ])]
    : null;
  if (requestedSource !== undefined) {
    const allowedByFederated = federated !== null && !ctx.auth?.allowedSources && federated.includes(requestedSource);
    const allowedByAllSources = ctx.sourceId === ALL_SOURCES && !ctx.auth?.allowedSources && (ctx.remote === false || ctx.transport === 'stdio');
    if (!allowedByFederated && !allowedByAllSources) {
      assertSourceInCallerScope(ctx, requestedSource);
    }
  }
  if (ctx.auth?.allowedSources !== undefined) {
    return {
      ...(requestedSource ? { sourceId: requestedSource } : {}),
      allowedSources: [...ctx.auth.allowedSources],
    };
  }
  if (federated && federated.length > 0) {
    return {
      ...(requestedSource ? { sourceId: requestedSource } : {}),
      allowedSources: federated,
    };
  }
  if (ctx.sourceId === ALL_SOURCES) {
    if (ctx.remote === false || ctx.transport === 'stdio') {
      return requestedSource ? { sourceId: requestedSource, allowedSources: [requestedSource] } : {};
    }
    return { allowedSources: [] };
  }
  const scope = sourceScopeOpts(ctx);
  if (scope.sourceIds && scope.sourceIds.length > 0) {
    const validIds = scope.sourceIds.filter((s) => s !== ALL_SOURCES && isValidSourceId(s));
    return {
      ...(requestedSource ? { sourceId: requestedSource } : {}),
      allowedSources: validIds,
    };
  }
  if (scope.sourceId && scope.sourceId !== ALL_SOURCES) {
    return {
      sourceId: requestedSource ?? scope.sourceId,
      allowedSources: [scope.sourceId],
    };
  }
  if (ctx.remote === false) {
    return requestedSource ? { sourceId: requestedSource, allowedSources: [requestedSource] } : {};
  }
  if (typeof ctx.sourceId === 'string' && ctx.sourceId.trim() && ctx.sourceId !== ALL_SOURCES) {
    return {
      sourceId: requestedSource ?? ctx.sourceId,
      allowedSources: [ctx.sourceId],
    };
  }
  // Fail closed when a non-CLI caller has no bound source scope — even when explicit source_id is supplied.
  return { allowedSources: [] };
}

const experience_find: Operation = {
  name: 'experience_find',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Local-only problem-context search over monthly observable experience metadata (.meta.json). Callable via local CLI or local stdio MCP only; refused over remote HTTP MCP. Every returned record is marked untrusted: true (inert observation data).',
  scope: 'read',
  localOnly: true,
  params: {
    source_id: { type: 'string', description: 'Optional source id filter (must lie within caller source scope).' },
    harness: { type: 'string', description: 'Optional harness filter (openclaw, claude-code, codex, capy, hermes, opencode, muse-code, grok-bot).' },
    text: { type: 'string', description: 'Problem-context terms matched against normalized tool names, error signatures, relative file paths, and repo.' },
    tool: { type: 'string', description: 'Filter by tool name substring (for example bash, edit, pytest).' },
    verified_only: { type: 'boolean', description: 'When true, return only sessions with a clean fail->pass verification transition (never truncated/incomplete).' },
    session_id_hash: { type: 'string', description: 'Optional session hash or prefix filter.' },
    limit: { type: 'number', description: 'Max matching summaries (default 20, max 200).' },
  },
  handler: async (ctx, p) => {
    await assertExperienceLocalAccess(ctx, 'experience_find');
    const requestedSource = typeof p.source_id === 'string' && p.source_id.trim() ? p.source_id.trim() : undefined;
    const scope = resolveExperienceScope(ctx, requestedSource);
    const harnessRaw = typeof p.harness === 'string' && p.harness.trim() ? p.harness.trim() : undefined;
    if (harnessRaw && !HARNESS_SET.has(harnessRaw)) {
      throw opError('invalid_params', 'Unknown experience harness: ' + harnessRaw, 'Use one of: ' + EXPERIENCE_HARNESSES.join(', ') + '.');
    }
    const vaultRoot = experienceVaultRoot(configDir());
    return findExperienceMeta(vaultRoot, {
      ...scope,
      ...(harnessRaw ? { harness: harnessRaw as ExperienceHarness } : {}),
      ...(typeof p.text === 'string' && p.text.trim() ? { text: p.text.trim() } : {}),
      ...(typeof p.tool === 'string' && p.tool.trim() ? { tool: p.tool.trim() } : {}),
      ...(p.verified_only === true ? { verifiedOnly: true } : {}),
      ...(typeof p.session_id_hash === 'string' && p.session_id_hash.trim() ? { sessionIdHash: p.session_id_hash.trim() } : {}),
      ...(typeof p.limit === 'number' && Number.isFinite(p.limit) ? { limit: Math.floor(p.limit) } : {}),
    });
  },
  cliHints: { name: 'experience-find', hidden: true },
};

const experience_inspect: Operation = {
  name: 'experience_inspect',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Local-only bounded reader over sealed observable experience shards (.ndjson.zst) or quarantined redaction markers (refused: true). Callable via local CLI or local stdio MCP only; refused over remote HTTP MCP. Every returned record is marked untrusted: true.',
  scope: 'read',
  localOnly: true,
  params: {
    source_id: { type: 'string', description: 'Optional source id filter (must lie within caller source scope).' },
    session_id_hash: { type: 'string', description: 'Optional session hash or prefix to inspect.' },
    vault_ref: { type: 'string', description: 'Optional exact vault_ref returned by experience_find.' },
    day: { type: 'string', description: 'Optional UTC day filter (YYYY-MM-DD).' },
    refused: { type: 'boolean', description: 'When true, return only count-only redaction quarantine gap_marker events.' },
    limit: { type: 'number', description: 'Max events returned (default 50, max 500).' },
  },
  handler: async (ctx, p) => {
    await assertExperienceLocalAccess(ctx, 'experience_inspect');
    const requestedSource = typeof p.source_id === 'string' && p.source_id.trim() ? p.source_id.trim() : undefined;
    const scope = resolveExperienceScope(ctx, requestedSource);
    const vaultRoot = experienceVaultRoot(configDir());
    return inspectExperienceVault(vaultRoot, {
      ...scope,
      ...(typeof p.session_id_hash === 'string' && p.session_id_hash.trim() ? { sessionIdHash: p.session_id_hash.trim() } : {}),
      ...(typeof p.vault_ref === 'string' && p.vault_ref.trim() ? { vaultRef: p.vault_ref.trim() } : {}),
      ...(typeof p.day === 'string' && p.day.trim() ? { day: p.day.trim() } : {}),
      ...(p.refused === true ? { refusedOnly: true } : {}),
      ...(typeof p.limit === 'number' && Number.isFinite(p.limit) ? { limit: Math.floor(p.limit) } : {}),
    });
  },
  cliHints: { name: 'experience-inspect', hidden: true },
};

export const experienceOperations: Operation[] = [experience_find, experience_inspect];
