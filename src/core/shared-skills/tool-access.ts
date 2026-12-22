import type { OperationContext } from '../ops/contract.ts';
import { publishGatesFromDisabled } from '../ops/callable.ts';
import { filterCallableOperations } from '../harness/capabilities.ts';
import { currentVerifiedLocalWriter } from '../persistence/identity.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { NO_SOURCES } from '../source-id.ts';
import { grantedCompatOpsForAuth, isMcpSurface } from '../../mcp/surface.ts';
import { disabledOpsForPublishGates } from '../../mcp/publish-gates.ts';

export async function sharedSkillToolAccess(ctx: OperationContext): Promise<string[]> {
  const { operations } = await import('../operations.ts');
  if (ctx.remote === false) return operations.map(op => op.name).sort();
  if (ctx.auth?.sourceId === NO_SOURCES) return [];
  const scopes = ctx.auth?.scopes ?? currentVerifiedLocalWriter()?.grant.scopes ?? [];
  const grant = ctx.auth?.allowedOperations ?? currentVerifiedLocalWriter()?.grant.operations;
  const rawSurface = ctx.auth?.effectiveSurface ?? ctx.stdioSurface?.surface ?? 'full';
  const effectiveSurface = isMcpSurface(rawSurface) ? rawSurface : 'full';
  const rawCeiling = ctx.surfaceCeiling ?? (ctx.transport ? undefined : 'full');
  const ceiling = isMcpSurface(rawCeiling) ? rawCeiling : undefined;
  const extraOps = ctx.stdioSurface
    ? ctx.stdioSurface.enabledPackOps
    : grantedCompatOpsForAuth(ctx.auth, effectiveSurface, ceiling);
  const sessionAllowed = ctx.stdioSurface?.allowedOps;
  const grantAllowed = grant != null ? new Set(grant) : undefined;
  const allowedOps = sessionAllowed && grantAllowed
    ? new Set([...sessionAllowed].filter(name => grantAllowed.has(name)))
    : (sessionAllowed ?? grantAllowed);
  const disabled = await disabledOpsForPublishGates(ctx.engine, ctx.config, { transport: ctx.transport, stdioMember: ctx.stdioMember });
  const publishGates = publishGatesFromDisabled(operations, disabled);
  const attest = currentCallerAccess().actor ? (ctx.auth?.attest ?? null) : null;
  return filterCallableOperations(operations, {
    transport: 'http',
    surface: effectiveSurface,
    surfaceCeiling: ceiling,
    scopes,
    publishGates,
    auth: ctx.auth,
    allowedOps,
    extraOps,
    attest,
  }).map(op => op.name).sort();
}
